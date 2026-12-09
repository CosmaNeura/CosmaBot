"""The published synth API must not let an internet caller become the clinic owner.

The container in ``infra/container_apps.tf`` is the configuration under test.
Its literal environment is applied on top of the image ``ENV`` and the
process defaults. Secret values are not loaded. These tests fail while that
published process still accepts ``POST /synth/seed`` and caller-supplied
``X-Box-Id`` / ``X-Actor-Principal-Id`` headers.

Routes that use the same ``_identity`` dependency but stay closed on this
container because their feature gates are unset are not called here:
workspace, research, scheduling, calendar import, EHR read, Google and
Microsoft connectors, inbox, provider team, model activity, and Core
connection. ``practice_access`` uses its own Clerk verifier.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from cosmas_os.api import app as api
from cosmas_os.application.seed import seed_synth_work_queue
from cosmas_os.config import Settings
from cosmas_os.model_registry import metadata
from cosmas_os.models import AppointmentObservation, PatientLink, Ticket

REPO = Path(__file__).resolve().parents[2]
SYNTH_CSV = """external_id,start_at,patient_label,source
appt-invented,2026-09-10T15:00:00+00:00,Invented Patient,csv
"""


class PublishedSettings(Settings):
    """Settings from explicit fields only, matching a container that does not export anything else."""

    @classmethod
    def settings_customise_sources(
        cls,
        settings_cls,
        init_settings,
        env_settings,
        dotenv_settings,
        file_secret_settings,
    ):
        del settings_cls, env_settings, dotenv_settings, file_secret_settings
        return (init_settings,)


@dataclass(frozen=True)
class PublishedDatabaseConnection:
    """Parsed D2 database-url wiring: runtime role, not admin, with a role gate."""

    username_expr: str
    runtime_login_var: str
    admin_login_default: str
    uses_runtime_login: bool
    runtime_differs_from_admin: bool
    role_prepared_precondition: bool
    role_definition_present: bool


@dataclass(frozen=True)
class PublishedSynthApi:
    internet_ingress: bool
    literal_env: dict[str, str]
    database_uses_administrator_login: bool
    database: PublishedDatabaseConnection

    def settings(self) -> PublishedSettings:
        values: dict[str, Any] = {"_env_file": None}
        literals = self.literal_env
        if "COSMAS_ENV" in literals:
            values["cosmas_env"] = literals["COSMAS_ENV"]
        if "AUTH_MODE" in literals:
            values["auth_mode"] = literals["AUTH_MODE"]
        if "SYNTH_SEED" in literals:
            values["synth_seed"] = literals["SYNTH_SEED"].lower() == "true"
        if "DATA_MODE" in literals:
            values["data_mode"] = literals["DATA_MODE"]
        if "SYNC_WORKER" in literals:
            values["sync_worker"] = literals["SYNC_WORKER"].lower() == "true"
        if "BLOB_ROOT" in literals:
            values["blob_root"] = literals["BLOB_ROOT"]
        if "BLOB_BACKEND" in literals:
            values["blob_backend"] = literals["BLOB_BACKEND"]
        if "CORS_ALLOWED_ORIGINS" in literals:
            values["cors_allowed_origins"] = literals["CORS_ALLOWED_ORIGINS"]
        if "WORKSPACE_ENABLED" in literals:
            values["workspace_enabled"] = literals["WORKSPACE_ENABLED"].lower() == "true"
        if "EXECUTION_BACKEND" in literals:
            values["execution_backend"] = literals["EXECUTION_BACKEND"]
        return PublishedSettings(**values)  # pyright: ignore[reportArgumentType]


def _brace_body(text: str, open_at: int) -> str:
    depth = 0
    quote: str | None = None
    index = open_at
    while index < len(text):
        char = text[index]
        if quote is not None:
            if char == "\\" and quote == '"':
                index += 2
                continue
            if char == quote:
                quote = None
            index += 1
            continue
        if char in {'"', "'"}:
            quote = char
            index += 1
            continue
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return text[open_at + 1 : index]
        index += 1
    raise AssertionError("unbalanced block")


def _resource_body(text: str, kind: str, name: str) -> str:
    marker = f'resource "{kind}" "{name}"'
    start = text.find(marker)
    if start < 0:
        raise AssertionError(f"missing {marker}")
    return _brace_body(text, text.find("{", start))


def _assignment(block: str, name: str) -> str | None:
    needle = f"{name} "
    for line in block.splitlines():
        stripped = line.strip()
        if stripped.startswith(needle) or stripped.startswith(name + "="):
            return stripped.split("=", 1)[1].strip()
    return None


def _quoted(value: str | None) -> str | None:
    if value is None:
        return None
    if len(value) >= 2 and value[0] == value[-1] and value[0] in {'"', "'"}:
        return value[1:-1]
    return value


def _dockerfile_env(text: str) -> dict[str, str]:
    values: dict[str, str] = {}
    pending = ""
    for raw in text.splitlines():
        line = raw.strip()
        if pending:
            piece = line.rstrip("\\").strip()
            pending = f"{pending} {piece}".strip()
            if not line.endswith("\\"):
                _store_env(values, pending.removeprefix("ENV ").strip())
                pending = ""
            continue
        if line.startswith("ENV "):
            if line.endswith("\\"):
                pending = line[:-1].strip()
            else:
                _store_env(values, line.removeprefix("ENV ").strip())
    return values


def _store_env(values: dict[str, str], body: str) -> None:
    for part in body.split():
        if "=" not in part:
            continue
        key, value = part.split("=", 1)
        values[key] = value


def _container_literals(body: str) -> dict[str, str]:
    literals: dict[str, str] = {}
    cursor = 0
    while True:
        start = body.find("env", cursor)
        if start < 0:
            return literals
        brace = body.find("{", start)
        if brace < 0 or brace - start > 20:
            cursor = start + 3
            continue
        block = _brace_body(body, brace)
        name = _quoted(_assignment(block, "name"))
        value = _quoted(_assignment(block, "value"))
        if name and value is not None and _assignment(block, "secret_name") is None:
            literals[name] = value
        cursor = brace + len(block)


def _paren_args(text: str, open_at: int) -> list[str]:
    depth = 0
    quote: str | None = None
    start = open_at + 1
    args: list[str] = []
    index = open_at
    while index < len(text):
        char = text[index]
        if quote is not None:
            if char == "\\" and quote == '"':
                index += 2
                continue
            if char == quote:
                quote = None
            index += 1
            continue
        if char in {'"', "'"}:
            quote = char
            index += 1
            continue
        if char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
            if depth == 0:
                args.append(text[start:index].strip())
                return args
        elif char == "," and depth == 1:
            args.append(text[start:index].strip())
            start = index + 1
        index += 1
    raise AssertionError("unbalanced call")


def _variable_default(text: str, name: str) -> str | None:
    marker = f'variable "{name}"'
    start = text.find(marker)
    if start < 0:
        return None
    body = _brace_body(text, text.find("{", start))
    return _quoted(_assignment(body, "default"))


def _lifecycle_preconditions(resource_body: str) -> list[str]:
    lifecycle_at = resource_body.find("lifecycle")
    if lifecycle_at < 0:
        return []
    lifecycle = _brace_body(resource_body, resource_body.find("{", lifecycle_at))
    found: list[str] = []
    cursor = 0
    while True:
        start = lifecycle.find("precondition", cursor)
        if start < 0:
            return found
        brace = lifecycle.find("{", start)
        if brace < 0:
            return found
        found.append(_brace_body(lifecycle, brace))
        cursor = brace + 1


def _has_prepared_precondition(resource_body: str) -> bool:
    for block in _lifecycle_preconditions(resource_body):
        condition = _assignment(block, "condition") or ""
        if "runtime_database_role_prepared" in condition:
            return True
    return False


def load_published_database_connection(root: Path = REPO) -> PublishedDatabaseConnection:
    """Fail closed: missing wiring raises; never treat admin as a silent pass."""
    secrets = (root / "infra" / "secrets.tf").read_text()
    variables = (root / "infra" / "variables.tf").read_text()
    postgres = (root / "infra" / "postgres.tf").read_text()
    container = (root / "infra" / "container_apps.tf").read_text()
    api_body = _resource_body(container, "azurerm_container_app", "api")
    if 'secret_name = "database-url"' not in api_body and "secret_name = 'database-url'" not in api_body:
        raise AssertionError("API container must wire DATABASE_URL to secret database-url")
    if "azurerm_key_vault_secret.database_url" not in api_body:
        raise AssertionError("API container must reference azurerm_key_vault_secret.database_url")
    secret_body = _resource_body(secrets, "azurerm_key_vault_secret", "database_url")
    if _assignment(secret_body, "value") != "local.database_url":
        raise AssertionError("database-url secret must use local.database_url")
    if "terraform_data.runtime_database_role" not in secret_body:
        raise AssertionError("database-url must depend on terraform_data.runtime_database_role")
    role_body = _resource_body(secrets, "terraform_data", "runtime_database_role")
    role_input_at = role_body.find("input")
    if role_input_at < 0:
        raise AssertionError("terraform_data.runtime_database_role must declare input grants")
    role_input = _brace_body(role_body, role_body.find("{", role_input_at))
    if "prepare_beta_database" not in role_input:
        raise AssertionError("runtime role definition must name prepare_beta_database")
    if "schema_create_revoked" not in role_input:
        raise AssertionError("runtime role definition must revoke schema CREATE")
    prepared_var = _brace_body(
        variables,
        variables.find("{", variables.find('variable "runtime_database_role_prepared"')),
    )
    if _assignment(prepared_var, "default") != "false":
        raise AssertionError("runtime_database_role_prepared must default to false")
    server = _resource_body(postgres, "azurerm_postgresql_flexible_server", "synth")
    admin_expr = _assignment(server, "administrator_login") or ""
    if "postgres_admin_login" not in admin_expr:
        raise AssertionError("Flexible Server administrator_login must use postgres_admin_login")
    local_at = secrets.find("database_url")
    format_at = secrets.find("format(", local_at)
    if format_at < 0:
        raise AssertionError("database_url format call is missing")
    args = _paren_args(secrets, format_at + len("format"))
    if len(args) < 2:
        raise AssertionError("database_url username argument is missing")
    username = args[1]
    runtime_default = _variable_default(variables, "runtime_database_login")
    admin_default = _variable_default(variables, "postgres_admin_login")
    if not runtime_default or not admin_default:
        raise AssertionError("runtime_database_login and postgres_admin_login defaults are required")
    if runtime_default == admin_default:
        raise AssertionError("runtime_database_login default must differ from postgres_admin_login")
    uses_runtime = "runtime_database_login" in username and "postgres_admin_login" not in username
    differs = runtime_default.lower() != admin_default.lower()
    prepared = _has_prepared_precondition(secret_body) and _has_prepared_precondition(role_body)
    return PublishedDatabaseConnection(
        username_expr=username,
        runtime_login_var="var.runtime_database_login",
        admin_login_default=admin_default,
        uses_runtime_login=uses_runtime,
        runtime_differs_from_admin=differs,
        role_prepared_precondition=prepared,
        role_definition_present=True,
    )


def load_published_synth_api(root: Path = REPO) -> PublishedSynthApi:
    container = (root / "infra" / "container_apps.tf").read_text()
    api_body = _resource_body(container, "azurerm_container_app", "api")
    environment = _resource_body(container, "azurerm_container_app_environment", "synth")
    ingress_at = api_body.find("ingress")
    if ingress_at < 0:
        raise AssertionError("API container ingress block is missing")
    ingress_brace = api_body.find("{", ingress_at)
    if ingress_brace < 0:
        raise AssertionError("API container ingress body is missing")
    ingress = _brace_body(api_body, ingress_brace)
    external_raw = _assignment(ingress, "external_enabled")
    if external_raw is None:
        raise AssertionError("API ingress external_enabled is missing; parse must not succeed silently")
    external = external_raw == "true"
    restricted = "ip_security_restriction" in ingress
    # Optional on the D2 environment resource: Azure defaults are public/external.
    internal = _assignment(environment, "internal_load_balancer_enabled") == "true"
    public_access = _quoted(_assignment(environment, "public_network_access"))
    image_env = _dockerfile_env((root / "Dockerfile").read_text())
    literals = {**image_env, **_container_literals(api_body)}
    internet = external and not restricted and not internal and public_access != "Disabled"
    database = load_published_database_connection(root)
    return PublishedSynthApi(
        internet_ingress=internet,
        literal_env=literals,
        database_uses_administrator_login=not (
            database.uses_runtime_login and database.runtime_differs_from_admin
        ),
        database=database,
    )


def _counts(session: Session) -> tuple[int, ...]:
    session.expire_all()
    return tuple(
        int(session.scalar(select(func.count()).select_from(table)) or 0)
        for table in metadata.sorted_tables
    )


def _files(path: Path) -> tuple[str, ...]:
    if not path.exists():
        return ()
    return tuple(sorted(item.relative_to(path).as_posix() for item in path.rglob("*") if item.is_file()))


@pytest.fixture
def published_api(session, monkeypatch):
    published = load_published_synth_api()
    assert published.internet_ingress, (
        "published synth API ingress must parse as internet-reachable; "
        "a formatting change must not turn identity tests into silent passes"
    )
    monkeypatch.setattr(api, "settings", published.settings())

    def get_session():
        yield session

    previous = api.app.dependency_overrides.copy()
    api.app.dependency_overrides[api.get_session] = get_session
    try:
        with TestClient(api.app) as client:
            yield client, published
    finally:
        api.app.dependency_overrides.clear()
        api.app.dependency_overrides.update(previous)


def test_published_ingress_parse_requires_internet_reachable() -> None:
    published = load_published_synth_api()
    assert published.internet_ingress is True


def test_runtime_database_role_gate_refuses_unprepared_connection() -> None:
    secrets = (REPO / "infra" / "secrets.tf").read_text()
    variables = (REPO / "infra" / "variables.tf").read_text()
    assert 'variable "runtime_database_role_prepared"' in variables
    prepared = _brace_body(
        variables,
        variables.find("{", variables.find('variable "runtime_database_role_prepared"')),
    )
    assert _assignment(prepared, "default") == "false"
    role_body = _resource_body(secrets, "terraform_data", "runtime_database_role")
    assert _has_prepared_precondition(role_body)
    secret_body = _resource_body(secrets, "azurerm_key_vault_secret", "database_url")
    assert _has_prepared_precondition(secret_body)
    assert "terraform_data.runtime_database_role" in secret_body
    password_body = _resource_body(secrets, "azurerm_key_vault_secret", "runtime_database_password")
    assert not _has_prepared_precondition(password_body)
    assert "runtime_database_role_prepared" not in password_body


def test_published_database_url_uses_prepared_runtime_role() -> None:
    published = load_published_synth_api()
    database = published.database
    assert database.uses_runtime_login is True
    assert database.runtime_differs_from_admin is True
    assert database.role_prepared_precondition is True
    assert database.role_definition_present is True
    assert "runtime_database_login" in database.username_expr
    assert "postgres_admin_login" not in database.username_expr
    assert published.database_uses_administrator_login is False



def test_anonymous_seed_does_not_create_or_reveal_a_clinic(published_api, session) -> None:
    client, published = published_api
    before = _counts(session)
    blobs = _files(Path(published.settings().blob_root))
    seed = client.post("/synth/seed")
    demo = client.post("/synth/demo-queue")
    session.expire_all()
    problems: list[str] = []
    for name, response in (("seed", seed), ("demo-queue", demo)):
        if response.status_code not in {401, 403, 404}:
            problems.append(f"{name} status {response.status_code}: {response.text}")
        if "owner_id" in response.text or "box_id" in response.text or "ticket_id" in response.text:
            problems.append(f"{name} revealed clinic identifiers: {response.text}")
    if _counts(session) != before:
        problems.append("anonymous seed changed stored rows")
    if _files(Path(published.settings().blob_root)) != blobs:
        problems.append("anonymous seed wrote blob files")
    if problems:
        raise AssertionError("\n".join(problems))


def test_caller_supplied_headers_cannot_use_owner_routes(published_api, session) -> None:
    client, published = published_api
    prepared = seed_synth_work_queue(session)
    appointment_id = session.scalar(
        select(AppointmentObservation.id).where(AppointmentObservation.box_id == prepared["box_id"])
    )
    link_id = session.scalar(select(PatientLink.id).where(PatientLink.box_id == prepared["box_id"]))
    ticket = session.get(Ticket, prepared["ticket_id"])
    assert appointment_id and link_id and ticket is not None
    state, revision = ticket.state, ticket.current_revision_id
    before = _counts(session)
    blobs = _files(Path(published.settings().blob_root))
    headers = {"X-Box-Id": prepared["box_id"], "X-Actor-Principal-Id": prepared["owner_id"]}
    calls = [
        client.get("/queue", headers=headers),
        client.get("/account/identity", headers=headers),
        client.post("/schedule/import", headers=headers, json={"csv_text": SYNTH_CSV}),
        client.post(
            "/patient-links/attest",
            headers=headers,
            json={"source_pair_key": "csv:invented-patient", "label": "Invented Patient"},
        ),
        client.post(
            "/chase/open",
            headers=headers,
            params={
                "appointment_id": appointment_id,
                "patient_link_id": link_id,
                "chaser_id": prepared["agents"]["chaser"],
            },
        ),
        client.get(f"/tickets/{prepared['ticket_id']}/timeline", headers=headers),
        client.post(
            f"/tickets/{prepared['ticket_id']}/edit",
            headers=headers,
            json={"body": "Invented staff note"},
        ),
        client.post(
            f"/tickets/{prepared['ticket_id']}/decide",
            headers=headers,
            json={"kind": "approve"},
        ),
        client.post(f"/tickets/{prepared['ticket_id']}/close", headers=headers),
        client.post(
            f"/tickets/{prepared['ticket_id']}/upload-verify",
            headers=headers,
            json={"front_b64": "aaaa", "back_b64": "aaaa"},
        ),
        client.post("/retention/purge", headers=headers),
        client.post("/capabilities/athena/invoke", headers=headers),
        client.post(
            "/account/delete",
            headers=headers,
            json={"confirm": "delete_my_account"},
        ),
        client.get("/admin/identities", headers=headers),
        client.post(
            "/admin/identities/bind",
            headers=headers,
            json={
                "clerk_subject": "user_invented",
                "display_name": "Invented Staff",
                "evidence_ref": "test:invented",
            },
        ),
        client.post(
            "/admin/identities/deactivate",
            headers=headers,
            json={"clerk_subject": "user_invented", "evidence_ref": "test:invented"},
        ),
        client.post(
            "/admin/identities/reactivate",
            headers=headers,
            json={"clerk_subject": "user_invented", "evidence_ref": "test:invented"},
        ),
        client.post(
            "/admin/owner/transfer",
            headers=headers,
            json={"clerk_subject": "user_invented", "evidence_ref": "test:invented"},
        ),
    ]
    session.expire_all()
    ticket = session.get(Ticket, prepared["ticket_id"])
    refused = [
        (call.request.method, call.request.url.path, call.status_code, call.text[:180])
        for call in calls
    ]
    problems = [item for item in refused if item[2] != 401]
    if ticket is None or ticket.state != state or ticket.current_revision_id != revision:
        problems.append(("ticket", "changed", 0, ""))
    if _counts(session) != before:
        problems.append(("rows", "changed", 0, ""))
    if _files(Path(published.settings().blob_root)) != blobs:
        problems.append(("blobs", "changed", 0, ""))
    if problems:
        raise AssertionError("\n".join(repr(item) for item in problems))

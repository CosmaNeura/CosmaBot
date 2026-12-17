"""Real signed JWT + local request, storage and recovery fences; no Clerk network."""
import hashlib
import json
import logging
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from uuid import uuid4

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from cosmas_os.adapters.extension_observation_store import initialize_observations
from cosmas_os.api.auth import ClerkTokenVerifier
from cosmas_os.api.extension_local import create_app
from cosmas_os.application.fill_ticket.ledger_adapter import BROWSER_FIXTURE_ENCOUNTER
from cosmas_os.extension_local_profile import API_ORIGIN, EXTENSION_ORIGIN, LocalExtensionProfile
from cosmas_os.models import ActionRevision, ExternalIdentity, Operation, Principal


@pytest.fixture
def extension_case(session, seeded, monkeypatch, request):
    profile = LocalExtensionProfile("postgresql+psycopg://invented@127.0.0.1:54329/cosmabot_extension_synth",
        "https://invented-extension.clerk.accounts.dev", "org_invented", seeded["box_id"])
    runtime = profile.auth_settings()
    assert runtime.clerk_session_configuration_errors() == []
    initialize_observations(session.connection())
    binding = ExternalIdentity(box_id=profile.box_id, principal_id=seeded["owner_id"],
        provider="clerk", issuer=profile.issuer, subject="user_invented_extension",
        organization_id=profile.organization_id, reviewed_by="Invented reviewer", evidence_ref="test:extension")
    session.add(binding)
    session.commit()
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)

    class LocalJwks:
        def get_signing_keys(self, *, refresh):
            return [SimpleNamespace(key_id="invented-key", key=key.public_key())]

    verifier = ClerkTokenVerifier(runtime, jwks_client=LocalJwks(), start_background_refresh=False)
    app = create_app(profile, lambda: session, verifier, enable_fill=getattr(request, "param", False))
    monkeypatch.setattr(session, "close", lambda: None)
    monkeypatch.setattr(session.get_bind().engine, "hide_parameters", True)

    def token(**changes):
        now = datetime.now(UTC)
        claims = dict(iss=profile.issuer, sub="user_invented_extension", org_id=profile.organization_id,
            azp=EXTENSION_ORIGIN, sid="invented-session", iat=now, nbf=now, exp=now + timedelta(minutes=5))
        for name, value in changes.items():
            if value is None:
                claims.pop(name, None)
            else:
                claims[name] = value
        return jwt.encode(claims, key, algorithm="RS256", headers={"kid": "invented-key"})

    with TestClient(app, base_url=API_ORIGIN, client=("127.0.0.1", 50000)) as client:
        yield SimpleNamespace(client=client, app=app, profile=profile, runtime=runtime, token=token,
                              binding=binding, session=session, actor=seeded["owner_id"])


def headers(case, **changes):
    return {"Origin": EXTENSION_ORIGIN, "Authorization": "Bearer " + case.token(**changes)}


def payload():
    return {"rows": [{"appointment": "invented-appt-" + str(uuid4()),
                      "person": "Invented Log Scrub Person", "time": "09:00"}]}


def count(case):
    return case.session.scalar(text("SELECT count(*) FROM extension_signin_proof.observations"))


def test_exact_origin_accepted_and_other_origins_refused_on_preflight_and_request(extension_case):
    case = extension_case
    assert case.client.get("/workspace/extension-session", headers=headers(case)).json()["signed_in"] is True
    for origin, expected in [(EXTENSION_ORIGIN, 200), ("chrome-extension://" + "a" * 32, 403),
        ("http://127.0.0.1:8765", 403), (EXTENSION_ORIGIN + "/", 403), ("null", 403)]:
        preflight = case.client.options("/workspace/screen-observations", headers={"Origin": origin,
            "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type"})
        assert preflight.status_code == expected
        actual = case.client.get("/workspace/extension-session", headers={**headers(case), "Origin": origin})
        assert actual.status_code == expected
        if expected == 200:
            assert actual.headers["access-control-allow-origin"] == EXTENSION_ORIGIN
        else:
            assert "access-control-allow-origin" not in actual.headers
    for extra in [{"Origin": ""}, {"Host": "other.invalid"}]:
        assert case.client.get("/workspace/extension-session", headers={**headers(case), **extra}).status_code == 403
    duplicate = list(headers(case).items()) + [("Origin", EXTENSION_ORIGIN)]
    assert case.client.get("/workspace/extension-session", headers=duplicate).status_code == 403
    with TestClient(case.app, base_url=API_ORIGIN, client=("198.51.100.20", 50000)) as remote:
        assert remote.get("/workspace/extension-session", headers=headers(case)).status_code == 403


@pytest.mark.parametrize("claims", [{"azp": None}, {"azp": "chrome-extension://" + "a" * 32},
    {"aud": "other"}, {"iss": "https://other.clerk.accounts.dev"}, {"exp": 1},
    {"sub": "user_unbound"}, {"org_id": "org_other"}, {"sid": None}])
def test_signed_claim_fences_and_empty_auth_fail_closed(extension_case, claims):
    case = extension_case
    body = payload()
    for path in ["/workspace/extension-session", "/workspace/screen-observations"]:
        response = case.client.request("GET" if path.endswith("session") else "POST", path,
            headers=headers(case, **claims), **({"json": body} if not path.endswith("session") else {}))
        assert response.status_code in {401, 403}
        assert "Invented Log Scrub Person" not in response.text
        assert response.headers["cache-control"] == "no-store"
    assert count(case) == 0


def test_unsigned_wrong_signature_and_spoofed_identity_cannot_call(extension_case):
    case = extension_case
    for auth in [None, "Bearer invented-invalid", "Basic invented", "Bearer " + jwt.encode({"sub": "user_invented_extension"}, "invented" * 8, algorithm="HS256")]:
        request_headers = {"Origin": EXTENSION_ORIGIN}
        if auth:
            request_headers["Authorization"] = auth
        assert case.client.get("/workspace/extension-session", headers=request_headers).status_code == 401
        assert case.client.post("/workspace/screen-observations", headers=request_headers, json=payload()).status_code == 401
    assert case.client.get("/workspace/extension-session", headers={**headers(case), "X-Box-Id": case.profile.box_id}).status_code == 401
    assert count(case) == 0


def test_log_scrub_generic_validation_storage_failure_and_recovery(extension_case, caplog, monkeypatch):
    case = extension_case
    body = payload()
    caplog.set_level(logging.INFO)
    accepted = case.client.post("/workspace/screen-observations", headers=headers(case), json=body)
    assert accepted.status_code == 200
    assert accepted.json()["payload_sha256"] == hashlib.sha256(json.dumps(body, sort_keys=True,
        separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()
    bad = {**body, "unexpected": body["rows"][0]["appointment"]}
    for value in [bad, {"rows": []}, {"rows": [{**body["rows"][0], "person": body["rows"][0]["person"] * 30}]}]:
        rejected = case.client.post("/workspace/screen-observations", headers=headers(case), json=value)
        assert rejected.status_code == 422
        assert rejected.json() == {"detail": "invalid_request"}
    with monkeypatch.context() as local:
        def fail(*args, **kwargs):
            raise RuntimeError(str(body))
        local.setattr("cosmas_os.api.extension_local.PostgresObservationStore.append", fail)
        failed = case.client.post("/workspace/screen-observations", headers=headers(case), json=body)
        assert failed.status_code == 503
        assert failed.json() == {"detail": "local_box_unavailable"}
    retry = case.client.post("/workspace/screen-observations", headers=headers(case), json=body)
    assert retry.status_code == 200
    assert retry.json()["observation_id"] != accepted.json()["observation_id"]
    assert count(case) == 2
    for value in body["rows"][0].values():
        if value == "09:00":
            continue
        assert value not in caplog.text
        for response in [accepted, rejected, failed, retry]:
            assert value not in response.text


def test_database_observations_cannot_update_delete_truncate_or_forge_hash(extension_case):
    case = extension_case
    assert case.client.post("/workspace/screen-observations", headers=headers(case), json=payload()).status_code == 200
    for sql in ["UPDATE extension_signin_proof.observations SET payload='changed'",
                "DELETE FROM extension_signin_proof.observations", "TRUNCATE extension_signin_proof.observations"]:
        with pytest.raises(DBAPIError), case.session.begin_nested():
            case.session.execute(text(sql))
        assert count(case) == 1
    with pytest.raises(DBAPIError), case.session.begin_nested():
        case.session.execute(text("""INSERT INTO extension_signin_proof.observations
            (id,box_id,principal_id,payload,payload_sha256) VALUES (:id,:box,:actor,'{}',:hash)"""),
            {"id": str(uuid4()), "box": case.profile.box_id, "actor": case.actor, "hash": "a" * 64})
    assert count(case) == 1


@pytest.mark.parametrize("revocation", ["binding", "human"])
def test_revocation_blocks_the_next_read_and_observation(extension_case, revocation):
    case = extension_case
    assert case.client.get("/workspace/extension-session", headers=headers(case)).status_code == 200
    if revocation == "binding":
        case.binding.active = False
    else:
        case.session.get(Principal, case.actor).state = "disabled"
    case.session.commit()
    assert case.client.get("/workspace/extension-session", headers=headers(case)).status_code == 403
    assert case.client.post("/workspace/screen-observations", headers=headers(case), json=payload()).status_code == 403
    assert count(case) == 0


def test_local_profile_refuses_hosted_databases_and_live_issuers(extension_case):
    case = extension_case
    for database, issuer in [("postgresql+psycopg://invented@remote.invalid:5432/cosmabot_extension_synth", case.profile.issuer),
        (case.profile.database_url.replace("cosmabot_extension_synth", "cosmas_os"), case.profile.issuer),
        (case.profile.database_url, "https://clerk.cosmas.ai")]:
        with pytest.raises(ValueError, match="local_extension_profile_refused"):
            LocalExtensionProfile(database, issuer, case.profile.organization_id, case.profile.box_id)


FILL_PATH = "/workspace/synthetic-fill"


def fill_observation():
    return {"document": uuid4().hex, "encounter": BROWSER_FIXTURE_ENCOUNTER,
            "before": {"slot_subject": "", "slot_category": ""}, "script_digest": None}


def fill_post(case, action, **body):
    return case.client.post(FILL_PATH, headers=headers(case), json={"action": action, **body})


def fill_propose(case, observation):
    response = fill_post(case, "propose", observation=observation)
    assert response.status_code == 200, response.text
    draft = response.json()["draft"]
    return {"revision_id": draft["revisionId"], "payload_hash": draft["payloadHash"]}


def seal_receipt(grant, status):
    return {**{key: grant[key] for key in ("operation_id", "request_hash", "attempt")}, "status": status}


def test_fill_routes_default_off(extension_case):
    assert extension_case.client.get(FILL_PATH, headers=headers(extension_case)).status_code == 404
    assert fill_post(extension_case, "propose", observation=fill_observation()).status_code == 404


@pytest.mark.parametrize("extension_case", [True], indirect=True)
def test_enabled_fill_rejects_nonlocal_and_unapproved_claims(extension_case):
    case = extension_case
    assert case.client.get(FILL_PATH, headers=headers(case)).json()["state"] == "available"
    assert case.client.get(FILL_PATH, headers={"Origin": EXTENSION_ORIGIN}).status_code == 401
    assert case.client.get(FILL_PATH, headers={**headers(case), "Origin": "http://openemr"}).status_code == 403
    observation = fill_observation()
    for key, other in [("patient_id", "10"), ("visit_id", "35"), ("encounter_id", "invented-wrong-encounter")]:
        wrong = {**observation, "encounter": {**observation["encounter"], key: other}}
        assert fill_post(case, "propose", observation=wrong).status_code == 409
    binding = fill_propose(case, observation)
    assert fill_post(case, "retry", **binding, observation=observation).status_code == 409
    assert fill_post(case, "approve", **{**binding, "payload_hash": "a" * 64},
                     observation=observation).status_code == 409
    assert fill_post(case, "reject", **binding).json() == {"state": "rejected"}
    assert fill_post(case, "approve", **binding, observation=observation).status_code == 409


@pytest.mark.parametrize("extension_case", [True], indirect=True)
def test_fill_edit_claim_retry_and_receipt_stay_bound(extension_case):
    case = extension_case
    observation = fill_observation()
    old = fill_propose(case, observation)
    edited = fill_post(case, "edit", **old, values=["Invented revision", "practice"]).json()["draft"]
    binding = {"revision_id": edited["revisionId"], "payload_hash": edited["payloadHash"]}
    assert case.session.get(ActionRevision, old["revision_id"]).invalidated
    assert fill_post(case, "approve", **old, observation=observation).status_code == 409

    result = fill_post(case, "approve", **binding, observation=observation)
    assert result.status_code == 200, result.text
    grant = result.json()["grant"]
    intent = grant["intent"]
    assert intent["button"] is None
    assert [(f["slot"], f["target"], f["before"], f["after"], f["source"]) for f in intent["fields"]] == [
        ("slot_subject", "Subject", "", "Invented revision", "Edited by reviewer"),
        ("slot_category", "Category", "", "practice", "Edited by reviewer"),
    ]
    assert intent["encounter"] == observation["encounter"]
    op = case.session.get(Operation, grant["operation_id"])
    assert op.status == "running"
    assert op.attempt_count == 1
    assert fill_post(case, "approve", **binding, observation=observation).status_code == 409
    assert fill_post(case, "edit", **binding, values=["Invented late edit", "review"]).status_code == 409
    for key, wrong in [("operation_id", str(uuid4())), ("attempt", 2), ("request_hash", "e" * 64)]:
        assert fill_post(case, "receipt", **binding,
                         **{**seal_receipt(grant, "succeeded"), key: wrong}).status_code == 409
    assert fill_post(case, "receipt", **binding, **seal_receipt(grant, "failed")).json() == {"state": "failed"}
    for key, wrong in [
        ("document", uuid4().hex), ("before", {**observation["before"], "slot_subject": "Changed"}),
        ("encounter", {**observation["encounter"], "encounter_id": "wrong"}), ("script_digest", "a" * 64)
    ]:
        assert fill_post(case, "retry", **binding, observation={**observation, key: wrong}).status_code == 409
    retry_result = fill_post(case, "retry", **binding, observation=observation)
    assert retry_result.status_code == 200, retry_result.text
    retry = retry_result.json()["grant"]
    assert (retry["operation_id"], retry["attempt"]) == (op.id, 2)
    assert retry["request_hash"] != grant["request_hash"]
    assert fill_post(case, "receipt", **binding, **seal_receipt(grant, "failed")).status_code == 409
    assert fill_post(case, "receipt", **binding, **seal_receipt(retry, "succeeded")).json() == {"state": "succeeded"}
    assert op.status == "succeeded"
    assert fill_post(case, "receipt", **binding, **seal_receipt(retry, "succeeded")).status_code == 409
    assert fill_post(case, "retry", **binding, observation=observation).status_code == 409
    assert fill_post(case, "edit", **binding, values=["Invented late edit", "review"]).status_code == 409


@pytest.mark.parametrize("extension_case", [True], indirect=True)
def test_unclear_or_expired_attempt_never_retries(extension_case):
    case = extension_case
    for outcome in ("expired", "partial"):
        observation = fill_observation()
        binding = fill_propose(case, observation)
        grant = fill_post(case, "approve", **binding, observation=observation).json()["grant"]
        op = case.session.get(Operation, grant["operation_id"])
        if outcome == "expired":
            op.started_at -= timedelta(seconds=11)
            case.session.commit()
            status = "failed"
        else:
            status = "unknown"
        assert fill_post(case, "receipt", **binding, **seal_receipt(grant, status)).json() == {"state": "unknown"}
        assert fill_post(case, "retry", **binding, observation=observation).status_code == 409
        assert op.attempt_count == 1
        assert fill_post(case, "edit", **binding, values=["Invented late edit", "review"]).status_code == 409


@pytest.mark.parametrize("extension_case", [True], indirect=True)
def test_only_fill_adapter_can_approve_and_undispatched_edit_retires_old_operation(extension_case):
    from cosmas_os.application import services
    from cosmas_os.application.fill_ticket import (
        FillLedgerError,
        InMemoryFillEffect,
        approve_fill_revision,
        execute_fill_operation,
    )
    from cosmas_os.domain.enums import DecisionKind
    from cosmas_os.domain.rules import DomainError

    case = extension_case
    observation = fill_observation()
    binding = fill_propose(case, observation)
    revision = case.session.get(ActionRevision, binding["revision_id"])
    with pytest.raises(DomainError, match="requires its approval adapter"):
        services.decide(services.Container(case.session), revision.ticket_id, case.actor, DecisionKind.APPROVE)
    case.session.rollback()
    with pytest.raises(FillLedgerError, match="stale fill approval"):
        approve_fill_revision(case.session, box_id=case.profile.box_id, actor_id=case.actor, revision_id=revision.id)
    case.session.rollback()
    operation = approve_fill_revision(
        case.session, box_id=case.profile.box_id, actor_id=case.actor, revision_id=revision.id,
        expected_revision_id=revision.id, expected_payload_hash=binding["payload_hash"],
    )
    effect = InMemoryFillEffect()
    with pytest.raises(FillLedgerError, match="requires its claim"):
        execute_fill_operation(case.session, operation_id=operation.id, effect=effect)
    assert effect.dispatch_calls == 0
    case.session.rollback()
    assert fill_post(case, "edit", **binding, values=["Invented replacement", "review"]).status_code == 200
    assert revision.invalidated
    assert operation.status == "failed"
    assert operation.attempt_count == 0
    assert fill_post(case, "approve", **binding, observation=observation).status_code == 409


@pytest.mark.parametrize("extension_case", [True], indirect=True)
def test_reconciliation_expires_lost_reply_without_new_attempt(extension_case):
    case = extension_case
    observation = fill_observation()
    binding = fill_propose(case, observation)
    grant = fill_post(case, "approve", **binding, observation=observation).json()["grant"]
    assert fill_post(case, "reconcile", **binding).json() == {"state": "running"}
    op = case.session.get(Operation, grant["operation_id"])
    op.started_at -= timedelta(seconds=11)
    case.session.commit()
    assert fill_post(case, "reconcile", **binding).json() == {"state": "unknown"}
    assert fill_post(case, "reconcile", **binding).json() == {"state": "unknown"}
    assert fill_post(case, "receipt", **binding, **seal_receipt(grant, "failed")).status_code == 409
    assert fill_post(case, "retry", **binding, observation=observation).status_code == 409
    assert op.attempt_count == 1


@pytest.mark.parametrize("first", ["claim", "edit"])
def test_edit_and_claim_serialize_on_the_same_ticket(engine, first):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    from time import monotonic, sleep

    from sqlalchemy import select
    from sqlalchemy.orm import Session

    from cosmas_os.api.auth import RequestIdentity
    from cosmas_os.api.extension_local_fill import Observation, _fixture_visit, _propose
    from cosmas_os.application import services
    from cosmas_os.application.fill_ticket import FillLedgerError, approve_fill_revision
    from cosmas_os.application.fill_ticket.ledger_adapter import (
        claim_browser_fill,
        edit_browser_revision,
    )
    from cosmas_os.models import Ticket

    observation = fill_observation()
    with Session(bind=engine) as setup:
        seeded = services.provision_box(services.Container(setup), "Invented race practice")
        actor = RequestIdentity(seeded["box_id"], seeded["owner_id"], "synthetic")
        draft = _propose(setup, actor, Observation.model_validate(observation))["draft"]
        revision_id = draft["revisionId"]
        binding = dict(box_id=actor.box_id, actor_id=actor.principal_id, revision_id=revision_id)
        ticket_id = setup.get(ActionRevision, revision_id).ticket_id
        op = approve_fill_revision(setup, **binding, expected_revision_id=revision_id,
                                   expected_payload_hash=draft["payloadHash"])
        operation_id = op.id
    holding = Event()
    contending = Event()
    contender_pid = []

    def attempt(action, lock_first):
        with Session(bind=engine) as concurrent:
            pid = concurrent.scalar(text("SELECT pg_backend_pid()"))
            if lock_first:
                concurrent.scalar(select(Ticket).where(Ticket.id == ticket_id).with_for_update())
                holding.set()
                assert contending.wait(10)
                deadline = monotonic() + 3
                while pid not in concurrent.scalar(
                    text("SELECT pg_blocking_pids(:pid)"), {"pid": contender_pid[0]}
                ):
                    assert monotonic() < deadline, "the competing transaction never waited on the ticket lock"
                    sleep(0.01)
            else:
                assert holding.wait(10)
                contender_pid.append(pid)
                contending.set()
            try:
                if action == "claim":
                    claim_browser_fill(concurrent, **binding, expected_hash=draft["payloadHash"], observation=observation)
                else:
                    edit_browser_revision(
                        concurrent, **binding, expected_hash=draft["payloadHash"], values=["Invented revision", "review"],
                        verified_visit=_fixture_visit(observation["document"]),
                    )
            except FillLedgerError:
                return "refused"
            return "accepted"

    second = "edit" if first == "claim" else "claim"
    with ThreadPoolExecutor(max_workers=2) as workers:
        earlier = workers.submit(attempt, first, True)
        later = workers.submit(attempt, second, False)
        assert earlier.result(timeout=15) == "accepted"
        assert later.result(timeout=15) == "refused"
    with Session(bind=engine) as verify:
        actual = verify.get(Operation, operation_id)
        assert (actual.status, actual.attempt_count) == (("running", 1) if first == "claim" else ("failed", 0))


def test_fill_launcher_initializes_a_fresh_database(engine):
    import os
    import subprocess
    import sys
    from pathlib import Path

    from sqlalchemy import create_engine, inspect

    if not os.environ.get("COSMAS_TEST_DATABASE_TOKEN"):
        pytest.skip("requires the owned backend test cluster")
    launcher = Path(__file__).resolve().parents[2] / "clients/extension/run-local.py"
    url = engine.url.set(database="cosmabot_extension_synth")
    env = {key: value for key, value in os.environ.items() if not key.startswith("COSMABOT_EXTENSION_")}
    env.update(
        COSMABOT_EXTENSION_DATABASE_URL=url.render_as_string(hide_password=False),
        COSMABOT_EXTENSION_CLERK_ISSUER="https://invented-extension.clerk.accounts.dev",
        COSMABOT_EXTENSION_CLERK_ORGANIZATION_ID="org_invented",
        COSMABOT_EXTENSION_BOX_ID=str(uuid4()),
        COSMABOT_EXTENSION_CLERK_SUBJECT="user_invented_local",
    )
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as admin:
        admin.execute(text("CREATE DATABASE cosmabot_extension_synth"))
        try:
            argv = [sys.executable, str(launcher), "--init", "--fill"]
            result = subprocess.run(argv, env=env, capture_output=True, text=True, timeout=120)
            assert result.returncode == 0, result.stderr
            local = create_engine(url, hide_parameters=True)
            try:
                assert {"tickets", "action_revisions", "decisions", "operations", "alembic_version"} <= set(
                    inspect(local).get_table_names()
                )
            finally:
                local.dispose()
            repeat = subprocess.run(argv, env=env, capture_output=True, text=True, timeout=120)
            assert repeat.returncode == 1
            assert "Local extension setup refused" in repeat.stderr
        finally:
            admin.execute(text("DROP DATABASE cosmabot_extension_synth"))

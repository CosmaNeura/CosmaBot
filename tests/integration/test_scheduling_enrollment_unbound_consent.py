"""Scheduling consent must stay with the browser that started it.

The Google return is a browser navigation. It carries the consent URL, not the
Cosmas bearer the session route uses. A different browser that only has that
URL must not leave the consenting member's scheduling actor or refresh material
on the starter's account, and later availability and patient lookup must not
present that material. The same browser can still connect its own membership.
"""

import base64
import json
from contextlib import ExitStack
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qsl, urlsplit
from uuid import uuid4

import httpx
import jwt
import pytest
from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient
from pydantic import SecretStr
from sqlalchemy import select

from cosmas_os.adapters.scheduling_enrollment import SchedulingEnrollmentLogin
from cosmas_os.adapters.scheduling_google_login import CALLBACK_PATH
from cosmas_os.adapters.scheduling_runtime import SchedulingRuntime, SchedulingServiceProfile
from cosmas_os.api.auth import RequestIdentity
from cosmas_os.api.scheduling_login_routes import SchedulingCallbackBoundary, router
from cosmas_os.config import Settings
from cosmas_os.db import make_session_factory
from cosmas_os.models import BoxContext, ExternalIdentity, Principal, SchedulingAccount
from cosmas_os.ports.bot_capabilities import ConnectorUnavailable
from cosmas_os.ports.scheduling import AvailabilityWindow, SchedulingSelection
from cosmas_os.ports.scheduling_enrollment import (
    ConnectionCatalog,
    ConnectionContent,
    catalog_digest,
)
from cosmas_os.ports.scheduling_patient_setup import PatientPreviewRequest
from cosmas_os.scheduling_enrollment_models import SchedulingEnrollment
from cosmas_os.scheduling_login_models import SchedulingLoginCredential

PRACTICE = uuid4()
PRACTITIONER = uuid4()
LOCATION = uuid4()
VISIT = uuid4()
ORIGIN = "https://scheduling.example.invalid"
RETURN_ORIGIN = "https://workspace.example.invalid"
CALLBACK = RETURN_ORIGIN + CALLBACK_PATH
CLIENT_ID = "invented.apps.googleusercontent.com"
CODE = "placeholder-authorization-code"


def bearer(name):
    return "Bearer placeholder-" + name + "-session"


def identity_for(row, session_name):
    return RequestIdentity(
        box_id=row.box_id,
        principal_id=row.principal_id,
        auth_mode="clerk_jwt",
        organization_id=row.organization_id,
        external_identity_id=row.id,
        clerk_session_id="sess_invented_" + session_name,
    )


def member(actor, google_subject, refresh):
    return {
        "actor": actor,
        "google_subject": google_subject,
        "refresh": refresh,
        "tokens": [],
    }


def catalog_document(actor):
    content = ConnectionContent(
        practice={"id": PRACTICE, "label": "Invented Practice"},
        actor_id=actor,
        role="staff",
        practitioner={"id": PRACTITIONER, "label": "Invented Clinician", "timezone": "America/New_York"},
        locations=({"id": LOCATION, "label": "Invented Room", "timezone": "America/New_York"},),
        appointment_types=({"id": VISIT, "label": "Invented Visit", "duration_minutes": 30},),
    )
    dumped = content.model_dump(mode="json")
    observed = datetime.now(UTC)
    return ConnectionCatalog(
        **content.model_dump(),
        observed_at=observed,
        catalog_sha256=catalog_digest(dumped),
    ).model_dump(mode="json")


def json_response(payload, status=200):
    return httpx.Response(
        status,
        stream=httpx.ByteStream(json.dumps(payload).encode()),
        headers={"Content-Type": "application/json", "Cache-Control": "no-store"},
    )


@pytest.fixture
def world(engine):
    factory = make_session_factory(engine)
    session = factory()
    box_row = BoxContext(display_name="Invented Consent Practice")
    session.add(box_row)
    session.flush()
    owner_row = Principal(
        box_id=box_row.id, principal_type="human", display_name="Invented Attacker",
        is_owner=True, state="active",
    )
    clinician = Principal(
        box_id=box_row.id, principal_type="human", display_name="Invented Clinician",
        is_owner=False, state="active",
    )
    session.add_all([owner_row, clinician])
    session.flush()
    box, owner = box_row.id, owner_row.id
    attacker_row = ExternalIdentity(
        box_id=box, principal_id=owner, provider="clerk", issuer="https://identity.example.invalid",
        subject="user_inventedattacker", organization_id="org_invented", reviewed_by=owner,
        evidence_ref="test:scheduling-consent-attacker",
    )
    clinician_row = ExternalIdentity(
        box_id=box, principal_id=clinician.id, provider="clerk", issuer="https://identity.example.invalid",
        subject="user_inventedclinician", organization_id="org_invented", reviewed_by=owner,
        evidence_ref="test:scheduling-consent-clinician",
    )
    session.add_all([attacker_row, clinician_row])
    session.commit()

    attacker = member(uuid4(), "invented-attacker-google-subject", "placeholder-attacker-refresh")
    clinician_member = member(uuid4(), "invented-clinician-google-subject", "placeholder-clinician-refresh")
    people = {
        bearer("attacker"): (identity_for(attacker_row, "attacker"), attacker),
        bearer("clinician"): (identity_for(clinician_row, "clinician"), clinician_member),
    }
    phase = {"person": attacker, "nonce": "", "actor": None}
    exchanges = []
    issued = {}

    def google(request):
        if request.url.host != "oauth2.googleapis.com" or request.url.path != "/token":
            return json_response({"detail": "unexpected"}, 404)
        fields = dict(parse_qsl(request.content.decode(), keep_blank_values=True))
        exchanges.append({
            "grant_type": fields.get("grant_type"),
            "code": fields.get("code"),
            "redirect_uri": fields.get("redirect_uri"),
            "has_verifier": bool(fields.get("code_verifier")),
        })
        person = phase["person"]
        token = jwt.encode(
            {
                "iss": "https://accounts.google.com",
                "aud": CLIENT_ID,
                "sub": person["google_subject"],
                "nonce": phase["nonce"],
                "exp": int((datetime.now(UTC) + timedelta(hours=1)).timestamp()),
            },
            "placeholder-jwt-key",
            algorithm="HS256",
        )
        person["tokens"].append(token)
        issued[token] = person
        return json_response({
            "id_token": token,
            "refresh_token": person["refresh"],
            "token_type": "Bearer",
        })

    def scheduling(request):
        token = request.headers.get("authorization", "").removeprefix("Bearer ")
        person = issued.get(token)
        if person is None:
            return json_response({"detail": "unknown"}, 401)
        actor = phase["actor"] or person["actor"]
        if request.url.path.endswith("/v1/me/staff"):
            return json_response({"practice_id": str(PRACTICE), "actor_id": str(actor), "role": "staff"})
        if request.url.path.endswith("/v1/me/companion-connection"):
            return json_response(catalog_document(actor))
        return json_response({"detail": "unexpected"}, 404)

    configuration = Settings(
        _env_file=None,
        workspace_enabled=True,
        workspace_authenticated_enabled=True,
        workspace_scheduling_enabled=True,
        workspace_scheduling_login_enabled=True,
        workspace_scheduling_enrollment_enabled=True,
        workspace_scheduling_patient_setup_enabled=True,
        workspace_appointments_enabled=True,
        scheduling_enrollment_practice_id=str(PRACTICE),
        scheduling_origin=ORIGIN,
        scheduling_login_return_origin=RETURN_ORIGIN,
        scheduling_google_callback_uri=CALLBACK,
        scheduling_google_client_id=CLIENT_ID,
        scheduling_google_client_secret=SecretStr("placeholder-client-secret"),
        scheduling_login_encryption_key=SecretStr(base64.urlsafe_b64encode(bytes(range(32))).decode()),
        database_url="postgresql+psycopg://local@127.0.0.1/w1a_runtime_unit",
        auth_mode="clerk_jwt",
        synth_seed=False,
        clerk_issuer="https://identity.example.invalid",
        clerk_jwks_url="https://identity.example.invalid/.well-known/jwks.json",
        clerk_audience="invented",
        clerk_organization_id="org_invented",
        beta_box_id=box,
        cors_allowed_origins="http://127.0.0.1:5173",
        clerk_authorized_parties="http://127.0.0.1:5173",
    )
    def sessions():
        return factory()

    login = SchedulingEnrollmentLogin(
        configuration,
        sessions,
        google_transport=httpx.MockTransport(google),
        scheduling_transport=httpx.MockTransport(scheduling),
    )
    app = FastAPI()

    def identity_dependency(request: Request):
        found = people.get(request.headers.get("authorization", ""))
        if found is None:
            raise HTTPException(status_code=401, detail="bearer token required")
        return found[0]

    def workspace_gate():
        if not configuration.workspace_available:
            raise HTTPException(404, "not found")

    def scheduling_gate():
        if not configuration.workspace_scheduling_available:
            raise HTTPException(404, "not found")

    app.include_router(router(
        runtime=lambda: login,
        identity_dependency=identity_dependency,
        workspace_gate=workspace_gate,
        scheduling_gate=scheduling_gate,
    ))
    app.add_middleware(SchedulingCallbackBoundary)
    stack = ExitStack()
    clients = {
        "attacker": stack.enter_context(TestClient(app, base_url=RETURN_ORIGIN)),
        "clinician": stack.enter_context(TestClient(app, base_url=RETURN_ORIGIN)),
        "other": stack.enter_context(TestClient(app, base_url=RETURN_ORIGIN)),
    }
    box_case = {
        "session": session,
        "login": login,
        "configuration": configuration,
        "people": people,
        "phase": phase,
        "exchanges": exchanges,
        "issued": issued,
        "clients": clients,
        "attacker_external": attacker_row.id,
        "clinician_external": clinician_row.id,
        "attacker": attacker,
        "clinician": clinician_member,
        "box": box,
        "owner": owner,
    }
    try:
        yield box_case
    finally:
        stack.close()
        login.close()
        session.close()


def session_headers(name):
    return {
        "Authorization": bearer(name),
        "Content-Type": "application/json",
        "X-Cosmas-Scheduling-Login": "1",
    }


def post(world, name, body):
    response = world["clients"][name].post(
        "/connections/scheduling/session", headers=session_headers(name), json=body,
    )
    assert response.status_code == 200, response.text
    return response.json()


def consent_url(world, name, action):
    started = post(world, name, {"action": action})
    parts = urlsplit(started["authorization_url"])
    fields = parse_qsl(parts.query, keep_blank_values=True)
    found = dict(fields)
    assert parts.scheme == "https" and parts.netloc == "accounts.google.com"
    assert found["redirect_uri"] == CALLBACK and found["client_id"] == CLIENT_ID
    assert len(dict(fields)) == len(fields)
    return found["state"], found["nonce"]


def callback(world, client_name, state, nonce, person, actor=None):
    world["phase"]["person"] = person
    world["phase"]["nonce"] = nonce
    world["phase"]["actor"] = actor
    before = len(world["exchanges"])
    response = world["clients"][client_name].get(
        CALLBACK_PATH,
        params={"state": state, "code": CODE, "scope": "openid email"},
        follow_redirects=False,
    )
    return response, world["exchanges"][before:]


def connected(response):
    return response.status_code == 303 and response.headers.get("location", "").endswith("#scheduling-connected")


def finish_enrollment(world, name):
    status = post(world, name, {"action": "enrollment_status"})
    assert status["state"] == "choose_schedule"
    catalog = status["catalog"]
    command_key = str(uuid4())
    reviewed = post(world, name, {
        "action": "enrollment_review",
        "attempt_ref": status["attempt_ref"],
        "catalog_sha256": catalog["catalog_sha256"],
        "location_id": catalog["locations"][0]["id"],
        "appointment_type_id": catalog["appointment_types"][0]["id"],
        "command_key": command_key,
    })
    return post(world, name, {
        "action": "enrollment_confirm",
        "attempt_ref": status["attempt_ref"],
        "catalog_sha256": catalog["catalog_sha256"],
        "location_id": catalog["locations"][0]["id"],
        "appointment_type_id": catalog["appointment_types"][0]["id"],
        "command_key": command_key,
        "plan_sha256": reviewed["plan_sha256"],
        "confirmed": True,
    })


def accounts_for(world, external_id):
    world["session"].expire_all()
    return list(world["session"].scalars(select(SchedulingAccount).where(
        SchedulingAccount.external_identity_id == external_id,
        SchedulingAccount.revoked_at.is_(None),
    )))


def enrollment_private(world, external_id):
    world["session"].expire_all()
    row = world["session"].scalar(select(SchedulingEnrollment).where(
        SchedulingEnrollment.external_identity_id == external_id,
    ).order_by(SchedulingEnrollment.created_at.desc()))
    if row is None or not row.sealed:
        return row.status if row is not None else None, None
    return row.status, world["login"].enrollment.unpack(row, row.binding_digest)


def holds_member(world, external_id, person):
    linked = [row.actor_id for row in accounts_for(world, external_id)]
    status, private = enrollment_private(world, external_id)
    material = set()
    if isinstance(private, dict):
        material = {private.get("subject"), private.get("refresh"), private.get("actor_id")}
    return {
        "actors": linked,
        "status": status,
        "captured_subject": person["google_subject"] in material,
        "captured_refresh": person["refresh"] in material,
        "captured_actor": str(person["actor"]) in set(linked) or str(person["actor"]) in material,
    }


def selection_for(world, external_id, actor):
    return SchedulingSelection(
        box_id=world["box"],
        owner_id=world["people"][bearer("attacker")][0].principal_id
        if external_id == world["attacker_external"] else world["people"][bearer("clinician")][0].principal_id,
        practice_id=PRACTICE,
        expected_actor_id=actor,
        practitioner_id=PRACTITIONER,
        location_id=LOCATION,
        appointment_type_id=VISIT,
    )


def presented_bearers(world, external_id, actor):
    seen = []

    def handler(request):
        seen.append(request.headers.get("authorization"))
        return json_response({"detail": "unread"}, 401)

    runtime = SchedulingRuntime(
        world["configuration"],
        SchedulingServiceProfile(ORIGIN, world["login"].credential),
        transport_factory=lambda: httpx.MockTransport(handler),
    )
    selection = selection_for(world, external_id, actor)
    window_start = datetime.now(UTC)
    try:
        try:
            runtime.availability.verified_availability(
                selection, AvailabilityWindow(starts_at=window_start, ends_at=window_start + timedelta(hours=2)),
            )
        except ConnectorUnavailable:
            pass
        try:
            runtime.patient_setup.preview(selection, PatientPreviewRequest(
                request_nonce=uuid4(),
                expected_actor_id=actor,
                selector={"kind": "search", "query": "Invented Jordan", "birth_date": None},
                limit=5,
            ))
        except ConnectorUnavailable:
            pass
    finally:
        runtime.close()
    return seen


def test_same_browser_enrollment_keeps_the_consenting_members_actor(world):
    state, nonce = consent_url(world, "clinician", "enrollment_start")
    response, exchanged = callback(world, "clinician", state, nonce, world["clinician"])
    assert connected(response)
    assert exchanged == [{
        "grant_type": "authorization_code",
        "code": CODE,
        "redirect_uri": CALLBACK,
        "has_verifier": True,
    }]
    receipt = finish_enrollment(world, "clinician")
    assert receipt["state"] == "connected" and receipt["applied"] is True
    rows = accounts_for(world, world["clinician_external"])
    assert [row.actor_id for row in rows] == [str(world["clinician"]["actor"])]
    assert accounts_for(world, world["attacker_external"]) == []
    credential = world["session"].get(SchedulingLoginCredential, rows[0].id)
    assert credential is not None and credential.status == "ready"
    bearers = presented_bearers(world, world["clinician_external"], world["clinician"]["actor"])
    own = {"Bearer " + token for token in world["clinician"]["tokens"]}
    assert len(bearers) == 2 and set(bearers) <= own and len(own) == 1


def test_consent_url_from_another_browser_does_not_link_or_present_the_member(world):
    state, nonce = consent_url(world, "attacker", "enrollment_start")
    response, exchanged = callback(world, "other", state, nonce, world["clinician"])
    confirmed = False
    try:
        receipt = finish_enrollment(world, "attacker")
        confirmed = receipt.get("applied") is True and receipt.get("state") == "connected"
    except AssertionError:
        confirmed = False
    held = holds_member(world, world["attacker_external"], world["clinician"])
    bearers = presented_bearers(world, world["attacker_external"], world["clinician"]["actor"])
    assert {
        "accepted_other_browser": connected(response),
        "exchanged": exchanged,
        "confirmed": confirmed,
        "captured": held["captured_subject"] or held["captured_refresh"] or held["captured_actor"] or bool(held["actors"]),
        "review_or_confirmed": held["status"] in {"review", "confirmed"},
        "presented": len(bearers),
    } == {
        "accepted_other_browser": False,
        "exchanged": [],
        "confirmed": False,
        "captured": False,
        "review_or_confirmed": False,
        "presented": 0,
    }


def test_already_linked_actor_cannot_be_captured_from_another_browser(world):
    state, nonce = consent_url(world, "clinician", "enrollment_start")
    response, _exchanged = callback(world, "clinician", state, nonce, world["clinician"])
    assert connected(response)
    assert finish_enrollment(world, "clinician")["state"] == "connected"
    world["exchanges"].clear()
    world["clinician"]["tokens"].clear()
    attack_state, attack_nonce = consent_url(world, "attacker", "enrollment_start")
    response, exchanged = callback(world, "other", attack_state, attack_nonce, world["clinician"])
    try:
        finish_enrollment(world, "attacker")
        confirmed = True
    except AssertionError:
        confirmed = False
    held = holds_member(world, world["attacker_external"], world["clinician"])
    assert accounts_for(world, world["clinician_external"])[0].actor_id == str(world["clinician"]["actor"])
    assert {
        "accepted_other_browser": connected(response),
        "exchanged": exchanged,
        "confirmed": confirmed,
        "captured_subject": held["captured_subject"],
        "captured_refresh": held["captured_refresh"],
        "attacker_actors": held["actors"],
    } == {
        "accepted_other_browser": False,
        "exchanged": [],
        "confirmed": False,
        "captured_subject": False,
        "captured_refresh": False,
        "attacker_actors": [],
    }


def test_second_member_cannot_confirm_an_actor_already_linked_by_its_owner(world):
    state, nonce = consent_url(world, "clinician", "enrollment_start")
    assert connected(callback(world, "clinician", state, nonce, world["clinician"])[0])
    assert finish_enrollment(world, "clinician")["applied"] is True
    attack_state, attack_nonce = consent_url(world, "attacker", "enrollment_start")
    response, exchanged = callback(
        world, "attacker", attack_state, attack_nonce, world["attacker"], actor=world["clinician"]["actor"],
    )
    assert connected(response) and exchanged
    with pytest.raises(AssertionError):
        finish_enrollment(world, "attacker")
    assert accounts_for(world, world["attacker_external"]) == []
    assert [row.actor_id for row in accounts_for(world, world["clinician_external"])] == [
        str(world["clinician"]["actor"])
    ]


def install_login_account(world, external_id, actor):
    world["session"].add(SchedulingAccount(
        external_identity_id=external_id,
        practice_id=str(PRACTICE),
        actor_id=str(actor),
        practitioner_id=str(PRACTITIONER),
        location_id=str(LOCATION),
        appointment_type_id=str(VISIT),
        label="Invented Scheduling",
        reviewed_by="Invented reviewer",
        evidence_ref="test:scheduling-relogin",
        reviewed_at=datetime.now(UTC),
    ))
    world["session"].commit()


def credential_refresh_captured(world, external_id, person):
    world["session"].expire_all()
    account = world["session"].scalar(select(SchedulingAccount).where(
        SchedulingAccount.external_identity_id == external_id,
        SchedulingAccount.revoked_at.is_(None),
    ))
    if account is None:
        return False
    credential = world["session"].get(SchedulingLoginCredential, account.id)
    if credential is None or credential.status != "ready" or not credential.sealed:
        return False
    try:
        _account, _selected, binding = world["login"]._account(world["session"], account_id=account.id)
        private = world["login"]._open(credential.sealed, "credential", account.id, binding)
        return private.get("refresh") == person["refresh"] or private.get("subject") == person["google_subject"]
    finally:
        world["session"].rollback()


def test_same_browser_relogin_stores_that_members_refresh_token(world):
    install_login_account(world, world["clinician_external"], world["clinician"]["actor"])
    state, nonce = consent_url(world, "clinician", "start")
    response, exchanged = callback(world, "clinician", state, nonce, world["clinician"])
    assert connected(response)
    assert exchanged[0]["code"] == CODE and exchanged[0]["has_verifier"] is True
    assert credential_refresh_captured(world, world["clinician_external"], world["clinician"])
    bearers = presented_bearers(world, world["clinician_external"], world["clinician"]["actor"])
    own = {"Bearer " + token for token in world["clinician"]["tokens"]}
    assert len(bearers) == 2 and set(bearers) <= own and len(own) == 1


def test_relogin_callback_from_another_browser_does_not_store_the_refresh_token(world):
    install_login_account(world, world["clinician_external"], world["clinician"]["actor"])
    state, nonce = consent_url(world, "clinician", "start")
    response, exchanged = callback(world, "other", state, nonce, world["clinician"])
    bearers = presented_bearers(world, world["clinician_external"], world["clinician"]["actor"])
    assert {
        "accepted_other_browser": connected(response),
        "exchanged": exchanged,
        "stored": credential_refresh_captured(world, world["clinician_external"], world["clinician"]),
        "presented": len(bearers),
    } == {
        "accepted_other_browser": False,
        "exchanged": [],
        "stored": False,
        "presented": 0,
    }

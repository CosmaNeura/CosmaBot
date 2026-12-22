"""Opt-in synthetic F-8 bridge for the extension-owned fixture."""

from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from typing import Annotated, Literal, TypedDict
from uuid import UUID

from fastapi import Depends, FastAPI, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

from cosmas_os.api.auth import RequestIdentity
from cosmas_os.application import services
from cosmas_os.application.fill_ticket import (
    EncounterIdentity,
    ScreenReadIdentity,
    approve_fill_revision,
    produce_fill_ticket,
    propose_approved_fill,
)
from cosmas_os.application.fill_ticket.ledger_adapter import (
    BROWSER_FIXTURE_ENCOUNTER,
    BROWSER_FIXTURE_FIELDS,
    FillLedgerError,
    _locked_browser_revision,
    claim_browser_fill,
    edit_browser_revision,
    receive_browser_fill,
    reconcile_browser_fill,
)
from cosmas_os.domain.enums import DecisionKind
from cosmas_os.domain.hashing import payload_hash
from cosmas_os.domain.rules import DomainError
from cosmas_os.ports.ehr_reads import PrivateAppointment, PrivateItem, PrivatePatient

Text = Annotated[str, Field(max_length=256)]
Digest = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]


class WireModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Observation(WireModel):
    document: Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")]
    encounter: dict[str, str]
    before: dict[str, Text]
    script_digest: Digest | None = None


class RevisionBinding(TypedDict):
    box_id: str
    actor_id: str
    revision_id: str
    expected_hash: str


class Command(WireModel):
    action: Literal["propose", "edit", "reject", "approve", "retry", "receipt", "reconcile"]
    revision_id: Annotated[str, Field(pattern=r"^[a-f0-9-]{36}$")] | None = None
    payload_hash: Digest | None = None
    observation: Observation | None = None
    values: list[Text] | None = Field(default=None, min_length=1, max_length=2)
    operation_id: Annotated[str, Field(pattern=r"^[a-f0-9-]{36}$")] | None = None
    attempt: int | None = Field(default=None, ge=1)
    request_hash: Digest | None = None
    status: Literal["succeeded", "failed", "unknown"] | None = None


def _fixture_visit(document: str) -> PrivateItem:
    start = datetime(2026, 12, 17, 12, tzinfo=UTC)
    return PrivateItem(
        handle=UUID(hex=document),
        appointment=PrivateAppointment(
            appointment_id=BROWSER_FIXTURE_ENCOUNTER["visit_id"],
            patient_id=BROWSER_FIXTURE_ENCOUNTER["patient_id"],
            physician_id="93001", starts_at=start, ends_at=start + timedelta(minutes=15),
            status="Confirmed", scheduled_date_raw=start.isoformat(), deleted_at=None,
        ),
        patient=PrivatePatient(
            patient_id=BROWSER_FIXTURE_ENCOUNTER["patient_id"], first_name="Invented", last_name="Example",
            birth_date=date(1984, 1, 1), primary_physician_id="93001", deleted_at=None,
        ),
    )


def _propose(session: Session, actor: RequestIdentity, observation: Observation) -> dict:
    if observation.encounter != BROWSER_FIXTURE_ENCOUNTER or observation.before.keys() != BROWSER_FIXTURE_FIELDS.keys():
        raise FillLedgerError("synthetic fixture mismatch")
    after = {"slot_subject": "Invented follow-up", "slot_category": "review"}
    visit = _fixture_visit(observation.document)
    encounter = EncounterIdentity(**BROWSER_FIXTURE_ENCOUNTER)
    fill = produce_fill_ticket(
        transcript_version=1, encounter=encounter,
        screen_read=ScreenReadIdentity(
            patient_id=encounter.patient_id, visit_id=encounter.visit_id,
            screen_kind="synthetic_fill_fixture", tree_shape_hash=payload_hash(list(BROWSER_FIXTURE_FIELDS)),
        ),
        verified_visit=visit, item_handle=str(visit.handle), fields=after,
    )
    fields = [
        {"slot": slot, "target": target, "verb": verb, "before": observation.before[slot],
         "after": after[slot], "source": "Invented proposal"}
        for slot, (target, verb) in BROWSER_FIXTURE_FIELDS.items()
    ]
    proposed = propose_approved_fill(
        session, box_id=actor.box_id, actor_id=actor.principal_id,
        fill_ticket=fill, verified_visit=visit, item_handle=str(visit.handle),
        browser_intent={"document": observation.document, "encounter": observation.encounter, "fields": fields,
                        "button": None, "script_digest": observation.script_digest},
    )
    return {"state": "ready", "draft": {"revisionId": proposed["revision_id"],
                                         "payloadHash": proposed["payload_hash"], "fields": fields}}


def install_synthetic_fill(
    app: FastAPI, get_session: Callable, identity: Callable[[Request, Session], RequestIdentity]
) -> None:
    path = "/workspace/synthetic-fill"

    @app.get(path)
    def available(request: Request, session: Session = Depends(get_session)):
        identity(request, session)
        return {"state": "available"}

    @app.post(path)
    def command(request: Request, body: Command, session: Session = Depends(get_session)):
        actor = identity(request, session)
        try:
            if body.action == "propose" and body.observation is not None:
                return _propose(session, actor, body.observation)
            if body.revision_id is None or body.payload_hash is None:
                raise FillLedgerError("missing revision")
            binding = RevisionBinding(box_id=actor.box_id, actor_id=actor.principal_id,
                           revision_id=body.revision_id, expected_hash=body.payload_hash)
            ticket, _, intent = _locked_browser_revision(session, **binding)
            if body.action == "edit" and body.values is not None:
                replacement = edit_browser_revision(
                    session, **binding, values=body.values,
                    verified_visit=_fixture_visit(intent["document"]),
                )
                return {"state": "ready", "draft": {"revisionId": replacement.id,
                        "payloadHash": replacement.payload_hash, "fields": replacement.payload["browser_intent"]["fields"]}}
            if body.action == "reject":
                services.decide(services.Container(session), ticket.id, actor.principal_id, DecisionKind.REJECT,
                                expected_revision_id=body.revision_id)
                return {"state": "rejected"}
            if body.action in {"approve", "retry"} and body.observation is not None:
                if body.action == "approve":
                    approve_fill_revision(session, box_id=actor.box_id, actor_id=actor.principal_id,
                                          revision_id=body.revision_id, expected_revision_id=body.revision_id,
                                          expected_payload_hash=body.payload_hash)
                return {"grant": claim_browser_fill(session, **binding, observation=body.observation.model_dump(),
                                                     retry=body.action == "retry")}
            if body.action == "reconcile":
                return {"state": reconcile_browser_fill(session, **binding)}
            if (body.action == "receipt" and body.operation_id is not None and body.attempt is not None
                    and body.request_hash is not None and body.status is not None):
                state = receive_browser_fill(session, **binding, operation_id=body.operation_id, attempt=body.attempt,
                                             request_hash=body.request_hash, status=body.status)
                return {"state": state}
        except (DomainError, ValueError):
            session.rollback()
            raise HTTPException(409, "fill_refused") from None
        raise HTTPException(422, "invalid_request")

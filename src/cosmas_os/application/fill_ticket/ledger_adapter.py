"""Server-side browser-fill operation adapter on the existing F-8 ledger.

v7 review fix 2: fill is not a parallel path. One Operation per approved
ActionRevision, every operation carries an idempotency key, the attempt is
recorded before any side effect, and unclear results are reconciled rather
than blindly retried.

Approvals are not created here. approve_fill_revision reuses the same
human/policy/stale-revision guards as services.decide; ensure_operation
requires an existing approve Decision and never writes one.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from cosmas_os.application import services as svc
from cosmas_os.domain.enums import AutomationClass, DecisionKind, OperationStatus, TicketState
from cosmas_os.domain.hashing import payload_hash
from cosmas_os.domain.rules import (
    DomainError,
    PolicyDenied,
    enforce_automation_send,
    resolve_policy,
    transition_ticket,
)
from cosmas_os.models import ActionRevision, AuditEvent, Decision, Operation, Principal, Ticket
from cosmas_os.ports.ehr_reads import PrivateItem

from .binding import FillTicketBindingError, reverify_fill_ticket_binding
from .constants import (
    ACTION,
    ADAPTER,
    CHANNEL,
    CHARTER_VERSION,
    CONFIG_VERSION,
    LANE,
    POLICY_VERSION,
    RUNNING_LEASE_SECONDS,
)
from .effect import FillEffectPort, FillEffectReceipt
from .producer import FillTicket, recompute_fill_ticket_hash


class FillLedgerError(DomainError):
    """Adapter refusal that must not mutate other ledger producers."""


def operation_idempotency_key(revision_id: str) -> str:
    return f"op:{revision_id}"


def _request_hash(revision: ActionRevision) -> str:
    return payload_hash(
        {
            "box_id": revision.box_id,
            "action_revision_id": revision.id,
            "payload_hash": revision.payload_hash,
        }
    )


def _require_fill_revision(session: Session, revision_id: str) -> tuple[Ticket, ActionRevision]:
    revision = session.get(ActionRevision, revision_id)
    if revision is None:
        raise FillLedgerError("fill revision missing")
    ticket = session.get(Ticket, revision.ticket_id)
    if (
        ticket is None
        or ticket.box_id != revision.box_id
        or ticket.lane != LANE
        or ticket.current_revision_id != revision.id
        or revision.invalidated
        or revision.action_type != ACTION
        or revision.payload.get("action") != ACTION
        or revision.payload.get("channel") != CHANNEL
        or revision.payload.get("adapter") != ADAPTER
        or payload_hash(revision.payload) != revision.payload_hash
    ):
        raise FillLedgerError("fill approval binding is invalid")
    return ticket, revision


def _lock_fill_ticket(session: Session, ticket_id: str) -> Ticket | None:
    return session.scalar(
        select(Ticket).where(Ticket.id == ticket_id).with_for_update().execution_options(populate_existing=True)
    )


def _existing_operation(session: Session, revision_id: str) -> Operation | None:
    return session.scalar(
        select(Operation)
        .where(Operation.action_revision_id == revision_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )


def _require_operation_binding(operation: Operation, ticket: Ticket, revision: ActionRevision, box_id: str) -> None:
    if (
        operation.ticket_id != ticket.id
        or operation.box_id != box_id
        or operation.adapter != ADAPTER
        or operation.idempotency_key != operation_idempotency_key(revision.id)
    ):
        raise FillLedgerError("fill operation binding conflict")


def _approve_decision(session: Session, revision_id: str) -> Decision | None:
    return session.scalar(
        select(Decision)
        .where(
            Decision.action_revision_id == revision_id,
            Decision.kind == DecisionKind.APPROVE.value,
        )
        .order_by(Decision.created_at.desc())
    )


def _is_stale_running(operation: Operation, now: datetime) -> bool:
    if operation.status != OperationStatus.RUNNING.value:
        return False
    if operation.started_at is None:
        return True
    started = operation.started_at
    if started.tzinfo is None and now.tzinfo is not None:
        started = started.replace(tzinfo=now.tzinfo)
    return now - started >= timedelta(seconds=RUNNING_LEASE_SECONDS)


def propose_approved_fill(
    session: Session,
    *,
    box_id: str,
    actor_id: str,
    fill_ticket: FillTicket,
    verified_visit: PrivateItem,
    item_handle: str,
    patient_link_id: str | None = None,
    appointment_id: str | None = None,
    browser_intent: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Create a pending-approval ticket whose payload binds the fill ticket hash.

    Re-verifies the fill ticket hash and verified-visit binding so a hand-built
    FillTicket cannot bypass the producer.
    """
    claimed_hash = fill_ticket.fill_ticket_hash
    recomputed = recompute_fill_ticket_hash(fill_ticket)
    if claimed_hash != recomputed:
        raise FillTicketBindingError(
            "fill_ticket_hash_mismatch",
            "fill ticket hash does not match its fields",
        )
    reverify_fill_ticket_binding(
        fill_ticket_dict=fill_ticket.as_dict(),
        verified_visit=verified_visit,
        item_handle=item_handle,
        patient_link_id=patient_link_id,
    )
    # Rebuild through the producer so a hand-built ticket cannot bypass visit guards.
    from .binding import EncounterIdentity, ScreenReadIdentity
    from .producer import produce_fill_ticket

    rebuilt = produce_fill_ticket(
        transcript_version=fill_ticket.transcript_version,
        encounter=EncounterIdentity(
            encounter_id=str(fill_ticket.encounter["encounter_id"]),
            patient_id=str(fill_ticket.encounter["patient_id"]),
            visit_id=str(fill_ticket.encounter["visit_id"]),
        ),
        screen_read=ScreenReadIdentity(
            patient_id=str(fill_ticket.screen_read["patient_id"]),
            visit_id=str(fill_ticket.screen_read["visit_id"]),
            screen_kind=str(fill_ticket.screen_read["screen_kind"]),
            tree_shape_hash=str(fill_ticket.screen_read["tree_shape_hash"]),
        ),
        verified_visit=verified_visit,
        item_handle=item_handle,
        fields=fill_ticket.fields,
        schema_version=fill_ticket.schema_version,
        patient_link_id=patient_link_id,
    )
    if rebuilt.fill_ticket_hash != claimed_hash:
        raise FillTicketBindingError(
            "fill_ticket_hash_mismatch",
            "fill ticket does not match producer output for verified visit",
        )

    payload = {
        "action": ACTION,
        "channel": CHANNEL,
        "adapter": ADAPTER,
        "body": f"Approved synthetic fill for transcript v{fill_ticket.transcript_version}",
        "target_ref": f"fill_ticket:{claimed_hash}",
        "fill_ticket": rebuilt.as_dict(),
        "owner_id": actor_id,
        "item_handle": item_handle,
    }
    if browser_intent is not None:
        _validate_browser_intent(browser_intent, rebuilt.as_dict())
        payload["browser_intent"] = browser_intent

    ticket = Ticket(
        box_id=box_id,
        lane=LANE,
        state=TicketState.PENDING_APPROVAL.value,
        created_by_principal_id=actor_id,
        appointment_id=appointment_id,
        patient_link_id=patient_link_id,
    )
    session.add(ticket)
    session.flush()
    revision = ActionRevision(
        ticket_id=ticket.id,
        box_id=box_id,
        revision_number=1,
        action_type=ACTION,
        target_ref=payload["target_ref"],
        content=payload["body"],
        payload=payload,
        payload_hash=payload_hash(payload),
        automation_class="hitl_required",
        policy_version=POLICY_VERSION,
        charter_version=CHARTER_VERSION,
        config_version=CONFIG_VERSION,
        created_by_principal_id=actor_id,
    )
    session.add(revision)
    session.flush()
    ticket.current_revision_id = revision.id
    session.commit()
    return {
        "ticket_id": ticket.id,
        "revision_id": revision.id,
        "payload_hash": revision.payload_hash,
        "fill_ticket_hash": claimed_hash,
    }


def approve_fill_revision(
    session: Session,
    *,
    box_id: str,
    actor_id: str,
    revision_id: str,
    expected_revision_id: str | None = None,
    expected_payload_hash: str | None = None,
) -> Operation:
    """Record approval through the same guards as services.decide.

    Does not call services.decide (that service binds notify/compact_fake).
    Reuses its active-human, policy, automation-class and stale-revision checks.
    """
    ticket, revision = _require_fill_revision(session, revision_id)
    if ticket.box_id != box_id:
        raise FillLedgerError("fill ticket box mismatch")
    locked = _lock_fill_ticket(session, ticket.id)
    if locked is None:
        raise FillLedgerError("fill ticket missing")
    ticket = locked
    _, revision = _require_fill_revision(session, revision_id)

    human = session.get(Principal, actor_id)
    # Same authority fence as services.decide — agents / inactive humans refused.
    svc._require_active_human(human, box_id=ticket.box_id)
    svc._require_legacy_work_path(svc.Container(session), ticket)

    if not resolve_policy(
        platform_allows=True,
        charter_allows=True,
        specialty_allows=True,
        org_allows=True,
    ):
        raise PolicyDenied("policy denied")

    if revision.invalidated or ticket.current_revision_id != revision.id:
        raise FillLedgerError("no current revision")
    if expected_revision_id is not None and expected_revision_id != revision.id:
        raise FillLedgerError("stale revision")

    if ("browser_intent" in revision.payload or expected_payload_hash is not None) and (
        expected_revision_id != revision.id or expected_payload_hash != revision.payload_hash
    ):
        raise FillLedgerError("stale fill approval")
    existing = _existing_operation(session, revision.id)
    if existing is not None:
        _require_operation_binding(existing, ticket, revision, box_id)
        return existing

    if ticket.state in {
        TicketState.APPROVED.value,
        TicketState.SENT.value,
        TicketState.CONFIRMED.value,
        TicketState.CLOSED.value,
    }:
        raise FillLedgerError("fill ticket already decided without operation")

    if ticket.state != TicketState.PENDING_APPROVAL.value:
        raise FillLedgerError("fill ticket is not pending approval")

    enforce_automation_send(AutomationClass(revision.automation_class))

    session.add(
        Decision(
            box_id=box_id,
            ticket_id=ticket.id,
            action_revision_id=revision.id,
            actor_principal_id=actor_id,
            kind=DecisionKind.APPROVE.value,
        )
    )
    operation = Operation(
        box_id=box_id,
        ticket_id=ticket.id,
        action_revision_id=revision.id,
        idempotency_key=operation_idempotency_key(revision.id),
        adapter=ADAPTER,
        status=OperationStatus.PENDING.value,
    )
    session.add(operation)
    ticket.state = transition_ticket(TicketState.PENDING_APPROVAL, TicketState.APPROVED).value
    ticket.version += 1
    session.add(
        AuditEvent(
            box_id=box_id,
            aggregate_type="ticket",
            aggregate_id=ticket.id,
            event_type="decision.approved",
            actor_principal_id=actor_id,
            approved_by_principal_id=actor_id,
            action_revision_id=revision.id,
            payload_hash=revision.payload_hash,
            policy_version=revision.policy_version,
            charter_version=revision.charter_version,
            config_version=revision.config_version,
            outcome="approved",
            detail={"adapter": ADAPTER, "operation_bound": True},
        )
    )
    try:
        session.commit()
    except IntegrityError:
        session.rollback()
        recovered = session.scalar(
            select(Operation).where(Operation.action_revision_id == revision.id)
        )
        if recovered is not None:
            ticket, revision = _require_fill_revision(session, revision_id)
            _require_operation_binding(recovered, ticket, revision, box_id)
            return recovered
        raise
    return operation


def ensure_operation_for_approved_revision(
    session: Session,
    *,
    box_id: str,
    actor_id: str,
    revision_id: str,
) -> Operation:
    """Create exactly one Operation for an already-approved revision (idempotent).

    Refuses if no approve Decision exists. Never writes a Decision itself.
    """
    del actor_id  # approvals are recorded only through approve_fill_revision
    ticket, revision = _require_fill_revision(session, revision_id)
    if ticket.box_id != box_id:
        raise FillLedgerError("fill ticket box mismatch")

    existing = _existing_operation(session, revision.id)
    if existing is not None:
        _require_operation_binding(existing, ticket, revision, box_id)
        return existing

    decision = _approve_decision(session, revision.id)
    if decision is None:
        raise FillLedgerError("fill revision is not approved")
    if ticket.state not in {
        TicketState.APPROVED.value,
        TicketState.FAILED.value,
        TicketState.SENT.value,
    }:
        raise FillLedgerError("fill ticket is not approved")

    operation = Operation(
        box_id=box_id,
        ticket_id=ticket.id,
        action_revision_id=revision.id,
        idempotency_key=operation_idempotency_key(revision.id),
        adapter=ADAPTER,
        status=OperationStatus.PENDING.value,
    )
    session.add(operation)
    try:
        session.commit()
    except IntegrityError:
        session.rollback()
        recovered = session.scalar(
            select(Operation).where(Operation.action_revision_id == revision.id)
        )
        if recovered is not None:
            ticket, revision = _require_fill_revision(session, revision_id)
            _require_operation_binding(recovered, ticket, revision, box_id)
            return recovered
        raise
    return operation


def _apply_receipt(operation: Operation, ticket: Ticket, receipt: FillEffectReceipt, now: datetime) -> None:
    if receipt.status == "succeeded":
        operation.status = OperationStatus.SUCCEEDED.value
        operation.external_reference = receipt.external_reference
        operation.result_receipt_hash = payload_hash(
            {"ref": receipt.external_reference, "status": receipt.status}
        )
        operation.completed_at = now
        operation.error_message = None
        # Recovery from a prior FAILED attempt must clear the ticket failure mark.
        if ticket.state in {TicketState.APPROVED.value, TicketState.FAILED.value}:
            ticket.state = TicketState.SENT.value
            ticket.version += 1
        return
    if receipt.status == "failed":
        operation.status = OperationStatus.FAILED.value
        operation.error_message = "synthetic fill effect failed"
        operation.completed_at = now
        if ticket.state == TicketState.APPROVED.value:
            ticket.state = TicketState.FAILED.value
            ticket.version += 1
        return
    operation.status = OperationStatus.UNKNOWN.value
    operation.error_message = "unconfirmed fill outcome; reconciliation required"
    operation.external_reference = receipt.external_reference


def reconcile_unknown_operation(
    session: Session,
    *,
    operation_id: str,
    effect: FillEffectPort,
    now: datetime | None = None,
) -> Operation:
    """Look up an unclear outcome. Never blindly retries the side effect.

    Accepts UNKNOWN and stale RUNNING (past RUNNING_LEASE_SECONDS). Fresh
    RUNNING is refused so a live attempt is not raced.
    """
    operation = session.scalar(
        select(Operation).where(Operation.id == operation_id).with_for_update()
    )
    if operation is None or operation.adapter != ADAPTER:
        raise FillLedgerError("fill operation missing")
    ticket, revision = _require_fill_revision(session, operation.action_revision_id)
    if "browser_intent" in revision.payload:
        raise FillLedgerError("browser fill requires its claim and receipt path")
    if operation.status == OperationStatus.SUCCEEDED.value:
        return operation

    stamp = now or datetime.now(tz=operation.created_at.tzinfo)
    if operation.status == OperationStatus.RUNNING.value:
        if not _is_stale_running(operation, stamp):
            raise FillLedgerError("fill operation is still running")
        operation.status = OperationStatus.UNKNOWN.value
        operation.error_message = "stale running; reconciling without re-dispatch"
        session.flush()
    elif operation.status != OperationStatus.UNKNOWN.value:
        raise FillLedgerError("fill operation is not awaiting reconciliation")

    receipt = effect.lookup(operation.id)
    if receipt is None:
        # Still unclear: leave unknown. Do not re-dispatch.
        session.commit()
        return operation
    if receipt.request_hash != _request_hash(revision):
        raise FillLedgerError("fill receipt binding mismatch")
    if receipt.status == "unknown":
        session.commit()
        return operation
    _apply_receipt(operation, ticket, receipt, stamp)
    session.add(
        AuditEvent(
            box_id=operation.box_id,
            aggregate_type="operation",
            aggregate_id=operation.id,
            event_type="operation.reconciled",
            action_revision_id=revision.id,
            payload_hash=revision.payload_hash,
            outcome=operation.status,
            detail={"adapter": ADAPTER},
        )
    )
    session.commit()
    return operation


def execute_fill_operation(
    session: Session,
    *,
    operation_id: str,
    effect: FillEffectPort,
    now: datetime | None = None,
) -> Operation:
    """Record the attempt in the ledger, then run the side effect.

    Re-delivery of a succeeded operation is a no-op. Unknown and stale RUNNING
    operations go through reconciliation and are never blindly retried.
    """
    operation = session.scalar(
        select(Operation).where(Operation.id == operation_id).with_for_update()
    )
    if operation is None or operation.adapter != ADAPTER:
        raise FillLedgerError("fill operation missing")
    ticket, revision = _require_fill_revision(session, operation.action_revision_id)
    if "browser_intent" in revision.payload:
        raise FillLedgerError("browser fill requires its claim and receipt path")

    stamp = now or datetime.now(tz=operation.created_at.tzinfo)

    if operation.status == OperationStatus.SUCCEEDED.value:
        return operation
    if operation.status == OperationStatus.UNKNOWN.value:
        return reconcile_unknown_operation(
            session, operation_id=operation_id, effect=effect, now=stamp
        )
    if operation.status == OperationStatus.RUNNING.value:
        if not _is_stale_running(operation, stamp):
            raise FillLedgerError("fill operation is still running")
        operation.status = OperationStatus.UNKNOWN.value
        operation.error_message = "stale running; reconciling without re-dispatch"
        session.commit()
        return reconcile_unknown_operation(
            session, operation_id=operation_id, effect=effect, now=stamp
        )
    if operation.status not in {
        OperationStatus.PENDING.value,
        OperationStatus.FAILED.value,
    }:
        raise FillLedgerError(f"fill operation cannot execute from status {operation.status}")

    # Durable attempt BEFORE any side effect (v7 review fix 2).
    operation.status = OperationStatus.RUNNING.value
    operation.attempt_count += 1
    operation.started_at = stamp
    operation.error_message = None
    session.commit()

    request_hash = _request_hash(revision)
    try:
        receipt = effect.dispatch(operation_id=operation.id, request_hash=request_hash)
    except Exception:  # noqa: BLE001 — unclear crash path must not blind-retry
        operation = session.scalar(
            select(Operation).where(Operation.id == operation_id).with_for_update()
        )
        assert operation is not None
        prior = effect.lookup(operation.id)
        if prior is not None and prior.status == "succeeded":
            operation.status = OperationStatus.UNKNOWN.value
            operation.external_reference = prior.external_reference
            operation.error_message = "crash after possible fill success"
            session.commit()
            return reconcile_unknown_operation(
                session, operation_id=operation_id, effect=effect, now=stamp
            )
        operation.status = OperationStatus.UNKNOWN.value
        operation.error_message = "unconfirmed fill outcome after error"
        session.commit()
        return operation

    operation = session.scalar(
        select(Operation).where(Operation.id == operation_id).with_for_update()
    )
    assert operation is not None
    ticket, _ = _require_fill_revision(session, operation.action_revision_id)
    _apply_receipt(operation, ticket, receipt, stamp)
    if operation.status == OperationStatus.SUCCEEDED.value:
        session.add(
            AuditEvent(
                box_id=operation.box_id,
                aggregate_type="operation",
                aggregate_id=operation.id,
                event_type="operation.succeeded",
                action_revision_id=revision.id,
                payload_hash=revision.payload_hash,
                outcome="succeeded",
                detail={"adapter": ADAPTER, "external_reference": operation.external_reference},
            )
        )
    elif operation.status == OperationStatus.FAILED.value:
        session.add(
            AuditEvent(
                box_id=operation.box_id,
                aggregate_type="operation",
                aggregate_id=operation.id,
                event_type="operation.failed",
                action_revision_id=revision.id,
                payload_hash=revision.payload_hash,
                outcome="failed",
                detail={"adapter": ADAPTER, "error_message": operation.error_message},
            )
        )
    elif operation.status == OperationStatus.UNKNOWN.value:
        session.add(
            AuditEvent(
                box_id=operation.box_id,
                aggregate_type="operation",
                aggregate_id=operation.id,
                event_type="operation.unknown",
                action_revision_id=revision.id,
                payload_hash=revision.payload_hash,
                outcome="unknown",
                detail={"adapter": ADAPTER},
            )
        )
    session.commit()
    return operation


# This fixture contract is mirrored by the extension executor. Keep identifiers
# fixed so the synthetic proof cannot be pointed at an EMR or another visit.
BROWSER_FIXTURE_FIELDS = {
    "slot_subject": ("Subject", "set-value"),
    "slot_category": ("Category", "select-option"),
}
BROWSER_FIXTURE_ENCOUNTER = {
    "patient_id": "92001",
    "visit_id": "91001",
    "encounter_id": "synth-fill-encounter",
}
BROWSER_GRANT_SECONDS = 10


def _validate_browser_intent(intent: dict[str, Any], fill: dict[str, Any]) -> None:
    if (
        intent.keys() != {"document", "encounter", "button", "fields", "script_digest"}
        or intent["button"] is not None
        or intent["encounter"] != BROWSER_FIXTURE_ENCOUNTER
        or intent["encounter"] != fill["encounter"]
        or not isinstance(intent["document"], str)
        or not _is_hex(intent["document"], 32)
        or (intent["script_digest"] is not None and not _is_hex(intent["script_digest"], 64))
        or not isinstance(intent["fields"], list)
        or not 0 < len(intent["fields"]) <= len(BROWSER_FIXTURE_FIELDS)
    ):
        raise FillLedgerError("invalid synthetic browser intent")
    fields: dict[str, str] = {}
    for field in intent["fields"]:
        if not isinstance(field, dict) or field.keys() != {"slot", "target", "verb", "before", "after", "source"}:
            raise FillLedgerError("invalid synthetic browser field")
        slot = field["slot"]
        if (
            not isinstance(slot, str)
            or slot in fields
            or BROWSER_FIXTURE_FIELDS.get(slot) != (field["target"], field["verb"])
            or field["source"] not in ("Invented proposal", "Edited by reviewer")
            or not isinstance(field["before"], str)
            or len(field["before"]) > 256
            or not isinstance(field["after"], str)
            or not field["after"].strip()
            or len(field["after"]) > 256
        ):
            raise FillLedgerError("invalid synthetic browser field")
        fields[slot] = field["after"]
    if fields != fill["fields"]:
        raise FillLedgerError("synthetic browser intent value mismatch")


def _is_hex(value: object, length: int) -> bool:
    return isinstance(value, str) and len(value) == length and all(c in "0123456789abcdef" for c in value)


def _locked_browser_revision(
    session: Session, *, box_id: str, actor_id: str, revision_id: str, expected_hash: str
) -> tuple[Ticket, ActionRevision, dict[str, Any]]:
    ticket, _ = _require_fill_revision(session, revision_id)
    if _lock_fill_ticket(session, ticket.id) is None:
        raise FillLedgerError("fill ticket missing")
    session.expire_all()
    ticket, revision = _require_fill_revision(session, revision_id)
    svc._require_active_human(session.get(Principal, actor_id), box_id=box_id)
    if ticket.box_id != box_id or revision.payload_hash != expected_hash:
        raise FillLedgerError("browser revision mismatch")
    intent = revision.payload.get("browser_intent")
    if not isinstance(intent, dict):
        raise FillLedgerError("browser intent missing")
    _validate_browser_intent(intent, revision.payload["fill_ticket"])
    return ticket, revision, intent


def edit_browser_revision(
    session: Session, *, box_id: str, actor_id: str, revision_id: str, expected_hash: str,
    values: list[str], verified_visit: PrivateItem
) -> ActionRevision:
    from .binding import EncounterIdentity, ScreenReadIdentity
    from .producer import produce_fill_ticket

    ticket, revision, intent = _locked_browser_revision(
        session, box_id=box_id, actor_id=actor_id, revision_id=revision_id, expected_hash=expected_hash
    )
    operation = _existing_operation(session, revision.id)
    if ticket.state == TicketState.APPROVED.value and operation is not None:
        _require_operation_binding(operation, ticket, revision, box_id)
        if operation.status != OperationStatus.PENDING.value or operation.attempt_count != 0:
            raise FillLedgerError("browser fill already attempted")
    elif ticket.state != TicketState.PENDING_APPROVAL.value or operation is not None:
        raise FillLedgerError("browser fill cannot be edited")
    if len(values) != len(intent["fields"]):
        raise FillLedgerError("browser fill edit field count mismatch")
    fields = [{**field, "after": value, "source": "Edited by reviewer"}
              for field, value in zip(intent["fields"], values, strict=True)]
    fill = revision.payload["fill_ticket"]
    rebuilt = produce_fill_ticket(
        transcript_version=fill["transcript_version"],
        encounter=EncounterIdentity(**fill["encounter"]),
        screen_read=ScreenReadIdentity(**fill["screen_read"]),
        verified_visit=verified_visit,
        item_handle=revision.payload["item_handle"],
        patient_link_id=ticket.patient_link_id,
        fields={field["slot"]: field["after"] for field in fields},
    )
    edited = {**intent, "fields": fields, "script_digest": None}
    _validate_browser_intent(edited, rebuilt.as_dict())
    if operation is not None:
        operation.status = OperationStatus.FAILED.value
        operation.error_message = "browser intent superseded"
        ticket.state = transition_ticket(TicketState.APPROVED, TicketState.FAILED).value
    ticket.state = transition_ticket(TicketState(ticket.state), TicketState.PENDING_APPROVAL).value
    revision.invalidated = True
    target = f"fill_ticket:{rebuilt.fill_ticket_hash}"
    payload = {**revision.payload, "target_ref": target, "fill_ticket": rebuilt.as_dict(), "browser_intent": edited}
    replacement = ActionRevision(
        ticket_id=ticket.id, box_id=box_id, revision_number=revision.revision_number + 1,
        action_type=revision.action_type, target_ref=target, content=revision.content,
        payload=payload, payload_hash=payload_hash(payload), automation_class=revision.automation_class,
        policy_version=revision.policy_version, charter_version=revision.charter_version,
        config_version=revision.config_version, created_by_principal_id=actor_id,
    )
    session.add(replacement)
    session.flush()
    ticket.current_revision_id = replacement.id
    ticket.version += 1
    session.add(Decision(box_id=box_id, ticket_id=ticket.id, action_revision_id=replacement.id,
                         actor_principal_id=actor_id, kind=DecisionKind.EDIT.value))
    session.add(AuditEvent(
        box_id=box_id, aggregate_type="ticket", aggregate_id=ticket.id, event_type="revision.edited",
        actor_principal_id=actor_id, action_revision_id=replacement.id, payload_hash=replacement.payload_hash,
        outcome="pending_approval", detail={"adapter": ADAPTER},
    ))
    session.commit()
    return replacement


def _browser_request_hash(revision: ActionRevision, attempt: int) -> str:
    return payload_hash({"request_hash": _request_hash(revision), "attempt": attempt})


def claim_browser_fill(
    session: Session, *, box_id: str, actor_id: str, revision_id: str, expected_hash: str,
    observation: dict[str, Any], retry: bool = False, now: datetime | None = None
) -> dict[str, Any]:
    ticket, revision, intent = _locked_browser_revision(
        session, box_id=box_id, actor_id=actor_id, revision_id=revision_id, expected_hash=expected_hash
    )
    expected = {
        "document": intent["document"], "encounter": intent["encounter"],
        "before": {field["slot"]: field["before"] for field in intent["fields"]},
        "script_digest": intent["script_digest"],
    }
    if expected != observation:
        raise FillLedgerError("browser observation mismatch")
    operation = _existing_operation(session, revision.id)
    decision = _approve_decision(session, revision.id)
    if (operation is None or decision is None or decision.actor_principal_id != actor_id
            or decision.box_id != box_id or decision.ticket_id != ticket.id):
        raise FillLedgerError("scoped browser approval missing")
    _require_operation_binding(operation, ticket, revision, box_id)
    stamp = now or datetime.now(UTC)
    if (
        operation.status == OperationStatus.RUNNING.value and operation.started_at is not None
        and stamp >= operation.started_at + timedelta(seconds=BROWSER_GRANT_SECONDS)
    ):
        _expire_browser_attempt(session, ticket, revision, operation, stamp)
        raise FillLedgerError("browser operation outcome unknown")
    expected_state = ((OperationStatus.FAILED, TicketState.FAILED) if retry
                      else (OperationStatus.PENDING, TicketState.APPROVED))
    if (operation.status, ticket.state) != expected_state:
        raise FillLedgerError("browser operation cannot dispatch")
    operation.attempt_count += 1
    operation.status = OperationStatus.RUNNING.value
    operation.started_at = stamp
    operation.completed_at = None
    operation.error_message = None
    grant = {
        "operation_id": operation.id,
        "attempt": operation.attempt_count,
        "request_hash": _browser_request_hash(revision, operation.attempt_count),
        "deadline_ms": int((stamp + timedelta(seconds=BROWSER_GRANT_SECONDS)).timestamp() * 1000),
        "intent": intent,
    }
    session.commit()
    return grant


def receive_browser_fill(
    session: Session, *, box_id: str, actor_id: str, revision_id: str, expected_hash: str,
    operation_id: str, attempt: int, request_hash: str, status: str, now: datetime | None = None
) -> str:
    ticket, revision, _ = _locked_browser_revision(
        session, box_id=box_id, actor_id=actor_id, revision_id=revision_id, expected_hash=expected_hash
    )
    operation = _existing_operation(session, revision.id)
    decision = _approve_decision(session, revision.id)
    if (operation is None or decision is None or decision.actor_principal_id != actor_id
            or decision.box_id != box_id or decision.ticket_id != ticket.id):
        raise FillLedgerError("scoped browser approval missing")
    _require_operation_binding(operation, ticket, revision, box_id)
    if (
        operation.id != operation_id or operation.attempt_count != attempt
        or operation.status != OperationStatus.RUNNING.value
        or _browser_request_hash(revision, attempt) != request_hash
        or status not in {"succeeded", "failed", "unknown"}
        or operation.started_at is None
    ):
        raise FillLedgerError("browser receipt binding mismatch")
    stamp = now or datetime.now(UTC)
    receipt_status = status if stamp < operation.started_at + timedelta(seconds=BROWSER_GRANT_SECONDS) else "unknown"
    if receipt_status == "succeeded":
        _apply_receipt(operation, ticket, FillEffectReceipt(operation_id, request_hash, "succeeded"), stamp)
    elif receipt_status == "failed":
        _apply_receipt(operation, ticket, FillEffectReceipt(operation_id, request_hash, "failed"), stamp)
        operation.error_message = "browser refused before any effect"
    else:
        _apply_receipt(operation, ticket, FillEffectReceipt(operation_id, request_hash, "unknown"), stamp)
    session.add(AuditEvent(
        box_id=box_id, aggregate_type="operation", aggregate_id=operation.id,
        event_type=f"operation.{receipt_status}", action_revision_id=revision.id,
        payload_hash=revision.payload_hash, outcome=receipt_status, detail={"adapter": ADAPTER, "attempt": attempt},
    ))
    session.commit()
    return receipt_status

def _expire_browser_attempt(
    session: Session, ticket: Ticket, revision: ActionRevision, operation: Operation, stamp: datetime
) -> None:
    request_hash = _browser_request_hash(revision, operation.attempt_count)
    _apply_receipt(operation, ticket, FillEffectReceipt(operation.id, request_hash, "unknown"), stamp)
    operation.error_message = "browser attempt expired"
    session.add(AuditEvent(
        box_id=operation.box_id, aggregate_type="operation", aggregate_id=operation.id,
        event_type="operation.unknown", action_revision_id=revision.id, payload_hash=revision.payload_hash,
        outcome="unknown", detail={"adapter": ADAPTER, "attempt": operation.attempt_count},
    ))
    session.commit()


def reconcile_browser_fill(
    session: Session, *, box_id: str, actor_id: str, revision_id: str, expected_hash: str,
    now: datetime | None = None
) -> str:
    """Record a lost browser response without reissuing a grant or reading the DOM."""
    ticket, revision, _ = _locked_browser_revision(
        session, box_id=box_id, actor_id=actor_id, revision_id=revision_id, expected_hash=expected_hash
    )
    operation = _existing_operation(session, revision.id)
    decision = _approve_decision(session, revision.id)
    if operation is None and ticket.state in {TicketState.PENDING_APPROVAL.value, TicketState.REJECTED.value}:
        return OperationStatus.PENDING.value
    if (operation is None or decision is None or decision.actor_principal_id != actor_id
            or decision.box_id != box_id or decision.ticket_id != ticket.id):
        raise FillLedgerError("scoped browser approval missing")
    _require_operation_binding(operation, ticket, revision, box_id)
    stamp = now or datetime.now(UTC)
    if (
        operation.status == OperationStatus.RUNNING.value and operation.started_at is not None
        and stamp >= operation.started_at + timedelta(seconds=BROWSER_GRANT_SECONDS)
    ):
        _expire_browser_attempt(session, ticket, revision, operation, stamp)
    return operation.status

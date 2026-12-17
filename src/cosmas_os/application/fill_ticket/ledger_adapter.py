"""Server-side browser-fill operation adapter on the existing F-8 ledger.

v7 review fix 2: fill is not a parallel path. One Operation per approved
ActionRevision, every operation carries an idempotency key, the attempt is
recorded before any side effect, and unclear results are reconciled rather
than blindly retried.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from cosmas_os.domain.enums import OperationStatus, TicketState
from cosmas_os.domain.hashing import payload_hash
from cosmas_os.domain.rules import DomainError
from cosmas_os.models import ActionRevision, AuditEvent, Decision, Operation, Ticket

from .constants import (
    ACTION,
    ADAPTER,
    CHANNEL,
    CHARTER_VERSION,
    CONFIG_VERSION,
    LANE,
    POLICY_VERSION,
)
from .effect import FillEffectPort, FillEffectReceipt
from .producer import FillTicket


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


def propose_approved_fill(
    session: Session,
    *,
    box_id: str,
    actor_id: str,
    fill_ticket: FillTicket,
    patient_link_id: str | None = None,
    appointment_id: str | None = None,
) -> dict[str, Any]:
    """Create a pending-approval ticket whose payload binds the fill ticket hash."""
    payload = {
        "action": ACTION,
        "channel": CHANNEL,
        "adapter": ADAPTER,
        "body": f"Approved synthetic fill for transcript v{fill_ticket.transcript_version}",
        "target_ref": f"fill_ticket:{fill_ticket.fill_ticket_hash}",
        "fill_ticket": fill_ticket.as_dict(),
        "owner_id": actor_id,
    }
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
        "fill_ticket_hash": fill_ticket.fill_ticket_hash,
    }


def ensure_operation_for_approved_revision(
    session: Session,
    *,
    box_id: str,
    actor_id: str,
    revision_id: str,
) -> Operation:
    """Create exactly one Operation for the approved revision (idempotent)."""
    ticket, revision = _require_fill_revision(session, revision_id)
    if ticket.box_id != box_id:
        raise FillLedgerError("fill ticket box mismatch")

    existing = session.scalar(
        select(Operation)
        .where(Operation.action_revision_id == revision.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if existing is not None:
        if (
            existing.ticket_id != ticket.id
            or existing.box_id != box_id
            or existing.adapter != ADAPTER
            or existing.idempotency_key != operation_idempotency_key(revision.id)
        ):
            raise FillLedgerError("fill operation binding conflict")
        return existing

    if ticket.state not in {
        TicketState.PENDING_APPROVAL.value,
        TicketState.APPROVED.value,
    }:
        raise FillLedgerError("fill ticket is not approvable")

    session.add(
        Decision(
            box_id=box_id,
            ticket_id=ticket.id,
            action_revision_id=revision.id,
            actor_principal_id=actor_id,
            kind="approve",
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
    ticket.state = TicketState.APPROVED.value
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
    session.commit()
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
        if ticket.state == TicketState.APPROVED.value:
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
    """Look up an unclear outcome. Never blindly retries the side effect."""
    operation = session.scalar(
        select(Operation).where(Operation.id == operation_id).with_for_update()
    )
    if operation is None or operation.adapter != ADAPTER:
        raise FillLedgerError("fill operation missing")
    ticket, revision = _require_fill_revision(session, operation.action_revision_id)
    if operation.status == OperationStatus.SUCCEEDED.value:
        return operation
    if operation.status != OperationStatus.UNKNOWN.value:
        raise FillLedgerError("fill operation is not awaiting reconciliation")

    stamp = now or datetime.now(tz=operation.created_at.tzinfo)
    receipt = effect.lookup(operation.id)
    if receipt is None:
        # Still unclear: leave unknown. Do not re-dispatch.
        return operation
    if receipt.request_hash != _request_hash(revision):
        raise FillLedgerError("fill receipt binding mismatch")
    if receipt.status == "unknown":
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

    Re-delivery of a succeeded operation is a no-op. Unknown operations go
    through reconciliation and are never blindly retried.
    """
    operation = session.scalar(
        select(Operation).where(Operation.id == operation_id).with_for_update()
    )
    if operation is None or operation.adapter != ADAPTER:
        raise FillLedgerError("fill operation missing")
    ticket, revision = _require_fill_revision(session, operation.action_revision_id)

    if operation.status == OperationStatus.SUCCEEDED.value:
        return operation
    if operation.status == OperationStatus.UNKNOWN.value:
        return reconcile_unknown_operation(
            session, operation_id=operation_id, effect=effect, now=now
        )
    if operation.status not in {
        OperationStatus.PENDING.value,
        OperationStatus.FAILED.value,
    }:
        raise FillLedgerError(f"fill operation cannot execute from status {operation.status}")

    stamp = now or datetime.now(tz=operation.created_at.tzinfo)
    # Durable attempt BEFORE any side effect (v7 review fix 2).
    operation.status = OperationStatus.RUNNING.value
    operation.attempt_count += 1
    operation.started_at = stamp
    operation.error_message = None
    session.commit()

    request_hash = _request_hash(revision)
    try:
        receipt = effect.dispatch(operation_id=operation.id, request_hash=request_hash)
    except Exception as exc:  # noqa: BLE001 — unclear crash path must not blind-retry
        operation = session.scalar(
            select(Operation).where(Operation.id == operation_id).with_for_update()
        )
        assert operation is not None
        prior = effect.lookup(operation.id)
        if prior is not None and prior.status == "succeeded":
            operation.status = OperationStatus.UNKNOWN.value
            operation.external_reference = prior.external_reference
            operation.error_message = f"crash after possible success: {exc}"
            session.commit()
            return reconcile_unknown_operation(
                session, operation_id=operation_id, effect=effect, now=now
            )
        operation.status = OperationStatus.UNKNOWN.value
        operation.error_message = f"unconfirmed fill outcome after error: {exc}"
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

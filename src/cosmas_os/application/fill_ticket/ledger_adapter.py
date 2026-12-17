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

from datetime import datetime, timedelta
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
                session, operation_id=operation_id, effect=effect, now=stamp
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

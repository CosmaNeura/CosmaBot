"""CB-08 server-side fill ledger adapter on the existing F-8 Operation ledger."""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from uuid import uuid4

import pytest
from sqlalchemy import func, select

from cosmas_os.application.fill_ticket import (
    ADAPTER,
    RUNNING_LEASE_SECONDS,
    EncounterIdentity,
    FillEffectReceipt,
    FillLedgerError,
    InMemoryFillEffect,
    ScreenReadIdentity,
    approve_fill_revision,
    ensure_operation_for_approved_revision,
    execute_fill_operation,
    operation_idempotency_key,
    produce_fill_ticket,
    propose_approved_fill,
    reconcile_unknown_operation,
)
from cosmas_os.domain.enums import OperationStatus, PrincipalType, TicketState
from cosmas_os.domain.hashing import payload_hash
from cosmas_os.domain.rules import AuthorizationError
from cosmas_os.models import AuditEvent, Decision, Operation, Principal, Ticket
from cosmas_os.ports.ehr_reads import PrivateAppointment, PrivateItem, PrivatePatient

NOW = datetime(2026, 12, 17, 18, 0, tzinfo=UTC)


def _visit():
    handle = uuid4()
    item = PrivateItem(
        handle=handle,
        appointment=PrivateAppointment(
            appointment_id="1001",
            patient_id="2001",
            physician_id="3001",
            starts_at=datetime(2026, 12, 17, 15, 0, tzinfo=UTC),
            ends_at=datetime(2026, 12, 17, 15, 30, tzinfo=UTC),
            status="Confirmed",
            scheduled_date_raw="2026-12-17T15:00:00+00:00",
            deleted_at=None,
        ),
        patient=PrivatePatient(
            patient_id="2001",
            first_name="Invented",
            last_name="Patient",
            birth_date=date(1980, 1, 15),
            primary_physician_id="3001",
            deleted_at=None,
        ),
    )
    return item, str(handle)


def _propose(session, seeded):
    visit, handle = _visit()
    fill = produce_fill_ticket(
        transcript_version=2,
        encounter=EncounterIdentity(
            encounter_id="synth-encounter-001",
            patient_id="2001",
            visit_id="1001",
        ),
        screen_read=ScreenReadIdentity(
            patient_id="2001",
            visit_id="1001",
            screen_kind="lab_order",
            tree_shape_hash="b" * 64,
        ),
        verified_visit=visit,
        item_handle=handle,
        fields={"slot_lab_test": "Invented Lipid Panel"},
    )
    proposed = propose_approved_fill(
        session,
        box_id=seeded["box_id"],
        actor_id=seeded["owner_id"],
        fill_ticket=fill,
        verified_visit=visit,
        item_handle=handle,
    )
    return proposed


def _approve(session, seeded, proposed):
    return approve_fill_revision(
        session,
        box_id=seeded["box_id"],
        actor_id=seeded["owner_id"],
        revision_id=proposed["revision_id"],
        expected_revision_id=proposed["revision_id"],
    )


def test_exactly_one_operation_per_approved_revision_idempotent_on_redelivery(session, seeded):
    proposed = _propose(session, seeded)
    first = _approve(session, seeded, proposed)
    second = ensure_operation_for_approved_revision(
        session,
        box_id=seeded["box_id"],
        actor_id=seeded["owner_id"],
        revision_id=proposed["revision_id"],
    )
    third = approve_fill_revision(
        session,
        box_id=seeded["box_id"],
        actor_id=seeded["owner_id"],
        revision_id=proposed["revision_id"],
        expected_revision_id=proposed["revision_id"],
    )
    assert first.id == second.id == third.id
    assert first.action_revision_id == proposed["revision_id"]
    count = session.scalar(
        select(func.count())
        .select_from(Operation)
        .where(Operation.action_revision_id == proposed["revision_id"])
    )
    assert count == 1


def test_every_operation_has_idempotency_key(session, seeded):
    proposed = _propose(session, seeded)
    op = _approve(session, seeded, proposed)
    assert op.idempotency_key == operation_idempotency_key(proposed["revision_id"])
    assert op.idempotency_key.startswith("op:")
    assert op.adapter == ADAPTER
    assert op.idempotency_key


def test_attempt_is_recorded_in_ledger_before_side_effect(session, seeded):
    proposed = _propose(session, seeded)
    op = _approve(session, seeded, proposed)

    class GuardedEffect(InMemoryFillEffect):
        def __init__(self):
            super().__init__(mode="succeed")
            self.observed: tuple[str, int, datetime | None] | None = None

        def dispatch(self, *, operation_id: str, request_hash: str):
            current = session.get(Operation, operation_id)
            assert current is not None
            self.observed = (current.status, current.attempt_count, current.started_at)
            assert current.status == OperationStatus.RUNNING.value
            assert current.attempt_count == 1
            assert current.started_at is not None
            return super().dispatch(operation_id=operation_id, request_hash=request_hash)

    effect = GuardedEffect()
    result = execute_fill_operation(session, operation_id=op.id, effect=effect, now=NOW)
    assert effect.observed == (OperationStatus.RUNNING.value, 1, NOW)
    assert result.status == OperationStatus.SUCCEEDED.value
    assert result.attempt_count == 1


def test_unknown_results_are_reconciled_and_never_blindly_retried(session, seeded):
    proposed = _propose(session, seeded)
    op = _approve(session, seeded, proposed)
    effect = InMemoryFillEffect(mode="unknown")
    unclear = execute_fill_operation(session, operation_id=op.id, effect=effect, now=NOW)
    assert unclear.status == OperationStatus.UNKNOWN.value
    assert unclear.attempt_count == 1
    assert effect.dispatch_calls == 1

    still = execute_fill_operation(session, operation_id=op.id, effect=effect, now=NOW)
    assert still.status == OperationStatus.UNKNOWN.value
    assert still.attempt_count == 1
    assert effect.dispatch_calls == 1

    effect.confirm_unknown_as_succeeded(op.id)
    reconciled = reconcile_unknown_operation(
        session, operation_id=op.id, effect=effect, now=NOW
    )
    assert reconciled.status == OperationStatus.SUCCEEDED.value
    assert reconciled.attempt_count == 1
    assert effect.dispatch_calls == 1
    assert reconciled.external_reference == f"synth-fill:{op.id}"


def test_succeeded_operation_is_idempotent_on_execute_redelivery(session, seeded):
    proposed = _propose(session, seeded)
    op = _approve(session, seeded, proposed)
    effect = InMemoryFillEffect(mode="succeed")
    first = execute_fill_operation(session, operation_id=op.id, effect=effect, now=NOW)
    second = execute_fill_operation(session, operation_id=op.id, effect=effect, now=NOW)
    assert first.status == second.status == OperationStatus.SUCCEEDED.value
    assert first.attempt_count == second.attempt_count == 1
    assert effect.dispatch_calls == 1


def test_stale_running_after_crash_between_record_and_effect_is_reconciled_not_rerun(
    session, seeded
):
    """Crash after attempt commit and before/without ack: RUNNING past lease → reconcile."""
    proposed = _propose(session, seeded)
    op = _approve(session, seeded, proposed)
    effect = InMemoryFillEffect(mode="succeed")

    # Simulate durable attempt then process death before side-effect ack.
    op.status = OperationStatus.RUNNING.value
    op.attempt_count = 1
    op.started_at = NOW - timedelta(seconds=RUNNING_LEASE_SECONDS + 1)
    session.commit()

    # Side effect actually completed (receipt exists) but ledger never saw the ack.
    request_hash = payload_hash(
        {
            "box_id": seeded["box_id"],
            "action_revision_id": proposed["revision_id"],
            "payload_hash": proposed["payload_hash"],
        }
    )
    effect.inject_receipt(
        FillEffectReceipt(
            operation_id=op.id,
            request_hash=request_hash,
            status="succeeded",
            external_reference=f"synth-fill:{op.id}",
        )
    )

    recovered = execute_fill_operation(
        session,
        operation_id=op.id,
        effect=effect,
        now=NOW,
    )
    assert recovered.status == OperationStatus.SUCCEEDED.value
    assert effect.dispatch_calls == 0
    assert recovered.attempt_count == 1


def test_fresh_running_is_not_blindly_rerun(session, seeded):
    proposed = _propose(session, seeded)
    op = _approve(session, seeded, proposed)
    op.status = OperationStatus.RUNNING.value
    op.attempt_count = 1
    op.started_at = NOW
    session.commit()
    effect = InMemoryFillEffect(mode="succeed")
    with pytest.raises(FillLedgerError, match="still running"):
        execute_fill_operation(session, operation_id=op.id, effect=effect, now=NOW)
    assert effect.dispatch_calls == 0


def test_ensure_refuses_without_existing_approve_decision(session, seeded):
    proposed = _propose(session, seeded)
    with pytest.raises(FillLedgerError, match="not approved"):
        ensure_operation_for_approved_revision(
            session,
            box_id=seeded["box_id"],
            actor_id=seeded["owner_id"],
            revision_id=proposed["revision_id"],
        )
    assert session.scalar(
        select(func.count()).select_from(Decision).where(
            Decision.action_revision_id == proposed["revision_id"]
        )
    ) == 0


def test_non_human_actor_is_refused_on_approve(session, seeded):
    proposed = _propose(session, seeded)
    agent = Principal(
        box_id=seeded["box_id"],
        principal_type=PrincipalType.AGENT.value,
        display_name="Invented Agent",
        state="active",
        agent_key="fill_test_agent",
    )
    session.add(agent)
    session.commit()
    with pytest.raises(AuthorizationError, match="human authority"):
        approve_fill_revision(
            session,
            box_id=seeded["box_id"],
            actor_id=agent.id,
            revision_id=proposed["revision_id"],
            expected_revision_id=proposed["revision_id"],
        )


def test_stale_revision_actor_is_refused_on_approve(session, seeded):
    proposed = _propose(session, seeded)
    with pytest.raises(FillLedgerError, match="stale revision"):
        approve_fill_revision(
            session,
            box_id=seeded["box_id"],
            actor_id=seeded["owner_id"],
            revision_id=proposed["revision_id"],
            expected_revision_id="00000000-0000-0000-0000-000000000000",
        )


def test_failed_then_success_clears_ticket_failed_mark(session, seeded):
    proposed = _propose(session, seeded)
    op = _approve(session, seeded, proposed)
    failed = execute_fill_operation(
        session, operation_id=op.id, effect=InMemoryFillEffect(mode="fail"), now=NOW
    )
    assert failed.status == OperationStatus.FAILED.value
    ticket = session.get(Ticket, proposed["ticket_id"])
    assert ticket is not None
    assert ticket.state == TicketState.FAILED.value

    audits = list(
        session.scalars(
            select(AuditEvent).where(
                AuditEvent.aggregate_id == op.id,
                AuditEvent.event_type == "operation.failed",
            )
        )
    )
    assert len(audits) == 1

    # Re-execute with a succeeding effect (retry after FAILED).
    recovered = execute_fill_operation(
        session,
        operation_id=op.id,
        effect=InMemoryFillEffect(mode="succeed"),
        now=NOW + timedelta(seconds=1),
    )
    assert recovered.status == OperationStatus.SUCCEEDED.value
    session.refresh(ticket)
    assert ticket.state == TicketState.SENT.value


def test_concurrent_first_approval_maps_unique_constraint_to_existing_op(session, seeded):
    """Losing the uq_operation_action_revision race must return the winner's op."""
    from unittest.mock import patch

    from sqlalchemy.exc import IntegrityError

    proposed = _propose(session, seeded)
    first = _approve(session, seeded, proposed)

    def fail_commit():
        raise IntegrityError("INSERT INTO operations", {}, Exception("23505"))

    with (
        patch(
            "cosmas_os.application.fill_ticket.ledger_adapter._existing_operation",
            return_value=None,
        ),
        patch.object(session, "commit", side_effect=fail_commit),
    ):
        recovered = ensure_operation_for_approved_revision(
            session,
            box_id=seeded["box_id"],
            actor_id=seeded["owner_id"],
            revision_id=proposed["revision_id"],
        )
    assert recovered.id == first.id
    count = session.scalar(
        select(func.count())
        .select_from(Operation)
        .where(Operation.action_revision_id == proposed["revision_id"])
    )
    assert count == 1

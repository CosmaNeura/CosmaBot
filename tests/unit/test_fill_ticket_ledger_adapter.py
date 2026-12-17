"""CB-08 server-side fill ledger adapter on the existing F-8 Operation ledger."""

from __future__ import annotations

from datetime import UTC, datetime

from sqlalchemy import func, select

from cosmas_os.application.fill_ticket import (
    ADAPTER,
    ChartReadPatientVisitBinding,
    EncounterIdentity,
    InMemoryFillEffect,
    ScreenReadIdentity,
    ensure_operation_for_approved_revision,
    execute_fill_operation,
    operation_idempotency_key,
    produce_fill_ticket,
    propose_approved_fill,
    reconcile_unknown_operation,
)
from cosmas_os.domain.enums import OperationStatus
from cosmas_os.models import Operation

NOW = datetime(2026, 12, 17, 18, 0, tzinfo=UTC)


def _ticket(session, seeded):
    fill = produce_fill_ticket(
        transcript_version=2,
        encounter=EncounterIdentity(
            encounter_id="synth-encounter-001",
            patient_id="synth-patient-001",
            visit_id="synth-visit-001",
        ),
        screen_read=ScreenReadIdentity(
            patient_id="synth-patient-001",
            visit_id="synth-visit-001",
            screen_kind="lab_order",
            tree_shape_hash="b" * 64,
        ),
        chart_binding=ChartReadPatientVisitBinding(
            patient_id="synth-patient-001",
            visit_id="synth-visit-001",
            visit_patient_id="synth-patient-001",
        ),
        fields={"slot_lab_test": "Invented Lipid Panel"},
    )
    return propose_approved_fill(
        session,
        box_id=seeded["box_id"],
        actor_id=seeded["owner_id"],
        fill_ticket=fill,
    )


def test_exactly_one_operation_per_approved_revision_idempotent_on_redelivery(session, seeded):
    proposed = _ticket(session, seeded)
    first = ensure_operation_for_approved_revision(
        session,
        box_id=seeded["box_id"],
        actor_id=seeded["owner_id"],
        revision_id=proposed["revision_id"],
    )
    second = ensure_operation_for_approved_revision(
        session,
        box_id=seeded["box_id"],
        actor_id=seeded["owner_id"],
        revision_id=proposed["revision_id"],
    )
    assert first.id == second.id
    assert first.action_revision_id == proposed["revision_id"]
    count = session.scalar(
        select(func.count())
        .select_from(Operation)
        .where(Operation.action_revision_id == proposed["revision_id"])
    )
    assert count == 1


def test_every_operation_has_idempotency_key(session, seeded):
    proposed = _ticket(session, seeded)
    op = ensure_operation_for_approved_revision(
        session,
        box_id=seeded["box_id"],
        actor_id=seeded["owner_id"],
        revision_id=proposed["revision_id"],
    )
    assert op.idempotency_key == operation_idempotency_key(proposed["revision_id"])
    assert op.idempotency_key.startswith("op:")
    assert op.adapter == ADAPTER
    # Mutation guard: blanking idempotency_key would fail this assertion.
    assert op.idempotency_key


def test_attempt_is_recorded_in_ledger_before_side_effect(session, seeded):
    proposed = _ticket(session, seeded)
    op = ensure_operation_for_approved_revision(
        session,
        box_id=seeded["box_id"],
        actor_id=seeded["owner_id"],
        revision_id=proposed["revision_id"],
    )

    class GuardedEffect(InMemoryFillEffect):
        def __init__(self):
            super().__init__(mode="succeed")
            self.observed: tuple[str, int, datetime | None] | None = None

        def dispatch(self, *, operation_id: str, request_hash: str):
            current = session.get(Operation, operation_id)
            assert current is not None
            # If attempt recording moved after dispatch, status would still be pending.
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
    proposed = _ticket(session, seeded)
    op = ensure_operation_for_approved_revision(
        session,
        box_id=seeded["box_id"],
        actor_id=seeded["owner_id"],
        revision_id=proposed["revision_id"],
    )
    effect = InMemoryFillEffect(mode="unknown")
    unclear = execute_fill_operation(session, operation_id=op.id, effect=effect, now=NOW)
    assert unclear.status == OperationStatus.UNKNOWN.value
    assert unclear.attempt_count == 1
    assert effect.dispatch_calls == 1

    # Re-delivery must reconcile (lookup) and must not dispatch again.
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
    proposed = _ticket(session, seeded)
    op = ensure_operation_for_approved_revision(
        session,
        box_id=seeded["box_id"],
        actor_id=seeded["owner_id"],
        revision_id=proposed["revision_id"],
    )
    effect = InMemoryFillEffect(mode="succeed")
    first = execute_fill_operation(session, operation_id=op.id, effect=effect, now=NOW)
    second = execute_fill_operation(session, operation_id=op.id, effect=effect, now=NOW)
    assert first.status == second.status == OperationStatus.SUCCEEDED.value
    assert first.attempt_count == second.attempt_count == 1
    assert effect.dispatch_calls == 1

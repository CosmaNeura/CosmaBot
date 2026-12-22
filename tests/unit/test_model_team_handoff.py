from dataclasses import replace
from datetime import UTC, date, datetime
from uuid import uuid4

import pytest
from sqlalchemy import delete, select

from cosmas_os.application.fill_ticket import (
    EncounterIdentity,
    FillLedgerError,
    FillTicketBindingError,
    execute_fill_operation,
    propose_approved_fill,
)
from cosmas_os.application.model_team.handoff import (
    Control,
    Screen,
    SyntheticFill,
    approve_panel,
    review_panel,
    stage_fields,
)
from cosmas_os.application.model_team.pipeline import (
    Candidate,
    Chart,
    ChartMedication,
    Dose,
    DoseRule,
    Draft,
    DraftVersions,
    Item,
    Line,
    Sample,
    Seats,
    run_team,
)
from cosmas_os.domain.enums import OperationStatus
from cosmas_os.domain.hashing import payload_hash
from cosmas_os.models import ActionRevision, AuditEvent, Decision, Principal, Ticket
from cosmas_os.ports.ehr_reads import PrivateAppointment, PrivateItem, PrivatePatient

WHEN = datetime(2026, 12, 17, 15, tzinfo=UTC)
ENCOUNTER = EncounterIdentity("synth-encounter", "2201", "1101")
GOOD = Candidate("text", "Invented screening", (1,))
CONTROLS = {
    f"slot_{kind}": Control(f"slot_{kind}", f"ctrl-{kind}", "textbox", label)
    for kind, label in (
        ("ok", "Assessment"), ("ethics", "Clinical concern"), ("speaker", "Patient-reported history"),
        ("unresolved", "Follow-up"), ("missing", "Visit summary"), ("rejected", "Plan"),
    )
}
SCREEN = Screen("2201", "1101", "synthetic", tuple(CONTROLS.values()))
SLOTS = {key.removeprefix("slot_"): key for key in CONTROLS}


@pytest.fixture
def sample():
    handle = uuid4()
    visit = PrivateItem(
        handle=handle,
        appointment=PrivateAppointment(
            appointment_id="1101", patient_id="2201", physician_id="3201", starts_at=WHEN,
            ends_at=WHEN.replace(hour=16), status="Confirmed", scheduled_date_raw="invented",
            deleted_at=None,
        ),
        patient=PrivatePatient(
            patient_id="2201", first_name="Synthetic", last_name="Example",
            birth_date=date(1970, 1, 1), primary_physician_id="3201", deleted_at=None,
        ),
    )
    draft = Draft(
        2, (Line(1, "patient", "Synthetic screening"), Line(2, "other", "Unconfirmed example")),
        (
            Item("ok", "text"), Item("ethics", "text"), Item("speaker", "text", patient_reported=True),
            Item("unresolved", "text"), Item("missing", "text"), Item("rejected", "text"),
        ),
        encounter=ENCOUNTER,
    )
    versions = DraftVersions()
    versions.store(draft)
    return versions, visit, str(handle)


def _run(versions, candidate=GOOD):
    seats = Seats(
        lead=lambda source, _: [Sample(
            replace(candidate, cites=(2,)) if source.item.item_id == "speaker" else candidate, 0.9
        )],
        route=lambda _, value: value.kind,
        extract=lambda _, value: value,
        parse_dose=lambda _: None,
        verify=lambda source, _: source.item.item_id != "unresolved",
        safe=lambda *_: True,
        ethics_clear=lambda source, _: source.item.item_id != "ethics",
    )
    run = run_team(versions.get(2), seats=seats, rules={})
    return replace(run, results=tuple(
        replace(result, decision="rejected") if result.item_id == "rejected" else result
        for result in run.results if result.item_id != "missing"
    ))


def _stage(sample, run, *, screen=SCREEN, allowed=CONTROLS, slots=SLOTS, encounter=ENCOUNTER):
    versions, visit, handle = sample
    return stage_fields(
        versions, run, item_slots=slots, encounter=encounter, screen=screen, allowed=allowed,
        verified_visit=visit, item_handle=handle,
    )


def _propose(session, seeded, sample):
    versions, visit, handle = sample
    staged = _stage(sample, _run(versions))
    assert staged is not None and staged.ticket.fields == {"slot_ok": GOOD.value}
    proposed = propose_approved_fill(
        session, box_id=seeded["box_id"], actor_id=seeded["owner_id"], fill_ticket=staged.ticket,
        verified_visit=visit, item_handle=handle,
    )
    return {**proposed, "staged": staged}


def _approve(session, seeded, proposal):
    panel = review_panel(session, proposal["revision_id"], proposal["staged"])
    return approve_panel(session, panel, proposal["staged"], box_id=seeded["box_id"], human_id=seeded["owner_id"])


def test_mixed_pipeline_acceptance_flows_through_real_f8_and_exact_write(session, seeded, sample):
    versions, _, _ = sample
    run = _run(versions)
    assert {r.item_id: r.decision for r in run.results} == {
        "ok": "accepted", "ethics": "held", "speaker": "held", "unresolved": "unresolved", "rejected": "rejected",
    }
    proposed = _propose(session, seeded, sample)
    panel = review_panel(session, proposed["revision_id"], proposed["staged"])
    assert panel.payload_hash == proposed["payload_hash"]
    assert panel.fields == (("slot_ok", GOOD.value),)
    assert panel.encounter == ENCOUNTER
    effect = SyntheticFill(session, current_screen=lambda: SCREEN, allowed=CONTROLS)
    with pytest.raises(FillLedgerError, match="operation missing"):
        execute_fill_operation(session, operation_id=str(uuid4()), effect=effect)
    with pytest.raises(FillLedgerError, match="panel payload changed"):
        approve_panel(session, replace(panel, payload_hash="changed"), proposed["staged"],
                      box_id=seeded["box_id"], human_id=seeded["owner_id"])
    assert effect.writes == [] and effect.dispatch_calls == 0
    operation = _approve(session, seeded, proposed)
    done = execute_fill_operation(session, operation_id=operation.id, effect=effect)
    assert done.status == OperationStatus.SUCCEEDED.value
    assert execute_fill_operation(session, operation_id=done.id, effect=effect).id == operation.id
    assert effect.dispatch_calls == 1
    assert effect.writes == [{"ctrl-ok": GOOD.value}]


def test_all_held_missing_and_conflicting_results_create_no_ticket(monkeypatch, sample):
    versions, _, _ = sample
    run = _run(versions)

    def unexpected(**_):
        pytest.fail("producer was called without an accepted field")

    monkeypatch.setattr("cosmas_os.application.model_team.handoff.produce_fill_ticket", unexpected)
    assert _stage(sample, replace(run, holds=frozenset(r.item_id for r in run.results))) is None
    assert _stage(sample, replace(run, results=(*run.results, run.results[0]))) is None
    assert _stage(sample, replace(run, results=tuple(
        replace(r, decision="held") for r in run.results
    ))) is None


@pytest.mark.parametrize("change", ["value", "hash", "version", "draft", "item"])
def test_accepted_result_exact_binding(sample, change):
    versions, _, _ = sample
    run = _run(versions)
    accepted = run.results[0]
    changed = {
        "value": replace(accepted, candidate=replace(GOOD, value="altered")),
        "hash": replace(accepted, candidate_hash="altered"),
        "version": replace(accepted, draft_version=3),
        "draft": accepted,
        "item": replace(accepted, item_id="missing"),
    }[change]
    if change == "draft":
        run = replace(run, draft_hash="another version's content")
    with pytest.raises(FillLedgerError, match="binding changed|version content changed"):
        _stage(sample, replace(run, results=(changed, *run.results[1:])))


@pytest.mark.parametrize("label", ["", "Sign", "EPCS", "MFA", "password", "Save", "Submit", "Send",
    "eSignature", "Cosign", "2FA code", "Authenticator code", "Verification code", "PIN", "mfa_code",
    "eSign", "Signed by", "Cosigner", "Countersign", "Passphrase", "userPassword", "userPINCode",
    "ePCS", "ePCS token", "Multifactor authentication code", "twofactor code", "onetime password",
    "2-factor code", "2 factor authentication", "Authentication code", "2-step code", "E-PCS",
    "Two‑factor code", "Unrecognized synthetic widget",
])
def test_forbidden_or_unlabelled_control_is_refused_even_if_mapped(sample, label):
    versions, _, _ = sample
    forbidden = replace(CONTROLS["slot_ok"], label=label)
    screen = replace(SCREEN, controls=(forbidden, *SCREEN.controls[1:]))
    with pytest.raises(FillLedgerError, match="forbidden"):
        _stage(sample, _run(versions), screen=screen, allowed={**CONTROLS, "slot_ok": forbidden})


def test_field_length_limit_is_not_truncated(sample):
    versions, _, _ = sample
    exact = _stage(sample, _run(versions, replace(GOOD, value="x" * 256)))
    assert exact is not None and exact.ticket.fields["slot_ok"] == "x" * 256
    with pytest.raises(FillTicketBindingError, match="field slot_ok value is invalid"):
        _stage(sample, _run(versions, replace(GOOD, value="x" * 257)))


@pytest.mark.parametrize("change", ["visit", "patient", "shape", "swap", "approval", "blank"])
def test_prewrite_refusal_returns_failed(session, seeded, sample, change):
    proposed = _propose(session, seeded, sample)
    operation = _approve(session, seeded, proposed)
    first, second, *others = SCREEN.controls
    swapped = (
        replace(first, control_id=second.control_id), replace(second, control_id=first.control_id), *others,
    )
    screen = {
        "visit": replace(SCREEN, visit_id="9999"),
        "patient": replace(SCREEN, patient_id="9999"),
        "shape": replace(SCREEN, kind="different"),
        "swap": replace(SCREEN, controls=swapped),
        "approval": SCREEN,
        "blank": replace(SCREEN, patient_id=""),
    }[change]
    if change == "approval":
        session.execute(delete(Decision).where(Decision.action_revision_id == operation.action_revision_id))
        session.commit()
    effect = SyntheticFill(session, current_screen=lambda: screen, allowed=CONTROLS)
    result = execute_fill_operation(session, operation_id=operation.id, effect=effect)
    assert result.status == OperationStatus.FAILED.value
    assert effect.writes == []
    if change in {"swap", "blank"}:
        screen = SCREEN
        assert execute_fill_operation(session, operation_id=operation.id, effect=effect).status == "succeeded"
        assert effect.writes == [{"ctrl-ok": GOOD.value}]
        assert effect.dispatch_calls == 2


@pytest.mark.parametrize("change", ["stale", "tampered"])
def test_adapter_rejects_wrong_revision_before_dispatch(session, seeded, sample, change):
    proposal = _propose(session, seeded, sample)
    operation = _approve(session, seeded, proposal)
    revision = session.get(ActionRevision, operation.action_revision_id)
    if change == "stale":
        ticket = session.get(Ticket, operation.ticket_id)
        ticket.current_revision_id = None
    else:
        revision.payload = {**revision.payload, "body": "tampered"}
    session.commit()
    effect = SyntheticFill(session, current_screen=lambda: SCREEN, allowed=CONTROLS)
    with pytest.raises(FillLedgerError, match="approval binding is invalid"):
        execute_fill_operation(session, operation_id=operation.id, effect=effect)
    assert effect.dispatch_calls == 0
    assert effect.writes == []


@pytest.mark.parametrize("after_write", [False, True])
def test_unclear_retry_never_reuses_failed_receipt_or_redispatches(session, seeded, sample, after_write):
    proposal = _propose(session, seeded, sample)
    operation = _approve(session, seeded, proposal)
    attempts = []

    def lost_receipt():
        raise RuntimeError("invented interruption")

    def screen():
        attempts.append(True)
        if len(attempts) == 1:
            return replace(SCREEN, kind="unexpected")
        if not after_write:
            lost_receipt()
        return SCREEN

    effect = SyntheticFill(session, current_screen=screen, allowed=CONTROLS, after_write=lost_receipt)
    failure = execute_fill_operation(session, operation_id=operation.id, effect=effect)
    assert failure.status == "failed"
    assert effect.lookup(operation.id).status == "failed"
    status = "succeeded" if after_write else "unknown"
    assert execute_fill_operation(session, operation_id=operation.id, effect=effect).status == status
    assert execute_fill_operation(session, operation_id=operation.id, effect=effect).status == status
    assert effect.dispatch_calls == 2
    if after_write:
        assert effect.writes == [{"ctrl-ok": GOOD.value}]
        assert effect.lookup(operation.id).status == "succeeded"
    else:
        assert effect.writes == []
        assert effect.lookup(operation.id) is None


def test_all_held_never_proposes_to_ledger(session, sample):
    versions, _, _ = sample
    run = _run(versions)
    before = list(session.scalars(select(Ticket)))
    assert _stage(sample, replace(run, holds=frozenset(r.item_id for r in run.results))) is None
    assert list(session.scalars(select(Ticket))) == before


@pytest.mark.parametrize("change", ["slot", "identity", "role", "action", "allowlist"])
def test_mapping_requires_unique_fillable_allowed_control(sample, change):
    versions, _, _ = sample
    first, second, *others = SCREEN.controls
    controls = {
        "slot": (first, replace(second, slot=first.slot), *others),
        "identity": (first, replace(second, control_id=first.control_id), *others),
        "role": (replace(first, role="button"), second, *others),
        "action": (replace(first, action="click"), second, *others),
        "allowlist": SCREEN.controls,
    }[change]
    allowed = {} if change == "allowlist" else {control.slot: control for control in reversed(controls)}
    with pytest.raises(FillLedgerError, match="control mapping"):
        _stage(sample, _run(versions), screen=replace(SCREEN, controls=controls), allowed=allowed)


def test_two_accepted_items_cannot_target_the_same_slot(sample):
    versions, visit, handle = sample
    draft = replace(versions.get(2), items=(Item("ok", "text"), Item("extra", "text")))
    versions = DraftVersions()
    versions.store(draft)
    with pytest.raises(FillLedgerError, match="accepted item binding"):
        _stage((versions, visit, handle), _run(versions), slots={"ok": "slot_ok", "extra": "slot_ok"})


def test_panel_shows_both_medication_doses_for_the_exact_revision(session, seeded, sample):
    _, visit, handle = sample
    draft = Draft(
        4, (Line(1, "clinician", "Change Exemplar to three units"),),
        (Item("ok", "med", dose_change_lines=(1,)),),
        Chart(meds=(ChartMedication("Exemplar", Dose(2, "units")),)),
        encounter=ENCOUNTER,
    )
    versions = DraftVersions()
    versions.store(draft)
    candidate = Candidate("med", "Exemplar 3 units oral daily", (1,), "Exemplar", "three", "oral", "daily")
    seats = Seats(
        lead=lambda *_: [Sample(candidate, 0.9)] * 3,
        route=lambda _, value: value.kind,
        extract=lambda _, value: value,
        parse_dose=lambda _: Dose(3, "units"),
        verify=lambda *_: True,
        safe=lambda *_: True,
        ethics_clear=lambda *_: True,
    )
    run = run_team(draft, seats=seats, rules={"exemplar": DoseRule("units", 1, 4)})
    result, = run.results
    with pytest.raises(FillLedgerError, match="accepted item binding changed"):
        _stage((versions, visit, handle), replace(run, results=(replace(result, chart_dose=None),)))
    with pytest.raises(FillLedgerError, match="accepted item binding changed"):
        _stage((versions, visit, handle), replace(run, results=(replace(result, draft_dose=None),)))
    staged = _stage((versions, visit, handle), run)
    assert staged is not None
    proposal = propose_approved_fill(
        session, box_id=seeded["box_id"], actor_id=seeded["owner_id"], fill_ticket=staged.ticket,
        verified_visit=visit, item_handle=handle,
    )
    panel = review_panel(session, proposal["revision_id"], staged)
    change, = panel.dose_changes
    assert change.slot == "slot_ok"
    assert (change.chart, change.draft) == (Dose(2, "units"), Dose(3, "units"))
    assert panel.fields == (("slot_ok", candidate.value),)
    with pytest.raises(FillLedgerError, match="payload changed"):
        approve_panel(session, replace(panel, dose_changes=()), staged,
                      box_id=seeded["box_id"], human_id=seeded["owner_id"])


@pytest.mark.parametrize("change", ["request", "actor_type", "actor_state", "approval_hash", "inner_hash"])
def test_effect_rechecks_exact_request_approval_and_ticket_hash(session, seeded, sample, change):
    proposal = _propose(session, seeded, sample)
    operation = _approve(session, seeded, proposal)
    revision = session.get(ActionRevision, operation.action_revision_id)
    actor = session.get(Principal, seeded["owner_id"])
    evidence = session.scalar(select(AuditEvent).where(
        AuditEvent.action_revision_id == revision.id, AuditEvent.event_type == "decision.approved",
    ))
    operation.status = OperationStatus.RUNNING.value
    if change == "actor_type":
        actor.principal_type = "agent"
    if change == "actor_state":
        actor.state = "disabled"
    if change == "approval_hash":
        evidence.payload_hash = "different"
    if change == "inner_hash":
        revision.payload = {
            **revision.payload,
            "fill_ticket": {**revision.payload["fill_ticket"], "fill_ticket_hash": "different"},
        }
        revision.payload_hash = payload_hash(revision.payload)
        evidence.payload_hash = revision.payload_hash
    session.commit()
    request_hash = payload_hash({
        "box_id": revision.box_id, "action_revision_id": revision.id, "payload_hash": revision.payload_hash,
    })
    effect = SyntheticFill(session, current_screen=lambda: SCREEN, allowed=CONTROLS)
    result = effect.dispatch(operation_id=operation.id,
                             request_hash="different" if change == "request" else request_hash)
    assert result.status == "failed"
    assert effect.writes == []


@pytest.mark.parametrize("changed", ["encounter_id", "patient_id", "visit_id", "unbound"])
def test_accepted_draft_cannot_be_staged_into_a_different_verified_visit(sample, monkeypatch, changed):
    versions, visit, handle = sample
    changes = {
        "encounter_id": {"encounter_id": "other-synth-encounter"},
        "patient_id": {"patient_id": "2202"},
        "visit_id": {"visit_id": "1102"},
        "unbound": {},
    }
    encounter = replace(ENCOUNTER, **changes[changed])
    other_visit = PrivateItem.model_validate({
        **visit.model_dump(),
        "appointment": {
            **visit.appointment.model_dump(),
            "patient_id": encounter.patient_id,
            "appointment_id": encounter.visit_id,
        },
        "patient": {**visit.patient.model_dump(), "patient_id": encounter.patient_id},
    })
    screen = replace(SCREEN, patient_id=encounter.patient_id, visit_id=encounter.visit_id)
    if changed == "unbound":
        unbound = DraftVersions()
        unbound.store(replace(versions.get(2), encounter=None))
        versions = unbound

    def unexpected(**_):
        pytest.fail("producer ran for a draft from a different encounter")

    monkeypatch.setattr("cosmas_os.application.model_team.handoff.produce_fill_ticket", unexpected)
    with pytest.raises(FillLedgerError, match="draft encounter binding changed"):
        _stage((versions, other_visit, handle), _run(versions), screen=screen, encounter=encounter)


@pytest.mark.parametrize("label", ["Assigned clinic", "Design notes"])
def test_legitimate_mapped_labels_with_sign_substrings_are_accepted(sample, label):
    versions, _, _ = sample
    control = replace(CONTROLS["slot_ok"], label=label)
    screen = replace(SCREEN, controls=(control, *SCREEN.controls[1:]))
    staged = _stage(sample, _run(versions), screen=screen, allowed={**CONTROLS, "slot_ok": control})
    assert staged is not None and staged.ticket.fields == {"slot_ok": GOOD.value}

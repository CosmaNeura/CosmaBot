import json
from dataclasses import asdict, replace

import pytest

from cosmas_os.application.fill_ticket import EncounterIdentity
from cosmas_os.application.magisterium_ethics.outbound_scan import VisitDenyList
from cosmas_os.application.model_team import frontier_guard
from cosmas_os.application.model_team.pipeline import (
    Candidate,
    Chart,
    ChartMedication,
    Dose,
    DoseRule,
    Draft,
    DraftVersions,
    Frontier,
    Item,
    Line,
    Sample,
    Seats,
    compare_verifiers,
    run_team,
)

MED = Candidate("med", "Synthorin 3 units oral daily", (1,), "Synthorin", "three", "oral", "daily")
DRAFT = Draft(2, (Line(1, "patient", "Synthorin three units"),), (Item("s-01", "med"),))
RULES = {"synthorin": DoseRule("units", 1, 8)}
SUBJECT = VisitDenyList(names=("Quillon Marrowby",), dates_of_birth=("1903-10-29",))


def make_seats(candidate=MED, **kwargs):
    base = Seats(
        lead=lambda *_: [Sample(candidate, 0.8)] * (1 if candidate.kind == "text" else 3),
        route=lambda _, c: c.kind,
        extract=lambda _, c: c,
        parse_dose=lambda wording: Dose(3, "units") if wording == "three" else None,
        verify=lambda *_: True,
        safe=lambda *_: True,
        ethics_clear=lambda *_: True,
    )
    return replace(base, **kwargs)


def test_verifier_can_only_accept_the_winner_and_arms_use_same_input():
    loser = replace(MED, cites=(2,))
    draft = replace(DRAFT, lines=(*DRAFT.lines, Line(2, "patient", "repeated")))
    received = []

    def verify(_, candidate):
        received.append(candidate)
        return candidate == loser

    seats = make_seats(lead=lambda *_: [Sample(MED, 0.8)] * 2 + [Sample(loser, 0.8)])
    arms = compare_verifiers(draft, seats=seats, rules=RULES, arms={
        "gemma-4-fake": verify, "llama-3.3-fake": lambda *_: True,
        "nemotron-super-fake": lambda *_: False,
    })
    assert received == [MED, MED]
    assert arms["gemma-4-fake"].results[0].decision == "unresolved"
    assert arms["llama-3.3-fake"].results[0].candidate_hash == MED.digest
    assert arms["nemotron-super-fake"].results[0].decision == "unresolved"


@pytest.mark.parametrize(("confidence", "decision"), [
    (0.699, "unresolved"), (0.70, "accepted"), (None, "unresolved"),
    (float("nan"), "unresolved"), (1.01, "unresolved"), (-0.1, "unresolved"),
])
def test_confidence_and_at_most_one_revision(confidence, decision):
    calls = []

    def lead(_, revision):
        calls.append(revision)
        return [Sample(MED, confidence)] * 3

    result, = run_team(DRAFT, seats=make_seats(lead=lead), rules=RULES).results
    assert result.decision == decision
    assert calls == ([None] if decision == "accepted" else [None, "low_confidence"])


def test_no_vote_carries_between_rounds():
    calls = []

    def lead(_, revision):
        calls.append(revision)
        return [Sample(replace(MED, cites=(index,)), 0.8) for index in (1, 2, 3)]

    result, = run_team(DRAFT, seats=make_seats(lead=lead), rules=RULES).results
    assert result.decision == "unresolved"
    assert calls == [None, "disagreement"]


@pytest.mark.parametrize(("changes", "candidate", "reason"), [
    ({"route": lambda *_: "text"}, MED, "type_mismatch"),
    ({}, replace(MED, kind="text"), "type_mismatch"),
    ({}, replace(MED, cites=(99,)), "invalid_evidence"),
    ({"extract": lambda _, c: replace(c, value="other")}, MED, "invalid_extraction"),
    ({}, replace(MED, value="unvalidated dose"), "invalid_extraction"),
    ({}, replace(MED, drug="unknown"), "drug_or_dose_rejected"),
    ({"parse_dose": lambda _: None}, MED, "drug_or_dose_rejected"),
    ({"parse_dose": lambda _: Dose(3, "other")}, MED, "drug_or_dose_rejected"),
    ({"parse_dose": lambda _: Dose(9, "units")}, MED, "drug_or_dose_rejected"),
    ({"parse_dose": lambda _: Dose(0, "units")}, MED, "drug_or_dose_rejected"),
])
def test_each_routing_and_dose_fence(changes, candidate, reason):
    seats = make_seats(lead=lambda *_: [Sample(candidate, 0.8)] * 3, **changes)
    assert run_team(DRAFT, seats=seats, rules=RULES).results[0].reason == reason


def test_reconcile_chart_and_keep_unmentioned_medicines():
    chart = Chart(meds=(ChartMedication("Synthorin", Dose(2, "units")),
                        ChartMedication("Example Oil", Dose(1, "units"))))
    draft = replace(DRAFT, chart=chart)
    assert run_team(draft, seats=make_seats(), rules=RULES).results[0].reason == "chart_conflict"
    changed = replace(draft, items=(Item("s-01", "med", dose_change_lines=(1,)),))
    accepted = run_team(changed, seats=make_seats(), rules=RULES)
    assert accepted.results[0].decision == "accepted"
    assert accepted.results[0].chart_dose == Dose(2, "units")
    assert accepted.results[0].draft_dose == Dose(3, "units")
    assert accepted.not_discussed == ("Example Oil",)
    unchanged = run_team(replace(changed, no_med_changes=True), seats=make_seats(), rules=RULES)
    assert unchanged.results[0].decision == "unresolved"
    assert unchanged.chart_meds == chart.meds


@pytest.mark.parametrize("role", ["patient", "clinician", "other", "unknown"])
def test_patient_reported_facts_require_patient_role_on_every_cite(role):
    draft = replace(DRAFT, items=(Item("s-01", "med", patient_reported=True),),
                    lines=(replace(DRAFT.lines[0], role=role), Line(2, "patient", "confirm")))
    candidate = replace(MED, cites=(1, 2))
    result, = run_team(draft, seats=make_seats(candidate), rules=RULES).results
    assert result.decision == ("accepted" if role == "patient" else "held")


def test_version_store_rejects_invalid_roles_and_rebinding():
    versions = DraftVersions()
    assert versions.store(DRAFT) == versions.get(2)
    with pytest.raises(ValueError, match="speaker role"):
        versions.store(replace(DRAFT, lines=(replace(DRAFT.lines[0], role=""),)))
    with pytest.raises(ValueError, match="different content"):
        versions.store(replace(DRAFT, lines=(replace(DRAFT.lines[0], role="clinician"),)))


@pytest.mark.parametrize(("guard", "calls"), [("input", 0), ("output", 1), ("revision", 2), ("exception", 0)])
def test_sticky_guard_holds_before_drafting_or_escalation(guard, calls):
    lead_calls = []

    def lead(_, revision):
        lead_calls.append(revision)
        return [Sample(MED, 0.1)] * 3

    def ethics(_, candidate):
        if guard == "exception":
            raise RuntimeError("fixture seat unavailable")
        if guard == "input":
            return None
        if guard == "output" and candidate is not None:
            return False
        return not (guard == "revision" and len(lead_calls) == 2)

    def forbidden(*_):
        pytest.fail("held item reached frontier")

    frontier = Frontier({MED: MED}, {DRAFT.lines[0]: DRAFT.lines[0]}, {DRAFT.chart: DRAFT.chart},
                        lambda _: True, forbidden)
    run = run_team(DRAFT, seats=make_seats(lead=lead, ethics_clear=ethics), rules=RULES, frontier=frontier, subject=SUBJECT)
    assert len(lead_calls) == calls
    assert run.holds == {"s-01"}
    assert run.escalation_rate == 0


def test_plain_text_uses_output_guard():
    item = Item("plain", "text")
    candidate = Candidate("text", "Invented text", (1,))
    seats = make_seats(candidate, safe=lambda _, c: c is None)
    assert run_team(replace(DRAFT, items=(item,)), seats=seats, rules=RULES).holds == {"plain"}


@pytest.mark.parametrize("answer", ["accepted", "reject", "unsure", "block"])
def test_frontier_receives_only_released_payload_and_answer_reenters_guards(answer):
    sent = []
    disclosed = []
    private = Line(1, "patient", "Synthorin three units, Invented Person born 1901-02-03")
    uncited = Line(2, "clinician", "uncited page and prior-note sentinel")
    draft = replace(DRAFT, lines=(private, uncited))
    released = Line(1, "patient", "Synthorin three units")
    revised = replace(MED, cites=(1,))
    response = replace(revised, dose_text="unverified") if answer == "reject" else revised
    seat = make_seats(lead=lambda *_: [Sample(MED, 0.1)] * 3)

    def deliver(payload):
        sent.append(json.loads(payload))
        assert sent[-1]["chart"] == json.loads(json.dumps(asdict(disclosed[0])))
        return None if answer == "unsure" else Sample(response, 0.9)

    frontier = Frontier(
        {MED: revised}, {private: released}, {draft.chart: draft.chart},
        lambda chart: not disclosed.append(chart) and answer != "block", deliver,
    )
    run = run_team(draft, seats=seat, rules=RULES, frontier=frontier, subject=SUBJECT)
    if answer == "block":
        assert not sent
        assert run.blocked_escalations == 1
        assert run.escalation_rate == 0
    else:
        assert len(sent) == 1
        assert set(sent[0]) == {"chart", "draft_item", "cited_lines"}
        assert set(sent[0]["chart"]) == {"meds", "allergies", "problems", "quoted_vitals"}
        assert sent[0]["cited_lines"] == [asdict(released)]
        assert "1901" not in str(sent) and "sentinel" not in str(sent)
        assert run.escalation_rate == 1
        assert run.results[0].decision == ("accepted" if answer == "accepted" else "unresolved")
    row, = run.telemetry(frozenset({"s-01"}))
    assert row["provider_edited"] is True
    assert "Synthorin" not in str(row)


@pytest.mark.parametrize("kind", ["order", "text"])
def test_nonmedication_schema_refuses_dose_fields(kind):
    draft = replace(DRAFT, items=(Item("s-01", kind),))
    wrong = replace(MED, kind=kind)
    assert run_team(draft, seats=make_seats(wrong), rules=RULES).results[0].reason == "invalid_extraction"
    correct = Candidate(kind, "Invented request", (1,))
    assert run_team(draft, seats=make_seats(correct), rules=RULES).results[0].decision == "accepted"


def test_duplicates_conflict_and_do_not_hide_discussed_drug():
    med = ChartMedication("Synthorin", Dose(2, "units"))
    draft = replace(DRAFT, chart=Chart(meds=(replace(med, dose=Dose(3, "units")), med, ChartMedication("Unmentioned", Dose(1, "units")))))
    run = run_team(draft, seats=make_seats(), rules=RULES)
    assert run.results[0].reason == "chart_conflict"
    assert run.not_discussed == ("Unmentioned",)
    conflict = run_team(replace(draft, chart=Chart(meds=(med,))), seats=make_seats(), rules=RULES)
    assert conflict.results[0].chart_dose == Dose(2, "units")
    assert conflict.results[0].draft_dose == Dose(3, "units")
    assert conflict.not_discussed == ()


@pytest.mark.parametrize("missing", ["item", "line", "chart", "line_id", "item_kind", "item_cites"])
def test_unreleased_frontier_payload_fails_closed(missing):
    frontier = Frontier(
        {} if missing == "item" else {MED: {
            "item_kind": replace(MED, kind="text"), "item_cites": replace(MED, cites=(2,)),
        }.get(missing, MED)},
        {} if missing == "line" else {
            DRAFT.lines[0]: replace(DRAFT.lines[0], line_id=2) if missing == "line_id" else DRAFT.lines[0],
        },
        {} if missing == "chart" else {DRAFT.chart: DRAFT.chart}, lambda _: True,
        lambda _: pytest.fail("unreleased material reached stub"),
    )
    run = run_team(DRAFT, seats=make_seats(lead=lambda *_: [Sample(MED, 0.1)] * 3),
                   rules=RULES, frontier=frontier, subject=SUBJECT)
    assert run.blocked_escalations == 1
    assert run.holds == {"s-01"}


def test_escalation_rate_excludes_items_stopped_before_drafting():
    draft = replace(DRAFT, items=(*DRAFT.items, Item("stopped", "med")))
    calls = []

    def deliver(payload):
        calls.append(payload)
        return None

    frontier = Frontier({MED: MED}, {DRAFT.lines[0]: DRAFT.lines[0]}, {draft.chart: draft.chart},
                        lambda _: True, deliver)
    seats = make_seats(lead=lambda *_: [Sample(MED, 0.1)] * 3,
                       ethics_clear=lambda source, _: source.item.item_id != "stopped")
    run = run_team(draft, seats=seats, rules=RULES, frontier=frontier, subject=SUBJECT)
    assert run.holds == {"stopped"}
    assert run.clinical_count == len(calls) == 1
    assert run.escalation_rate == 1


def run_frontier(line="Synthorin three units", *, chart=None, subject=SUBJECT, encounter=None):
    """One unsure item, everything released by the caller. Returns the run and the bytes delivered."""
    draft = replace(DRAFT, lines=(Line(1, "patient", line),), chart=chart or Chart(), encounter=encounter)
    sent = []
    frontier = Frontier({MED: MED}, {line: line for line in draft.lines}, {draft.chart: draft.chart},
                        lambda _: True, sent.append)
    run = run_team(draft, seats=make_seats(lead=lambda *_: [Sample(MED, 0.1)] * 3), rules=RULES,
                   frontier=frontier, subject=subject)
    return run, sent


def assert_refused(run, sent, kind):
    result, = run.results
    assert sent == []
    assert (result.decision, result.reason, result.tier) == ("held", f"frontier_refused_{kind}", "team")
    assert result.candidate is None
    assert run.holds == {"s-01"}
    assert run.blocked_escalations == 1
    assert run.escalation_rate == 0


def test_clean_payload_still_reaches_the_frontier():
    run, sent = run_frontier(chart=Chart((ChartMedication("Example Oil", Dose(1.0, "units")),), ("Inventedcillin",),
                                         ("Invented condition",), ("BP 120/80",)),
                             encounter=EncounterIdentity("enc-synth", "pat-synth", "visit-synth"))
    assert len(sent) == 1
    assert run.blocked_escalations == 0
    assert run.escalation_rate == 1


@pytest.mark.parametrize(("line", "kind"), [
    ("Synthorin three units, says Quillon", "known_name"), ("Synthorin three units, born 1901-02-03", "date"),
    ("Synthorin three units, MRN SYN-99102", "record_id"), ("Synthorin three units, call 555-0142", "phone"),
    ("Synthorin three units, q@example.invalid", "email"), ("Synthorin three units for pat-synth", "known_id"),
])
def test_released_text_with_an_identifier_is_held_not_sent(line, kind):
    """E0 finding A: the caller released this text, and it still does not go."""
    run, sent = run_frontier(line, encounter=EncounterIdentity("enc-synth", "pat-synth", "visit-synth"))
    assert_refused(run, sent, kind)
    row, = run.telemetry()
    assert "Quillon" not in str(row) and "1901" not in str(row) and "99102" not in str(row)


def test_identifier_in_a_released_chart_is_held_not_sent():
    assert_refused(*run_frontier(chart=Chart(allergies=("Inventedcillin per Quillon",))), "known_name")


@pytest.mark.parametrize("subject", [None, VisitDenyList(), VisitDenyList(names=("Quillon Marrowby",)), VisitDenyList(dates_of_birth=("1903-10-29",))])
def test_frontier_needs_to_know_whose_visit_it_is(subject):
    assert_refused(*run_frontier(subject=subject), "subject_unknown")


def test_a_guard_that_fails_sends_nothing(monkeypatch):
    def broken(*_):
        raise RuntimeError("fixture guard unavailable")

    monkeypatch.setattr(frontier_guard, "refusal", broken)
    assert_refused(*run_frontier(), "error")


def test_the_bytes_checked_are_the_bytes_sent(monkeypatch):
    checked = []
    real = frontier_guard.refusal
    monkeypatch.setattr(frontier_guard, "refusal", lambda outgoing, *rest: checked.append(outgoing) or real(outgoing, *rest))
    _, sent = run_frontier()
    assert len(sent) == 1 and checked[0] is sent[0]


FRONTIER_SCHEMA = {
    "chart": {
        "meds": [{"drug": str, "dose": {"amount": float, "unit": str}}],
        "allergies": [str], "problems": [str], "quoted_vitals": [str],
    },
    "draft_item": {
        "kind": str, "value": str, "cites": [int], "drug": str,
        "dose_text": str, "route": str, "frequency": str,
    },
    "cited_lines": [{"line_id": int, "role": str, "text": str}],
}


def assert_only_frontier_fields(value, schema):
    if isinstance(schema, dict):
        assert isinstance(value, dict) and set(value) == set(schema)
        for key, child in schema.items():
            assert_only_frontier_fields(value[key], child)
    elif isinstance(schema, list):
        assert isinstance(value, list) and value
        for child in value:
            assert_only_frontier_fields(child, schema[0])
    else:
        assert type(value) is schema


@pytest.mark.parametrize("disclosed", [True, False, None, 1])
def test_e0_frontier_bytes_hold_only_the_minimal_payload_fields(disclosed):
    """E0: nothing outside the v8 section 3.11 payload, at any depth, in the bytes sent."""
    outside = "OUTSIDE-SENTINEL"
    chart = Chart((ChartMedication("Example Oil", Dose(1.0, "units")),), ("Inventedcillin",),
                  ("Invented condition",), ("BP 120/80",))
    draft = Draft(
        2,
        (DRAFT.lines[0], Line(2, "clinician", f"{outside} uncited line"), Line(3, "other", f"{outside} page text")),
        (Item(f"{outside}-item", "med", dose_change_lines=(1,)),),
        chart,
        encounter=EncounterIdentity(f"{outside}-patient", f"{outside}-visit", f"{outside}-encounter"),
    )
    sent = []
    frontier = Frontier({MED: MED}, {line: line for line in draft.lines}, {chart: chart},
                        lambda _: disclosed, sent.append)
    run = run_team(draft, seats=make_seats(lead=lambda *_: [Sample(MED, 0.1)] * 3), rules=RULES, frontier=frontier,
                   subject=SUBJECT)
    if disclosed is not True:
        assert sent == []
        assert run.results[0].reason == "frontier_payload_blocked"
        return
    payload, = sent
    assert outside.encode() not in payload
    decoded = json.loads(payload)
    assert_only_frontier_fields(decoded, FRONTIER_SCHEMA)
    assert [line["line_id"] for line in decoded["cited_lines"]] == [1]
    assert run.escalation_rate == 1

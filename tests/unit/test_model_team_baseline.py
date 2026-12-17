import json
from dataclasses import asdict
from pathlib import Path

from cosmas_os.application.model_team.baseline import ExpectedVisit, VisitInput, compare

FIXTURES = Path(__file__).resolve().parents[2] / "fixtures" / "synthetic" / "model_team"


def test_twelve_substitute_visits_are_paired_and_scores_do_not_reach_the_seats():
    visits = json.loads((FIXTURES / "visits.json").read_text())
    expected = json.loads((FIXTURES / "expected.json").read_text())
    inputs = tuple(VisitInput(row["id"], tuple(row["transcript"])) for row in visits)
    assert len({visit.case_id for visit in inputs}) == len(expected) == 12
    calls = []

    def lead_fake(visit):
        calls.append(("lead", visit))
        return frozenset({visit.transcript[0].removeprefix("Patient: ").removesuffix(".")})

    def comparator_fake(visit):
        calls.append(("control", visit))
        return frozenset({"Routine follow-up"})

    scores = compare(
        [ExpectedVisit(visit, frozenset(expected[visit.case_id])) for visit in inputs],
        medgemma_26b=lead_fake,
        gpt_4_1=comparator_fake,
    )
    modified = compare(
        [ExpectedVisit(visit, frozenset({"Changed key"})) for visit in inputs],
        medgemma_26b=lead_fake,
        gpt_4_1=comparator_fake,
    )
    assert calls[:24] == calls[24:]
    assert sum(row.matched for row in scores if row.arm == "medgemma-26b-fake") == 12
    assert sum(row.unexpected for row in scores if row.arm == "gpt-4.1-fake") == 11
    assert all(row.matched == 0 for row in modified)
    assert all(asdict(row)["evidence"] == "fixture evidence, not model evidence" for row in scores)

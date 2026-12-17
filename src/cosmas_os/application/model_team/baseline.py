"""Paired fixture comparison. Expected answers are visible only to the scorer."""

from collections.abc import Callable, Iterable
from dataclasses import dataclass

EVIDENCE_LABEL = "fixture evidence, not model evidence"


@dataclass(frozen=True)
class VisitInput:
    case_id: str
    transcript: tuple[str, ...]


@dataclass(frozen=True)
class ExpectedVisit:
    visit: VisitInput
    observations: frozenset[str]


BaselineSeat = Callable[[VisitInput], frozenset[str]]


@dataclass(frozen=True)
class BaselineRow:
    case_id: str
    arm: str
    matched: int
    missed: int
    unexpected: int
    evidence: str = EVIDENCE_LABEL


def compare(
    cases: Iterable[ExpectedVisit], *, medgemma_26b: BaselineSeat, gpt_4_1: BaselineSeat
) -> tuple[BaselineRow, ...]:
    rows: list[BaselineRow] = []
    for case in cases:
        for arm, seat in (("medgemma-26b-fake", medgemma_26b), ("gpt-4.1-fake", gpt_4_1)):
            actual = seat(case.visit)
            expected = case.observations
            rows.append(BaselineRow(
                case.visit.case_id, arm, len(actual & expected),
                len(expected - actual), len(actual - expected),
            ))
    return tuple(rows)

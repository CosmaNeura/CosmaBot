"""Constrain text-only role proposals for one visit at a time."""

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from itertools import permutations
from typing import Literal

Role = Literal["clinician", "patient", "other", "unknown"]


@dataclass(frozen=True)
class Turn:
    speaker: str
    start_ms: int
    end_ms: int
    text: str
    overlapping: bool = False


@dataclass(frozen=True)
class Proposal:
    clinician: float
    patient: float
    other: float


@dataclass(frozen=True)
class LabeledTurn:
    turn: Turn
    role: Role
    proposed_role: Role = "unknown"

    @property
    def speaker_unclear(self) -> bool:
        return self.role == "unknown"

    @property
    def can_attribute_to_patient(self) -> bool:
        return self.role == "patient"


RoleProposer = Callable[[tuple[Turn, ...]], Mapping[str, Proposal]]


def label_roles(turns: Sequence[Turn], propose: RoleProposer) -> tuple[LabeledTurn, ...]:
    """Assign at most one clinician and patient; abstain on ties or weak evidence."""
    if any(turn.start_ms < 0 or turn.end_ms <= turn.start_ms for turn in turns):
        raise ValueError("Turn intervals must have positive duration and nonnegative starts")
    ordered = sorted(enumerate(turns), key=lambda entry: entry[1].start_ms)
    speakers = tuple(dict.fromkeys(turn.speaker for _, turn in ordered))[:4]
    if not speakers:
        return ()
    proposals = propose(tuple(turns))
    scores = {speaker: proposals.get(speaker, Proposal(0, 0, 0)) for speaker in speakers}
    for s in scores.values():
        if not all(0 <= value <= 1 for value in (s.clinician, s.patient, s.other)):
            raise ValueError("Role confidence must be between zero and one")

    roles: dict[str, Role] = {}
    proposed: dict[str, Role] = {}
    # Find all equally supported assignments, leaving tied speakers unknown.
    pairs = list(permutations(speakers, 2))
    if pairs:
        def strength(pair: tuple[str, str]) -> tuple[int, float]:
            clinician, patient = scores[pair[0]].clinician, scores[pair[1]].patient
            return (int(clinician >= 0.8) + int(patient >= 0.8), clinician + patient)

        best = max(map(strength, pairs))
        winners = [pair for pair in pairs if strength(pair) == best]
        for speaker, score in scores.items():
            options: set[Role] = {
                "clinician" if speaker == c else "patient" if speaker == p else "other"
                for c, p in winners
            }
            if len(options) == 1:
                proposed[speaker] = next(iter(options))
            if options == {"clinician"} and score.clinician >= 0.8:
                roles[speaker] = "clinician"
            elif options == {"patient"} and score.patient >= 0.8:
                roles[speaker] = "patient"
            elif options == {"other"} and score.other >= 0.8:
                roles[speaker] = "other"

    # An interval overlaps if another speaker is already active or starts before it ends.
    active_ends: dict[str, int] = {}
    unclear: set[int] = set()
    for index, turn in ordered:
        if any(end > turn.start_ms for speaker, end in active_ends.items() if speaker != turn.speaker):
            unclear.add(index)
        active_ends[turn.speaker] = max(active_ends.get(turn.speaker, 0), turn.end_ms)
    next_starts: dict[str, int] = {}
    for index, turn in reversed(ordered):
        if any(start < turn.end_ms for speaker, start in next_starts.items() if speaker != turn.speaker):
            unclear.add(index)
        next_starts[turn.speaker] = turn.start_ms

    return tuple(
        LabeledTurn(
            turn, "unknown" if turn.overlapping or index in unclear else roles.get(turn.speaker, "unknown"),
            proposed.get(turn.speaker, "unknown"),
        )
        for index, turn in enumerate(turns)
    )


@dataclass(frozen=True)
class RoleMetrics:
    correct_ms: int
    speech_ms: int
    correct_segments: int
    segments: int
    unknown_segments: int
    wrong_proposals: int
    wrong_segments_flagged: int
    whole_visit_swap: bool


def score_roles(labeled: Sequence[LabeledTurn], reference: Sequence[Role]) -> RoleMetrics:
    """Score fixed reference-aligned turns with no speaker permutation."""
    if len(labeled) != len(reference):
        raise ValueError("Role scoring requires one reference for every aligned turn")
    correct_ms = speech_ms = correct = unknown = wrong_proposals = wrong_flagged = 0
    core: set[tuple[Role, Role]] = set()
    for item, expected in zip(labeled, reference, strict=True):
        duration = item.turn.end_ms - item.turn.start_ms
        speech_ms += duration
        if item.role == expected:
            correct_ms += duration
            correct += 1
        unknown += item.speaker_unclear
        wrong = item.proposed_role != "unknown" and item.proposed_role != expected
        wrong_proposals += wrong
        wrong_flagged += wrong and item.speaker_unclear
        if expected in ("clinician", "patient") and item.role != "unknown":
            core.add((expected, item.role))
    return RoleMetrics(
        correct_ms, speech_ms, correct, len(labeled), unknown, wrong_proposals, wrong_flagged,
        core == {("clinician", "patient"), ("patient", "clinician")},
    )

"""Item-scoped, offline orchestration for injected synthetic model seats."""

from collections.abc import Callable, Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from math import isfinite
from statistics import median
from time import monotonic
from typing import Literal

from cosmas_os.application.fill_ticket import EncounterIdentity
from cosmas_os.application.magisterium_ethics.outbound_scan import VisitDenyList
from cosmas_os.domain.hashing import canonical_json, payload_hash

from . import frontier_guard

Kind = Literal["med", "dose", "order", "diagnosis", "allergy", "problem", "text"]
Role = Literal["patient", "clinician", "other", "unknown"]
Decision = Literal["accepted", "held", "unresolved", "rejected"]
VOTED = frozenset({"med", "dose", "order", "diagnosis"})
CLINICAL = VOTED | {"allergy", "problem"}
MEDICATION = frozenset({"med", "dose"})
CONFIDENCE_CUTOFF = 0.70  # Uncalibrated synthetic arm.
FRONTIER_BLOCKED = frozenset({
    "frontier_payload_blocked", *(f"frontier_refused_{kind}" for kind in frontier_guard.REFUSAL_KINDS),
})


@dataclass(frozen=True)
class Line:
    line_id: int
    role: Role
    text: str


@dataclass(frozen=True)
class Dose:
    amount: float
    unit: str


@dataclass(frozen=True)
class ChartMedication:
    drug: str
    dose: Dose


@dataclass(frozen=True)
class Chart:
    meds: tuple[ChartMedication, ...] = ()
    allergies: tuple[str, ...] = ()
    problems: tuple[str, ...] = ()
    quoted_vitals: tuple[str, ...] = ()


@dataclass(frozen=True)
class Item:
    item_id: str
    kind: Kind
    patient_reported: bool = False
    dose_change_lines: tuple[int, ...] = ()


@dataclass(frozen=True)
class Candidate:
    kind: Kind
    value: str
    cites: tuple[int, ...]
    drug: str = ""
    dose_text: str = ""
    route: str = ""
    frequency: str = ""

    @property
    def digest(self) -> str:
        return payload_hash(asdict(self))


@dataclass(frozen=True)
class Sample:
    candidate: Candidate
    confidence: float | None


@dataclass(frozen=True)
class Draft:
    version: int
    lines: tuple[Line, ...]
    items: tuple[Item, ...]
    chart: Chart = Chart()
    no_med_changes: bool = False
    encounter: EncounterIdentity | None = None

    @property
    def digest(self) -> str:
        return payload_hash(asdict(self))


class DraftVersions:
    def __init__(self) -> None:
        self._drafts: dict[int, Draft] = {}

    def store(self, draft: Draft) -> Draft:
        if type(draft.version) is not int or draft.version < 1:
            raise ValueError("invalid draft version")
        if len({line.line_id for line in draft.lines}) != len(draft.lines):
            raise ValueError("duplicate transcript line")
        if any(line.role not in {"patient", "clinician", "other", "unknown"} for line in draft.lines):
            raise ValueError("invalid speaker role")
        if len({item.item_id for item in draft.items}) != len(draft.items):
            raise ValueError("duplicate item")
        if any(item.kind not in CLINICAL | {"allergy", "problem", "text"} for item in draft.items):
            raise ValueError("invalid item type")
        if self._drafts.setdefault(draft.version, draft) != draft:
            raise ValueError("draft version already bound to different content")
        return draft

    def get(self, version: int) -> Draft:
        return self._drafts[version]


@dataclass(frozen=True)
class ItemInput:
    item: Item
    lines: tuple[Line, ...]
    chart: Chart


@dataclass(frozen=True)
class DoseRule:
    unit: str
    minimum: float
    maximum: float


@dataclass(frozen=True)
class Seats:
    lead: Callable[[ItemInput, str | None], Sequence[Sample]]
    route: Callable[[ItemInput, Candidate], Kind]
    extract: Callable[[ItemInput, Candidate], Candidate]
    parse_dose: Callable[[str], Dose | None]
    verify: Callable[[ItemInput, Candidate], bool]
    safe: Callable[[ItemInput, Candidate | None], bool]
    ethics_clear: Callable[[ItemInput, Candidate | None], bool | None]


@dataclass(frozen=True)
class FrontierPayload:
    chart: Chart
    draft_item: Candidate
    cited_lines: tuple[Line, ...]


@dataclass(frozen=True)
class Frontier:
    """Injected capture-only fixture adapter with explicit released representations."""

    released_items: Mapping[Candidate, Candidate]
    released_lines: Mapping[Line, Line]
    released_charts: Mapping[Chart, Chart]
    disclose_chart: Callable[[Chart], bool]
    deliver: Callable[[bytes], Sample | None]


@dataclass(frozen=True)
class Result:
    item_id: str
    draft_version: int
    decision: Decision
    candidate: Candidate | None
    candidate_hash: str | None
    binding_hash: str | None
    reason: str
    tier: Literal["team", "frontier"]
    elapsed_seconds: float
    chart_dose: Dose | None = None
    draft_dose: Dose | None = None
    drafted: bool = False
    mentioned_drugs: frozenset[str] = frozenset()


@dataclass(frozen=True)
class Run:
    draft_version: int
    draft_hash: str
    results: tuple[Result, ...]
    holds: frozenset[str]
    chart_meds: tuple[ChartMedication, ...]
    not_discussed: tuple[str, ...]
    clinical_count: int

    @property
    def escalation_rate(self) -> float:
        sent = sum(result.tier == "frontier" for result in self.results)
        return sent / self.clinical_count if self.clinical_count else 0.0

    @property
    def blocked_escalations(self) -> int:
        return sum(result.reason in FRONTIER_BLOCKED for result in self.results)

    def telemetry(self, provider_edited: frozenset[str] = frozenset()) -> tuple[dict[str, object], ...]:
        return tuple({
            "item_id": result.item_id,
            "tier": result.tier,
            "trigger": result.reason,
            "elapsed_seconds": result.elapsed_seconds,
            "provider_edited": result.item_id in provider_edited,
        } for result in self.results)


def candidate_binding(
    item_id: str, version: int, candidate_hash: str, chart_dose: Dose | None, draft_dose: Dose | None,
) -> str:
    return payload_hash({
        "item_id": item_id,
        "draft_version": version,
        "candidate_hash": candidate_hash,
        "chart_dose": asdict(chart_dose) if chart_dose is not None else None,
        "draft_dose": asdict(draft_dose) if draft_dose is not None else None,
    })


def _clear(seats: Seats, source: ItemInput, candidate: Candidate | None) -> bool:
    try:
        return seats.safe(source, candidate) is True and seats.ethics_clear(source, candidate) is True
    except Exception:  # noqa: BLE001 - unavailable guard leaves the item held
        return False


def _winner(samples: Sequence[Sample], kind: Kind) -> tuple[Candidate | None, float | None]:
    required = 3 if kind in VOTED else 1
    if len(samples) != required:
        return None, None
    for sample in samples:
        matching = [entry for entry in samples if entry.candidate == sample.candidate]
        if len(matching) >= (2 if kind in VOTED else 1):
            confidences = [entry.confidence for entry in matching]
            valid = [score for score in confidences if score is not None and isfinite(score) and 0 <= score <= 1]
            return sample.candidate, median(valid) if len(valid) == len(matching) else None
    return None, None


def _validate(
    source: ItemInput, candidate: Candidate, confidence: float | None,
    seats: Seats, rules: Mapping[str, DoseRule], *, no_med_changes: bool,
) -> tuple[str, Dose | None, Dose | None]:
    lines = {line.line_id: line for line in source.lines}
    item = source.item
    if candidate.kind != item.kind or seats.route(source, candidate) != item.kind:
        return "type_mismatch", None, None
    medication_fields = (candidate.drug, candidate.dose_text, candidate.route, candidate.frequency)
    if (
        seats.extract(source, candidate) != candidate or not candidate.value.strip()
        or (item.kind not in MEDICATION and any(medication_fields))
    ):
        return "invalid_extraction", None, None
    if not candidate.cites or len(set(candidate.cites)) != len(candidate.cites) or not set(candidate.cites) <= lines.keys():
        return "invalid_evidence", None, None
    if item.patient_reported and any(lines[line].role != "patient" for line in candidate.cites):
        return "speaker_hold", None, None
    if confidence is None or not isfinite(confidence) or not CONFIDENCE_CUTOFF <= confidence <= 1:
        return "low_confidence", None, None

    chart_dose = None
    draft_dose = None
    if item.kind in MEDICATION:
        drug = candidate.drug.casefold().strip()
        rule = rules.get(drug)
        draft_dose = seats.parse_dose(candidate.dose_text)
        if rule is None or draft_dose is None or draft_dose.unit != rule.unit or not (
            rule.minimum <= draft_dose.amount <= rule.maximum
        ) or not candidate.route.strip() or not candidate.frequency.strip():
            return "drug_or_dose_rejected", None, None
        prior = [med.dose for med in source.chart.meds if med.drug.casefold().strip() == drug]
        if len(prior) > 1:
            return "chart_conflict", None, None
        display = f"{candidate.drug} {draft_dose.amount:g} {draft_dose.unit} {candidate.route} {candidate.frequency}"
        if candidate.value != display:
            return "invalid_extraction", None, None
        chart_dose = prior[0] if prior else None
        if chart_dose != draft_dose and (
            no_med_changes or (chart_dose is not None and not set(item.dose_change_lines) & set(candidate.cites))
        ):
            return "chart_conflict", chart_dose, draft_dose

    if seats.verify(source, candidate) is not True:
        return "verifier_rejected", chart_dose, draft_dose
    return "accepted", chart_dose, draft_dose


def _frontier_payload(
    frontier: Frontier, source: ItemInput, candidate: Candidate,
) -> FrontierPayload | None:
    released = frontier.released_items.get(candidate)
    chart = frontier.released_charts.get(source.chart)
    lines = {line.line_id: line for line in source.lines}
    cites = tuple(frontier.released_lines.get(lines[line_id]) for line_id in candidate.cites if line_id in lines)
    safe_lines = tuple(line for line in cites if line is not None)
    if (
        released is None or released.kind != candidate.kind or released.cites != candidate.cites
        or tuple(line.line_id for line in safe_lines) != candidate.cites
        or chart is None or frontier.disclose_chart(chart) is not True
    ):
        return None
    return FrontierPayload(chart, released, safe_lines)


def _identifier_refusal(outgoing: bytes, subject: VisitDenyList | None, draft: Draft) -> str | None:
    try:
        return frontier_guard.refusal(outgoing, subject, draft.encounter)
    except Exception:  # noqa: BLE001 - a check that failed has cleared nothing
        return "error"


def run_team(
    draft: Draft, *, seats: Seats, rules: Mapping[str, DoseRule], frontier: Frontier | None = None,
    subject: VisitDenyList | None = None,
) -> Run:
    """Resolve each item. ``subject`` is this visit's known identifiers; without it nothing goes to the frontier.

    It must hold the patient's name and date of birth, or every frontier item is held as ``subject_unknown``.
    """
    DraftVersions().store(draft)
    results = tuple(_resolve(draft, item, seats, rules, frontier, subject) for item in draft.items)
    discussed = {drug for result in results for drug in result.mentioned_drugs}
    return Run(
        draft.version, draft.digest, results,
        frozenset(result.item_id for result in results if result.decision == "held"),
        draft.chart.meds,
        tuple(med.drug for med in draft.chart.meds if med.drug.casefold().strip() not in discussed),
        sum(item.kind in CLINICAL and result.drafted for item, result in zip(draft.items, results, strict=True)),
    )


def _resolve(
    draft: Draft, item: Item, seats: Seats, rules: Mapping[str, DoseRule], frontier: Frontier | None,
    subject: VisitDenyList | None,
) -> Result:
    start = monotonic()
    source = ItemInput(item, draft.lines, draft.chart)
    tier: Literal["team", "frontier"] = "team"
    reason = "disagreement"
    mentioned: set[str] = set()
    drafted = False
    checked_chart_dose = None
    checked_draft_dose = None

    def finish(
        decision: Decision, trigger: str, candidate: Candidate | None = None,
        chart_dose: Dose | None = None, draft_dose: Dose | None = None,
    ) -> Result:
        digest = candidate.digest if candidate is not None else None
        return Result(
            item.item_id, draft.version, decision, candidate, digest,
            candidate_binding(item.item_id, draft.version, digest, chart_dose, draft_dose)
            if digest is not None else None,
            trigger, tier, monotonic() - start, chart_dose, draft_dose, drafted, frozenset(mentioned),
        )

    if not _clear(seats, source, None):
        return finish("held", "input_guard")

    candidate = None
    fallback = None
    for revision in (False, True):
        samples = tuple(seats.lead(source, reason if revision else None))
        drafted |= bool(samples)
        for sample in samples:
            drug = sample.candidate.drug.casefold().strip()
            if drug and any(
                line.line_id in sample.candidate.cites and drug in line.text.casefold()
                for line in source.lines
            ):
                mentioned.add(drug)
        if any(not _clear(seats, source, sample.candidate) for sample in samples):
            return finish("held", "output_guard")
        candidate, confidence = _winner(samples, item.kind)
        if candidate is None:
            fallback = samples[0].candidate if samples else None
            reason = "disagreement"
            continue
        reason, chart_dose, draft_dose = _validate(
            source, candidate, confidence, seats, rules, no_med_changes=draft.no_med_changes,
        )
        checked_chart_dose, checked_draft_dose = chart_dose, draft_dose
        if reason == "accepted":
            return finish("accepted", reason, candidate, chart_dose, draft_dose)
        if reason in {"speaker_hold", "type_mismatch", "invalid_evidence", "invalid_extraction"}:
            return finish("held", reason)

    candidate = candidate or fallback
    if frontier is None or item.kind not in CLINICAL or candidate is None:
        return finish("unresolved", reason, chart_dose=checked_chart_dose, draft_dose=checked_draft_dose)
    if reason == "disagreement":
        readiness, _, _ = _validate(source, candidate, None, seats, rules, no_med_changes=draft.no_med_changes)
        if readiness != "low_confidence":
            return finish("held", "frontier_payload_blocked")
    payload = _frontier_payload(frontier, source, candidate)
    if payload is None or not _clear(seats, source, payload.draft_item):
        return finish("held", "frontier_payload_blocked")
    outgoing = canonical_json(asdict(payload)).encode("utf-8")
    refused = _identifier_refusal(outgoing, subject, draft)
    if refused is not None:
        return finish("held", f"frontier_refused_{refused}")
    answer = frontier.deliver(outgoing)
    tier = "frontier"
    if answer is None:
        return finish("unresolved", reason, chart_dose=checked_chart_dose, draft_dose=checked_draft_dose)
    if not _clear(seats, source, answer.candidate):
        return finish("held", reason)
    state, chart_dose, draft_dose = _validate(
        source, answer.candidate, answer.confidence, seats, rules, no_med_changes=draft.no_med_changes,
    )
    if state != "accepted":
        return finish("held" if state in {"speaker_hold", "type_mismatch", "invalid_evidence", "invalid_extraction"}
                      else "unresolved", reason, chart_dose=chart_dose, draft_dose=draft_dose)
    return finish("accepted", reason, answer.candidate, chart_dose, draft_dose)


VerifierArm = Literal["gemma-4-fake", "llama-3.3-fake", "nemotron-super-fake"]


def compare_verifiers(
    draft: Draft, *, seats: Seats, rules: Mapping[str, DoseRule],
    arms: Mapping[VerifierArm, Callable[[ItemInput, Candidate], bool]],
) -> dict[VerifierArm, Run]:
    """Replay identical lead responses for each offline comparison arm."""
    samples: dict[tuple[ItemInput, bool], tuple[Sample, ...]] = {}

    def replay(source: ItemInput, trigger: str | None) -> tuple[Sample, ...]:
        key = (source, trigger is not None)
        if key not in samples:
            samples[key] = tuple(seats.lead(source, trigger))
        return samples[key]

    return {
        name: run_team(draft, seats=replace(seats, lead=replay, verify=verify), rules=rules)
        for name, verify in arms.items()
    }

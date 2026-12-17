"""Evaluate medical-term candidates beside Parakeet without changing its transcript."""

import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from difflib import SequenceMatcher
from itertools import zip_longest
from typing import Literal, Protocol

from .roles import LabeledTurn

TermKind = Literal["drug", "dose", "condition"]
Choice = Literal["parakeet", "medasr", "unsure"]


@dataclass(frozen=True)
class Term:
    text: str
    kind: TermKind


@dataclass(frozen=True)
class Disagreement:
    line: int
    term_number: int
    parakeet: str
    medasr: str
    parakeet_term: Term | None
    medasr_term: Term | None
    drug_names_valid: bool


@dataclass(frozen=True)
class Vote:
    line: int
    term_number: int
    choice: Choice


@dataclass(frozen=True)
class Finding:
    disagreement: Disagreement
    choice: Choice = "unsure"


@dataclass(frozen=True)
class Arm:
    parakeet_lines: tuple[str, ...]
    findings: tuple[Finding, ...]
    source: Literal["clinician_regions", "uncut_mix", "boosted_mix", "reconcile"]
    evaluation_lines: tuple[str, ...]
    preliminary: bool = True


class Recognizers(Protocol):
    def parakeet(self, audio: bytes, *, phrases: tuple[str, ...]) -> Mapping[int, str]: ...
    def medasr(self, audio: bytes, *, six_gram: bool) -> str: ...
    def medasr_region(self, audio: bytes, start_ms: int, end_ms: int, *, six_gram: bool) -> str: ...


Align = Callable[[str, Mapping[int, str]], Mapping[int, str]]
Reconcile = Callable[[Disagreement, tuple[str, ...]], Vote]
Verify = Callable[[Disagreement, Choice], bool]


def run_pairing(
    audio: bytes,
    turns: Sequence[LabeledTurn],
    recognizers: Recognizers,
    locked_terms: Sequence[Term],
    formulary: frozenset[str],
    align_mix: Align,
    reconcile: Reconcile,
    verify: Verify,
    chart_meds: tuple[str, ...] = (),
) -> dict[str, Arm]:
    """Run P1 (two sources), P2 and P3 with the same visit and locked lexicon."""
    lexicon = {term.text.casefold(): Term(term.text.casefold(), term.kind) for term in locked_terms}
    if not lexicon or any(not term.strip() for term in lexicon) or len(lexicon) != len(locked_terms):
        raise ValueError("Locked medical terms must be nonempty and unique")
    alternatives = "|".join(re.escape(text) for text in sorted(lexicon, key=len, reverse=True))
    pattern = re.compile(rf"(?<!\w)(?:{alternatives})(?!\w)|\w+(?:['’]\w+)*")
    lines = range(1, len(turns) + 1)
    drug_names = frozenset(name.casefold() for name in formulary)
    decisions: dict[Disagreement, Finding] = {}

    def decide(diff: Disagreement) -> Finding:
        if diff not in decisions:
            votes = [reconcile(diff, chart_meds) for _ in range(3)]
            decisions[diff] = Finding(diff)
            for choice in ("parakeet", "medasr"):
                if (
                    votes.count(Vote(diff.line, diff.term_number, choice)) >= 2
                    and diff.drug_names_valid
                    and verify(diff, choice)
                ):
                    decisions[diff] = Finding(diff, choice)
                    break
        return decisions[diff]

    def compare_line(line: int, left: str, right: str) -> tuple[list[Finding], str]:
        left_tokens = pattern.findall(left.casefold())
        right_tokens = pattern.findall(right.casefold())
        findings: list[Finding] = []
        preview: list[str] = []
        same_context = True
        for tag, a, b, c, d in SequenceMatcher(None, left_tokens, right_tokens, autojunk=False).get_opcodes():
            before, after = left_tokens[a:b], right_tokens[c:d]
            if tag == "equal":
                preview.extend(before)
                continue

            # A differing ordinary word makes this edit ambiguous. Record the term evidence
            # but keep the entire original line in the score-only projection.
            same_context &= all(token in lexicon for token in (*before, *after))
            for old, new in zip_longest(before, after):
                old_term = lexicon.get(old) if old is not None else None
                new_term = lexicon.get(new) if new is not None else None
                if old_term == new_term:
                    if old is not None:
                        preview.append(old)
                    continue
                if old_term and new_term and old_term.kind != new_term.kind:
                    # An edit can contain both a drug deletion and a dose insertion.
                    changes = ((old_term, None), (None, new_term))
                else:
                    changes = ((old_term, new_term),)
                for previous, proposed in changes:
                    valid = all(
                        term.text in drug_names
                        for term in (previous, proposed) if term is not None and term.kind == "drug"
                    )
                    finding = decide(Disagreement(line, len(findings) + 1, left, right, previous, proposed, valid))
                    findings.append(finding)
                    selected = proposed if finding.choice == "medasr" else previous
                    if selected is not None:
                        preview.append(selected.text)
        changed = any(finding.choice == "medasr" for finding in findings)
        return findings, " ".join(preview) if same_context and changed else left

    def compare(
        left: Mapping[int, str], right: Mapping[int, str]
    ) -> tuple[tuple[Finding, ...], tuple[str, ...]]:
        findings: list[Finding] = []
        preview: list[str] = []
        for line in lines:
            if line in right:
                flags, text = compare_line(line, left[line], right[line])
                findings.extend(flags)
                preview.append(text)
            else:
                preview.append(left[line])
        return tuple(findings), tuple(preview)

    base = recognizers.parakeet(audio, phrases=())
    boosted = recognizers.parakeet(audio, phrases=tuple(sorted(name.upper() for name in drug_names)))
    uncut = recognizers.medasr(audio, six_gram=True)
    mix = align_mix(uncut, base)
    boosted_mix = align_mix(uncut, boosted)
    for output in (base, boosted, mix, boosted_mix):
        if output.keys() != set(lines):
            raise ValueError("Recognizer must provide every diarized line; use empty text for silence")
    regions = {
        line: recognizers.medasr_region(audio, item.turn.start_ms, item.turn.end_ms, six_gram=True)
        for line, item in enumerate(turns, 1) if item.role == "clinician"
    }
    region_flags, _ = compare(base, regions)
    mix_flags, _ = compare(base, mix)
    boost_flags, reconcile_preview = compare(boosted, boosted_mix)
    base_lines = tuple(base[line] for line in lines)
    boosted_lines = tuple(boosted[line] for line in lines)
    return {
        "P1-regions": Arm(base_lines, region_flags, "clinician_regions", base_lines),
        "P1-mix": Arm(base_lines, mix_flags, "uncut_mix", base_lines),
        "P2": Arm(boosted_lines, boost_flags, "boosted_mix", boosted_lines),
        "P3": Arm(boosted_lines, boost_flags, "reconcile", reconcile_preview),
    }

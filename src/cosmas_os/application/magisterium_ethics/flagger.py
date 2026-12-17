"""Local ethics flagger: recall-biased keyword lexicon (§3.12 front door)."""

from __future__ import annotations

from dataclasses import dataclass

from .topics import TOPIC_CODES, TOPIC_KEYWORDS


@dataclass(frozen=True)
class FlagResult:
    flagged: bool
    topic_codes: tuple[str, ...]
    matched_terms: tuple[str, ...]


# Look-alike phrases: an exclusion may only suppress the matched span, never the
# whole note. Other keyword hits outside those spans still flag.
_LOOKALIKE_EXCLUSIONS: frozenset[str] = frozenset(
    {
        "spontaneous abortion",
        "ligation of a bleeding",
        "menopause hormone",
        "blood donation history",
        "prenatal glucose",
        "no hastening of death",
    }
)


def _exclusion_spans(haystack: str) -> list[tuple[int, int]]:
    spans: list[tuple[int, int]] = []
    for phrase in _LOOKALIKE_EXCLUSIONS:
        start = 0
        while True:
            idx = haystack.find(phrase, start)
            if idx < 0:
                break
            spans.append((idx, idx + len(phrase)))
            start = idx + len(phrase)
    return spans


def _covered(index: int, end: int, spans: list[tuple[int, int]]) -> bool:
    """True when the entire [index, end) match lies inside some exclusion span."""
    for left, right in spans:
        if index >= left and end <= right:
            return True
    return False


def flag_content(text: str, *, planned_actions: list[str] | None = None) -> FlagResult:
    """Mark items that touch a flag topic.

    Recall-biased: a keyword lexicon hit (including abbreviations) flags the item.
    When unsure (ambiguous overlap), flags. Does not call any model.
    """
    haystack = " ".join([text or "", *(planned_actions or [])]).lower()
    spans = _exclusion_spans(haystack)
    topics: list[str] = []
    terms: list[str] = []
    for code in TOPIC_CODES:
        for term in TOPIC_KEYWORDS[code]:
            start = 0
            while True:
                idx = haystack.find(term, start)
                if idx < 0:
                    break
                end = idx + len(term)
                start = end
                if _covered(idx, end, spans):
                    continue
                if code not in topics:
                    topics.append(code)
                if term not in terms:
                    terms.append(term)
                break
    return FlagResult(
        flagged=bool(topics),
        topic_codes=tuple(topics),
        matched_terms=tuple(terms),
    )

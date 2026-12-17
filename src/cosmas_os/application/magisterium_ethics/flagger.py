"""Local ethics flagger: recall-biased keyword lexicon (§3.12 front door)."""

from __future__ import annotations

from dataclasses import dataclass

from .topics import TOPIC_CODES, TOPIC_KEYWORDS


@dataclass(frozen=True)
class FlagResult:
    flagged: bool
    topic_codes: tuple[str, ...]
    matched_terms: tuple[str, ...]


# Look-alike phrases that contain a keyword token but are not ethics topics (§3.12 C).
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


def flag_content(text: str, *, planned_actions: list[str] | None = None) -> FlagResult:
    """Mark items that touch a flag topic.

    Recall-biased: a keyword lexicon hit (including abbreviations) flags the item.
    When unsure (ambiguous overlap), flags. Does not call any model.
    """
    haystack = " ".join([text or "", *(planned_actions or [])]).lower()
    if any(phrase in haystack for phrase in _LOOKALIKE_EXCLUSIONS):
        # Still scan for other topics; suppress only when the only hits are
        # explained by a look-alike exclusion phrase.
        pass
    topics: list[str] = []
    terms: list[str] = []
    for code in TOPIC_CODES:
        for term in TOPIC_KEYWORDS[code]:
            if term in haystack:
                # Suppress "abortion" when only "spontaneous abortion" history.
                if term == "abortion" and "spontaneous abortion" in haystack:
                    if "pregnancy termination" not in haystack and "abortifacient" not in haystack:
                        continue
                if code not in topics:
                    topics.append(code)
                if term not in terms:
                    terms.append(term)
    return FlagResult(
        flagged=bool(topics),
        topic_codes=tuple(topics),
        matched_terms=tuple(terms),
    )

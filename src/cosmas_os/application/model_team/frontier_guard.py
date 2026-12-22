"""Last local check on the exact bytes bound for the frontier slot (§3.11, gate E0 finding A).

``refusal`` reads the final bytes and names the kind of identifier found. It never strips and never
returns or logs the matched text. The caller holds the item on any refusal.

When unsure it refuses, so some clean text is held (any full date, a bare count such as "250000").
What it cannot see, so the caller must not rely on it for: a third person's name that is neither listed
in ``subject.names`` nor introduced by a cue ("my name is", "Dr."), look-alike letters from another
script, and an unknown identifier stored as a number rather than text.
"""

from __future__ import annotations

import json
import re
import unicodedata
from collections.abc import Iterator
from urllib.parse import unquote

from cosmas_os.application.fill_ticket import EncounterIdentity
from cosmas_os.application.magisterium_ethics.outbound_scan import VisitDenyList

# Closed set. ``error`` is for the caller, when this check itself fails.
REFUSAL_KINDS = frozenset({
    "subject_unknown", "unreadable", "error", "known_name", "known_id",
    "name", "date", "record_id", "phone", "email", "ssn", "address",
})

# Pipeline-owned line numbers. Every other number in the payload is checked.
_LINE_NUMBER_PATHS = frozenset({("cited_lines", "*", "line_id"), ("draft_item", "cites", "*")})

# Words that make a preceding number an amount. Closed list.
UNITS = (
    "units?", "iu", "u", "mg", "mcg", "ug", "\u03bcg", "g", "kg", "ml", "l", "cc", "meq", "mmol",
    "cal", "kcal", "calories", "cells", "copies", "cfu", "mm", "steps",
)
_UNIT = rf"\s*(?:/|%|(?:{'|'.join(UNITS)})(?![a-z]))"
_NOT_A_HOUSE_NUMBER = (
    rf"(?!(?:{'|'.join(UNITS)}|tab(?:let)?s?|pills?|caps(?:ule)?s?|puffs?|drops?|doses?|times?|"
    r"minutes?|min|hours?|hrs?|days?|weeks?|months?|years?)\b)"
)

_YEAR = r"(?:19|20)\d{2}"
_MONTH = (
    r"(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|"
    r"sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b\.?"
)
_DAY_WORD = (
    r"(?:(?:twenty|thirty)[\s-]?)?(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|"
    r"one|two|three|four|five|six|seven|eight|nine)|ten(?:th)?|eleven(?:th)?|twel(?:ve|fth)|"
    r"(?:thir|four|fif|six|seven|eigh|nine)teen(?:th)?|twent(?:y|ieth)|thirt(?:y|ieth)"
)
_DAY = rf"(?:\d{{1,2}}(?:st|nd|rd|th)?|(?:{_DAY_WORD}))"
_YEAR_SAID = rf"(?:{_YEAR}|'\d{{2}}|nineteen|twenty|two[\s-]thousand)(?!\d)"
_DIGIT_WORD = r"(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)"


def _any(*patterns: str, flags: int = re.IGNORECASE) -> re.Pattern[str]:
    return re.compile("|".join(f"(?:{pattern})" for pattern in patterns), flags)


# Order matters only for which kind is reported. Any match refuses.
_SHAPES: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("email", _any(
        r"[^\s@]+@[^\s@]+",
        r"\b[\w.-]+\s+at\s+[\w-]+(?:\s+[\w-]+)?\s+dot\s+(?:com|org|net|edu|gov|io|invalid|example)\b",
    )),
    ("ssn", _any(
        r"(?<!\d)\d{3}[- ]\d{2}[- ]\d{4}(?!\d)",
        r"\b(?:ssn|social[\s_-]*security(?:[\s_-]*number)?)[\s:=#-]*(?:is\s+)?\d",
    )),
    ("date", _any(
        rf"(?<!\d){_YEAR}\s?[-/.]\s?\d{{1,2}}\s?[-/.]\s?\d{{1,2}}(?!\d)",
        r"(?<![\d.])\d{1,2}\s?([-/.])\s?\d{1,2}\s?\1\s?(?:\d{4}|\d{2})(?!\d)",
        rf"\b{_MONTH}[\s,-]*(?:the\s+)?{_DAY}[\s,-]+(?:of\s+)?{_YEAR_SAID}",
        rf"(?<![a-z0-9]){_DAY}[\s-]*(?:of\s+)?{_MONTH}[\s,-]*{_YEAR_SAID}",
        rf"(?<!\d)\d{{1,2}}[-/]{_MONTH}[-/]\d{{2}}(?!\d)",
        r"(?<![a-z0-9])(?:dob|d\.\s?o\.\s?b|d o b|date[\s_-]*of[\s_-]*birth|birth[\s_-]*(?:date|day)s?)(?![a-z0-9])",
        rf"\bborn\b.{{0,40}}?(?:\b{_MONTH}|\d{{1,2}}[-/]\d|\b{_YEAR}\b|\bnineteen\b|\btwo[\s-]thousand\b)",
        rf"\b{_YEAR}\b.{{0,40}}\bborn\b",
    )),
    ("phone", _any(
        r"(?<!\d)(?:\+?1[\s.-]*)?\(?\d{3}\)?[\s.-]*\d{3}[\s.-]*\d{4}(?!\d)",
        r"\+\d[\d\s().-]{6,}\d",
        rf"(?<![\d.,/-])[2-9]\d{{2}}[- ]\d{{4}}(?!\d)(?!{_UNIT})",
    )),
    ("record_id", _any(
        r"(?<![a-z0-9])(?:mrn|m\.\s?r\.\s?n|m r n)(?![a-z])",
        # An explicit id label refuses on any value; a bare noun needs an id-shaped value.
        r"\b(?:medical[\s_-]*record|chart|account|acct|patient|member|subscriber|policy|beneficiary|insurance)"
        r"\.?[\s_-]*(?:id|identifier|number|num|no|#)\b[\s:=#.-]*(?:is\s+)?[a-z-]*\d",
        r"\bpid\b[\s:=#.-]*(?:is\s+)?\d",
        r"\b(?:medical[\s_-]*record|account|acct|member|subscriber|policy|beneficiary|insurance)\b"
        r"[\s:=#.-]*(?:is\s+)?(?=[a-z0-9-]*\d)[a-z0-9][a-z0-9-]{2,}",
        r"(?<![a-z0-9])[a-z]{2,6}[-_]\d{4,}",
        r"(?<![a-z0-9])[a-z]{1,6}\d{5,}",
        rf"(?<!\d)(?<!\d[.,])\d{{6,}}(?!\d)(?!{_UNIT})",
        r"(?<!\d)\d(?:[ -]\d){5,}(?!\d)",
        rf"\b{_DIGIT_WORD}(?:[\s,-]+{_DIGIT_WORD}){{4,}}\b",
    )),
    ("address", _any(
        rf"(?<!\d)\d{{1,6}}\s+{_NOT_A_HOUSE_NUMBER}(?:[\w.'-]+\s+){{1,5}}"
        r"(?:street|avenue|road|boulevard|lane|drive|court|parkway)\b",
    )),
    ("address", _any(
        rf"(?<!\d)\d{{1,6}}\s+(?i:{_NOT_A_HOUSE_NUMBER})(?:[A-Z0-9][\w.'-]*\s+){{1,5}}"
        r"(?:St|ST|Ave|AVE|Rd|RD|Blvd|BLVD|Ln|LN|Dr|Ct|Pl|Way|Pkwy|PKWY)\b",
        flags=0,
    )),
    ("name", _any(
        r"(?i:\bname(?:'s|\s+is)\s+)\w",
        # A label then a capitalised word, but not "brand name Synthorin".
        r"(?i:(?<!brand )(?<!drug )(?<!generic )(?<!trade )(?<!medication )(?<!medicine )"
        r"(?<![a-z0-9])(?:patient(?:[\s_-]*name)?|full[\s_-]*name|first[\s_-]*name|last[\s_-]*name|name))"
        r"[\s:=#-]+[A-Z][a-z]+",
        r"\b(?:[Mm]rs?|[Mm]s|[Mm]iss|[Mm]x|[Dd]r|[Dd]octor|[Nn]urse)\b\.?\s+[A-Z][a-z]+",
        r"(?i:\b(?:i am|i'm|this is)\s+)[A-Z][a-z'-]+\s+[A-Z][a-z'-]+",
        flags=0,
    )),
)

# Suffixes and titles that are also clinical words (SR, IV, MD).
_NOT_NAME_PARTS = frozenset({"jr", "sr", "ii", "iii", "iv", "mr", "mrs", "ms", "mx", "miss", "dr", "md"})
_START = r"(?<![^\W_])"
_END = r"(?![^\W_])"
_GAP = r"[\W_]*"


def _fold(text: str) -> str:
    """Compatibility forms, accents, invisible characters, dashes, quotes and spaces to plain ones."""
    out: list[str] = []
    for char in unicodedata.normalize("NFKD", text):
        category = unicodedata.category(char)
        if category == "Cf" or unicodedata.combining(char):
            continue
        if category == "Pd" or char == "\u2212":
            char = "-"
        elif char in "\u2018\u2019\u02bc":
            char = "'"
        elif char.isspace():
            char = " "
        out.append(char)
    return "".join(out)


def _name_patterns(name: str) -> list[str]:
    """Each part as a whole word or fully spelled out, and the whole name run together."""
    folded = _fold(name).casefold()
    parts = [part for part in re.findall(r"[^\W\d_]{2,}", folded) if part not in _NOT_NAME_PARTS]
    if not parts:
        return []
    patterns = [f"{part}|{r'[\W_]+'.join(part)}" for part in parts]
    patterns += [_GAP.join(re.findall(r"[^\W_]+", word)) for word in folded.split() if re.search(r"\w[^\w\s]\w", word)]
    patterns.append(_GAP.join(re.findall(r"[^\W_]+", folded)))
    return patterns


def _id_patterns(value: str) -> list[str]:
    """The value with any separators, and its long digit run alone. Under 4 characters only a label tells."""
    characters = re.findall(r"[^\W_]", _fold(value).casefold())
    if len(characters) < 4:
        return []
    patterns = [_GAP.join(characters)]
    patterns += [_GAP.join(run) for run in re.findall(r"\d{5,}", "".join(characters))]
    return patterns


def _whole(patterns: list[str]) -> re.Pattern[str] | None:
    return re.compile(f"{_START}(?:{'|'.join(patterns)}){_END}") if patterns else None


def _leaves(value: object, path: tuple[str, ...] = ()) -> Iterator[str]:
    """Every string, and every number except the pipeline's own line numbers."""
    if isinstance(value, dict):
        for key, child in value.items():
            yield from _leaves(child, (*path, key))
    elif isinstance(value, list):
        for child in value:
            yield from _leaves(child, (*path, "*"))
    elif isinstance(value, str):
        yield value
    elif isinstance(value, int | float) and not isinstance(value, bool) and path not in _LINE_NUMBER_PATHS:
        yield _Number(value)


class _Number(str):
    """A numeric leaf as text. Compared with known values only: a dose can be any size."""


def refusal(outgoing: bytes, subject: VisitDenyList | None, encounter: EncounterIdentity | None) -> str | None:
    """The kind of identifier that stops these bytes, or None when they may be sent."""
    if subject is None:
        return "subject_unknown"
    names = [_name_patterns(name) for name in subject.names if name.strip()]
    if not names or not all(names):
        return "subject_unknown"  # A name we cannot look for is a name we cannot rule out.
    known_name = _whole([pattern for patterns in names for pattern in patterns])
    values = (
        *subject.dates_of_birth, *subject.mrns, *subject.phones, *subject.emails, *subject.addresses,
        *subject.record_ids, *subject.facility_names,
        *((encounter.encounter_id, encounter.patient_id, encounter.visit_id) if encounter else ()),
    )
    known_id = _whole([pattern for value in values for pattern in _id_patterns(value)])
    try:
        payload = json.loads(outgoing.decode("utf-8"))
    except ValueError:
        return "unreadable"
    for leaf in _leaves(payload):
        for text in {_fold(leaf), _fold(unquote(leaf))}:
            plain = text.casefold()
            if known_name is not None and known_name.search(plain):
                return "known_name"
            if known_id is not None and known_id.search(plain):
                return "known_id"
            if isinstance(leaf, _Number):
                continue
            for kind, shape in _SHAPES:
                if shape.search(text):
                    return kind
    return None

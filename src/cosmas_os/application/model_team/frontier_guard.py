"""Last local check on the exact bytes bound for the frontier slot (§3.11, gate E0 finding A).

``refusal`` reads the final bytes and names the kind of identifier found. It never strips and never
returns or logs the matched text. The caller holds the item on any refusal.

When unsure it refuses, so some clean text is held (any full date, a bare count such as "250000").

Known limits. What it cannot see, so the caller must not rely on it for:
- a third person's name that is neither listed in ``subject.names`` nor introduced by a cue ("my name is",
  "Name:", "Dr. Capitalised"); a listed name misspelled ("Quilon"), joined to an initial ("qmarrowby"), or
  with a digit or look-alike letter swapped in;
- a birthday other than the patient's said without a four-digit year or a cue ("february third forty eight",
  "Feb 3"), and the patient's own as a bare "2/3". The patient's own is otherwise caught because nothing is
  sent unless ``subject.dates_of_birth`` lists it in a format ``_birthday_patterns`` reads;
- a two-digit year in plain numbers split by spaces ("02 03 01"), "01 Feb 3", a misspelled month, or a
  two-digit year straight before a unit or a decimal ("Feb 3 01 percent");
- a record number under 5 digits without a label; under 7 digits in groups without a record word
  ("123-456", "12-34-56"); in two-digit groups split by spaces or dots ("12 34 56 78"); split by a dot, a
  slash or several characters ("1234.5678", "chart 1234/5678", "1234 - 5678"); that reads as years
  ("1990-2005"), as a year and a reading ("2015 987", "2015 980 650") or as an amount ("1234-5678 mg",
  "123 456 789 mg"); or, straight before a dose, that is
  two groups with no four-digit one ending in 1-4 or 6-9 ("chart 123-456 2 units", "1235-4565 2 units",
  "chart 2018 779 2 units"), or three or more that all end in 0 or 5, without a record word
  ("120 345 780 2 units");
- unusual phone groupings ("555/014/2233"), and an unknown identifier stored as a number.
"""

from __future__ import annotations

import json
import re
import unicodedata
from collections.abc import Iterator
from datetime import date, datetime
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
    "cal", "kcal", "calories?", "cells", "copies", "cfu", "mm", "steps", "lbs?", "pounds?", "bpm", "mmhg", "percent",
)
_UNIT = rf"\s*(?:/|%|(?:{'|'.join(UNITS)})(?![a-z]))"
_AMOUNT_WORD = (
    rf"(?:{'|'.join(UNITS)}|tab(?:let)?s?|pills?|caps(?:ule)?s?|puffs?|drops?|doses?|times?|"
    r"minutes?|min|hours?|hrs?|days?|weeks?|months?|years?)\b"
)
_NOT_A_HOUSE_NUMBER = rf"(?!{_AMOUNT_WORD})"
_AMOUNT = rf"(?:{_UNIT}|\s*{_AMOUNT_WORD})"
# Not a dose or duration, nor the start of one: "10 mg", "12.5 mg", "10-20 mg", "10-20 3 times".
_NOT_AN_AMOUNT = rf"(?!\.\d)(?!(?:-\d+(?:[ -]\d+)*(?:\.\d+)?)?{_AMOUNT})"

# A laboratory count, whose result needs no unit to be recognised as one.
_COUNT_RESULT = re.compile(
    r"\b(?:wbc|rbc|plt|platelets?|anc|alc|ck|cpk|bnp|hcg|afp|ferritin|viral load|white count)"
    r"(?: count)?(?: (?:was|is|of|at))?[ :]{1,2}\d{5,6}(?!\d)", re.IGNORECASE,
)

_YEAR = r"(?:19|20)\d{2}"
_MONTH = (
    r"(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|"
    r"sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?![a-z])\.?"
)
_MONTH_NUMBER = r"(?:0?[1-9]|1[0-2])"
_DAY_NUMBER = r"(?:0?[1-9]|[12]\d|3[01])"
_SEP = r"[\s,./\\|_-]"
_DAY_WORD = (
    r"(?:(?:twenty|thirty)[\s-]?)?(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|"
    r"one|two|three|four|five|six|seven|eight|nine)|ten(?:th)?|eleven(?:th)?|twel(?:ve|fth)|"
    r"(?:thir|four|fif|six|seven|eigh|nine)teen(?:th)?|twent(?:y|ieth)|thirt(?:y|ieth)"
)
_DAY = rf"(?:\d{{1,2}}(?:st|nd|rd|th)?|(?:{_DAY_WORD}))"
_YEAR_SAID = rf"(?:{_YEAR}|'\d{{2}}|nineteen|twenty|two[\s-]thousand)(?!\d)"
# Several years in a row are a span of time: 1990-2005.
_NOT_YEARS = rf"(?!{_YEAR}(?:[ -]{_YEAR})+(?!\d))"
_RECORD_WORD = (
    r"\b(?:record|rec|chart|account|acct|hospital|file|case|visit|encounter|claim|accession|specimen|number)"
    r"[\s:=#.-]{0,5}(?:is\s+)?"
)
_DOMAIN_END = r"(?:com|org|net|edu|gov|io|co|us|uk|health|invalid|example)"
_DIGIT_WORD = r"(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)"


_NOT_A_DRUG_NAME = r"(?<!brand )(?<!drug )(?<!generic )(?<!trade )(?<!medication )(?<!medicine )"


def _any(*patterns: str, flags: int = re.IGNORECASE) -> re.Pattern[str]:
    return re.compile("|".join(f"(?:{pattern})" for pattern in patterns), flags)


# Order matters only for which kind is reported. Any match refuses.
_SHAPES: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("email", _any(
        # The part before the sign is not matched, so a long unbroken token costs linear time.
        r"[^\s@]@[^\s@]",
        r"@\s*[\w-]{1,63}\s*\.\s*[a-z]",
        rf"\bat\b\W{{0,3}}[\w-]{{1,63}}(?:[ .][\w-]{{1,63}})?(?:\.|\W{{1,3}}dot\W{{1,3}}){_DOMAIN_END}\b",
    )),
    ("ssn", _any(
        r"(?<!\d)\d{3}[- ]\d{2}[- ]\d{4}(?!\d)",
        r"\b(?:ssn|social[\s_-]*security(?:[\s_-]*number)?)[\s:=#-]*(?:is\s+)?\d",
    )),
    ("date", _any(
        # Numbers only: year first, year last, then a two-digit year between matching separators.
        rf"(?<!\d){_YEAR}\s?(?P<iso>{_SEP})\s?\d{{1,2}}\s?(?P=iso)\s?\d{{1,2}}(?!\d)",
        rf"(?<![\d.])\d{{1,2}}{_SEP}+\d{{1,2}}{_SEP}+{_YEAR}(?!\d)",
        rf"(?<![\d.])(?:{_MONTH_NUMBER}\s?(?P<mdy>[-/.])\s?{_DAY_NUMBER}\s?(?P=mdy)|{_DAY_NUMBER}\s?(?P<dmy>[-/.])\s?{_MONTH_NUMBER}\s?(?P=dmy))"
        r"\s?\d{2}(?!\d)",
        # Month names in any order, touching or not: 03FEB1901, Feb 3rd 1901, 1901-Feb-03, 3-Feb-01.
        rf"(?<![a-z]){_MONTH}{_SEP}*(?:the\s+)?{_DAY}{_SEP}*(?:of\s+)?{_YEAR_SAID}",
        rf"(?:(?<!\d)(?=\d)|(?<![a-z0-9])){_DAY}{_SEP}*(?:of\s+)?{_MONTH}{_SEP}*{_YEAR_SAID}",
        rf"(?<!\d){_YEAR}{_SEP}*{_MONTH}{_SEP}*{_DAY}(?![\da-z])",
        # The same with a two-digit year: 3 Feb, 01 and Feb-03-01 and FEB0301 (but not March 2024).
        rf"(?<![a-z0-9])\d{{1,2}}(?:st|nd|rd|th)?{_SEP}*(?:of\s+)?{_MONTH}{_SEP}*(?:of\s+)?\d{{2}}(?!\d){_NOT_AN_AMOUNT}",
        rf"(?<![a-z]){_MONTH}{_SEP}*(?:the\s+)?{_DAY}{_SEP}+(?:of\s+)?\d{{2}}(?!\d){_NOT_AN_AMOUNT}",
        rf"(?<![a-z]){_MONTH}(?!{_YEAR})\d{{4}}(?!\d){_NOT_AN_AMOUNT}",
        r"(?<![a-z0-9])(?:dob|d[\s.-]{1,2}o[\s.-]{1,2}b|b-?day|date[\s_-]*of[\s_-]*birth|birth[\s_-]*(?:date|day)s?)(?![a-z0-9])",
        rf"\bborn(?![a-z]).{{0,40}}?(?:(?<![a-z]){_MONTH}|\d{{1,2}}[-/]\d|(?<!\d){_YEAR}(?!\d)|\bnineteen\b|\btwo[\s-]thousand\b)",
        rf"(?<!\d){_YEAR}(?!\d).{{0,40}}\bborn\b",
    )),
    ("phone", _any(
        r"(?<!\d)(?:\+?1[\s.-]*)?\(?\d{3}\)?[\s.-]*\d{3}[\s.-]*\d{4}(?!\d)",
        r"\+\d[\d\s().-]{6,}\d",
        rf"(?<![\d.,/-])[2-9]\d{{2}}[-. ]\d{{4}}(?!\d)(?!{_UNIT})",
        r"(?<!\d)0\d(?:[ .]\d{2}){4}(?!\d)",
    )),
    ("record_id", _any(
        r"(?<![a-z0-9])(?:mrn|m\.\s?r\.\s?n|m r n)(?![a-z])",
        # An explicit id label refuses on any value; a bare noun needs an id-shaped value.
        r"\b(?:record|rec|chart|account|acct|patient(?:'s)?|pt|person|identification|accession|specimen|member|subscriber|policy|beneficiary|insurance|hospital|"
        r"clinic|health|file|case|visit|encounter|claim|emr|ehr|id)"
        r"\.?[\s_-]{0,3}(?:(?:id|identifier|number|num|no)\b|#)[\s:=#.-]{0,5}(?:is\s+)?[a-z-]{0,10}\d",
        r"\bpid\b[\s:=#.-]*(?:is\s+)?\d",
        r"\b(?:medical[\s_-]*record|id|identifier|emr|ehr|account|acct|member|subscriber|policy|beneficiary|insurance)\b"
        r"[\s:=#.-]*(?:is\s+)?(?=[a-z0-9-]{0,40}\d)[a-z0-9][a-z0-9-]{2}",
        r"(?<![a-z0-9])[a-z]{1,6}[-_]\d{4,}",
        r"\b(?:record|rec|chart|patient|pt|hospital|file|case|visit|encounter|claim|accession|specimen)\s?[:=#]\s?"
        rf"[a-z-]{{0,10}}\d{{4}}(?!{_UNIT})",
        rf"(?<!\d)(?<!\d[.,])\d{{5,}}(?!\d)(?!{_UNIT})",
        r"(?<!\d)\d(?:[ -]\d){5,}(?!\d)",
        rf"\b{_DIGIT_WORD}(?:[\s,-]+{_DIGIT_WORD}){{4,}}\b",
        r"\bmr\s?#\s?\d",
        # Digit groups after a record word or a letter prefix: chart 12-34-56, SYN-123-456. Without either,
        # see _grouped_record_number. ``(?>`` keeps a run whole, so its last group cannot be dropped to match.
        rf"(?:{_RECORD_WORD}|\b(?:patient|pt)\s?[:=#]\s?)[a-z-]{{0,10}}"
        rf"{_NOT_YEARS}(?:(?=(?:\d[-_.,]?){{5}})|(?=(?:\d[ _.,-]?){{6}}))"
        rf"(?>\d+(?:[ _.,-]\d+)+){_NOT_AN_AMOUNT}",
        # The same straight before a dose: chart 12-34-56 2 units. Two groups could be a range.
        rf"{_RECORD_WORD}[a-z-]{{0,10}}(?>\d+(?:-\d+){{2,}}) \d",
        rf"(?<![a-z0-9])[a-z]{{1,6}}[-_](?=(?:\d[-_]?){{5}})(?>\d+(?:[-_]\d+)+){_NOT_AN_AMOUNT}",
    )),
    ("address", _any(
        rf"(?<!\d)\d{{1,6}}\s+{_NOT_A_HOUSE_NUMBER}(?:[\w.'-]+\s+){{1,5}}"
        r"(?:street|avenue|road|boulevard|lane|drive|court|parkway|st|ave|blvd|rd)\b",
    )),
    ("address", _any(
        rf"(?<!\d)\d{{1,6}}\s+(?i:{_NOT_A_HOUSE_NUMBER})(?:[A-Z0-9][\w.'-]*\s+){{1,5}}"
        r"(?:Ln|LN|Dr|Ct|Pl|Place|PLACE|Circle|CIRCLE|Terrace|TERRACE|Way|Pkwy|PKWY)\b",
        flags=0,
    )),
    ("name", _any(
        r"(?i:\bname(?:'s|\s+is)\s+)\w",
        rf"(?i:{_NOT_A_DRUG_NAME}\bname\s*[:=]\s*)\w",
        # A label then a capitalised word, but not "brand name Synthorin".
        rf"(?i:{_NOT_A_DRUG_NAME}"
        r"(?<![a-z0-9])(?:patient(?:[\s_-]*name)?|full[\s_-]*name|first[\s_-]*name|last[\s_-]*name|name))"
        r"[\s:=#-]+[A-Z][a-z]+",
        r"\b(?:[Mm]rs?|[Mm]s|[Mm]iss|[Mm]x|[Dd]r|[Dd]octor|[Nn]urse)\b\.?\s+[A-Z][\w'-]+",
        r"\b(?:MRS?|DR)\b\.?\s+[A-Z]{3,}",
        r"(?i:\b(?:i am|i'm|this is)\s+)[A-Z][a-z'-]+\s+[A-Z][a-z'-]+",
        flags=0,
    )),
)

_DIGIT_GROUPS = re.compile(r"(?<!\d)\d+(?:[ -]\d+)+")
# Three or more groups after a record word or a letter prefix, then another number, such as a dose.
_LABELLED_GROUPS_THEN_NUMBER = re.compile(
    rf"(?:{_RECORD_WORD}[a-z-]{{0,10}}|\b(?:patient|pt)\s?[:=#]\s?[a-z-]{{0,10}}|(?<![a-z0-9])[a-z]{{1,6}}[-_])"
    rf"(\d+(?:[ _.,-]\d+){{2,}}) \d", re.IGNORECASE,
)
_OWNS_NEXT_DIGITS = re.compile(rf"(?:(?<![a-z]){_MONTH} ?|\d\.|\b(?:sp)?o)\Z", re.IGNORECASE)
_AMOUNT_NEXT = re.compile(rf"[.,]\d|{_AMOUNT}", re.IGNORECASE)

# Suffixes and titles that are also clinical words (SR, IV, MD).
_NOT_NAME_PARTS = frozenset({"jr", "sr", "ii", "iii", "iv", "mr", "mrs", "ms", "mx", "miss", "dr", "md"})
_START = r"(?<![^\W_])"
_END = r"(?![^\W_])"
# Names end at a digit too: Quillon2 is still Quillon.
_NAME_START = r"(?<![^\W\d_])"
_NAME_END = r"(?![^\W\d_])"
_ORDINALS = (
    "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "eleventh",
    "twelfth", "thirteenth", "fourteenth", "fifteenth", "sixteenth", "seventeenth", "eighteenth", "nineteenth",
    "twentieth", "twenty first", "twenty second", "twenty third", "twenty fourth", "twenty fifth", "twenty sixth",
    "twenty seventh", "twenty eighth", "twenty ninth", "thirtieth", "thirty first",
)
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


def _is_odd(group: str) -> bool:
    """Not a year, and not round as doses, ranges and many readings are."""
    return group[-1] not in "05" and not re.fullmatch(_YEAR, group)


def _grouped_record_number(text: str) -> bool:
    """A record number in digit groups with no record word: 1234-5678, 12-345-678, 1234 5678 2 units.

    Ranges and lists of readings are digit groups too, so seven digits are needed, and a number that
    belongs to a dose or a duration ("400-600 3 times daily") is set aside before the rest is judged.
    Three groups or more before a dose may be readings or a record number. Those are refused unless round.
    """
    for labelled in _LABELLED_GROUPS_THEN_NUMBER.finditer(text):
        if len(re.findall(r"\d", labelled[1])) >= 6:
            return True
    for run in _DIGIT_GROUPS.finditer(text):
        # Hyphens bind tighter than spaces: "1234-5678 2-3" is [1234, 5678] then [2, 3].
        chains = [chain.split("-") for chain in run[0].split(" ")]
        if len(chains[0]) == 1 and len(chains[0][0]) <= 2 and _OWNS_NEXT_DIGITS.search(
            text[max(0, run.start() - 12):run.start()]
        ):
            chains.pop(0)  # The 3 of "Feb 3 400-600", the 6 of "98.6 100-110", the 2 of "SpO2 98".
        before_amount = _AMOUNT_NEXT.match(text, run.end()) is not None
        if before_amount:
            chains.pop()
        if len(chains) > 1 and all(re.fullmatch(_YEAR, group) for group in chains[0]):
            rest = [group for chain in chains[1:] for group in chain]
            if len(rest[0]) <= 3 and (len(rest) == 1 or not any(map(_is_odd, rest))):
                chains.pop(0)  # "in 2019 140 over 90", "in 2019 120 80", but not 2015 987 654.
        groups = [group for chain in chains for group in chain]
        if all(re.fullmatch(_YEAR, group) for group in groups):
            continue
        if before_amount:
            odd = [group for group in groups if _is_odd(group)]
            record_like = any(len(group) >= 4 for group in odd) or (len(groups) >= 3 and bool(odd))
        else:
            record_like = any(len(group) >= 3 for group in groups) or any(
                len(chain) >= 4 and any(map(_is_odd, chain)) for chain in chains)
        if record_like and sum(map(len, groups)) >= 7:
            return True
    return False


def _name_patterns(name: str) -> list[str]:
    """Each part as a whole word (also plural) or fully spelled out, and neighbouring parts run together."""
    folded = _fold(name).casefold()
    parts = [part for part in re.findall(r"[^\W\d_]{2,}", folded) if part not in _NOT_NAME_PARTS]
    if not parts:
        return []
    patterns = [f"{part}(?:e?s)?|{r'[\W_]+'.join(part)}" for part in parts]
    pieces = re.findall(r"[^\W_]+", folded)
    for run in (pieces, parts):  # Also without initials and particles.
        for first in range(len(run)):
            for last in range(first + 2, len(run) + 1):
                if any(piece in parts for piece in run[first:last]):
                    patterns.append(_GAP.join(run[first:last]) + "(?:e?s)?")
    return patterns


def _id_patterns(value: str) -> list[str]:
    """The value with any separators, and its long digit run alone. Under 4 characters only a label tells."""
    characters = re.findall(r"[^\W_]", _fold(value).casefold())
    if len(characters) < 4:
        return []
    patterns = [_GAP.join(characters)]
    patterns += [_GAP.join(run) for run in re.findall(r"\d{5,}", "".join(characters))]
    return patterns


def _birthday_patterns(value: str) -> list[str]:
    """Month and day of a listed date of birth, without the year: February 3rd, 3 Feb, february third."""
    said = " ".join(re.sub(r"(?<=\d)T\d.*", "", value).replace(",", " ").split())
    for form in ("%Y-%m-%d", "%m/%d/%Y", "%m-%d-%Y", "%B %d %Y", "%b %d %Y", "%d %B %Y", "%d %b %Y"):
        try:
            born: date = datetime.strptime(said, form).date()
        except ValueError:
            continue
        day = rf"(?:0?{born.day}(?:st|nd|rd|th)?|{_ORDINALS[born.day - 1].replace(' ', '[ -]')})"
        month = rf"{born.strftime('%b').casefold()}(?:{born.strftime('%B').casefold()[3:]})?\.?"
        return [rf"{month}[ ,-]*(?:the )?{day}", rf"{day}[ -]*(?:of )?{month}"]
    return []


def _whole(patterns: list[str], start: str = _START, end: str = _END) -> re.Pattern[str] | None:
    return re.compile(f"{start}(?:{'|'.join(patterns)}){end}") if patterns else None


def _leaves(value: object, path: tuple[str, ...] = ()) -> Iterator[str]:
    """Every string, and every number except the pipeline's own line numbers."""
    if isinstance(value, _Object):
        for key, child in value:
            yield from _leaves(child, (*path, key))
    elif isinstance(value, list):
        for child in value:
            yield from _leaves(child, (*path, "*"))
    elif isinstance(value, str):
        yield value
    elif isinstance(value, int | float) and not isinstance(value, bool) and path not in _LINE_NUMBER_PATHS:
        yield _Number(value)


class _Object(tuple[tuple[str, object], ...]):
    """A JSON object as its pairs, so a repeated key cannot hide a value."""


class _Number(str):
    """A numeric leaf as text. Compared with known values only: a dose can be any size."""


def refusal(outgoing: bytes, subject: VisitDenyList | None, encounter: EncounterIdentity | None) -> str | None:
    """The kind of identifier that stops these bytes, or None when they may be sent."""
    if subject is None:
        return "subject_unknown"
    names = [_name_patterns(name) for name in subject.names if name.strip()]
    if not names or not all(names):
        return "subject_unknown"  # A name we cannot look for is a name we cannot rule out.
    birthdays = [_birthday_patterns(value) for value in subject.dates_of_birth if value.strip()]
    if not birthdays or not all(birthdays):
        return "subject_unknown"  # The same for a birthday: spoken without its year, only this finds it.
    known_name = _whole([pattern for patterns in names for pattern in patterns], _NAME_START, _NAME_END)
    values = (
        *subject.dates_of_birth, *subject.mrns, *subject.phones, *subject.emails, *subject.addresses,
        *subject.record_ids, *subject.facility_names,
        *((encounter.encounter_id, encounter.patient_id, encounter.visit_id) if encounter else ()),
    )
    known_id = _whole([
        *(pattern for value in values for pattern in _id_patterns(value)),
        *(pattern for patterns in birthdays for pattern in patterns),
    ])
    try:
        payload = json.loads(outgoing.decode("utf-8"), object_pairs_hook=_Object)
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
            unexplained = _COUNT_RESULT.sub(" ", text)
            for kind, shape in _SHAPES:
                if shape.search(unexplained):
                    return kind
            if _grouped_record_number(unexplained):
                return "record_id"
    return None

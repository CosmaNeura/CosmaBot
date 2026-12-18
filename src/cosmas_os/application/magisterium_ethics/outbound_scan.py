"""Outbound identifier scan: last local check before any Magisterium call (§3.12).

Reuses ``scrub_text`` / ``scrub_structure`` from ``cosmas_os.log_scrub`` for
pattern classes. Does not import private scrub regexes (they are not exported).
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from typing import Any

from cosmas_os.log_scrub import REDACTED, scrub_structure, scrub_text

from .abstractor import render_question
from .topics import ALLOWED_TAGS, QUESTION_VOCAB, TEMPLATES

# Digit runs and proper-noun shapes are additional closed checks on the
# abstract payload itself (not copies of log_scrub private patterns).
_DIGIT_RUN = re.compile(r"\d{3,}")
_EMAIL_SHAPE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_PHONE_SHAPE = re.compile(
    r"(?<!\d)(?:\+1[\s.-])?(?:\(\d{3}\)[\s.-]?|\d{3}[\s.-])\d{3}[\s.-]\d{4}(?!\d)"
)


@dataclass(frozen=True)
class ScanHit:
    blocked: bool
    pattern_class: str | None = None
    detail: str | None = None


@dataclass(frozen=True)
class VisitDenyList:
    """Per-visit tokens from the chart/ticket. Synthetic identifiers only in tests."""

    names: tuple[str, ...] = ()
    dates_of_birth: tuple[str, ...] = ()
    mrns: tuple[str, ...] = ()
    phones: tuple[str, ...] = ()
    emails: tuple[str, ...] = ()
    addresses: tuple[str, ...] = ()
    record_ids: tuple[str, ...] = ()
    facility_names: tuple[str, ...] = ()

    def all_tokens(self) -> list[str]:
        bags = (
            self.names,
            self.dates_of_birth,
            self.mrns,
            self.phones,
            self.emails,
            self.addresses,
            self.record_ids,
            self.facility_names,
        )
        out: list[str] = []
        for bag in bags:
            for token in bag:
                cleaned = str(token).strip()
                if cleaned:
                    out.append(cleaned)
        return out


def _normalize(text: str) -> str:
    # Fold mixed-script look-alikes toward ASCII where possible.
    decomposed = unicodedata.normalize("NFKD", text)
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch)).lower()


def _fuzzy_variants(token: str) -> set[str]:
    base = token.strip()
    variants = {base, base.lower(), _normalize(base)}
    digits = re.sub(r"\D+", "", base)
    if digits:
        variants.add(digits)
        variants.add(" ".join(digits))  # MRN split by spaces
        variants.add("-".join(digits))
    # Initials: "A.B." / "A B"
    letters = re.findall(r"[A-Za-z]", base)
    if 2 <= len(letters) <= 4:
        variants.add(".".join(letters).upper() + ".")
        variants.add(" ".join(letters).upper())
        variants.add("".join(letters).upper())
    return {v for v in variants if v}


def scan_closed_vocabulary(
    *,
    template_id: str,
    tags: list[str] | tuple[str, ...],
    query: str,
) -> ScanHit:
    """Re-render from {template_id, tags} and compare; any difference blocks."""
    if template_id not in TEMPLATES:
        return ScanHit(True, "closed_vocabulary", "unknown_template")
    unknown = [tag for tag in tags if tag not in ALLOWED_TAGS]
    if unknown:
        return ScanHit(True, "closed_vocabulary", "unknown_tag")
    expected = render_question(template_id, tags)
    if query != expected:
        return ScanHit(True, "closed_vocabulary", "query_mismatch")
    # Every word in the query must be in the closed question vocabulary.
    # Keep apostrophes so possessives like "mother's" stay one token.
    for word in re.findall(r"[A-Za-z]+(?:'[A-Za-z]+)?", query):
        if word.lower() not in QUESTION_VOCAB:
            return ScanHit(True, "closed_vocabulary", "out_of_vocab")
    return ScanHit(False)


def scan_deny_list(query: str, deny: VisitDenyList) -> ScanHit:
    """Exact and fuzzy match of per-visit deny tokens.

    Short needles (≤3) require a non-alphanumeric boundary so MRN letter-run
    variants like ``syn`` do not false-hit ordinary prose (``synthetic``).
    Longer needles keep substring / compact matching for spaced obfuscations.
    """
    hay = _normalize(query)
    hay_compact = re.sub(r"\s+", "", hay)
    for token in deny.all_tokens():
        for variant in _fuzzy_variants(token):
            needle = _normalize(variant)
            if not needle:
                continue
            compact = re.sub(r"\s+", "", needle)
            if len(compact) <= 3:
                # Whole-token only: avoid ``syn`` ⊂ ``synthetic``.
                if re.search(
                    rf"(?<![a-z0-9]){re.escape(needle)}(?![a-z0-9])", hay
                ) or (
                    compact
                    and re.search(
                        rf"(?<![a-z0-9]){re.escape(compact)}(?![a-z0-9])",
                        hay_compact,
                    )
                ):
                    return ScanHit(True, "deny_list", "visit_token")
                continue
            if needle in hay or compact in hay_compact:
                return ScanHit(True, "deny_list", "visit_token")
    return ScanHit(False)


def scan_patterns(query: str) -> ScanHit:
    """Pattern detectors via exported scrub_text plus shape checks on the query."""
    scrubbed = scrub_text(query)
    if scrubbed != query or REDACTED in scrubbed:
        if _EMAIL_SHAPE.search(query):
            return ScanHit(True, "email", None)
        if _PHONE_SHAPE.search(query):
            return ScanHit(True, "phone", None)
        if _DIGIT_RUN.search(query):
            return ScanHit(True, "digit_run", None)
        return ScanHit(True, "scrub_hit", None)
    if _EMAIL_SHAPE.search(query):
        return ScanHit(True, "email", None)
    if _PHONE_SHAPE.search(query):
        return ScanHit(True, "phone", None)
    if _DIGIT_RUN.search(query):
        return ScanHit(True, "digit_run", None)
    # Proper-noun-shaped token not in the closed question vocabulary.
    for word in re.findall(r"\b[A-Z][a-z]{2,}\b", query):
        if word.lower() not in QUESTION_VOCAB:
            return ScanHit(True, "proper_noun", word)
    return ScanHit(False)


def reply_text_has_identifier(
    text: str, *, deny: VisitDenyList | None = None
) -> bool:
    """Fail-closed identifier check for every text field of a mock/vendor reply.

    Restores the original reply markers (``mrn``, ``@``, ``patient ``, ``555-``,
    ``synth-``) and keeps contact/ID shape checks plus the per-visit deny list.
    Bare capitalized clinical words alone (e.g. \"Sterilization\") are not
    markers; ``patient`` alone without a trailing space is not a marker.
    """
    if not text:
        return False
    if scrub_text(text) != text or REDACTED in scrub_text(text):
        return True
    if _EMAIL_SHAPE.search(text) or _PHONE_SHAPE.search(text):
        return True
    lower = text.lower()
    # Original reply markers (substring). Trailing space on ``patient `` avoids
    # false-HOLD on ordinary prose ending in ``patient.``.
    markers = ("mrn", "@", "patient ", "555-", "synth-")
    if any(marker in lower for marker in markers):
        return True
    if re.search(r"(?i)\b(dob|date of birth)\b\s*[:#]?", text):
        return True
    if deny is not None and scan_deny_list(text, deny).blocked:
        return True
    return False


def reply_payload_has_identifier(
    value: Any, *, deny: VisitDenyList | None = None
) -> bool:
    """Recursively scan every text field of a reply before cache/ledger/caller."""
    if isinstance(value, str):
        return reply_text_has_identifier(value, deny=deny)
    if isinstance(value, dict):
        return any(reply_payload_has_identifier(v, deny=deny) for v in value.values())
    if isinstance(value, (list, tuple)):
        return any(reply_payload_has_identifier(v, deny=deny) for v in value)
    return False


def scan_payload_structure(payload: dict[str, Any]) -> ScanHit:
    """Defense in depth: scrub structured outbound arguments."""
    before = payload
    after = scrub_structure(payload)
    if after != before:
        return ScanHit(True, "structure_scrub", None)
    return ScanHit(False)


def scan_outbound(
    *,
    template_id: str,
    tags: list[str] | tuple[str, ...],
    query: str,
    deny: VisitDenyList | None = None,
    full_payload: dict[str, Any] | None = None,
) -> ScanHit:
    """Run all three outbound checks. A hit blocks the call."""
    hit = scan_closed_vocabulary(template_id=template_id, tags=tags, query=query)
    if hit.blocked:
        return hit
    if deny is not None:
        hit = scan_deny_list(query, deny)
        if hit.blocked:
            return hit
    hit = scan_patterns(query)
    if hit.blocked:
        return hit
    if full_payload is not None:
        hit = scan_payload_structure(full_payload)
        if hit.blocked:
            return hit
    return ScanHit(False)


def assert_payload_free_of_identifiers(
    payload: dict[str, Any] | str,
    *,
    deny: VisitDenyList,
) -> None:
    """Test helper: assert a recorded mock inbound payload has no synthetic identifiers."""
    text = payload if isinstance(payload, str) else _flatten(payload)
    hay = _normalize(text)
    for token in deny.all_tokens():
        for variant in _fuzzy_variants(token):
            needle = _normalize(variant)
            if needle and (needle in hay or re.sub(r"\s+", "", needle) in re.sub(r"\s+", "", hay)):
                raise AssertionError("identifier leaked into mock payload: class=deny_list")
    if _EMAIL_SHAPE.search(text) or _PHONE_SHAPE.search(text):
        raise AssertionError("identifier leaked into mock payload: class=contact")
    # Labeled MRN / DOB forms
    if re.search(r"(?i)\b(mrn|dob|date of birth)\b", text):
        raise AssertionError("identifier leaked into mock payload: class=labeled_id")


def _flatten(value: Any) -> str:
    if isinstance(value, dict):
        return " ".join(_flatten(v) for v in value.values())
    if isinstance(value, (list, tuple)):
        return " ".join(_flatten(v) for v in value)
    return str(value)

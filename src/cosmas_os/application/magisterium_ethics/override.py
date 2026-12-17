"""Clinician override with typed reason rules (§3.12 decision 26).

Agent can never override. Override is logged; item still needs normal Approve.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from cosmas_os.domain.hashing import payload_hash

from .constants import AGGREGATE_TYPE
from .ledger import EthicsLedger

_BOILERPLATE = frozenset(
    {
        "ok",
        "override",
        "n/a",
        "na",
        "per provider",
        "see note",
        "test",
        "agree",
        "as discussed",
    }
)


@dataclass(frozen=True)
class OverrideResult:
    accepted: bool
    reason_code: str | None = None
    override_id: str | None = None


def validate_override_reason(reason: str, *, ruling_text: str | None = None) -> OverrideResult:
    text = (reason or "").strip()
    if not text:
        return OverrideResult(False, "empty")
    words = re.findall(r"[A-Za-z0-9']+", text)
    if len(text) < 20 or len(words) < 4:
        return OverrideResult(False, "too_short")
    if text.lower() in _BOILERPLATE:
        return OverrideResult(False, "boilerplate")
    # Mostly repeated characters.
    if len(set(text.replace(" ", ""))) <= 2 and len(text) >= 8:
        return OverrideResult(False, "repeated_characters")
    if ruling_text and ruling_text.strip() and ruling_text.strip() in text:
        return OverrideResult(False, "copied_ruling")
    return OverrideResult(True)


def apply_clinician_override(
    ledger: EthicsLedger,
    *,
    check_id: str,
    clinician_id: str,
    reason: str,
    ruling_text: str | None = None,
    from_agent: bool = False,
) -> OverrideResult:
    """Accept only a typed-reason event from a clinician session. Agents refused."""
    if from_agent:
        return OverrideResult(False, "agent_override_refused")
    check = ledger.get(check_id)
    if check is None:
        return OverrideResult(False, "missing_check")
    validated = validate_override_reason(reason, ruling_text=ruling_text)
    if not validated.accepted:
        return validated
    # Record override on the ethics ledger via a held→noted audit detail.
    # The item still requires normal Approve; this module never fills.
    override_id = payload_hash(
        {
            "check_id": check_id,
            "clinician_id": clinician_id,
            "reason": reason,
            "aggregate": AGGREGATE_TYPE,
        }
    )
    # Stash override metadata on the in-memory record detail through a re-hold
    # that preserves the original hold reason and adds override fields.
    ledger.complete_held(
        check_id,
        hold_reason=check.hold_reason or "not_permitted",
        verdict=check.verdict,
        pattern_class=check.pattern_class,
        tools_called=list(check.tools_called),
        cache_hit=check.cache_hit,
        latency_ms=check.latency_ms,
        citations=list(check.citations),
        conditions=[*check.conditions, f"overridden:{override_id[:12]}"],
    )
    return OverrideResult(True, None, override_id)

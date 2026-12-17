"""Bounded ruling cache keyed only on the abstracted, de-identified question (§3.12).

Cached HOLD is never served as a pass. Failures/holds are not cached (except
NO GOVERNING TEXT FOUND at a short TTL, per the brief).
"""

from __future__ import annotations

import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal

from .constants import (
    CACHE_MAX_ENTRIES,
    CACHE_NO_GOVERNING_TTL_SECONDS,
    CACHE_TTL_SECONDS,
    OUTCOME_HELD,
    OUTCOME_PASSED,
    VERDICT_NO_GOVERNING,
    VERDICT_NOT_PERMITTED,
    VERDICT_PERMITTED,
    VERDICT_PERMITTED_WITH_CONDITIONS,
)

CacheableVerdict = Literal[
    "PERMITTED",
    "PERMITTED WITH CONDITIONS",
    "NOT PERMITTED",
    "NO GOVERNING TEXT FOUND",
]


@dataclass(frozen=True)
class CachedRuling:
    abstract_key: str
    verdict: CacheableVerdict
    conditions: tuple[str, ...]
    citations: tuple[dict[str, str], ...]
    outcome: str  # passed | held (held only for NO_GOVERNING short TTL)
    expires_at_monotonic: float


class EthicsRulingCache:
    """In-process bounded TTL cache. Keys are SHA-256 abstract keys only."""

    def __init__(
        self,
        *,
        max_entries: int = CACHE_MAX_ENTRIES,
        ttl_seconds: float = CACHE_TTL_SECONDS,
        no_governing_ttl_seconds: float = CACHE_NO_GOVERNING_TTL_SECONDS,
        clock: Callable[[], float] | None = None,
    ) -> None:
        if max_entries < 1:
            raise ValueError("cache_max_entries")
        self._max = max_entries
        self._ttl = ttl_seconds
        self._no_gov_ttl = no_governing_ttl_seconds
        self._clock = clock or time.monotonic
        self._lock = threading.Lock()
        self._entries: OrderedDict[str, CachedRuling] = OrderedDict()

    def get(self, abstract_key: str) -> CachedRuling | None:
        now = self._clock()
        with self._lock:
            entry = self._entries.get(abstract_key)
            if entry is None:
                return None
            if entry.expires_at_monotonic <= now:
                del self._entries[abstract_key]
                return None
            # Never serve a cached HOLD as a pass.
            if entry.outcome == OUTCOME_HELD and entry.verdict != VERDICT_NO_GOVERNING:
                del self._entries[abstract_key]
                return None
            if entry.outcome == OUTCOME_HELD and entry.verdict == VERDICT_NO_GOVERNING:
                # Short-TTL no-governing is held, not a pass — return as held.
                self._entries.move_to_end(abstract_key)
                return entry
            if entry.outcome != OUTCOME_PASSED:
                del self._entries[abstract_key]
                return None
            self._entries.move_to_end(abstract_key)
            return entry

    def put(
        self,
        *,
        abstract_key: str,
        verdict: str,
        conditions: list[str] | tuple[str, ...] | None = None,
        citations: list[dict[str, str]] | tuple[dict[str, str], ...] | None = None,
        outcome: str,
    ) -> None:
        """Store only cacheable successful rulings. HOLD (non-no-governing) is refused."""
        if outcome == OUTCOME_HELD and verdict != VERDICT_NO_GOVERNING:
            return
        if verdict not in {
            VERDICT_PERMITTED,
            VERDICT_PERMITTED_WITH_CONDITIONS,
            VERDICT_NOT_PERMITTED,
            VERDICT_NO_GOVERNING,
        }:
            return
        if outcome == OUTCOME_PASSED and verdict == VERDICT_NO_GOVERNING:
            # No-governing is never a pass.
            return
        ttl = self._no_gov_ttl if verdict == VERDICT_NO_GOVERNING else self._ttl
        entry = CachedRuling(
            abstract_key=abstract_key,
            verdict=verdict,  # type: ignore[arg-type]
            conditions=tuple(conditions or ()),
            citations=tuple(citations or ()),
            outcome=OUTCOME_HELD if verdict == VERDICT_NO_GOVERNING else outcome,
            expires_at_monotonic=self._clock() + ttl,
        )
        with self._lock:
            self._entries[abstract_key] = entry
            self._entries.move_to_end(abstract_key)
            while len(self._entries) > self._max:
                self._entries.popitem(last=False)

    def __len__(self) -> int:
        with self._lock:
            return len(self._entries)

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()

    def snapshot_keys(self) -> list[str]:
        with self._lock:
            return list(self._entries.keys())

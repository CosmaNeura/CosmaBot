"""Ethics check ledger: record BEFORE the outbound call; crash reconciles to HOLD.

Writes ``AuditEvent`` rows on the existing F-8 approval ledger when a session is
provided. Does not import ``services._audit`` (private / not exported). Uses
``payload_hash`` and the ``AuditEvent`` model directly.

Also keeps a synthetic in-memory check store (test/synthetic DB only — no
production migration) with a uniqueness key so concurrent duplicates do not
create duplicate records or raise unhandled errors.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass, field
from datetime import UTC, datetime
from uuid import uuid4

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from cosmas_os.domain.hashing import payload_hash
from cosmas_os.models import AuditEvent

from .constants import (
    AGGREGATE_TYPE,
    CHARTER_VERSION,
    CHECK_STATE_CALLING,
    CHECK_STATE_HELD,
    CHECK_STATE_PASSED,
    CHECK_STATE_PENDING,
    CONFIG_VERSION,
    OUTCOME_HELD,
    OUTCOME_PASSED,
    POLICY_VERSION,
)


@dataclass
class EthicsCheckRecord:
    check_id: str
    box_id: str
    request_id: str
    item_ref: str
    door: str
    topic_code: str
    abstract_key: str
    state: str
    outcome: str | None = None
    hold_reason: str | None = None
    verdict: str | None = None
    conditions: list[str] = field(default_factory=list)
    citations: list[dict[str, str]] = field(default_factory=list)
    tools_called: list[str] = field(default_factory=list)
    cache_hit: bool = False
    pattern_class: str | None = None
    latency_ms: float | None = None
    created_at: datetime = field(default_factory=lambda: datetime.now(UTC))
    updated_at: datetime = field(default_factory=lambda: datetime.now(UTC))

    @property
    def uniqueness_key(self) -> str:
        return f"{self.box_id}:{self.item_ref}:{self.door}:{self.abstract_key}"


class EthicsLedger:
    """Synthetic ethics check store + optional AuditEvent writes."""

    def __init__(self, session: Session | None = None) -> None:
        self._session = session
        self._lock = threading.Lock()
        self._by_id: dict[str, EthicsCheckRecord] = {}
        self._by_key: dict[str, str] = {}  # uniqueness_key -> check_id

    def begin_check(
        self,
        *,
        box_id: str,
        request_id: str,
        item_ref: str,
        door: str,
        topic_code: str,
        abstract_key: str,
        actor_principal_id: str | None = None,
    ) -> EthicsCheckRecord:
        """Record the check as PENDING before any outbound call.

        Concurrent duplicates with the same uniqueness key return the existing
        record and do not raise.
        """
        candidate = EthicsCheckRecord(
            check_id=str(uuid4()),
            box_id=box_id,
            request_id=request_id,
            item_ref=item_ref,
            door=door,
            topic_code=topic_code,
            abstract_key=abstract_key,
            state=CHECK_STATE_PENDING,
        )
        with self._lock:
            existing_id = self._by_key.get(candidate.uniqueness_key)
            if existing_id is not None:
                return self._by_id[existing_id]
            self._by_id[candidate.check_id] = candidate
            self._by_key[candidate.uniqueness_key] = candidate.check_id
            self._write_audit(
                candidate,
                event_type="ethics.check.pending",
                outcome=CHECK_STATE_PENDING,
                actor_principal_id=actor_principal_id,
            )
            return candidate

    def mark_calling(self, check_id: str) -> EthicsCheckRecord:
        with self._lock:
            record = self._require(check_id)
            if record.state in {CHECK_STATE_PASSED, CHECK_STATE_HELD}:
                return record
            record.state = CHECK_STATE_CALLING
            record.updated_at = datetime.now(UTC)
            self._write_audit(record, event_type="ethics.check.calling", outcome=CHECK_STATE_CALLING)
            return record

    def complete_passed(
        self,
        check_id: str,
        *,
        verdict: str,
        conditions: list[str] | None = None,
        citations: list[dict[str, str]] | None = None,
        tools_called: list[str] | None = None,
        cache_hit: bool = False,
        latency_ms: float | None = None,
    ) -> EthicsCheckRecord:
        with self._lock:
            record = self._require(check_id)
            record.state = CHECK_STATE_PASSED
            record.outcome = OUTCOME_PASSED
            record.verdict = verdict
            record.conditions = list(conditions or [])
            record.citations = list(citations or [])
            record.tools_called = list(tools_called or [])
            record.cache_hit = cache_hit
            record.latency_ms = latency_ms
            record.hold_reason = None
            record.updated_at = datetime.now(UTC)
            self._write_audit(record, event_type="ethics.check.passed", outcome=OUTCOME_PASSED)
            return record

    def complete_held(
        self,
        check_id: str,
        *,
        hold_reason: str,
        verdict: str | None = None,
        pattern_class: str | None = None,
        tools_called: list[str] | None = None,
        cache_hit: bool = False,
        latency_ms: float | None = None,
        citations: list[dict[str, str]] | None = None,
        conditions: list[str] | None = None,
    ) -> EthicsCheckRecord:
        with self._lock:
            record = self._require(check_id)
            record.state = CHECK_STATE_HELD
            record.outcome = OUTCOME_HELD
            record.hold_reason = hold_reason
            record.verdict = verdict
            record.pattern_class = pattern_class
            record.tools_called = list(tools_called or [])
            record.cache_hit = cache_hit
            record.latency_ms = latency_ms
            if citations is not None:
                record.citations = list(citations)
            if conditions is not None:
                record.conditions = list(conditions)
            record.updated_at = datetime.now(UTC)
            self._write_audit(record, event_type="ethics.check.held", outcome=OUTCOME_HELD)
            return record

    def reconcile_open_to_hold(self, check_id: str) -> EthicsCheckRecord:
        """Crash safety: PENDING/CALLING reconciles to HOLD, never pass."""
        with self._lock:
            record = self._require(check_id)
            if record.state in {CHECK_STATE_PASSED, CHECK_STATE_HELD}:
                return record
            record.state = CHECK_STATE_HELD
            record.outcome = OUTCOME_HELD
            record.hold_reason = "crash_reconcile"
            record.updated_at = datetime.now(UTC)
            self._write_audit(record, event_type="ethics.check.held", outcome=OUTCOME_HELD)
            return record

    def get(self, check_id: str) -> EthicsCheckRecord | None:
        with self._lock:
            return self._by_id.get(check_id)

    def get_by_uniqueness(
        self, *, box_id: str, item_ref: str, door: str, abstract_key: str
    ) -> EthicsCheckRecord | None:
        key = f"{box_id}:{item_ref}:{door}:{abstract_key}"
        with self._lock:
            check_id = self._by_key.get(key)
            return self._by_id.get(check_id) if check_id else None

    def list_for_item(self, item_ref: str) -> list[EthicsCheckRecord]:
        with self._lock:
            return [r for r in self._by_id.values() if r.item_ref == item_ref]

    def _require(self, check_id: str) -> EthicsCheckRecord:
        record = self._by_id.get(check_id)
        if record is None:
            raise KeyError("ethics_check_missing")
        return record

    def _write_audit(
        self,
        record: EthicsCheckRecord,
        *,
        event_type: str,
        outcome: str,
        actor_principal_id: str | None = None,
    ) -> None:
        if self._session is None:
            return
        detail = {
            "request_id": record.request_id,
            "item_ref": record.item_ref,
            "topic_code": record.topic_code,
            "door": record.door,
            "tools_called": list(record.tools_called),
            "cache_hit": record.cache_hit,
            "citation_sources": [c.get("source_id") for c in record.citations],
            "verdict": record.verdict,
            "conditions": list(record.conditions),
            "latency_ms": record.latency_ms,
            "hold_reason": record.hold_reason,
            "pattern_class": record.pattern_class,
            "check_id": record.check_id,
            "abstract_key": record.abstract_key,
            # Never store raw note text or the abstract question free text beyond key.
        }
        digest = payload_hash(
            {
                "check_id": record.check_id,
                "abstract_key": record.abstract_key,
                "state": record.state,
                "outcome": record.outcome,
            }
        )
        event = AuditEvent(
            box_id=record.box_id,
            aggregate_type=AGGREGATE_TYPE,
            aggregate_id=record.check_id,
            event_type=event_type,
            actor_principal_id=actor_principal_id,
            payload_hash=digest,
            policy_version=POLICY_VERSION,
            charter_version=CHARTER_VERSION,
            config_version=CONFIG_VERSION,
            correlation_id=record.request_id,
            outcome=outcome,
            detail=detail,
            created_at=datetime.now(UTC),
        )
        try:
            self._session.add(event)
            self._session.flush()
        except IntegrityError:
            # Uniqueness is enforced in the in-memory store first; a rare DB
            # conflict must not surface as an unhandled error to callers.
            return

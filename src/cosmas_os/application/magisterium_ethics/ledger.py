"""Ethics check ledger: durable record BEFORE the outbound call; crash → HOLD.

Requires a SQLAlchemy ``Session`` (no silent no-op). Persists check state in
``AuditEvent`` rows on the F-8 ledger and commits before returning from
``begin_check`` / ``mark_calling``. Does not import ``services._audit``.

HOLD is terminal. PASSED is only reachable from CALLING. Duplicate uniqueness
keys return the existing record; IntegrityError rolls back and reloads.

State guards re-read the durable row under a lock before every transition so
they hold across ledger instances (not only in one process's memory).
"""

from __future__ import annotations

import threading
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any
from uuid import uuid4

from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from cosmas_os.domain.hashing import payload_hash
from cosmas_os.domain.rules import DomainError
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

_OPEN_STATES = frozenset({CHECK_STATE_PENDING, CHECK_STATE_CALLING})
_TERMINAL_STATES = frozenset({CHECK_STATE_PASSED, CHECK_STATE_HELD})


class EthicsLedgerError(DomainError):
    """Ledger refusal (missing session, illegal state transition, …)."""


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

    def snapshot(self) -> dict[str, Any]:
        return {
            "check_id": self.check_id,
            "box_id": self.box_id,
            "request_id": self.request_id,
            "item_ref": self.item_ref,
            "door": self.door,
            "topic_code": self.topic_code,
            "abstract_key": self.abstract_key,
            "state": self.state,
            "outcome": self.outcome,
            "hold_reason": self.hold_reason,
            "verdict": self.verdict,
            "conditions": list(self.conditions),
            "citations": list(self.citations),
            "tools_called": list(self.tools_called),
            "cache_hit": self.cache_hit,
            "pattern_class": self.pattern_class,
            "latency_ms": self.latency_ms,
            "uniqueness_key": self.uniqueness_key,
        }


def _record_from_detail(detail: dict[str, Any]) -> EthicsCheckRecord:
    return EthicsCheckRecord(
        check_id=str(detail["check_id"]),
        box_id=str(detail["box_id"]),
        request_id=str(detail["request_id"]),
        item_ref=str(detail["item_ref"]),
        door=str(detail["door"]),
        topic_code=str(detail["topic_code"]),
        abstract_key=str(detail["abstract_key"]),
        state=str(detail["state"]),
        outcome=detail.get("outcome"),
        hold_reason=detail.get("hold_reason"),
        verdict=detail.get("verdict"),
        conditions=list(detail.get("conditions") or []),
        citations=list(detail.get("citations") or []),
        tools_called=list(detail.get("tools_called") or []),
        cache_hit=bool(detail.get("cache_hit") or False),
        pattern_class=detail.get("pattern_class"),
        latency_ms=detail.get("latency_ms"),
    )


class EthicsLedger:
    """Durable ethics check store backed by committed AuditEvent rows."""

    def __init__(self, session: Session) -> None:
        if session is None:
            raise EthicsLedgerError("ethics_ledger_session_required")
        self._session = session
        self._lock = threading.RLock()
        self._by_id: dict[str, EthicsCheckRecord] = {}
        self._by_key: dict[str, str] = {}
        self._terminal_events: dict[str, threading.Event] = {}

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
        """Record the check as PENDING and commit before any outbound call."""
        uniqueness = f"{box_id}:{item_ref}:{door}:{abstract_key}"
        with self._lock:
            self._acquire_key_lock(uniqueness)
            existing = self._find_by_uniqueness(uniqueness)
            if existing is not None:
                return existing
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
            self._by_id[candidate.check_id] = candidate
            self._by_key[uniqueness] = candidate.check_id
            self._terminal_events.setdefault(candidate.check_id, threading.Event())
            try:
                self._write_audit(
                    candidate,
                    event_type="ethics.check.pending",
                    outcome=CHECK_STATE_PENDING,
                    actor_principal_id=actor_principal_id,
                )
                self._session.commit()
            except IntegrityError:
                self._session.rollback()
                self._by_id.pop(candidate.check_id, None)
                self._by_key.pop(uniqueness, None)
                reloaded = self._load_from_db_by_uniqueness(uniqueness)
                if reloaded is None:
                    raise EthicsLedgerError("ethics_check_integrity_unresolved") from None
                self._remember(reloaded)
                return reloaded
            return candidate

    def mark_calling(self, check_id: str) -> tuple[EthicsCheckRecord, bool]:
        """Transition PENDING → CALLING. Returns (record, claimed).

        ``claimed`` is True only when this caller owns the outbound slot.
        HOLD/PASSED are unchanged; already-CALLING returns claimed=False so
        duplicates do not issue a second outbound call. Durable state is
        re-read under lock so a second ledger instance cannot claim again.
        """
        with self._lock:
            record = self._lock_and_reload(check_id)
            if record.state in _TERMINAL_STATES:
                return record, False
            if record.state == CHECK_STATE_CALLING:
                return record, False
            if record.state != CHECK_STATE_PENDING:
                raise EthicsLedgerError(f"illegal_transition:{record.state}->calling")
            record.state = CHECK_STATE_CALLING
            record.updated_at = datetime.now(UTC)
            try:
                self._write_audit(
                    record, event_type="ethics.check.calling", outcome=CHECK_STATE_CALLING
                )
                self._session.commit()
            except IntegrityError:
                self._session.rollback()
                reloaded = self._load_from_db(check_id, for_update=True)
                if reloaded is None:
                    raise EthicsLedgerError("ethics_check_integrity_unresolved") from None
                self._remember(reloaded)
                return reloaded, False
            return record, True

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
            record = self._lock_and_reload(check_id)
            if record.state == CHECK_STATE_HELD:
                # HOLD is terminal — never overwrite with PASS.
                return record
            if record.state == CHECK_STATE_PASSED:
                return record
            # CALLING → PASSED, or PENDING → PASSED on a cache hit (no outbound).
            if record.state == CHECK_STATE_CALLING:
                pass
            elif cache_hit and record.state == CHECK_STATE_PENDING:
                pass
            else:
                raise EthicsLedgerError(f"illegal_transition:{record.state}->passed")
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
            self._session.commit()
            self._signal_terminal(check_id)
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
            record = self._lock_and_reload(check_id)
            if record.state == CHECK_STATE_HELD:
                return record
            # HOLD may be reached from PENDING (scan block) or CALLING (fault).
            # Never from PASSED (pass is terminal success).
            if record.state == CHECK_STATE_PASSED:
                raise EthicsLedgerError("illegal_transition:passed->held")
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
            self._session.commit()
            self._signal_terminal(check_id)
            return record

    def record_override(
        self,
        check_id: str,
        *,
        clinician_id: str,
        reason: str,
        override_id: str,
    ) -> EthicsCheckRecord:
        """Always write a dedicated override audit row when an override is accepted.

        HOLD stays terminal; this does not reopen or re-hold the check. The
        override event is written even when the check is already HELD.
        """
        with self._lock:
            record = self._lock_and_reload(check_id)
            marker = f"overridden:{override_id[:12]}"
            if marker not in record.conditions:
                record.conditions = [*record.conditions, marker]
            record.updated_at = datetime.now(UTC)
            self._write_audit(
                record,
                event_type="ethics.check.override",
                outcome="override_accepted",
                actor_principal_id=clinician_id,
                detail_extra={
                    "override_id": override_id,
                    "override_clinician_id": clinician_id,
                    "override_reason": reason,
                    "override_accepted": True,
                },
            )
            self._session.commit()
            return record

    def reconcile_open_to_hold(self, check_id: str) -> EthicsCheckRecord:
        """Crash safety: PENDING/CALLING reconciles to HOLD, never pass."""
        with self._lock:
            record = self._lock_and_reload(check_id)
            if record.state in _TERMINAL_STATES:
                return record
            record.state = CHECK_STATE_HELD
            record.outcome = OUTCOME_HELD
            record.hold_reason = "crash_reconcile"
            record.updated_at = datetime.now(UTC)
            self._write_audit(record, event_type="ethics.check.held", outcome=OUTCOME_HELD)
            self._session.commit()
            self._signal_terminal(check_id)
            return record

    def wait_until_terminal(self, check_id: str, *, timeout: float = 5.0) -> EthicsCheckRecord:
        """Wait for a terminal durable state (polls DB so cross-instance works)."""
        deadline = time.monotonic() + timeout
        event = self._terminal_events.setdefault(check_id, threading.Event())
        while True:
            loaded = self._load_from_db(check_id)
            if loaded is not None and loaded.state in _TERMINAL_STATES:
                self._remember(loaded)
                return loaded
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            event.wait(timeout=min(0.05, remaining))
        loaded = self._load_from_db(check_id)
        if loaded is None:
            raise EthicsLedgerError("ethics_check_missing")
        self._remember(loaded)
        if loaded.state not in _TERMINAL_STATES:
            return self.reconcile_open_to_hold(check_id)
        return loaded

    def get(self, check_id: str) -> EthicsCheckRecord | None:
        with self._lock:
            cached = self._by_id.get(check_id)
            if cached is not None:
                # Prefer durable state when present so a fresh ledger instance
                # and a stale cache stay consistent after another writer commits.
                loaded = self._load_from_db(check_id)
                if loaded is not None:
                    self._remember(loaded)
                    return loaded
                return cached
            loaded = self._load_from_db(check_id)
            if loaded is not None:
                self._remember(loaded)
            return loaded

    def get_by_uniqueness(
        self, *, box_id: str, item_ref: str, door: str, abstract_key: str
    ) -> EthicsCheckRecord | None:
        key = f"{box_id}:{item_ref}:{door}:{abstract_key}"
        with self._lock:
            return self._find_by_uniqueness(key)

    def list_for_item(self, item_ref: str) -> list[EthicsCheckRecord]:
        with self._lock:
            # Refresh from DB so a fresh ledger sees committed rows.
            self._hydrate_item(item_ref)
            return [r for r in self._by_id.values() if r.item_ref == item_ref]

    def list_open(self, *, box_id: str | None = None) -> list[EthicsCheckRecord]:
        with self._lock:
            rows = self._session.scalars(
                select(AuditEvent)
                .where(AuditEvent.aggregate_type == AGGREGATE_TYPE)
                .order_by(AuditEvent.created_at.asc())
            ).all()
            latest: dict[str, AuditEvent] = {}
            for row in rows:
                if box_id is not None and row.box_id != box_id:
                    continue
                latest[row.aggregate_id] = row
            out: list[EthicsCheckRecord] = []
            for event in latest.values():
                detail = dict(event.detail or {})
                if detail.get("state") in _OPEN_STATES:
                    record = _record_from_detail(detail)
                    self._remember(record)
                    out.append(record)
            return out

    def _dialect_name(self) -> str:
        bind = self._session.get_bind()
        return bind.dialect.name if bind is not None else ""

    def _acquire_key_lock(self, key: str) -> None:
        """Postgres advisory xact lock; no-op on sqlite (in-process RLock covers it)."""
        if self._dialect_name() != "postgresql":
            return
        self._session.execute(
            text("SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))"),
            {"key": key},
        )

    def _lock_and_reload(self, check_id: str) -> EthicsCheckRecord:
        """Re-read durable state under lock before every state transition."""
        self._acquire_key_lock(check_id)
        loaded = self._load_from_db(check_id, for_update=True)
        if loaded is None:
            cached = self._by_id.get(check_id)
            if cached is None:
                raise KeyError("ethics_check_missing")
            return cached
        self._remember(loaded)
        return loaded

    def _find_by_uniqueness(self, uniqueness: str) -> EthicsCheckRecord | None:
        # Always prefer durable state so a second ledger instance sees commits.
        from_db = self._load_from_db_by_uniqueness(uniqueness)
        if from_db is not None:
            self._remember(from_db)
            return from_db
        check_id = self._by_key.get(uniqueness)
        if check_id is not None:
            return self._by_id.get(check_id)
        return None

    def _remember(self, record: EthicsCheckRecord) -> None:
        self._by_id[record.check_id] = record
        self._by_key[record.uniqueness_key] = record.check_id
        self._terminal_events.setdefault(record.check_id, threading.Event())
        if record.state in _TERMINAL_STATES:
            self._terminal_events[record.check_id].set()

    def _signal_terminal(self, check_id: str) -> None:
        self._terminal_events.setdefault(check_id, threading.Event()).set()

    def _require(self, check_id: str) -> EthicsCheckRecord:
        record = self._by_id.get(check_id) or self._load_from_db(check_id)
        if record is None:
            raise KeyError("ethics_check_missing")
        self._remember(record)
        return record

    def _load_from_db(
        self, check_id: str, *, for_update: bool = False
    ) -> EthicsCheckRecord | None:
        stmt = (
            select(AuditEvent)
            .where(
                AuditEvent.aggregate_type == AGGREGATE_TYPE,
                AuditEvent.aggregate_id == check_id,
            )
            .order_by(AuditEvent.created_at.asc())
        )
        if for_update:
            stmt = stmt.with_for_update()
        rows = self._session.scalars(stmt).all()
        if not rows:
            return None
        # Prefer the latest state-bearing ethics event (skip override-only extras
        # that still carry the prior snapshot state).
        return _record_from_detail(dict(rows[-1].detail or {}))

    def _load_from_db_by_uniqueness(self, uniqueness: str) -> EthicsCheckRecord | None:
        rows = self._session.scalars(
            select(AuditEvent)
            .where(AuditEvent.aggregate_type == AGGREGATE_TYPE)
            .order_by(AuditEvent.created_at.asc())
        ).all()
        latest: EthicsCheckRecord | None = None
        for row in rows:
            detail = dict(row.detail or {})
            if detail.get("uniqueness_key") == uniqueness:
                latest = _record_from_detail(detail)
        return latest

    def _hydrate_item(self, item_ref: str) -> None:
        rows = self._session.scalars(
            select(AuditEvent)
            .where(AuditEvent.aggregate_type == AGGREGATE_TYPE)
            .order_by(AuditEvent.created_at.asc())
        ).all()
        latest: dict[str, dict[str, Any]] = {}
        for row in rows:
            detail = dict(row.detail or {})
            if detail.get("item_ref") == item_ref:
                latest[str(detail.get("check_id"))] = detail
        for detail in latest.values():
            self._remember(_record_from_detail(detail))

    def _write_audit(
        self,
        record: EthicsCheckRecord,
        *,
        event_type: str,
        outcome: str,
        actor_principal_id: str | None = None,
        detail_extra: dict[str, Any] | None = None,
    ) -> None:
        detail = record.snapshot()
        if detail_extra:
            detail.update(detail_extra)
        digest = payload_hash(
            {
                "check_id": record.check_id,
                "abstract_key": record.abstract_key,
                "state": record.state,
                "outcome": record.outcome,
                "event_type": event_type,
                "override_id": (detail_extra or {}).get("override_id"),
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
        self._session.add(event)
        self._session.flush()

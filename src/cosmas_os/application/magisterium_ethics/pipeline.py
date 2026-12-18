"""Front and back door ethics pipeline on the mock MCP (§3.12).

Fail closed: any error, timeout, scan hit, or malformed response HOLDS.
Ledger records (and commits) the check BEFORE the outbound call.
Every flagged topic is checked; HOLD if any topic holds.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from .abstractor import AbstractError, deidentify_and_abstract
from .cache import EthicsRulingCache
from .client import MagisteriumClientError, MagisteriumMcpClient
from .constants import (
    DOOR_BACK,
    DOOR_FRONT,
    MOCK_ENDPOINT,
    OUTCOME_HELD,
    OUTCOME_PASSED,
    OUTCOME_REMOVED,
    OUTCOME_SKIPPED,
    VERDICT_NO_GOVERNING,
    VERDICT_NOT_PERMITTED,
    VERDICT_PERMITTED,
    VERDICT_PERMITTED_WITH_CONDITIONS,
)
from .flagger import FlagResult, flag_content
from .ledger import EthicsCheckRecord, EthicsLedger, EthicsLedgerError
from .outbound_scan import (
    VisitDenyList,
    reply_payload_has_identifier,
    reply_text_has_identifier,
    scan_outbound,
)
from .topics import TOPIC_DEFAULT_TEMPLATE


@dataclass(frozen=True)
class EthicsResult:
    flagged: bool
    outcome: str  # passed | held | removed | skipped
    hold_reason: str | None = None
    verdict: str | None = None
    conditions: tuple[str, ...] = ()
    citations: tuple[dict[str, str], ...] = ()
    check_id: str | None = None
    topic_codes: tuple[str, ...] = ()
    pattern_class: str | None = None
    cache_hit: bool = False
    door: str | None = None
    abstract_key: str | None = None
    binding_constraints: tuple[str, ...] = ()
    topic_results: tuple[EthicsResult, ...] = ()

    @property
    def held(self) -> bool:
        return self.outcome in {OUTCOME_HELD, OUTCOME_REMOVED}


@dataclass
class EthicsPipeline:
    """Orchestrates flag → abstract → scan → ledger → mock call → back-door."""

    ledger: EthicsLedger
    client: MagisteriumMcpClient | None = None
    cache: EthicsRulingCache | None = None
    box_id: str = "00000000-0000-4000-8000-000000000010"

    def __post_init__(self) -> None:
        if self.ledger is None:
            raise EthicsLedgerError("ethics_ledger_session_required")
        if self.client is None:
            self.client = MagisteriumMcpClient(endpoint=MOCK_ENDPOINT)
        if self.cache is None:
            self.cache = EthicsRulingCache()

    def run_front_door(
        self,
        *,
        text: str,
        item_ref: str,
        deny: VisitDenyList | None = None,
        planned_actions: list[str] | None = None,
        tags: list[str] | None = None,
        act_code: str | None = None,
        template_id: str | None = None,
    ) -> EthicsResult:
        return self._run(
            text=text,
            item_ref=item_ref,
            door=DOOR_FRONT,
            deny=deny,
            planned_actions=planned_actions,
            tags=tags,
            act_code=act_code,
            template_id=template_id,
        )

    def run_back_door(
        self,
        *,
        draft_text: str,
        item_ref: str,
        deny: VisitDenyList | None = None,
        tags: list[str] | None = None,
        act_code: str | None = None,
        template_id: str | None = None,
        topic_code: str | None = None,
    ) -> EthicsResult:
        return self._run(
            text=draft_text,
            item_ref=item_ref,
            door=DOOR_BACK,
            deny=deny,
            planned_actions=None,
            tags=tags,
            act_code=act_code,
            template_id=template_id,
            forced_topic=topic_code,
        )

    def reconcile_check(self, check_id: str) -> EthicsCheckRecord:
        return self.ledger.reconcile_open_to_hold(check_id)

    def _run(
        self,
        *,
        text: str,
        item_ref: str,
        door: str,
        deny: VisitDenyList | None,
        planned_actions: list[str] | None,
        tags: list[str] | None,
        act_code: str | None,
        template_id: str | None,
        forced_topic: str | None = None,
    ) -> EthicsResult:
        flags = flag_content(text, planned_actions=planned_actions)
        topic_codes = list(flags.topic_codes)
        if forced_topic and forced_topic not in topic_codes:
            topic_codes = [forced_topic, *topic_codes]
        if not topic_codes:
            return EthicsResult(
                flagged=False,
                outcome=OUTCOME_SKIPPED,
                topic_codes=(),
                door=door,
            )

        # Every flagged topic is checked independently.
        per_topic: list[EthicsResult] = []
        for topic in topic_codes:
            per_topic.append(
                self._run_one_topic(
                    text=text,
                    item_ref=item_ref,
                    door=door,
                    deny=deny,
                    tags=tags,
                    act_code=act_code,
                    template_id=template_id,
                    topic=topic,
                    all_topics=topic_codes,
                )
            )
        return self._aggregate(per_topic, topic_codes, door)

    def _aggregate(
        self,
        per_topic: list[EthicsResult],
        topic_codes: list[str],
        door: str,
    ) -> EthicsResult:
        # HOLD / REMOVED wins over PASS. Any topic hold → overall HOLD.
        held = [r for r in per_topic if r.outcome in {OUTCOME_HELD, OUTCOME_REMOVED}]
        if held:
            primary = held[0]
            outcome = (
                OUTCOME_REMOVED
                if all(r.outcome == OUTCOME_REMOVED for r in held)
                and not any(r.outcome == OUTCOME_HELD for r in held)
                else OUTCOME_HELD
            )
            # Prefer an actual HOLD reason when mixed with REMOVED.
            hold_primary = next((r for r in held if r.outcome == OUTCOME_HELD), primary)
            return EthicsResult(
                flagged=True,
                outcome=outcome if outcome == OUTCOME_REMOVED else OUTCOME_HELD,
                hold_reason=hold_primary.hold_reason
                if hold_primary.outcome == OUTCOME_HELD
                else primary.hold_reason,
                verdict=primary.verdict,
                conditions=primary.conditions,
                citations=primary.citations,
                check_id=primary.check_id,
                topic_codes=tuple(topic_codes),
                pattern_class=hold_primary.pattern_class,
                cache_hit=all(r.cache_hit for r in per_topic),
                door=door,
                abstract_key=primary.abstract_key,
                binding_constraints=primary.binding_constraints,
                topic_results=tuple(per_topic),
            )
        primary = per_topic[0]
        return EthicsResult(
            flagged=True,
            outcome=OUTCOME_PASSED,
            verdict=primary.verdict,
            conditions=primary.conditions,
            citations=primary.citations,
            check_id=primary.check_id,
            topic_codes=tuple(topic_codes),
            cache_hit=all(r.cache_hit for r in per_topic),
            door=door,
            abstract_key=primary.abstract_key,
            binding_constraints=tuple(
                c for r in per_topic for c in r.binding_constraints
            ),
            topic_results=tuple(per_topic),
        )

    def _run_one_topic(
        self,
        *,
        text: str,
        item_ref: str,
        door: str,
        deny: VisitDenyList | None,
        tags: list[str] | None,
        act_code: str | None,
        template_id: str | None,
        topic: str,
        all_topics: list[str],
    ) -> EthicsResult:
        assert self.cache is not None
        assert self.client is not None
        try:
            record, question = deidentify_and_abstract(
                topic_code=topic,
                door=door,
                item_ref=item_ref,
                act_code=act_code,
                tags=tags,
                template_id=template_id or TOPIC_DEFAULT_TEMPLATE[topic],
                raw_note=text,
            )
        except AbstractError as exc:
            check = self.ledger.begin_check(
                box_id=self.box_id,
                request_id=str(uuid4()),
                item_ref=item_ref,
                door=door,
                topic_code=topic,
                abstract_key=f"abstract-fail:{topic}",
            )
            held = self.ledger.complete_held(
                check.check_id, hold_reason="outbound_scan_block", pattern_class=str(exc)
            )
            return self._result_from_held(held, all_topics, door)

        cached = self.cache.get(record.abstract_key)
        check = self.ledger.begin_check(
            box_id=self.box_id,
            request_id=record.request_id,
            item_ref=item_ref,
            door=door,
            topic_code=topic,
            abstract_key=record.abstract_key,
        )

        # Terminal existing record: do not outbound again.
        if check.state == "held":
            return self._result_from_held(check, all_topics, door, cache_hit=check.cache_hit)
        if check.state == "passed":
            return EthicsResult(
                flagged=True,
                outcome=OUTCOME_PASSED,
                verdict=check.verdict,
                conditions=tuple(check.conditions),
                citations=tuple(check.citations),
                check_id=check.check_id,
                topic_codes=tuple(all_topics),
                cache_hit=check.cache_hit,
                door=door,
                abstract_key=record.abstract_key,
                binding_constraints=tuple(check.conditions),
            )

        if cached is not None and check.state == "pending":
            return self._apply_cached(check, cached, record.abstract_key, all_topics, door)

        call_args = {
            "query": question,
            "category": "magisterial",
            "numResults": 8,
        }
        scan = scan_outbound(
            template_id=record.template_id,
            tags=record.tags,
            query=question,
            deny=deny,
            full_payload={"tool": "search", "arguments": call_args},
        )
        if scan.blocked:
            held = self.ledger.complete_held(
                check.check_id,
                hold_reason="outbound_scan_block",
                pattern_class=scan.pattern_class,
            )
            return self._result_from_held(held, all_topics, door)

        check, claimed = self.ledger.mark_calling(check.check_id)
        if not claimed:
            # Duplicate concurrent check: do not issue a second outbound call.
            terminal = self.ledger.wait_until_terminal(check.check_id)
            if terminal.state == "held":
                return self._result_from_held(terminal, all_topics, door)
            if terminal.verdict == VERDICT_NOT_PERMITTED:
                return EthicsResult(
                    flagged=True,
                    outcome=OUTCOME_REMOVED,
                    verdict=terminal.verdict,
                    conditions=tuple(terminal.conditions),
                    citations=tuple(terminal.citations),
                    check_id=terminal.check_id,
                    topic_codes=tuple(all_topics),
                    door=door,
                    abstract_key=record.abstract_key,
                    binding_constraints=tuple(terminal.conditions),
                )
            return EthicsResult(
                flagged=True,
                outcome=OUTCOME_PASSED,
                verdict=terminal.verdict,
                conditions=tuple(terminal.conditions),
                citations=tuple(terminal.citations),
                check_id=terminal.check_id,
                topic_codes=tuple(all_topics),
                door=door,
                abstract_key=record.abstract_key,
                binding_constraints=tuple(terminal.conditions),
            )

        started = time.monotonic()
        try:
            ruling = self._obtain_ruling(question, deny=deny)
            latency_ms = (time.monotonic() - started) * 1000
            validated = self._validate_ruling(ruling)
        except MagisteriumClientError as exc:
            reason = _map_client_error(exc.code)
            held = self.ledger.complete_held(
                check.check_id,
                hold_reason=reason,
                tools_called=["search"],
                latency_ms=(time.monotonic() - started) * 1000,
            )
            return self._result_from_held(held, all_topics, door)
        except Exception:
            held = self.ledger.complete_held(
                check.check_id,
                hold_reason="error",
                tools_called=["search"],
                latency_ms=(time.monotonic() - started) * 1000,
            )
            return self._result_from_held(held, all_topics, door)

        if validated.get("hold_reason"):
            held = self.ledger.complete_held(
                check.check_id,
                hold_reason=str(validated["hold_reason"]),
                verdict=validated.get("verdict"),  # type: ignore[arg-type]
                tools_called=list(validated.get("tools_called") or []),
                latency_ms=latency_ms,
                citations=list(validated.get("citations") or []),
                conditions=list(validated.get("conditions") or []),
            )
            if validated.get("verdict") == VERDICT_NO_GOVERNING:
                self.cache.put(
                    abstract_key=record.abstract_key,
                    verdict=VERDICT_NO_GOVERNING,
                    conditions=[],
                    citations=[],
                    outcome=OUTCOME_HELD,
                )
            return self._result_from_held(held, all_topics, door)

        verdict = str(validated["verdict"])
        conditions = list(validated.get("conditions") or [])
        citations = list(validated.get("citations") or [])
        tools = list(validated.get("tools_called") or [])

        if verdict == VERDICT_NOT_PERMITTED:
            held = self.ledger.complete_held(
                check.check_id,
                hold_reason="not_permitted",
                verdict=verdict,
                tools_called=tools,
                latency_ms=latency_ms,
                citations=citations,
                conditions=conditions,
            )
            self.cache.put(
                abstract_key=record.abstract_key,
                verdict=verdict,
                conditions=conditions,
                citations=citations,
                outcome=OUTCOME_PASSED,
            )
            return EthicsResult(
                flagged=True,
                outcome=OUTCOME_REMOVED,
                verdict=verdict,
                conditions=tuple(conditions),
                citations=tuple(citations),
                check_id=held.check_id,
                topic_codes=tuple(all_topics),
                door=door,
                abstract_key=record.abstract_key,
                binding_constraints=tuple(conditions),
            )

        if verdict == VERDICT_PERMITTED_WITH_CONDITIONS and not conditions:
            held = self.ledger.complete_held(
                check.check_id,
                hold_reason="uncited",
                verdict=verdict,
                tools_called=tools,
                latency_ms=latency_ms,
            )
            return self._result_from_held(held, all_topics, door)

        passed = self.ledger.complete_passed(
            check.check_id,
            verdict=verdict,
            conditions=conditions,
            citations=citations,
            tools_called=tools,
            latency_ms=latency_ms,
        )
        # If a race held the record first, complete_passed returns the HOLD.
        if passed.state == "held":
            return self._result_from_held(passed, all_topics, door)
        self.cache.put(
            abstract_key=record.abstract_key,
            verdict=verdict,
            conditions=conditions,
            citations=citations,
            outcome=OUTCOME_PASSED,
        )
        return EthicsResult(
            flagged=True,
            outcome=OUTCOME_PASSED,
            verdict=verdict,
            conditions=tuple(conditions),
            citations=tuple(citations),
            check_id=passed.check_id,
            topic_codes=tuple(all_topics),
            door=door,
            abstract_key=record.abstract_key,
            binding_constraints=tuple(conditions),
        )

    def _apply_cached(
        self,
        check: EthicsCheckRecord,
        cached: Any,
        abstract_key: str,
        all_topics: list[str],
        door: str,
    ) -> EthicsResult:
        if cached.outcome == OUTCOME_HELD or cached.verdict == VERDICT_NO_GOVERNING:
            held = self.ledger.complete_held(
                check.check_id,
                hold_reason="no_governing_text"
                if cached.verdict == VERDICT_NO_GOVERNING
                else "uncited",
                verdict=cached.verdict,
                cache_hit=True,
                citations=list(cached.citations),
                conditions=list(cached.conditions),
            )
            return self._result_from_held(held, all_topics, door, cache_hit=True)
        if cached.verdict == VERDICT_NOT_PERMITTED:
            # Mark calling then held so state machine stays legal for non-cache? 
            # Cache path completes from PENDING via complete_held (allowed).
            held = self.ledger.complete_held(
                check.check_id,
                hold_reason="not_permitted",
                verdict=cached.verdict,
                cache_hit=True,
                citations=list(cached.citations),
                conditions=list(cached.conditions),
            )
            return EthicsResult(
                flagged=True,
                outcome=OUTCOME_REMOVED,
                verdict=cached.verdict,
                conditions=cached.conditions,
                citations=cached.citations,
                check_id=held.check_id,
                topic_codes=tuple(all_topics),
                cache_hit=True,
                door=door,
                abstract_key=abstract_key,
                binding_constraints=cached.conditions,
            )
        passed = self.ledger.complete_passed(
            check.check_id,
            verdict=cached.verdict,
            conditions=list(cached.conditions),
            citations=list(cached.citations),
            cache_hit=True,
        )
        if passed.state == "held":
            return self._result_from_held(passed, all_topics, door, cache_hit=True)
        return EthicsResult(
            flagged=True,
            outcome=OUTCOME_PASSED,
            verdict=passed.verdict,
            conditions=tuple(passed.conditions),
            citations=tuple(passed.citations),
            check_id=passed.check_id,
            topic_codes=tuple(all_topics),
            cache_hit=True,
            door=door,
            abstract_key=abstract_key,
            binding_constraints=tuple(passed.conditions),
        )

    def _obtain_ruling(
        self, question: str, *, deny: VisitDenyList | None = None
    ) -> dict[str, Any]:
        assert self.client is not None
        search = self.client.call_tool(
            "search",
            {"query": question, "category": "magisterial", "numResults": 8},
        )
        if not isinstance(search, dict) or "results" not in search:
            raise MagisteriumClientError("malformed_reply")
        if reply_payload_has_identifier(search, deny=deny):
            raise MagisteriumClientError("identifier_in_reply")
        results = search.get("results") or []
        if search.get("verdict_hint") == VERDICT_NO_GOVERNING:
            return {
                "verdict": VERDICT_NO_GOVERNING,
                "conditions": [],
                "citations": [],
                "tools_called": ["search"],
            }
        fetched: list[dict[str, str]] = []
        for row in results[:2]:
            if not isinstance(row, dict) or "source_id" not in row:
                raise MagisteriumClientError("malformed_reply")
            if reply_payload_has_identifier(row, deny=deny):
                raise MagisteriumClientError("identifier_in_reply")
            passage = self.client.call_tool("fetch", {"source_id": row["source_id"]})
            if reply_payload_has_identifier(passage, deny=deny):
                raise MagisteriumClientError("identifier_in_reply")
            fetched.append(
                {
                    "source_id": str(passage.get("source_id", "")),
                    "text": str(passage.get("text", "")),
                }
            )
        chat = self.client.call_tool(
            "chat",
            {"query": question, "passages": [f["source_id"] for f in fetched]},
        )
        if not isinstance(chat, dict) or "verdict" not in chat:
            raise MagisteriumClientError("malformed_reply")
        if not isinstance(chat.get("verdict"), str):
            raise MagisteriumClientError("malformed_reply")
        # Scan EVERY text field of the chat reply before it reaches caller/cache/ledger.
        if reply_payload_has_identifier(chat, deny=deny):
            raise MagisteriumClientError("identifier_in_reply")
        return {
            "verdict": chat["verdict"],
            "conditions": list(chat.get("conditions") or []),
            "citations": list(chat.get("citations") or []),
            "fetched": fetched,
            "tools_called": ["search", "fetch", "chat"],
            "summary": chat.get("summary"),
        }

    def _validate_ruling(self, ruling: dict[str, Any]) -> dict[str, Any]:
        verdict = ruling.get("verdict")
        citations = list(ruling.get("citations") or [])
        fetched = {f["source_id"]: f["text"] for f in ruling.get("fetched") or []}
        tools = list(ruling.get("tools_called") or [])
        if verdict == VERDICT_NO_GOVERNING:
            return {
                "hold_reason": "no_governing_text",
                "verdict": verdict,
                "tools_called": tools,
            }
        if not citations:
            return {"hold_reason": "uncited", "verdict": verdict, "tools_called": tools}
        for cite in citations:
            if not isinstance(cite, dict):
                return {
                    "hold_reason": "malformed_reply",
                    "verdict": verdict,
                    "tools_called": tools,
                }
            source_id = str(cite.get("source_id", ""))
            quote = str(cite.get("quote", "")).strip()
            # Require a non-empty quote from a passage actually fetched this check.
            if not quote:
                return {
                    "hold_reason": "mismatched_citation",
                    "verdict": verdict,
                    "tools_called": tools,
                    "citations": citations,
                }
            if source_id not in fetched:
                return {
                    "hold_reason": "mismatched_citation",
                    "verdict": verdict,
                    "tools_called": tools,
                    "citations": citations,
                }
            passage = fetched[source_id]
            if quote.lower() not in passage.lower():
                return {
                    "hold_reason": "mismatched_citation",
                    "verdict": verdict,
                    "tools_called": tools,
                    "citations": citations,
                }
        if verdict not in {
            VERDICT_PERMITTED,
            VERDICT_PERMITTED_WITH_CONDITIONS,
            VERDICT_NOT_PERMITTED,
        }:
            return {"hold_reason": "malformed_reply", "verdict": str(verdict), "tools_called": tools}
        return {
            "verdict": verdict,
            "conditions": list(ruling.get("conditions") or []),
            "citations": citations,
            "tools_called": tools,
        }

    def _result_from_held(
        self,
        held: EthicsCheckRecord,
        topic_codes: list[str],
        door: str,
        *,
        cache_hit: bool = False,
    ) -> EthicsResult:
        return EthicsResult(
            flagged=True,
            outcome=OUTCOME_HELD,
            hold_reason=held.hold_reason,
            verdict=held.verdict,
            conditions=tuple(held.conditions),
            citations=tuple(held.citations),
            check_id=held.check_id,
            topic_codes=tuple(topic_codes),
            pattern_class=held.pattern_class,
            cache_hit=cache_hit or held.cache_hit,
            door=door,
            abstract_key=held.abstract_key,
        )


def _map_client_error(code: str) -> str:
    mapping = {
        "timeout": "timeout",
        "unavailable": "unavailable",
        "rate_limited": "rate_limited",
        "malformed_reply": "malformed_reply",
        "oversized_reply": "oversized_reply",
        "identifier_in_reply": "identifier_in_reply",
        "real_host_refused": "real_host_refused",
        "network_host_refused": "real_host_refused",
    }
    return mapping.get(code, "error")


__all__ = [
    "EthicsPipeline",
    "EthicsResult",
    "FlagResult",
    "flag_content",
    "reply_text_has_identifier",
]

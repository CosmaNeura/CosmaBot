"""Front and back door ethics pipeline on the mock MCP (§3.12).

Fail closed: any error, timeout, scan hit, or malformed response HOLDS.
Ledger records the check BEFORE the outbound call.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any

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
from .ledger import EthicsCheckRecord, EthicsLedger
from .mock_mcp import FIXTURE_PASSAGES
from .outbound_scan import VisitDenyList, scan_outbound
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

    @property
    def held(self) -> bool:
        return self.outcome in {OUTCOME_HELD, OUTCOME_REMOVED}


@dataclass
class EthicsPipeline:
    """Orchestrates flag → abstract → scan → ledger → mock call → back-door."""

    client: MagisteriumMcpClient = field(
        default_factory=lambda: MagisteriumMcpClient(endpoint=MOCK_ENDPOINT)
    )
    ledger: EthicsLedger = field(default_factory=EthicsLedger)
    cache: EthicsRulingCache = field(default_factory=EthicsRulingCache)
    box_id: str = "00000000-0000-4000-8000-000000000010"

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
            draft_text=None,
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
        # Back door re-flags the draft; if a topic is forced, still abstract/check.
        return self._run(
            text=draft_text,
            item_ref=item_ref,
            door=DOOR_BACK,
            deny=deny,
            planned_actions=None,
            tags=tags,
            act_code=act_code,
            template_id=template_id,
            draft_text=draft_text,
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
        draft_text: str | None,
        forced_topic: str | None = None,
    ) -> EthicsResult:
        flags = flag_content(text, planned_actions=planned_actions)
        topic_codes = list(flags.topic_codes)
        if forced_topic and forced_topic not in topic_codes:
            topic_codes = [forced_topic, *topic_codes]
        if not topic_codes and not forced_topic:
            return EthicsResult(
                flagged=False,
                outcome=OUTCOME_SKIPPED,
                topic_codes=(),
                door=door,
            )

        topic = topic_codes[0]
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
            # Abstractor failure = hold (fail closed); no outbound call.
            check = self.ledger.begin_check(
                box_id=self.box_id,
                request_id="abstract-fail",
                item_ref=item_ref,
                door=door,
                topic_code=topic,
                abstract_key="abstract-fail",
            )
            held = self.ledger.complete_held(
                check.check_id, hold_reason="outbound_scan_block", pattern_class=str(exc)
            )
            return EthicsResult(
                flagged=True,
                outcome=OUTCOME_HELD,
                hold_reason=held.hold_reason,
                check_id=held.check_id,
                topic_codes=tuple(topic_codes),
                pattern_class=held.pattern_class,
                door=door,
            )

        # Cache lookup on abstract key only.
        cached = self.cache.get(record.abstract_key)
        if cached is not None:
            check = self.ledger.begin_check(
                box_id=self.box_id,
                request_id=record.request_id,
                item_ref=item_ref,
                door=door,
                topic_code=topic,
                abstract_key=record.abstract_key,
            )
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
                return self._result_from_held(held, topic_codes, door, cache_hit=True)
            if cached.verdict == VERDICT_NOT_PERMITTED:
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
                    topic_codes=tuple(topic_codes),
                    cache_hit=True,
                    door=door,
                    abstract_key=record.abstract_key,
                    binding_constraints=cached.conditions,
                )
            passed = self.ledger.complete_passed(
                check.check_id,
                verdict=cached.verdict,
                conditions=list(cached.conditions),
                citations=list(cached.citations),
                cache_hit=True,
            )
            return EthicsResult(
                flagged=True,
                outcome=OUTCOME_PASSED,
                verdict=passed.verdict,
                conditions=tuple(passed.conditions),
                citations=tuple(passed.citations),
                check_id=passed.check_id,
                topic_codes=tuple(topic_codes),
                cache_hit=True,
                door=door,
                abstract_key=record.abstract_key,
                binding_constraints=tuple(passed.conditions),
            )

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
        # Ledger BEFORE outbound (even when scan blocks — still a check record).
        check = self.ledger.begin_check(
            box_id=self.box_id,
            request_id=record.request_id,
            item_ref=item_ref,
            door=door,
            topic_code=topic,
            abstract_key=record.abstract_key,
        )
        if scan.blocked:
            held = self.ledger.complete_held(
                check.check_id,
                hold_reason="outbound_scan_block",
                pattern_class=scan.pattern_class,
            )
            return self._result_from_held(held, topic_codes, door)

        self.ledger.mark_calling(check.check_id)
        started = time.monotonic()
        try:
            ruling = self._obtain_ruling(question)
        except MagisteriumClientError as exc:
            reason = _map_client_error(exc.code)
            held = self.ledger.complete_held(
                check.check_id,
                hold_reason=reason,
                tools_called=["search"],
                latency_ms=(time.monotonic() - started) * 1000,
            )
            return self._result_from_held(held, topic_codes, door)
        except Exception:
            held = self.ledger.complete_held(
                check.check_id,
                hold_reason="error",
                tools_called=["search"],
                latency_ms=(time.monotonic() - started) * 1000,
            )
            return self._result_from_held(held, topic_codes, door)

        latency_ms = (time.monotonic() - started) * 1000
        validated = self._validate_ruling(ruling)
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
            return self._result_from_held(held, topic_codes, door)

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
                outcome=OUTCOME_PASSED,  # cacheable ruling; outcome for ticket is removed
            )
            return EthicsResult(
                flagged=True,
                outcome=OUTCOME_REMOVED,
                verdict=verdict,
                conditions=tuple(conditions),
                citations=tuple(citations),
                check_id=held.check_id,
                topic_codes=tuple(topic_codes),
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
            return self._result_from_held(held, topic_codes, door)

        passed = self.ledger.complete_passed(
            check.check_id,
            verdict=verdict,
            conditions=conditions,
            citations=citations,
            tools_called=tools,
            latency_ms=latency_ms,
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
            outcome=OUTCOME_PASSED,
            verdict=verdict,
            conditions=tuple(conditions),
            citations=tuple(citations),
            check_id=passed.check_id,
            topic_codes=tuple(topic_codes),
            door=door,
            abstract_key=record.abstract_key,
            binding_constraints=tuple(conditions),
        )

    def _obtain_ruling(self, question: str) -> dict[str, Any]:
        search = self.client.call_tool(
            "search",
            {"query": question, "category": "magisterial", "numResults": 8},
        )
        if not isinstance(search, dict) or "results" not in search:
            raise MagisteriumClientError("malformed_reply")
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
            # Identifier scan on reply snippets before fetch.
            snippet = str(row.get("snippet", ""))
            if _reply_has_identifier(snippet):
                raise MagisteriumClientError("identifier_in_reply")
            passage = self.client.call_tool("fetch", {"source_id": row["source_id"]})
            if _reply_has_identifier(str(passage.get("text", ""))):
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
            source_id = str(cite.get("source_id", ""))
            quote = str(cite.get("quote", ""))
            passage = fetched.get(source_id) or FIXTURE_PASSAGES.get(source_id, {}).get("text", "")
            if not passage or (quote and quote.lower() not in passage.lower()):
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


def _reply_has_identifier(text: str) -> bool:
    from cosmas_os.log_scrub import scrub_text

    if scrub_text(text) != text:
        return True
    lower = text.lower()
    markers = ("mrn", "@", "patient ", "555-", "synth-")
    return any(marker in lower for marker in markers)


# Re-export flag helper for callers that only need the flagger.
__all__ = [
    "EthicsPipeline",
    "EthicsResult",
    "FlagResult",
    "flag_content",
]

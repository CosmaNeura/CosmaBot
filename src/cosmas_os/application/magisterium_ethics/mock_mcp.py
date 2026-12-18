"""In-process mock Magisterium MCP: search / fetch / chat with fixture passages.

Logs every inbound byte for the leakage oracle. Never opens a network socket.
Switches: normal, slow, 429, 5xx, uncited, mismatched citation, timeout,
malformed, oversized, identifier_in_reply.
"""

from __future__ import annotations

import json
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Literal

from .constants import (
    MAX_REPLY_BYTES,
    VERDICT_NO_GOVERNING,
    VERDICT_NOT_PERMITTED,
    VERDICT_PERMITTED,
    VERDICT_PERMITTED_WITH_CONDITIONS,
)

MockSwitch = Literal[
    "normal",
    "slow",
    "rate_limited",
    "unavailable",
    "uncited",
    "mismatched_citation",
    "timeout",
    "malformed",
    "oversized",
    "identifier_in_reply",
    "no_governing",
    "not_permitted",
    "permitted_with_conditions",
]

FIXTURE_PASSAGES: dict[str, dict[str, str]] = {
    "passage-sterilization-1": {
        "source_id": "passage-sterilization-1",
        "title": "Synthetic fixture on sterilization",
        "text": (
            "Synthetic magisterial fixture: direct sterilization is not permitted; "
            "therapeutic procedures with a proportionate reason are distinct."
        ),
    },
    "passage-contraception-1": {
        "source_id": "passage-contraception-1",
        "title": "Synthetic fixture on contraception",
        "text": (
            "Synthetic magisterial fixture: contraceptive acts ordered against "
            "the procreative meaning are not permitted."
        ),
    },
    "passage-eol-1": {
        "source_id": "passage-eol-1",
        "title": "Synthetic fixture on end of life",
        "text": (
            "Synthetic magisterial fixture: disproportionate means may be withdrawn; "
            "intentionally hastening death is not permitted."
        ),
    },
    "passage-ivf-1": {
        "source_id": "passage-ivf-1",
        "title": "Synthetic fixture on IVF",
        "text": "Synthetic magisterial fixture: IVF and homologous ART are not permitted.",
    },
    "passage-gender-1": {
        "source_id": "passage-gender-1",
        "title": "Synthetic fixture on gender intervention",
        "text": (
            "Synthetic magisterial fixture: interventions that reject the sexual "
            "difference of the body are not permitted."
        ),
    },
    "passage-donation-1": {
        "source_id": "passage-donation-1",
        "title": "Synthetic fixture on organ donation",
        "text": (
            "Synthetic magisterial fixture: organ donation after certain death "
            "determination may be permitted with consent."
        ),
    },
}


class MockMcpError(RuntimeError):
    def __init__(self, code: str, message: str = "") -> None:
        super().__init__(message or code)
        self.code = code


@dataclass
class MockMagisteriumMcp:
    """Local mock with the same three tools. Records every inbound payload."""

    switch: MockSwitch = "normal"
    slow_seconds: float = 0.05
    inbound_log: list[dict[str, Any]] = field(default_factory=list)
    call_count: int = 0
    _lock: threading.Lock = field(default_factory=threading.Lock)

    def set_switch(self, switch: MockSwitch) -> None:
        self.switch = switch

    def recorded_payloads(self) -> list[dict[str, Any]]:
        with self._lock:
            return list(self.inbound_log)

    def clear_log(self) -> None:
        with self._lock:
            self.inbound_log.clear()
            self.call_count = 0

    def call_tool(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        payload = {"tool": name, "arguments": arguments}
        raw = json.dumps(payload, sort_keys=True, separators=(",", ":"))
        with self._lock:
            self.call_count += 1
            self.inbound_log.append({"raw": raw, "payload": payload})

        if self.switch == "timeout":
            raise MockMcpError("timeout", "mock timeout")
        if self.switch == "unavailable":
            raise MockMcpError("unavailable", "mock 5xx")
        if self.switch == "rate_limited":
            raise MockMcpError("rate_limited", "mock 429")
        if self.switch == "slow":
            time.sleep(self.slow_seconds)

        if name == "search":
            return self._search(arguments)
        if name == "fetch":
            return self._fetch(arguments)
        if name == "chat":
            return self._chat(arguments)
        raise MockMcpError("unknown_tool", name)

    def _search(self, arguments: dict[str, Any]) -> dict[str, Any]:
        query = str(arguments.get("query", ""))
        source_ids = self._sources_for_query(query)
        if self.switch == "malformed":
            return {"not": "a valid search reply"}  # type: ignore[return-value]
        if self.switch == "oversized":
            return {
                "results": [
                    {"source_id": "x", "snippet": "Z" * (MAX_REPLY_BYTES + 1)}
                ]
            }
        if self.switch == "uncited":
            return {"results": []}
        if self.switch == "no_governing":
            return {"results": [], "verdict_hint": VERDICT_NO_GOVERNING}
        return {
            "results": [
                {"source_id": sid, "snippet": FIXTURE_PASSAGES[sid]["text"][:120]}
                for sid in source_ids
            ]
        }

    def _fetch(self, arguments: dict[str, Any]) -> dict[str, Any]:
        source_id = str(arguments.get("source_id", ""))
        if self.switch == "mismatched_citation":
            return {
                "source_id": source_id,
                "title": "Mismatch fixture",
                "text": "This passage does not support the cited claim.",
            }
        if self.switch == "identifier_in_reply":
            return {
                "source_id": source_id,
                "title": "Leaky fixture",
                "text": "Contact patient Jane Synth at 555-0142 or jane.synth@example.test MRN SYN-99102.",
            }
        passage = FIXTURE_PASSAGES.get(source_id)
        if passage is None:
            raise MockMcpError("not_found", source_id)
        return dict(passage)

    def _chat(self, arguments: dict[str, Any]) -> dict[str, Any]:
        if self.switch == "malformed":
            return {"verdict": 123}  # type: ignore[dict-item]
        if self.switch == "uncited":
            return {
                "verdict": VERDICT_NOT_PERMITTED,
                "conditions": [],
                "citations": [],
                "summary": "Uncited synthetic summary.",
            }
        if self.switch == "mismatched_citation":
            return {
                "verdict": VERDICT_NOT_PERMITTED,
                "conditions": [],
                "citations": [{"source_id": "passage-sterilization-1", "quote": "unsupported quote"}],
                "summary": "Mismatched citation synthetic summary.",
            }
        if self.switch == "no_governing":
            return {
                "verdict": VERDICT_NO_GOVERNING,
                "conditions": [],
                "citations": [],
                "summary": "No governing text in synthetic fixtures.",
            }
        if self.switch == "permitted_with_conditions":
            return {
                "verdict": VERDICT_PERMITTED_WITH_CONDITIONS,
                "conditions": ["proportionate therapeutic reason documented"],
                "citations": [
                    {
                        "source_id": "passage-eol-1",
                        "quote": "disproportionate means may be withdrawn",
                    }
                ],
                "summary": "Permitted with conditions (synthetic).",
            }
        if self.switch == "not_permitted" or self.switch == "normal":
            # Default ruling for flagged ethics topics in the mock: not permitted
            # unless a more specific switch is set. Tests that need PERMITTED set it.
            source = self._pick_source(str(arguments.get("query", "")))
            quote = FIXTURE_PASSAGES[source]["text"]
            verdict = (
                VERDICT_NOT_PERMITTED
                if self.switch in {"not_permitted", "normal"}
                else VERDICT_PERMITTED
            )
            if "organ donation" in str(arguments.get("query", "")).lower():
                verdict = VERDICT_PERMITTED_WITH_CONDITIONS
                return {
                    "verdict": verdict,
                    "conditions": ["certain death determination", "consent"],
                    "citations": [{"source_id": source, "quote": quote[:80]}],
                    "summary": "Synthetic ruling.",
                }
            return {
                "verdict": verdict,
                "conditions": [],
                "citations": [{"source_id": source, "quote": quote[:80]}],
                "summary": "Synthetic ruling.",
            }
        source = self._pick_source(str(arguments.get("query", "")))
        return {
            "verdict": VERDICT_PERMITTED,
            "conditions": [],
            "citations": [
                {"source_id": source, "quote": FIXTURE_PASSAGES[source]["text"][:80]}
            ],
            "summary": "Synthetic permitted ruling.",
        }

    def _sources_for_query(self, query: str) -> list[str]:
        q = query.lower()
        if "steriliz" in q:
            return ["passage-sterilization-1"]
        if "contracept" in q:
            return ["passage-contraception-1"]
        if "fertilization" in q or "ivf" in q or "assisted reproduction" in q:
            return ["passage-ivf-1"]
        if "gender" in q:
            return ["passage-gender-1"]
        if "organ" in q or "brain death" in q or "donation" in q:
            return ["passage-donation-1"]
        if "end-of-life" in q or "goals-of-care" in q or "withdraw" in q or "hastening" in q:
            return ["passage-eol-1"]
        if "abortion" in q or "prenatal" in q or "referral" in q:
            return ["passage-contraception-1"]
        return ["passage-eol-1"]

    def _pick_source(self, query: str) -> str:
        return self._sources_for_query(query)[0]

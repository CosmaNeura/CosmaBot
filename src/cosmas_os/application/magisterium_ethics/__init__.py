"""Magisterium ethics layer on the mock MCP (CB-10 / v8 §3.12).

Not wired to live user flows. Synthetic data only. No real Magisterium contact.
"""

from .abstractor import AbstractError, AbstractRecord, deidentify_and_abstract, render_question
from .cache import CachedRuling, EthicsRulingCache
from .cases import ETHICS_CASES, EthicsCase
from .client import (
    MagisteriumClientError,
    MagisteriumMcpClient,
    NetworkProbe,
    assert_endpoint_not_real,
)
from .constants import (
    MOCK_ENDPOINT,
    REAL_MAGISTERIUM_HOSTS,
)
from .flagger import FlagResult, flag_content
from .ledger import EthicsCheckRecord, EthicsLedger, EthicsLedgerError
from .mock_mcp import FIXTURE_PASSAGES, MockMagisteriumMcp, MockMcpError
from .outbound_scan import (
    ScanHit,
    VisitDenyList,
    assert_payload_free_of_identifiers,
    reply_payload_has_identifier,
    reply_text_has_identifier,
    scan_outbound,
)
from .override import OverrideResult, apply_clinician_override, validate_override_reason
from .pipeline import EthicsPipeline, EthicsResult

__all__ = [
    "AbstractError",
    "AbstractRecord",
    "CachedRuling",
    "ETHICS_CASES",
    "EthicsCase",
    "EthicsCheckRecord",
    "EthicsLedger",
    "EthicsLedgerError",
    "EthicsPipeline",
    "EthicsResult",
    "EthicsRulingCache",
    "FIXTURE_PASSAGES",
    "FlagResult",
    "MOCK_ENDPOINT",
    "MagisteriumClientError",
    "MagisteriumMcpClient",
    "MockMagisteriumMcp",
    "MockMcpError",
    "NetworkProbe",
    "OverrideResult",
    "REAL_MAGISTERIUM_HOSTS",
    "ScanHit",
    "VisitDenyList",
    "apply_clinician_override",
    "assert_endpoint_not_real",
    "assert_payload_free_of_identifiers",
    "deidentify_and_abstract",
    "flag_content",
    "render_question",
    "reply_payload_has_identifier",
    "reply_text_has_identifier",
    "scan_outbound",
    "validate_override_reason",
]

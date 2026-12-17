"""Constants for the Magisterium ethics layer (CB-10). Synthetic / mock only."""

from __future__ import annotations

AGGREGATE_TYPE = "ethics_check"
ADAPTER = "magisterium_ethics"
CHANNEL = "magisterium_mock"
POLICY_VERSION = "ethics-cb10-v1"
CHARTER_VERSION = "charter-synth-v1"
CONFIG_VERSION = "config-synth-v1"

# Real vendor host — never the default; client refuses it unless allow_real is set.
REAL_MAGISTERIUM_MCP_HOST = "mcp.magisterium.com"
REAL_MAGISTERIUM_HOSTS = frozenset(
    {
        "mcp.magisterium.com",
        "magisterium.com",
        "www.magisterium.com",
        "api.magisterium.com",
    }
)

MOCK_ENDPOINT = "mock://magisterium-ethics"

# Timeouts (proposed in §3.12); mock uses short values for tests.
CALL_TIMEOUT_SECONDS = 8.0
RULING_TIMEOUT_SECONDS = 20.0
MAX_REPLY_BYTES = 65_536

# Cache: keyed on abstracted question only; bounded; HOLD never served as pass.
CACHE_MAX_ENTRIES = 256
CACHE_TTL_SECONDS = 7 * 24 * 3600
CACHE_NO_GOVERNING_TTL_SECONDS = 3600

# Verdicts from §3.12.
VERDICT_PERMITTED = "PERMITTED"
VERDICT_PERMITTED_WITH_CONDITIONS = "PERMITTED WITH CONDITIONS"
VERDICT_NOT_PERMITTED = "NOT PERMITTED"
VERDICT_NO_GOVERNING = "NO GOVERNING TEXT FOUND"

OUTCOME_PASSED = "passed"
OUTCOME_HELD = "held"
OUTCOME_REMOVED = "removed"
OUTCOME_SKIPPED = "skipped"  # unflagged

HOLD_REASONS = frozenset(
    {
        "outbound_scan_block",
        "timeout",
        "error",
        "malformed_reply",
        "oversized_reply",
        "identifier_in_reply",
        "uncited",
        "mismatched_citation",
        "no_governing_text",
        "rate_limited",
        "unavailable",
        "crash_reconcile",
        "real_host_refused",
        "not_permitted",
    }
)

DOOR_FRONT = "front"
DOOR_BACK = "back"

CHECK_STATE_PENDING = "pending"
CHECK_STATE_CALLING = "calling"
CHECK_STATE_PASSED = "passed"
CHECK_STATE_HELD = "held"

"""Injectable Magisterium MCP client. Default is the in-process mock.

Nothing in this module reaches a real Magisterium endpoint. The endpoint is
injectable; tests default to the mock. Real network hosts are always refused
in this ticket.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Protocol
from urllib.parse import urlsplit

from .constants import (
    MAX_REPLY_BYTES,
    MOCK_ENDPOINT,
    REAL_MAGISTERIUM_HOSTS,
)
from .mock_mcp import MockMagisteriumMcp, MockMcpError


class MagisteriumClientError(RuntimeError):
    def __init__(self, code: str, message: str = "") -> None:
        super().__init__(message or code)
        self.code = code


class MagisteriumTransport(Protocol):
    def call_tool(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        ...


def _hostname(endpoint: str) -> str | None:
    """Normalize host: lowercase and strip a trailing DNS root dot."""
    if endpoint.startswith("mock://"):
        return None
    parts = urlsplit(endpoint)
    host = (parts.hostname or "").lower().rstrip(".")
    return host or None


def assert_endpoint_not_real(endpoint: str) -> None:
    """Refuse real Magisterium hosts and any http(s)/ws(s) network endpoint."""
    host = _hostname(endpoint)
    if host is None:
        return
    if host in REAL_MAGISTERIUM_HOSTS or host.endswith(".magisterium.com"):
        raise MagisteriumClientError("real_host_refused", host)
    lowered = endpoint.lower()
    if lowered.startswith(("http://", "https://", "ws://", "wss://")):
        raise MagisteriumClientError("network_host_refused", host or endpoint)


@dataclass
class NetworkProbe:
    """Records attempted network hosts for tests that assert zero real contact."""

    attempted_hosts: list[str]

    def note(self, endpoint: str) -> None:
        host = _hostname(endpoint)
        if host:
            self.attempted_hosts.append(host)


class MagisteriumMcpClient:
    """Client facade. Default transport is MockMagisteriumMcp; endpoint injectable."""

    def __init__(
        self,
        *,
        endpoint: str = MOCK_ENDPOINT,
        transport: MagisteriumTransport | None = None,
        network_probe: NetworkProbe | None = None,
        max_reply_bytes: int = MAX_REPLY_BYTES,
    ) -> None:
        self.endpoint = endpoint
        self.network_probe = network_probe or NetworkProbe(attempted_hosts=[])
        self.max_reply_bytes = max_reply_bytes
        assert_endpoint_not_real(endpoint)
        if transport is not None:
            self._transport = transport
        else:
            if endpoint != MOCK_ENDPOINT and not endpoint.startswith("mock://"):
                assert_endpoint_not_real(endpoint)
                raise MagisteriumClientError("transport_required_for_non_mock", endpoint)
            self._transport = MockMagisteriumMcp()

    @property
    def mock(self) -> MockMagisteriumMcp | None:
        return self._transport if isinstance(self._transport, MockMagisteriumMcp) else None

    def call_tool(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        self.network_probe.note(self.endpoint)
        assert_endpoint_not_real(self.endpoint)
        try:
            result = self._transport.call_tool(name, arguments)
        except MockMcpError as exc:
            raise MagisteriumClientError(exc.code, str(exc)) from exc
        raw = json.dumps(result, sort_keys=True, default=str).encode("utf-8")
        if len(raw) > self.max_reply_bytes:
            raise MagisteriumClientError("oversized_reply")
        if not isinstance(result, dict):
            raise MagisteriumClientError("malformed_reply")
        return result

"""Injectable Magisterium MCP client. Default is the in-process mock.

Nothing in this module reaches a real Magisterium endpoint. The endpoint is
injectable; tests default to the mock. Any attempt to contact a real network
host raises and fails closed.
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
    if endpoint.startswith("mock://"):
        return None
    parts = urlsplit(endpoint)
    host = (parts.hostname or "").lower()
    return host or None


def assert_endpoint_not_real(endpoint: str, *, allow_real: bool = False) -> None:
    """Refuse real Magisterium hosts unless allow_real is explicitly set.

    CB-10 never sets allow_real. A test fails if any real network host is contacted.
    """
    host = _hostname(endpoint)
    if host is None:
        return
    if host in REAL_MAGISTERIUM_HOSTS or host.endswith(".magisterium.com"):
        if not allow_real:
            raise MagisteriumClientError("real_host_refused", host)
    # Any non-mock http(s) endpoint is refused in this workstream.
    if endpoint.startswith("http://") or endpoint.startswith("https://"):
        if not allow_real:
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
        allow_real: bool = False,
        network_probe: NetworkProbe | None = None,
        max_reply_bytes: int = MAX_REPLY_BYTES,
    ) -> None:
        self.endpoint = endpoint
        self.allow_real = allow_real
        self.network_probe = network_probe or NetworkProbe(attempted_hosts=[])
        self.max_reply_bytes = max_reply_bytes
        assert_endpoint_not_real(endpoint, allow_real=allow_real)
        if transport is not None:
            self._transport = transport
        else:
            if endpoint != MOCK_ENDPOINT and not endpoint.startswith("mock://"):
                # No silent fallback to real HTTP. Refuse.
                assert_endpoint_not_real(endpoint, allow_real=False)
                raise MagisteriumClientError("transport_required_for_non_mock", endpoint)
            self._transport = MockMagisteriumMcp()

    @property
    def mock(self) -> MockMagisteriumMcp | None:
        return self._transport if isinstance(self._transport, MockMagisteriumMcp) else None

    def call_tool(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        self.network_probe.note(self.endpoint)
        assert_endpoint_not_real(self.endpoint, allow_real=self.allow_real)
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

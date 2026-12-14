"""Cloud-side ticket endpoint contract (port). Callers depend on this seam only.

The CB-03 runtime host is not required: desktop/host code calls TicketTransportPort.
A later real cloud adapter can replace FakeTicketSource without changing callers.
"""

from __future__ import annotations

from typing import Any, Protocol


class TicketTransportPort(Protocol):
    """Host-facing ticket transport seam."""

    def request_ticket(self, message: dict[str, Any]) -> dict[str, Any]:
        """Accept ticket.request; return ticket.deliver or ticket.error."""
        ...

    def acknowledge_ticket(self, message: dict[str, Any]) -> dict[str, Any]:
        """Accept ticket.ack; return ticket.result or ticket.error."""
        ...

    def recorded_acks(self) -> tuple[dict[str, Any], ...]:
        """Return recorded ack messages (synthetic local source only)."""
        ...

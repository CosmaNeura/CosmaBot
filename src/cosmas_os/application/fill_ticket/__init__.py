"""Fill-ticket producer + server-side ledger operation adapter (CB-08).

Not wired to live user flows. Synthetic data only.
"""

from .binding import (
    ChartReadPatientVisitBinding,
    EncounterIdentity,
    FillTicketBindingError,
    ScreenReadIdentity,
    require_page_read_matches_chart_binding,
)
from .constants import (
    ACTION,
    ADAPTER,
    FILL_TICKET_SCHEMA_VERSION,
    LANE,
)
from .effect import FillEffectReceipt, InMemoryFillEffect
from .ledger_adapter import (
    ensure_operation_for_approved_revision,
    execute_fill_operation,
    operation_idempotency_key,
    propose_approved_fill,
    reconcile_unknown_operation,
)
from .producer import FillTicket, produce_fill_ticket

__all__ = [
    "ACTION",
    "ADAPTER",
    "ChartReadPatientVisitBinding",
    "EncounterIdentity",
    "FILL_TICKET_SCHEMA_VERSION",
    "FillEffectReceipt",
    "FillTicket",
    "FillTicketBindingError",
    "InMemoryFillEffect",
    "LANE",
    "ScreenReadIdentity",
    "ensure_operation_for_approved_revision",
    "execute_fill_operation",
    "operation_idempotency_key",
    "produce_fill_ticket",
    "propose_approved_fill",
    "reconcile_unknown_operation",
    "require_page_read_matches_chart_binding",
]

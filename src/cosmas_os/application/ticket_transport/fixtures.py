"""Synthetic fill-ticket fixtures for the local fake ticket source. No PHI."""

from __future__ import annotations

from copy import deepcopy
from typing import Any

# Invented eval fixtures only. Never locked patients or real chart values.
SYNTHETIC_TICKETS: dict[str, dict[str, Any]] = {
    "synth-ticket-openemr-lab-001": {
        "fixture_id": "synth-fixture-openemr-lab-001",
        "fields": {
            "slot_lab_test": "Invented CMP Panel",
            "slot_dx_text": "Invented routine screening",
        },
    },
    "synth-ticket-openemr-lab-002": {
        "fixture_id": "synth-fixture-openemr-lab-002",
        "fields": {
            "slot_lab_test": "Invented Lipid Panel",
            "slot_dx_text": "Invented follow-up check",
        },
    },
}


def list_synthetic_ticket_ids() -> tuple[str, ...]:
    return tuple(sorted(SYNTHETIC_TICKETS))


def load_synthetic_ticket(ticket_id: str) -> dict[str, Any]:
    try:
        return deepcopy(SYNTHETIC_TICKETS[ticket_id])
    except KeyError as exc:
        raise KeyError(ticket_id) from exc

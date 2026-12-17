"""Versioned fill-ticket producer (v7 review fix 5).

Joins transcript version, encounter and screen read into one fill ticket and
binds the API chart-read patient/visit identity from a verified-visit
PrivateItem (ports.ehr_reads). Synthetic fixtures only.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from cosmas_os.domain.hashing import payload_hash
from cosmas_os.ports.ehr_reads import PrivateItem

from .binding import (
    EncounterIdentity,
    FillTicketBindingError,
    ScreenReadIdentity,
    binding_as_dict,
    require_page_read_matches_chart_binding,
    require_verified_visit_binding,
)
from .constants import FILL_TICKET_SCHEMA_VERSION


@dataclass(frozen=True)
class FillTicket:
    """Immutable versioned fill ticket ready for F-8 revision payload binding."""

    schema_version: int
    transcript_version: int
    encounter: dict[str, Any]
    screen_read: dict[str, Any]
    chart_binding: dict[str, Any]
    fields: dict[str, str]
    fill_ticket_hash: str

    def as_dict(self) -> dict[str, Any]:
        return {
            "schema_version": self.schema_version,
            "transcript_version": self.transcript_version,
            "encounter": dict(self.encounter),
            "screen_read": dict(self.screen_read),
            "chart_binding": dict(self.chart_binding),
            "fields": dict(self.fields),
            "fill_ticket_hash": self.fill_ticket_hash,
        }


def _require_positive_int(name: str, value: object) -> int:
    if type(value) is not int or isinstance(value, bool) or value < 1:
        raise FillTicketBindingError("fill_ticket_invalid", f"{name} must be a positive int")
    return value


def _require_fields(fields: Mapping[str, Any]) -> dict[str, str]:
    if not isinstance(fields, Mapping) or not fields:
        raise FillTicketBindingError("fill_ticket_invalid", "fields must be a non-empty mapping")
    cleaned: dict[str, str] = {}
    for key, value in fields.items():
        if not isinstance(key, str) or not key.startswith("slot_") or not key.strip():
            raise FillTicketBindingError("fill_ticket_invalid", "field keys must be slot_* strings")
        if not isinstance(value, str) or not value.strip() or len(value) > 256:
            raise FillTicketBindingError("fill_ticket_invalid", f"field {key} value is invalid")
        cleaned[key] = value
    return cleaned


def produce_fill_ticket(
    *,
    transcript_version: int,
    encounter: EncounterIdentity,
    screen_read: ScreenReadIdentity,
    verified_visit: PrivateItem,
    item_handle: str,
    fields: Mapping[str, Any],
    schema_version: int = FILL_TICKET_SCHEMA_VERSION,
    patient_link_id: str | None = None,
) -> FillTicket:
    """Build one versioned fill ticket or hard-reject on binding mismatch."""
    if schema_version != FILL_TICKET_SCHEMA_VERSION:
        raise FillTicketBindingError(
            "fill_ticket_bad_version",
            f"unsupported fill ticket schema_version {schema_version!r}",
        )
    version = _require_positive_int("transcript_version", transcript_version)
    cleaned_fields = _require_fields(fields)
    chart_binding = require_verified_visit_binding(
        verified_visit=verified_visit,
        item_handle=item_handle,
        patient_link_id=patient_link_id,
    )
    require_page_read_matches_chart_binding(
        chart_binding=chart_binding,
        encounter=encounter,
        screen_read=screen_read,
    )
    body = {
        "schema_version": FILL_TICKET_SCHEMA_VERSION,
        "transcript_version": version,
        "encounter": {
            "encounter_id": encounter.encounter_id,
            "patient_id": encounter.patient_id,
            "visit_id": encounter.visit_id,
        },
        "screen_read": {
            "patient_id": screen_read.patient_id,
            "visit_id": screen_read.visit_id,
            "screen_kind": screen_read.screen_kind,
            "tree_shape_hash": screen_read.tree_shape_hash,
        },
        "chart_binding": binding_as_dict(chart_binding),
        "fields": cleaned_fields,
    }
    digest = payload_hash(body)
    return FillTicket(
        schema_version=FILL_TICKET_SCHEMA_VERSION,
        transcript_version=version,
        encounter=body["encounter"],
        screen_read=body["screen_read"],
        chart_binding=body["chart_binding"],
        fields=cleaned_fields,
        fill_ticket_hash=digest,
    )


def recompute_fill_ticket_hash(fill_ticket: FillTicket) -> str:
    """Recompute the canonical hash from ticket fields (ignores claimed hash)."""
    body = {
        "schema_version": fill_ticket.schema_version,
        "transcript_version": fill_ticket.transcript_version,
        "encounter": dict(fill_ticket.encounter),
        "screen_read": dict(fill_ticket.screen_read),
        "chart_binding": dict(fill_ticket.chart_binding),
        "fields": dict(fill_ticket.fields),
    }
    return payload_hash(body)

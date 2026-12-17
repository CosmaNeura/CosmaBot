"""Versioned fill-ticket producer (v7 review fix 5).

Joins transcript version, encounter and screen read into one fill ticket and
binds the API chart-read patient/visit identity from a verified-visit
PrivateItem (ports.ehr_reads). Synthetic fixtures only.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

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

# Shared with the synthetic extension handoff in understand/map-screen.mjs.
_PAGE_READ_VERSION = 1
_PAGE_SCREEN_KINDS = frozenset({"visit_note", "lab_order", "message", "prescription_proposal"})
_PAGE_WORK_REF = re.compile(r"[a-f0-9]{32}")
_PAGE_SLOT = re.compile(r"slot_[a-z][a-z0-9_]{0,54}")
_MAX_PAGE_SLOTS = 32
_SCREEN_SHAPE = re.compile(r"[a-f0-9]{64}")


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


@dataclass(frozen=True)
class PageReadWork:
    """Trusted work context issued before local screen inference."""

    encounter: EncounterIdentity
    item_handle: str
    transcript_version: int
    draft_hash: str
    work_ref: str


@dataclass(frozen=True)
class CurrentPageReadWork:
    """Server-owned encounter, transcript and exact draft from one consistent read."""

    encounter: EncounterIdentity
    item_handle: str
    transcript_version: int
    fields: Mapping[str, str]
    verified_visit: PrivateItem


def issue_page_read_work(current: CurrentPageReadWork) -> PageReadWork:
    """Capture the exact draft the mapper is working against."""
    return PageReadWork(
        encounter=current.encounter,
        item_handle=current.item_handle,
        transcript_version=_require_positive_int("transcript_version", current.transcript_version),
        draft_hash=payload_hash(_require_fields(current.fields)),
        work_ref=uuid4().hex,
    )


def produce_fill_ticket_from_page_read(
    *,
    handoff: Mapping[str, Any],
    expected: PageReadWork,
    read_current: Callable[[str, str], CurrentPageReadWork | None],
) -> FillTicket:
    """Join a synthetic page read to a fresh trusted work record.

    The reader resolves the supplied encounter and chart handle together, after
    local inference. This produces an inert CB-08 ticket; the browser target is
    outside the v1 ticket contract.
    """
    if (
        not isinstance(handoff, Mapping)
        or handoff.keys() != {"version", "work_ref", "page_read", "slots"}
        or type(handoff["version"]) is not int
        or handoff["version"] != _PAGE_READ_VERSION
        or not isinstance(handoff["work_ref"], str)
        or not _PAGE_WORK_REF.fullmatch(handoff["work_ref"])
    ):
        raise FillTicketBindingError("page_read_invalid", "unsupported page-read handoff")
    if handoff["work_ref"] != expected.work_ref:
        raise FillTicketBindingError("page_read_stale", "page-read belongs to different work")
    read = handoff["page_read"]
    if (
        not isinstance(read, Mapping)
        or read.keys() != {"patient_id", "visit_id", "screen_kind", "tree_shape_hash"}
        or any(not isinstance(value, str) or not value.strip() or len(value) > 256 for value in read.values())
        or read["screen_kind"] not in _PAGE_SCREEN_KINDS
        or not _SCREEN_SHAPE.fullmatch(read["tree_shape_hash"])
    ):
        raise FillTicketBindingError("page_read_invalid", "invalid page-read identity or shape")

    slots = handoff["slots"]
    if (
        not isinstance(slots, list)
        or not 1 <= len(slots) <= _MAX_PAGE_SLOTS
        or any(not isinstance(slot, str) or not _PAGE_SLOT.fullmatch(slot) for slot in slots)
        or len(set(slots)) != len(slots)
    ):
        raise FillTicketBindingError("page_read_invalid", "invalid page-read draft slots")

    current = read_current(expected.encounter.encounter_id, expected.item_handle)
    if current is None:
        raise FillTicketBindingError("page_read_stale", "page-read work is unavailable")
    fields = _require_fields(current.fields)
    if (
        current.encounter != expected.encounter
        or current.item_handle != expected.item_handle
        or current.transcript_version != expected.transcript_version
        or payload_hash(fields) != expected.draft_hash
        or set(slots) != fields.keys()
    ):
        raise FillTicketBindingError("page_read_stale", "page-read work no longer matches the draft")
    return produce_fill_ticket(
        transcript_version=current.transcript_version,
        encounter=current.encounter,
        screen_read=ScreenReadIdentity(
            patient_id=read["patient_id"],
            visit_id=read["visit_id"],
            screen_kind=read["screen_kind"],
            tree_shape_hash=read["tree_shape_hash"],
        ),
        verified_visit=current.verified_visit,
        item_handle=current.item_handle,
        fields=fields,
    )

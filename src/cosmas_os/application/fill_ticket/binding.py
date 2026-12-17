"""Patient/visit binding rules shared with API chart reads (v7 review fix 5).

Page reads must satisfy the same verified-visit identity checks that
application/ehr_reads.py enforces on PrivateItem rows from ports.ehr_reads:
deleted patient/appointment, cancelled visit, patient_id match, and
item_handle match. Callers supply a verified PrivateItem — not raw ids.
Mismatches are hard rejections — never filled.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from cosmas_os.ports.ehr_reads import PrivateItem

from .constants import (
    BINDING_APPOINTMENT_CHANGED,
    BINDING_MISMATCH,
    BINDING_NOT_OBSERVED,
    BINDING_PATIENT_CHANGED,
    BINDING_RECORD_UNAVAILABLE,
)


class FillTicketBindingError(ValueError):
    """Hard rejection when page/chart patient or visit identity does not match."""

    def __init__(self, code: str, detail: str) -> None:
        super().__init__(detail)
        self.code = code
        self.detail = detail


@dataclass(frozen=True)
class ChartReadPatientVisitBinding:
    """Patient + visit identity derived from a verified-visit PrivateItem.

    Built only through require_verified_visit_binding — never from caller ids.
    """

    patient_id: str
    visit_id: str
    visit_patient_id: str
    item_handle: str
    patient_link_id: str | None = None

    def __post_init__(self) -> None:
        for name, value in (
            ("patient_id", self.patient_id),
            ("visit_id", self.visit_id),
            ("visit_patient_id", self.visit_patient_id),
            ("item_handle", self.item_handle),
        ):
            if not isinstance(value, str) or not value.strip():
                raise FillTicketBindingError(BINDING_MISMATCH, f"chart binding {name} is required")
        if self.patient_link_id is not None and (
            not isinstance(self.patient_link_id, str) or not self.patient_link_id.strip()
        ):
            raise FillTicketBindingError(BINDING_MISMATCH, "chart binding patient_link_id is invalid")
        if self.patient_id != self.visit_patient_id:
            raise FillTicketBindingError(
                BINDING_APPOINTMENT_CHANGED,
                "visit patient_id does not match patient (chart-read binding)",
            )


@dataclass(frozen=True)
class ScreenReadIdentity:
    """Patient/visit claimed by a page (screen) read."""

    patient_id: str
    visit_id: str
    screen_kind: str
    tree_shape_hash: str

    def __post_init__(self) -> None:
        for name, value in (
            ("patient_id", self.patient_id),
            ("visit_id", self.visit_id),
            ("screen_kind", self.screen_kind),
            ("tree_shape_hash", self.tree_shape_hash),
        ):
            if not isinstance(value, str) or not value.strip():
                raise FillTicketBindingError(BINDING_MISMATCH, f"screen_read {name} is required")


@dataclass(frozen=True)
class EncounterIdentity:
    """Encounter joined into the fill ticket (synthetic ids only in tests)."""

    encounter_id: str
    patient_id: str
    visit_id: str

    def __post_init__(self) -> None:
        for name, value in (
            ("encounter_id", self.encounter_id),
            ("patient_id", self.patient_id),
            ("visit_id", self.visit_id),
        ):
            if not isinstance(value, str) or not value.strip():
                raise FillTicketBindingError(BINDING_MISMATCH, f"encounter {name} is required")


def require_verified_visit_binding(
    *,
    verified_visit: PrivateItem,
    item_handle: str,
    patient_link_id: str | None = None,
) -> ChartReadPatientVisitBinding:
    """Derive chart binding from a verified-visit PrivateItem (ports.ehr_reads).

    Applies the same verified-visit refusals as ehr_reads._snapshot for
    kind in (verified_visit, verified_problems, verified_medications):
    patient present and not deleted, appointment not deleted, patient_id
    match, status present and not Cancelled, and handle match.
    """
    if not isinstance(verified_visit, PrivateItem):
        raise FillTicketBindingError(BINDING_MISMATCH, "verified_visit must be a PrivateItem")
    if not isinstance(item_handle, str) or not item_handle.strip():
        raise FillTicketBindingError(BINDING_MISMATCH, "item_handle is required")

    appointment = verified_visit.appointment
    patient = verified_visit.patient

    # Mirror ehr_reads._snapshot verified-visit guard (deleted / cancelled / handle).
    if patient is None or getattr(patient, "deleted_at", None) is not None:
        raise FillTicketBindingError(
            BINDING_RECORD_UNAVAILABLE,
            "verified visit patient is missing or deleted",
        )
    if getattr(appointment, "deleted_at", None) is not None:
        raise FillTicketBindingError(
            BINDING_RECORD_UNAVAILABLE,
            "verified visit appointment is deleted",
        )
    if appointment.patient_id is None or appointment.patient_id != patient.patient_id:
        raise FillTicketBindingError(
            BINDING_APPOINTMENT_CHANGED,
            "verified visit appointment patient_id does not match patient",
        )
    if appointment.status is None or appointment.status == "Cancelled":
        raise FillTicketBindingError(
            BINDING_APPOINTMENT_CHANGED,
            "verified visit appointment is cancelled or missing status",
        )
    if str(verified_visit.handle) != item_handle:
        raise FillTicketBindingError(
            BINDING_NOT_OBSERVED,
            "verified visit handle does not match item_handle",
        )

    return ChartReadPatientVisitBinding(
        patient_id=str(patient.patient_id),
        visit_id=str(appointment.appointment_id),
        visit_patient_id=str(appointment.patient_id),
        item_handle=item_handle,
        patient_link_id=patient_link_id,
    )


def require_page_read_matches_chart_binding(
    *,
    chart_binding: ChartReadPatientVisitBinding,
    encounter: EncounterIdentity,
    screen_read: ScreenReadIdentity,
) -> None:
    """Hard-stop page reads that diverge from the API chart-read patient/visit binding."""
    if encounter.patient_id != chart_binding.patient_id:
        raise FillTicketBindingError(
            BINDING_PATIENT_CHANGED,
            "encounter patient_id does not match chart-read binding",
        )
    if encounter.visit_id != chart_binding.visit_id:
        raise FillTicketBindingError(
            BINDING_APPOINTMENT_CHANGED,
            "encounter visit_id does not match chart-read binding",
        )
    if screen_read.patient_id != chart_binding.patient_id:
        raise FillTicketBindingError(
            BINDING_PATIENT_CHANGED,
            "screen_read patient_id does not match chart-read binding",
        )
    if screen_read.visit_id != chart_binding.visit_id:
        raise FillTicketBindingError(
            BINDING_APPOINTMENT_CHANGED,
            "screen_read visit_id does not match chart-read binding",
        )


def binding_as_dict(binding: ChartReadPatientVisitBinding) -> dict[str, Any]:
    return {
        "patient_id": binding.patient_id,
        "visit_id": binding.visit_id,
        "visit_patient_id": binding.visit_patient_id,
        "item_handle": binding.item_handle,
        "patient_link_id": binding.patient_link_id,
    }


def reverify_fill_ticket_binding(
    *,
    fill_ticket_dict: dict[str, Any],
    verified_visit: PrivateItem,
    item_handle: str,
    patient_link_id: str | None = None,
) -> ChartReadPatientVisitBinding:
    """Re-check a proposed fill ticket against a live verified-visit PrivateItem."""
    chart_binding = require_verified_visit_binding(
        verified_visit=verified_visit,
        item_handle=item_handle,
        patient_link_id=patient_link_id,
    )
    claimed = fill_ticket_dict.get("chart_binding")
    if not isinstance(claimed, dict):
        raise FillTicketBindingError(BINDING_MISMATCH, "fill ticket chart_binding missing")
    expected = binding_as_dict(chart_binding)
    for key in ("patient_id", "visit_id", "visit_patient_id", "item_handle"):
        if claimed.get(key) != expected[key]:
            raise FillTicketBindingError(
                BINDING_MISMATCH,
                f"fill ticket chart_binding.{key} does not match verified visit",
            )
    if patient_link_id is not None and claimed.get("patient_link_id") not in {
        None,
        patient_link_id,
    }:
        raise FillTicketBindingError(
            BINDING_MISMATCH,
            "fill ticket patient_link_id does not match propose link",
        )
    encounter_raw = fill_ticket_dict.get("encounter")
    screen_raw = fill_ticket_dict.get("screen_read")
    if not isinstance(encounter_raw, dict) or not isinstance(screen_raw, dict):
        raise FillTicketBindingError(BINDING_MISMATCH, "fill ticket encounter/screen_read missing")
    require_page_read_matches_chart_binding(
        chart_binding=chart_binding,
        encounter=EncounterIdentity(
            encounter_id=str(encounter_raw["encounter_id"]),
            patient_id=str(encounter_raw["patient_id"]),
            visit_id=str(encounter_raw["visit_id"]),
        ),
        screen_read=ScreenReadIdentity(
            patient_id=str(screen_raw["patient_id"]),
            visit_id=str(screen_raw["visit_id"]),
            screen_kind=str(screen_raw["screen_kind"]),
            tree_shape_hash=str(screen_raw["tree_shape_hash"]),
        ),
    )
    return chart_binding

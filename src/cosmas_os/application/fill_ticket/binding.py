"""Patient/visit binding rules shared with API chart reads (v7 review fix 5).

Page reads must satisfy the same patient/visit identity checks that
application/ehr_reads.py enforces on verified visits: the visit's patient_id
must match the patient record, and a later screen read must match that binding.
Mismatches are hard rejections — never filled.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from .constants import (
    BINDING_APPOINTMENT_CHANGED,
    BINDING_MISMATCH,
    BINDING_PATIENT_CHANGED,
)


class FillTicketBindingError(ValueError):
    """Hard rejection when page/chart patient or visit identity does not match."""

    def __init__(self, code: str, detail: str) -> None:
        super().__init__(detail)
        self.code = code
        self.detail = detail


@dataclass(frozen=True)
class ChartReadPatientVisitBinding:
    """Patient + visit identity from the API chart-read path.

    Mirrors the verified-visit pairing in ehr_reads: appointment.patient_id
    must equal patient.patient_id before any dependent read proceeds.
    """

    patient_id: str
    visit_id: str
    visit_patient_id: str
    patient_link_id: str | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.patient_id, str) or not self.patient_id.strip():
            raise FillTicketBindingError(BINDING_MISMATCH, "chart binding patient_id is required")
        if not isinstance(self.visit_id, str) or not self.visit_id.strip():
            raise FillTicketBindingError(BINDING_MISMATCH, "chart binding visit_id is required")
        if not isinstance(self.visit_patient_id, str) or not self.visit_patient_id.strip():
            raise FillTicketBindingError(BINDING_MISMATCH, "chart binding visit_patient_id is required")
        if self.patient_link_id is not None and (
            not isinstance(self.patient_link_id, str) or not self.patient_link_id.strip()
        ):
            raise FillTicketBindingError(BINDING_MISMATCH, "chart binding patient_link_id is invalid")
        # Chart-read verify rule: appointment.patient_id must equal patient.patient_id.
        require_visit_belongs_to_patient(
            patient_id=self.patient_id,
            visit_patient_id=self.visit_patient_id,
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


def require_visit_belongs_to_patient(*, patient_id: str, visit_patient_id: str) -> None:
    """Refuse when a visit's patient_id does not match the patient (chart-read rule)."""
    if patient_id != visit_patient_id:
        raise FillTicketBindingError(
            BINDING_APPOINTMENT_CHANGED,
            "visit patient_id does not match patient (chart-read binding)",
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
        "patient_link_id": binding.patient_link_id,
    }

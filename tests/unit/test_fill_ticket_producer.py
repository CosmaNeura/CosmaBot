"""CB-08 fill-ticket producer: versioning + chart-read patient/visit binding."""

from __future__ import annotations

import pytest

from cosmas_os.application.fill_ticket import (
    FILL_TICKET_SCHEMA_VERSION,
    ChartReadPatientVisitBinding,
    EncounterIdentity,
    FillTicketBindingError,
    ScreenReadIdentity,
    produce_fill_ticket,
)
from cosmas_os.application.fill_ticket.constants import (
    BINDING_APPOINTMENT_CHANGED,
    BINDING_PATIENT_CHANGED,
)


def _binding(**changes):
    base = {
        "patient_id": "synth-patient-001",
        "visit_id": "synth-visit-001",
        "visit_patient_id": "synth-patient-001",
        "patient_link_id": "synth-link-001",
    }
    base.update(changes)
    return ChartReadPatientVisitBinding(**base)


def _encounter(**changes):
    base = {
        "encounter_id": "synth-encounter-001",
        "patient_id": "synth-patient-001",
        "visit_id": "synth-visit-001",
    }
    base.update(changes)
    return EncounterIdentity(**base)


def _screen(**changes):
    base = {
        "patient_id": "synth-patient-001",
        "visit_id": "synth-visit-001",
        "screen_kind": "lab_order",
        "tree_shape_hash": "a" * 64,
    }
    base.update(changes)
    return ScreenReadIdentity(**base)


def test_fill_ticket_is_versioned_and_binds_transcript_encounter_and_screen() -> None:
    ticket = produce_fill_ticket(
        transcript_version=3,
        encounter=_encounter(),
        screen_read=_screen(),
        chart_binding=_binding(),
        fields={"slot_lab_test": "Invented CMP Panel", "slot_dx_text": "Invented screening"},
    )
    assert ticket.schema_version == FILL_TICKET_SCHEMA_VERSION == 1
    assert ticket.transcript_version == 3
    assert ticket.encounter["encounter_id"] == "synth-encounter-001"
    assert ticket.screen_read["screen_kind"] == "lab_order"
    assert ticket.chart_binding["patient_id"] == "synth-patient-001"
    assert ticket.fill_ticket_hash
    assert "schema_version" in ticket.as_dict()


def test_chart_binding_rejects_visit_patient_mismatch() -> None:
    # Mutation guard: dropping require_visit_belongs_to_patient would accept this.
    with pytest.raises(FillTicketBindingError) as raised:
        _binding(visit_patient_id="synth-patient-OTHER")
    assert raised.value.code == BINDING_APPOINTMENT_CHANGED


def test_screen_patient_mismatch_is_hard_rejection() -> None:
    with pytest.raises(FillTicketBindingError) as raised:
        produce_fill_ticket(
            transcript_version=1,
            encounter=_encounter(),
            screen_read=_screen(patient_id="synth-patient-OTHER"),
            chart_binding=_binding(),
            fields={"slot_lab_test": "Invented CMP Panel"},
        )
    assert raised.value.code == BINDING_PATIENT_CHANGED


def test_screen_visit_mismatch_is_hard_rejection() -> None:
    with pytest.raises(FillTicketBindingError) as raised:
        produce_fill_ticket(
            transcript_version=1,
            encounter=_encounter(),
            screen_read=_screen(visit_id="synth-visit-OTHER"),
            chart_binding=_binding(),
            fields={"slot_lab_test": "Invented CMP Panel"},
        )
    assert raised.value.code == BINDING_APPOINTMENT_CHANGED


def test_encounter_patient_mismatch_is_hard_rejection() -> None:
    with pytest.raises(FillTicketBindingError) as raised:
        produce_fill_ticket(
            transcript_version=1,
            encounter=_encounter(patient_id="synth-patient-OTHER"),
            screen_read=_screen(),
            chart_binding=_binding(),
            fields={"slot_lab_test": "Invented CMP Panel"},
        )
    assert raised.value.code == BINDING_PATIENT_CHANGED


def test_unsupported_schema_version_fails_closed() -> None:
    with pytest.raises(FillTicketBindingError) as raised:
        produce_fill_ticket(
            transcript_version=1,
            encounter=_encounter(),
            screen_read=_screen(),
            chart_binding=_binding(),
            fields={"slot_lab_test": "Invented CMP Panel"},
            schema_version=FILL_TICKET_SCHEMA_VERSION + 1,
        )
    assert raised.value.code == "fill_ticket_bad_version"


def test_binding_error_codes_match_ehr_reads_names() -> None:
    # Parity: page-read refusals reuse chart-read patient/visit codes.
    from pathlib import Path

    source = (
        Path(__file__).resolve().parents[2]
        / "src/cosmas_os/application/ehr_reads.py"
    ).read_text(encoding="utf-8")
    assert 'raise ws.WorkspaceError("ehr_read_patient_changed")' in source
    assert 'raise ws.WorkspaceError("ehr_read_appointment_changed")' in source
    assert BINDING_PATIENT_CHANGED == "ehr_read_patient_changed"
    assert BINDING_APPOINTMENT_CHANGED == "ehr_read_appointment_changed"

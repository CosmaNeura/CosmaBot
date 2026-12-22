"""CB-08 fill-ticket producer: versioning + verified-visit binding."""

from __future__ import annotations

import re
from dataclasses import replace
from datetime import UTC, date, datetime
from pathlib import Path
from uuid import uuid4

import pytest

from cosmas_os.application.fill_ticket import (
    FILL_TICKET_SCHEMA_VERSION,
    EncounterIdentity,
    FillTicket,
    FillTicketBindingError,
    ScreenReadIdentity,
    produce_fill_ticket,
    propose_approved_fill,
    require_verified_visit_binding,
)
from cosmas_os.application.fill_ticket.constants import (
    BINDING_APPOINTMENT_CHANGED,
    BINDING_NOT_OBSERVED,
    BINDING_PATIENT_CHANGED,
    BINDING_RECORD_UNAVAILABLE,
)
from cosmas_os.application.fill_ticket.producer import (
    _MAX_PAGE_SLOTS,
    _PAGE_READ_VERSION,
    _PAGE_SCREEN_KINDS,
    _PAGE_SLOT,
    _PAGE_WORK_REF,
    CurrentPageReadWork,
    issue_page_read_work,
    produce_fill_ticket_from_page_read,
    recompute_fill_ticket_hash,
)
from cosmas_os.ports.ehr_reads import PrivateAppointment, PrivateItem, PrivatePatient


def _visit(**changes):
    handle = changes.pop("handle", uuid4())
    appt_changes = changes.pop("appointment", {})
    patient_changes = changes.pop("patient", {})
    deleted_patient = changes.pop("deleted_patient", False)
    deleted_appointment = changes.pop("deleted_appointment", False)
    patient_id = str(changes.pop("patient_id", "2001"))
    visit_id = str(changes.pop("visit_id", "1001"))
    status = changes.pop("status", "Confirmed")
    assert not changes, changes
    patient = None if patient_changes.pop("absent", False) else PrivatePatient(
        patient_id=patient_id,
        first_name="Invented",
        last_name="Patient",
        birth_date=date(1980, 1, 15),
        primary_physician_id="3001",
        deleted_at=datetime(2026, 1, 1, tzinfo=UTC) if deleted_patient else None,
        **patient_changes,
    )
    appointment = PrivateAppointment(
        appointment_id=visit_id,
        patient_id=patient_id if not appt_changes.pop("patient_mismatch", False) else "9999",
        physician_id="3001",
        starts_at=datetime(2026, 12, 17, 15, 0, tzinfo=UTC),
        ends_at=datetime(2026, 12, 17, 15, 30, tzinfo=UTC),
        status=status,
        scheduled_date_raw="2026-12-17T15:00:00+00:00",
        deleted_at=datetime(2026, 1, 1, tzinfo=UTC) if deleted_appointment else None,
        **appt_changes,
    )
    return PrivateItem(handle=handle, appointment=appointment, patient=patient), str(handle)


def _encounter(visit: PrivateItem, **changes):
    base = {
        "encounter_id": "synth-encounter-001",
        "patient_id": str(visit.patient.patient_id),
        "visit_id": str(visit.appointment.appointment_id),
    }
    base.update(changes)
    return EncounterIdentity(**base)


def _screen(visit: PrivateItem, **changes):
    base = {
        "patient_id": str(visit.patient.patient_id),
        "visit_id": str(visit.appointment.appointment_id),
        "screen_kind": "lab_order",
        "tree_shape_hash": "a" * 64,
    }
    base.update(changes)
    return ScreenReadIdentity(**base)


def test_fill_ticket_is_versioned_and_binds_transcript_encounter_and_screen() -> None:
    visit, handle = _visit()
    ticket = produce_fill_ticket(
        transcript_version=3,
        encounter=_encounter(visit),
        screen_read=_screen(visit),
        verified_visit=visit,
        item_handle=handle,
        fields={"slot_lab_test": "Invented CMP Panel", "slot_dx_text": "Invented screening"},
    )
    assert ticket.schema_version == FILL_TICKET_SCHEMA_VERSION == 1
    assert ticket.transcript_version == 3
    assert ticket.encounter["encounter_id"] == "synth-encounter-001"
    assert ticket.screen_read["screen_kind"] == "lab_order"
    assert ticket.chart_binding["patient_id"] == "2001"
    assert ticket.chart_binding["item_handle"] == handle
    assert ticket.fill_ticket_hash
    assert "schema_version" in ticket.as_dict()


def test_verified_visit_patient_mismatch_on_appointment_is_hard_rejection() -> None:
    visit, handle = _visit(appointment={"patient_mismatch": True})
    with pytest.raises(FillTicketBindingError) as raised:
        require_verified_visit_binding(verified_visit=visit, item_handle=handle)
    assert raised.value.code == BINDING_APPOINTMENT_CHANGED


def test_screen_patient_mismatch_is_hard_rejection() -> None:
    visit, handle = _visit()
    with pytest.raises(FillTicketBindingError) as raised:
        produce_fill_ticket(
            transcript_version=1,
            encounter=_encounter(visit),
            screen_read=_screen(visit, patient_id="9999"),
            verified_visit=visit,
            item_handle=handle,
            fields={"slot_lab_test": "Invented CMP Panel"},
        )
    assert raised.value.code == BINDING_PATIENT_CHANGED


def test_screen_visit_mismatch_is_hard_rejection() -> None:
    visit, handle = _visit()
    with pytest.raises(FillTicketBindingError) as raised:
        produce_fill_ticket(
            transcript_version=1,
            encounter=_encounter(visit),
            screen_read=_screen(visit, visit_id="9999"),
            verified_visit=visit,
            item_handle=handle,
            fields={"slot_lab_test": "Invented CMP Panel"},
        )
    assert raised.value.code == BINDING_APPOINTMENT_CHANGED


def test_encounter_patient_mismatch_is_hard_rejection() -> None:
    visit, handle = _visit()
    with pytest.raises(FillTicketBindingError) as raised:
        produce_fill_ticket(
            transcript_version=1,
            encounter=_encounter(visit, patient_id="9999"),
            screen_read=_screen(visit),
            verified_visit=visit,
            item_handle=handle,
            fields={"slot_lab_test": "Invented CMP Panel"},
        )
    assert raised.value.code == BINDING_PATIENT_CHANGED


def test_cancelled_visit_is_hard_rejection() -> None:
    visit, handle = _visit(status="Cancelled")
    with pytest.raises(FillTicketBindingError) as raised:
        produce_fill_ticket(
            transcript_version=1,
            encounter=_encounter(visit),
            screen_read=_screen(visit),
            verified_visit=visit,
            item_handle=handle,
            fields={"slot_lab_test": "Invented CMP Panel"},
        )
    assert raised.value.code == BINDING_APPOINTMENT_CHANGED


def test_deleted_patient_record_is_hard_rejection() -> None:
    visit, handle = _visit(deleted_patient=True)
    with pytest.raises(FillTicketBindingError) as raised:
        produce_fill_ticket(
            transcript_version=1,
            encounter=_encounter(visit),
            screen_read=_screen(visit),
            verified_visit=visit,
            item_handle=handle,
            fields={"slot_lab_test": "Invented CMP Panel"},
        )
    assert raised.value.code == BINDING_RECORD_UNAVAILABLE


def test_deleted_appointment_record_is_hard_rejection() -> None:
    visit, handle = _visit(deleted_appointment=True)
    with pytest.raises(FillTicketBindingError) as raised:
        require_verified_visit_binding(verified_visit=visit, item_handle=handle)
    assert raised.value.code == BINDING_RECORD_UNAVAILABLE


def test_handle_mismatch_is_hard_rejection() -> None:
    visit, _handle = _visit()
    with pytest.raises(FillTicketBindingError) as raised:
        require_verified_visit_binding(verified_visit=visit, item_handle=str(uuid4()))
    assert raised.value.code == BINDING_NOT_OBSERVED


def test_unsupported_schema_version_fails_closed() -> None:
    visit, handle = _visit()
    with pytest.raises(FillTicketBindingError) as raised:
        produce_fill_ticket(
            transcript_version=1,
            encounter=_encounter(visit),
            screen_read=_screen(visit),
            verified_visit=visit,
            item_handle=handle,
            fields={"slot_lab_test": "Invented CMP Panel"},
            schema_version=FILL_TICKET_SCHEMA_VERSION + 1,
        )
    assert raised.value.code == "fill_ticket_bad_version"


def test_binding_error_codes_match_ehr_reads_names() -> None:
    from pathlib import Path

    source = (
        Path(__file__).resolve().parents[2]
        / "src/cosmas_os/application/ehr_reads.py"
    ).read_text(encoding="utf-8")
    assert 'raise ws.WorkspaceError("ehr_read_patient_changed")' in source
    assert 'raise ws.WorkspaceError("ehr_read_appointment_changed")' in source
    assert 'raise ws.WorkspaceError("ehr_read_record_unavailable")' in source
    assert 'a.status == "Cancelled"' in source
    assert "deleted_at" in source
    assert "item_handle" in source
    assert BINDING_PATIENT_CHANGED == "ehr_read_patient_changed"
    assert BINDING_APPOINTMENT_CHANGED == "ehr_read_appointment_changed"
    assert BINDING_RECORD_UNAVAILABLE == "ehr_read_record_unavailable"
    # Shared type: producer imports PrivateItem from the same ports module ehr_reads uses.
    assert "PrivateItem" in source


def test_tampered_payload_hash_is_refused_on_propose(session, seeded) -> None:
    visit, handle = _visit()
    ticket = produce_fill_ticket(
        transcript_version=1,
        encounter=_encounter(visit),
        screen_read=_screen(visit),
        verified_visit=visit,
        item_handle=handle,
        fields={"slot_lab_test": "Invented CMP Panel"},
    )
    tampered = FillTicket(
        schema_version=ticket.schema_version,
        transcript_version=ticket.transcript_version,
        encounter=ticket.encounter,
        screen_read=ticket.screen_read,
        chart_binding=ticket.chart_binding,
        fields={"slot_lab_test": "Tampered Value"},
        fill_ticket_hash=ticket.fill_ticket_hash,
    )
    with pytest.raises(FillTicketBindingError) as raised:
        propose_approved_fill(
            session,
            box_id=seeded["box_id"],
            actor_id=seeded["owner_id"],
            fill_ticket=tampered,
            verified_visit=visit,
            item_handle=handle,
        )
    assert raised.value.code == "fill_ticket_hash_mismatch"


def test_hand_built_ticket_bypassing_producer_is_refused(session, seeded) -> None:
    visit, handle = _visit()
    hand_built = FillTicket(
        schema_version=1,
        transcript_version=1,
        encounter={
            "encounter_id": "synth-encounter-001",
            "patient_id": "2001",
            "visit_id": "1001",
        },
        screen_read={
            "patient_id": "2001",
            "visit_id": "1001",
            "screen_kind": "lab_order",
            "tree_shape_hash": "a" * 64,
        },
        chart_binding={
            "patient_id": "2001",
            "visit_id": "1001",
            "visit_patient_id": "2001",
            "item_handle": handle,
            "patient_link_id": None,
        },
        fields={"slot_lab_test": "Invented CMP Panel"},
        fill_ticket_hash="0" * 64,
    )
    with pytest.raises(FillTicketBindingError) as raised:
        propose_approved_fill(
            session,
            box_id=seeded["box_id"],
            actor_id=seeded["owner_id"],
            fill_ticket=hand_built,
            verified_visit=visit,
            item_handle=handle,
        )
    assert raised.value.code == "fill_ticket_hash_mismatch"


def test_propose_refuses_cancelled_verified_visit(session, seeded) -> None:
    good, handle = _visit()
    ticket = produce_fill_ticket(
        transcript_version=1,
        encounter=_encounter(good),
        screen_read=_screen(good),
        verified_visit=good,
        item_handle=handle,
        fields={"slot_lab_test": "Invented CMP Panel"},
    )
    cancelled, _ = _visit(handle=good.handle, status="Cancelled")
    with pytest.raises(FillTicketBindingError) as raised:
        propose_approved_fill(
            session,
            box_id=seeded["box_id"],
            actor_id=seeded["owner_id"],
            fill_ticket=ticket,
            verified_visit=cancelled,
            item_handle=handle,
        )
    assert raised.value.code == BINDING_APPOINTMENT_CHANGED


def test_propose_refuses_deleted_verified_visit(session, seeded) -> None:
    good, handle = _visit()
    ticket = produce_fill_ticket(
        transcript_version=1,
        encounter=_encounter(good),
        screen_read=_screen(good),
        verified_visit=good,
        item_handle=handle,
        fields={"slot_lab_test": "Invented CMP Panel"},
    )
    deleted, _ = _visit(handle=good.handle, deleted_patient=True)
    with pytest.raises(FillTicketBindingError) as raised:
        propose_approved_fill(
            session,
            box_id=seeded["box_id"],
            actor_id=seeded["owner_id"],
            fill_ticket=ticket,
            verified_visit=deleted,
            item_handle=handle,
        )
    assert raised.value.code == BINDING_RECORD_UNAVAILABLE


def _page_work(**changes):
    visit, handle = _visit()
    initial = CurrentPageReadWork(
        encounter=_encounter(visit),
        item_handle=handle,
        transcript_version=3,
        fields={"slot_lab_test": "Invented CMP Panel", "slot_dx_text": "Invented screening"},
        verified_visit=visit,
    )
    expected = issue_page_read_work(initial)
    handoff = {
        "version": 1,
        "work_ref": expected.work_ref,
        "page_read": {
            "patient_id": initial.encounter.patient_id,
            "visit_id": initial.encounter.visit_id,
            "screen_kind": "lab_order",
            "tree_shape_hash": "a" * 64,
        },
        "slots": ["slot_lab_test", "slot_dx_text"],
    }
    handoff.update(changes)
    return initial, expected, handoff


def test_page_handoff_resolves_authoritative_work_and_uses_exact_values():
    initial, expected, handoff = _page_work()
    reads = []

    def read_current(encounter_id, handle):
        reads.append((encounter_id, handle))
        return replace(initial, fields=dict(reversed(list(initial.fields.items()))))

    ticket = produce_fill_ticket_from_page_read(
        handoff=handoff, expected=expected, read_current=read_current,
    )
    assert reads == [(initial.encounter.encounter_id, initial.item_handle)]
    assert ticket.fields == initial.fields
    assert ticket.screen_read == handoff["page_read"]
    assert ticket.transcript_version == 3
    assert ticket.fill_ticket_hash == recompute_fill_ticket_hash(ticket)


@pytest.mark.parametrize(
    ("name", "value", "code"),
    [
        ("patient_id", "synth-wrong-patient", BINDING_PATIENT_CHANGED),
        ("visit_id", "synth-wrong-visit", BINDING_APPOINTMENT_CHANGED),
        ("patient_id", "", "page_read_invalid"),
        ("visit_id", None, "page_read_invalid"),
        ("screen_kind", [], "page_read_invalid"),
        ("screen_kind", "unknown", "page_read_invalid"),
        ("tree_shape_hash", "b" * 63, "page_read_invalid"),
        ("tree_shape_hash", "G" * 64, "page_read_invalid"),
        ("patient_id", "a" * 257, "page_read_invalid"),
    ],
)
def test_page_handoff_refuses_invalid_or_wrong_page_identity(name, value, code):
    initial, expected, handoff = _page_work()
    handoff["page_read"][name] = value
    with pytest.raises(FillTicketBindingError) as raised:
        produce_fill_ticket_from_page_read(
            handoff=handoff, expected=expected, read_current=lambda *_: initial,
        )
    assert raised.value.code == code


@pytest.mark.parametrize("mutation", [
    {"version": True},
    {"version": 2},
    {"work_ref": "not-issued"},
    {"unexpected": "Invented"},
    {"slots": "slot_lab_test"},
    {"slots": []},
    {"slots": ["slot_lab_test", "slot_lab_test"]},
    {"slots": ["raw_input"]},
    {"slots": ["slot_" + "a" * 56]},
    {"slots": [f"slot_field_{index}" for index in range(33)]},
    {"page_read": {}},
])
def test_page_handoff_malformed_contract_refuses_before_lookup(mutation):
    _initial, expected, handoff = _page_work(**mutation)

    def unexpected_lookup(*_):
        pytest.fail("malformed handoff reached the authoritative lookup")

    with pytest.raises(FillTicketBindingError) as raised:
        produce_fill_ticket_from_page_read(
            handoff=handoff, expected=expected, read_current=unexpected_lookup,
        )
    assert raised.value.code == "page_read_invalid"


@pytest.mark.parametrize("change", ["missing", "encounter", "handle", "version", "value", "slots"])
def test_page_handoff_rejects_stale_work_even_with_original_page_identity(change):
    initial, expected, handoff = _page_work()
    changed = {
        "missing": None,
        "encounter": replace(initial, encounter=replace(initial.encounter, encounter_id="synth-moved")),
        "handle": replace(initial, item_handle="synth-other-handle"),
        "version": replace(initial, transcript_version=4),
        "value": replace(initial, fields={**initial.fields, "slot_dx_text": "Invented screening "}),
        "slots": initial,
    }[change]
    if change == "slots":
        handoff["slots"] = ["slot_lab_test", "slot_unexpected"]
    with pytest.raises(FillTicketBindingError) as raised:
        produce_fill_ticket_from_page_read(
            handoff=handoff, expected=expected, read_current=lambda *_: changed,
        )
    assert raised.value.code == "page_read_stale"


@pytest.mark.parametrize("state", ["cancelled", "deleted", "different_visit"])
def test_page_handoff_reverifies_current_private_item(state):
    initial, expected, handoff = _page_work()
    updated_visit, _ = _visit(
        handle=initial.verified_visit.handle,
        **{
            "cancelled": {"status": "Cancelled"},
            "deleted": {"deleted_appointment": True},
            "different_visit": {"visit_id": "1002"},
        }[state],
    )
    with pytest.raises(FillTicketBindingError) as raised:
        produce_fill_ticket_from_page_read(
            handoff=handoff,
            expected=expected,
            read_current=lambda *_: replace(initial, verified_visit=updated_visit),
        )
    expected_code = BINDING_RECORD_UNAVAILABLE if state == "deleted" else BINDING_APPOINTMENT_CHANGED
    assert raised.value.code == expected_code


def test_page_handoff_shared_validators_are_in_parity():
    root = Path(__file__).resolve().parents[2]
    module = (root / "clients/extension/src/understand/map-screen.mjs").read_text()
    assert int(re.search(r"^const PAGE_READ_VERSION = (\d+);$", module, re.M)[1]) == _PAGE_READ_VERSION
    assert int(re.search(r"^const MAX_PAGE_SLOTS = (\d+);$", module, re.M)[1]) == _MAX_PAGE_SLOTS
    assert set(re.findall(r"'([^']+)'", re.search(r"^const KINDS = new Set\(\[(.+)\]\);$", module, re.M)[1])) == _PAGE_SCREEN_KINDS
    assert re.search(r"^const WORK_REF = /\^(.+)\$/;$", module, re.M)[1] == _PAGE_WORK_REF.pattern
    assert re.search(r"^const SLOT = /\^(.+)\$/;$", module, re.M)[1] == _PAGE_SLOT.pattern


def test_page_handoff_cannot_be_rebound_to_a_new_work_context():
    initial, _, handoff = _page_work()
    newer_work = issue_page_read_work(initial)

    def unexpected_lookup(*_):
        pytest.fail("a handoff issued for different work reached the lookup")

    with pytest.raises(FillTicketBindingError) as raised:
        produce_fill_ticket_from_page_read(
            handoff=handoff, expected=newer_work, read_current=unexpected_lookup,
        )
    assert raised.value.code == "page_read_stale"

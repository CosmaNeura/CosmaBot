"""Fail-closed schema tests for CB-04 ticket transport messages."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from cosmas_os.application.ticket_transport.constants import (
    FLAG_DEFAULT,
    FLAG_NAME,
    MAX_MESSAGE_BYTES,
    MESSAGE_TYPES,
    SCHEMA_VERSION,
)
from cosmas_os.application.ticket_transport.schema import (
    TicketSchemaError,
    encode_message,
    parse_message,
)

WIRE = json.loads(
    (Path(__file__).resolve().parents[2]
     / "src/cosmas_os/application/ticket_transport/wire_constants.json").read_text(encoding="utf-8")
)

VALID_REQUEST = {
    "schema_version": SCHEMA_VERSION,
    "message_type": "ticket.request",
    "ticket_id": "synth-ticket-openemr-lab-001",
    "idempotency_key": "synth-idem-request-0001",
    "purpose": "fill_eval",
}

VALID_DELIVER = {
    "schema_version": SCHEMA_VERSION,
    "message_type": "ticket.deliver",
    "ticket_id": "synth-ticket-openemr-lab-001",
    "idempotency_key": "synth-idem-request-0001",
    "fixture_id": "synth-fixture-openemr-lab-001",
    "fields": {
        "slot_lab_test": "Invented CMP Panel",
        "slot_dx_text": "Invented routine screening",
    },
}


def test_wire_constants_match_shared_json() -> None:
    assert SCHEMA_VERSION == WIRE["schema_version"]
    assert MAX_MESSAGE_BYTES == WIRE["max_message_bytes"]
    assert FLAG_NAME == WIRE["flag_name"] == "desktop_extension_pairing_enabled"
    assert FLAG_DEFAULT is False is WIRE["flag_default"]
    assert set(MESSAGE_TYPES) == set(WIRE["message_types"])


def test_accepts_valid_messages() -> None:
    assert parse_message(json.dumps(VALID_REQUEST))["message_type"] == "ticket.request"
    assert parse_message(encode_message(VALID_DELIVER))["fixture_id"] == "synth-fixture-openemr-lab-001"


def test_version_mismatch_fails_closed() -> None:
    with pytest.raises(TicketSchemaError) as raised:
        parse_message(json.dumps({**VALID_REQUEST, "schema_version": SCHEMA_VERSION + 1}))
    assert raised.value.code == "bad_version"


def test_unknown_field_fails_closed() -> None:
    with pytest.raises(TicketSchemaError) as raised:
        parse_message(json.dumps({**VALID_REQUEST, "extra": "nope"}))
    assert raised.value.code == "unknown_field"


def test_oversize_message_fails_closed() -> None:
    oversize = json.dumps({**VALID_REQUEST, "purpose": "x" * MAX_MESSAGE_BYTES})
    assert len(oversize.encode("utf-8")) > MAX_MESSAGE_BYTES
    with pytest.raises(TicketSchemaError) as raised:
        parse_message(oversize)
    assert raised.value.code == "oversize"


def test_malformed_payload_fails_closed() -> None:
    with pytest.raises(TicketSchemaError) as raised:
        parse_message("{not-json")
    assert raised.value.code == "malformed"
    with pytest.raises(TicketSchemaError) as raised_empty:
        parse_message("")
    assert raised_empty.value.code == "malformed"


def test_mutation_unknown_field_is_caught() -> None:
    # Guard: dropping additionalProperties:false or the unknown-field check would accept this.
    with pytest.raises(TicketSchemaError) as raised:
        parse_message(json.dumps({**VALID_REQUEST, "injected": True}))
    assert raised.value.code == "unknown_field"


def test_mutation_version_const_is_caught() -> None:
    # Guard: relaxing schema_version to any int would accept SCHEMA_VERSION+1.
    with pytest.raises(TicketSchemaError) as raised:
        parse_message(json.dumps({**VALID_REQUEST, "schema_version": 0}))
    assert raised.value.code == "bad_version"

"""Local fake ticket source + loopback HTTP e2e for CB-04."""

from __future__ import annotations

import json
import urllib.error
import urllib.request

import pytest

from cosmas_os.application.ticket_transport.constants import SCHEMA_VERSION
from cosmas_os.application.ticket_transport.fake_source import (
    FakeTicketHttpServer,
    FakeTicketSource,
    assert_loopback_host,
)
from cosmas_os.application.ticket_transport.schema import parse_message


def _request(ticket_id: str = "synth-ticket-openemr-lab-001", key: str = "synth-idem-request-py-0001") -> dict:
    return {
        "schema_version": SCHEMA_VERSION,
        "message_type": "ticket.request",
        "ticket_id": ticket_id,
        "idempotency_key": key,
        "purpose": "fill_eval",
    }


def test_assert_loopback_host_refuses_non_loopback() -> None:
    assert assert_loopback_host("127.0.0.1") == "127.0.0.1"
    assert assert_loopback_host("localhost") == "127.0.0.1"
    with pytest.raises(ValueError, match="loopback"):
        assert_loopback_host("example.com")


def test_in_memory_request_validate_ack_e2e() -> None:
    source = FakeTicketSource()
    deliver = source.request_ticket(_request())
    assert deliver["message_type"] == "ticket.deliver"
    parsed = parse_message(json.dumps(deliver))
    assert parsed["fields"]["slot_lab_test"] == "Invented CMP Panel"

    result = source.acknowledge_ticket(
        {
            "schema_version": SCHEMA_VERSION,
            "message_type": "ticket.ack",
            "ticket_id": deliver["ticket_id"],
            "idempotency_key": "synth-idem-ack-py-0001",
            "deliver_idempotency_key": deliver["idempotency_key"],
        }
    )
    assert result["message_type"] == "ticket.result"
    assert result["status"] == "recorded"
    assert len(source.recorded_acks()) == 1


def test_duplicate_idempotency_key_handled_once() -> None:
    source = FakeTicketSource()
    first = source.request_ticket(_request(key="synth-idem-dup-py-0001"))
    second = source.request_ticket(
        _request(ticket_id="synth-ticket-openemr-lab-002", key="synth-idem-dup-py-0001")
    )
    assert second == first
    assert first["ticket_id"] == "synth-ticket-openemr-lab-001"

    ack_body = {
        "schema_version": SCHEMA_VERSION,
        "message_type": "ticket.ack",
        "ticket_id": first["ticket_id"],
        "idempotency_key": "synth-idem-ack-dup-py-0001",
        "deliver_idempotency_key": first["idempotency_key"],
    }
    first_ack = source.acknowledge_ticket(ack_body)
    second_ack = source.acknowledge_ticket(ack_body)
    assert second_ack == first_ack
    assert len(source.recorded_acks()) == 1


def test_loopback_http_e2e_request_and_ack() -> None:
    with FakeTicketHttpServer(host="127.0.0.1", port=0) as server:
        body = json.dumps(_request(key="synth-idem-http-0001")).encode("utf-8")
        req = urllib.request.Request(
            f"{server.base_url}/v1/ticket/request",
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=5) as response:
            deliver = json.loads(response.read().decode("utf-8"))
        assert deliver["message_type"] == "ticket.deliver"
        parse_message(json.dumps(deliver))

        ack = {
            "schema_version": SCHEMA_VERSION,
            "message_type": "ticket.ack",
            "ticket_id": deliver["ticket_id"],
            "idempotency_key": "synth-idem-http-ack-0001",
            "deliver_idempotency_key": deliver["idempotency_key"],
        }
        ack_req = urllib.request.Request(
            f"{server.base_url}/v1/ticket/ack",
            data=json.dumps(ack).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(ack_req, timeout=5) as response:
            result = json.loads(response.read().decode("utf-8"))
        assert result["status"] == "recorded"
        assert len(server.source.recorded_acks()) == 1


def test_loopback_http_malformed_fails_closed() -> None:
    with FakeTicketHttpServer(host="127.0.0.1", port=0) as server:
        req = urllib.request.Request(
            f"{server.base_url}/v1/ticket/request",
            data=b"{not-json",
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with pytest.raises(urllib.error.HTTPError) as raised:
            urllib.request.urlopen(req, timeout=5)
        assert raised.value.code == 400
        payload = json.loads(raised.value.read().decode("utf-8"))
        assert payload["message_type"] == "ticket.error"
        assert payload["error_code"] == "malformed"


def test_unknown_ticket_returns_error_once_for_idempotency_key() -> None:
    source = FakeTicketSource()
    first = source.request_ticket(_request(ticket_id="synth-ticket-does-not-exist", key="synth-idem-missing-0001"))
    second = source.request_ticket(_request(ticket_id="synth-ticket-openemr-lab-001", key="synth-idem-missing-0001"))
    assert first["message_type"] == "ticket.error"
    assert first["error_code"] == "ticket_not_found"
    assert second == first

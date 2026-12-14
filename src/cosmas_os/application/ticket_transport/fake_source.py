"""Local fake ticket source: in-memory store plus loopback-only HTTP server.

Serves synthetic tickets from fixtures and records acks. No staging/production
hostnames, no secrets, no Azure. Bind address must be loopback.
"""

from __future__ import annotations

import json
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlparse

from .constants import (
    ID_PATTERN,
    LOOPBACK_HOSTS,
    MAX_MESSAGE_BYTES,
    MESSAGE_TYPE_ACK,
    MESSAGE_TYPE_DELIVER,
    MESSAGE_TYPE_ERROR,
    MESSAGE_TYPE_REQUEST,
    MESSAGE_TYPE_RESULT,
    SCHEMA_VERSION,
)
from .fixtures import load_synthetic_ticket
from .schema import TicketSchemaError, encode_message, parse_message

_ID_RE = re.compile(ID_PATTERN)
_ERROR_TICKET = "synth-ticket-error-placeholder"
_ERROR_IDEMPOTENCY = "synth-idem-error-placeholder"


def _safe_id(value: object, fallback: str) -> str:
    return value if isinstance(value, str) and _ID_RE.fullmatch(value) else fallback


def _error_message(*, ticket_id: object, idempotency_key: object, code: str, detail: str) -> dict[str, Any]:
    return {
        "schema_version": SCHEMA_VERSION,
        "message_type": MESSAGE_TYPE_ERROR,
        "ticket_id": _safe_id(ticket_id, _ERROR_TICKET),
        "idempotency_key": _safe_id(idempotency_key, _ERROR_IDEMPOTENCY),
        "error_code": code,
        "error_detail": detail[:256],
    }


class FakeTicketSource:
    """In-memory ticket source that implements TicketTransportPort."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._idempotency: dict[str, dict[str, Any]] = {}
        self._acks: list[dict[str, Any]] = []

    def request_ticket(self, message: dict[str, Any]) -> dict[str, Any]:
        try:
            raw = encode_message(message)
            parsed = parse_message(raw)
        except TicketSchemaError as exc:
            return _error_message(
                ticket_id=message.get("ticket_id") if isinstance(message, dict) else None,
                idempotency_key=message.get("idempotency_key") if isinstance(message, dict) else None,
                code=exc.code,
                detail=exc.detail,
            )

        if parsed["message_type"] != MESSAGE_TYPE_REQUEST:
            return _error_message(
                ticket_id=parsed["ticket_id"],
                idempotency_key=parsed["idempotency_key"],
                code="bad_type",
                detail="request_ticket requires ticket.request",
            )

        key = parsed["idempotency_key"]
        with self._lock:
            prior = self._idempotency.get(key)
            if prior is not None:
                return dict(prior)
            try:
                fixture = load_synthetic_ticket(parsed["ticket_id"])
            except KeyError:
                error = _error_message(
                    ticket_id=parsed["ticket_id"],
                    idempotency_key=key,
                    code="ticket_not_found",
                    detail="unknown synthetic ticket_id",
                )
                self._idempotency[key] = error
                return dict(error)
            deliver = {
                "schema_version": SCHEMA_VERSION,
                "message_type": MESSAGE_TYPE_DELIVER,
                "ticket_id": parsed["ticket_id"],
                "idempotency_key": key,
                "fixture_id": fixture["fixture_id"],
                "fields": fixture["fields"],
            }
            # Validate before storing so callers never see an invalid deliver.
            parse_message(encode_message(deliver))
            self._idempotency[key] = deliver
            return dict(deliver)

    def acknowledge_ticket(self, message: dict[str, Any]) -> dict[str, Any]:
        try:
            raw = encode_message(message)
            parsed = parse_message(raw)
        except TicketSchemaError as exc:
            return _error_message(
                ticket_id=message.get("ticket_id") if isinstance(message, dict) else None,
                idempotency_key=message.get("idempotency_key") if isinstance(message, dict) else None,
                code=exc.code,
                detail=exc.detail,
            )

        if parsed["message_type"] != MESSAGE_TYPE_ACK:
            return _error_message(
                ticket_id=parsed["ticket_id"],
                idempotency_key=parsed["idempotency_key"],
                code="bad_type",
                detail="acknowledge_ticket requires ticket.ack",
            )

        key = parsed["idempotency_key"]
        with self._lock:
            prior = self._idempotency.get(key)
            if prior is not None:
                return dict(prior)
            deliver_key = parsed["deliver_idempotency_key"]
            delivered = self._idempotency.get(deliver_key)
            if delivered is None or delivered.get("message_type") != MESSAGE_TYPE_DELIVER:
                error = _error_message(
                    ticket_id=parsed["ticket_id"],
                    idempotency_key=key,
                    code="ticket_not_found",
                    detail="ack does not match a delivered ticket",
                )
                self._idempotency[key] = error
                return dict(error)
            if delivered["ticket_id"] != parsed["ticket_id"]:
                error = _error_message(
                    ticket_id=parsed["ticket_id"],
                    idempotency_key=key,
                    code="idempotency_conflict",
                    detail="ack ticket_id does not match deliver",
                )
                self._idempotency[key] = error
                return dict(error)
            result = {
                "schema_version": SCHEMA_VERSION,
                "message_type": MESSAGE_TYPE_RESULT,
                "ticket_id": parsed["ticket_id"],
                "idempotency_key": key,
                "status": "recorded",
            }
            parse_message(encode_message(result))
            self._idempotency[key] = result
            self._acks.append(dict(parsed))
            return dict(result)

    def recorded_acks(self) -> tuple[dict[str, Any], ...]:
        with self._lock:
            return tuple(dict(item) for item in self._acks)


def assert_loopback_host(host: str) -> str:
    normalized = host.strip().lower()
    if normalized not in LOOPBACK_HOSTS:
        raise ValueError("fake ticket source binds to loopback only")
    return "127.0.0.1" if normalized == "localhost" else normalized


class FakeTicketHttpServer:
    """Loopback-only HTTP facade over FakeTicketSource."""

    def __init__(self, source: FakeTicketSource | None = None, *, host: str = "127.0.0.1", port: int = 0) -> None:
        self.source = source or FakeTicketSource()
        self.host = assert_loopback_host(host)
        self._httpd: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self._port = port

    @property
    def port(self) -> int:
        if self._httpd is None:
            raise RuntimeError("server is not started")
        return int(self._httpd.server_address[1])

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def start(self) -> FakeTicketHttpServer:
        if self._httpd is not None:
            return self
        source = self.source

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A003
                return

            def _read_body(self) -> bytes:
                length = int(self.headers.get("Content-Length", "0"))
                if length < 0 or length > MAX_MESSAGE_BYTES:
                    return b""
                return self.rfile.read(length)

            def _write(self, status: int, payload: dict[str, Any]) -> None:
                body = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self) -> None:  # noqa: N802
                if self.path != "/health":
                    self._write(404, {"ok": False, "error": "not_found"})
                    return
                self._write(200, {"ok": True, "service": "fake-ticket-source"})

            def do_POST(self) -> None:  # noqa: N802
                raw = self._read_body()
                if not raw:
                    self._write(
                        400,
                        _error_message(
                            ticket_id="synth-ticket-error-placeholder",
                            idempotency_key="synth-idem-error-placeholder",
                            code="oversize" if int(self.headers.get("Content-Length", "0")) > MAX_MESSAGE_BYTES else "malformed",
                            detail="empty or oversize body",
                        ),
                    )
                    return
                try:
                    message = parse_message(raw)
                except TicketSchemaError as exc:
                    try:
                        probe = json.loads(raw.decode("utf-8"))
                    except (UnicodeDecodeError, json.JSONDecodeError):
                        probe = {}
                    self._write(
                        400,
                        _error_message(
                            ticket_id=str(probe.get("ticket_id") or "synth-ticket-error-placeholder"),
                            idempotency_key=str(probe.get("idempotency_key") or "synth-idem-error-placeholder"),
                            code=exc.code,
                            detail=exc.detail,
                        ),
                    )
                    return

                if self.path == "/v1/ticket/request":
                    self._write(200, source.request_ticket(message))
                    return
                if self.path == "/v1/ticket/ack":
                    self._write(200, source.acknowledge_ticket(message))
                    return
                self._write(404, {"ok": False, "error": "not_found"})

        # Bind loopback only; reject accidental non-loopback construction earlier.
        self._httpd = ThreadingHTTPServer((self.host, self._port), Handler)
        self._thread = threading.Thread(target=self._httpd.serve_forever, name="fake-ticket-source", daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        if self._httpd is None:
            return
        self._httpd.shutdown()
        self._httpd.server_close()
        if self._thread is not None:
            self._thread.join(timeout=5)
        self._httpd = None
        self._thread = None

    def __enter__(self) -> FakeTicketHttpServer:
        return self.start()

    def __exit__(self, *exc: object) -> None:
        self.stop()


def is_loopback_base_url(url: str) -> bool:
    try:
        parsed = urlparse(url)
    except ValueError:
        return False
    if parsed.scheme != "http":
        return False
    if parsed.hostname not in LOOPBACK_HOSTS:
        return False
    if parsed.path not in {"", "/"}:
        return False
    return parsed.port is not None

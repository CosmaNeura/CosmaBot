"""Strict, versioned ticket message schemas. Unknown versions/fields fail closed."""

from __future__ import annotations

import json
import re
from typing import Any

from jsonschema import Draft202012Validator

from .constants import (
    ERROR_CODES,
    ID_PATTERN,
    MAX_MESSAGE_BYTES,
    MESSAGE_TYPE_ACK,
    MESSAGE_TYPE_DELIVER,
    MESSAGE_TYPE_ERROR,
    MESSAGE_TYPE_REQUEST,
    MESSAGE_TYPE_RESULT,
    MESSAGE_TYPES,
    SCHEMA_VERSION,
)

_ID_RE = re.compile(ID_PATTERN)


class TicketSchemaError(ValueError):
    """Fail-closed schema refusal."""

    def __init__(self, code: str, detail: str) -> None:
        if code not in ERROR_CODES and code != "bad_type":
            code = "malformed"
        super().__init__(detail)
        self.code = code
        self.detail = detail


def _id_schema() -> dict[str, Any]:
    return {
        "type": "string",
        "minLength": 8,
        "maxLength": 128,
        "pattern": ID_PATTERN,
    }


def _envelope_properties(extra: dict[str, Any]) -> dict[str, Any]:
    properties = {
        "schema_version": {"type": "integer", "const": SCHEMA_VERSION},
        "message_type": {"type": "string", "enum": sorted(MESSAGE_TYPES)},
        "ticket_id": _id_schema(),
        "idempotency_key": _id_schema(),
    }
    properties.update(extra)
    return properties


_REQUEST_SCHEMA: dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "required": ["schema_version", "message_type", "ticket_id", "idempotency_key", "purpose"],
    "properties": _envelope_properties(
        {
            "message_type": {"type": "string", "const": MESSAGE_TYPE_REQUEST},
            "purpose": {"type": "string", "enum": ["fill_eval"]},
        }
    ),
}

_DELIVER_SCHEMA: dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "required": [
        "schema_version",
        "message_type",
        "ticket_id",
        "idempotency_key",
        "fixture_id",
        "fields",
    ],
    "properties": _envelope_properties(
        {
            "message_type": {"type": "string", "const": MESSAGE_TYPE_DELIVER},
            "fixture_id": _id_schema(),
            "fields": {
                "type": "object",
                "additionalProperties": False,
                "required": ["slot_lab_test", "slot_dx_text"],
                "properties": {
                    "slot_lab_test": {"type": "string", "minLength": 1, "maxLength": 128},
                    "slot_dx_text": {"type": "string", "minLength": 1, "maxLength": 256},
                },
            },
        }
    ),
}

_ACK_SCHEMA: dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "required": [
        "schema_version",
        "message_type",
        "ticket_id",
        "idempotency_key",
        "deliver_idempotency_key",
    ],
    "properties": _envelope_properties(
        {
            "message_type": {"type": "string", "const": MESSAGE_TYPE_ACK},
            "deliver_idempotency_key": _id_schema(),
        }
    ),
}

_RESULT_SCHEMA: dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "required": [
        "schema_version",
        "message_type",
        "ticket_id",
        "idempotency_key",
        "status",
    ],
    "properties": _envelope_properties(
        {
            "message_type": {"type": "string", "const": MESSAGE_TYPE_RESULT},
            "status": {"type": "string", "enum": ["recorded"]},
        }
    ),
}

_ERROR_SCHEMA: dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "required": [
        "schema_version",
        "message_type",
        "ticket_id",
        "idempotency_key",
        "error_code",
        "error_detail",
    ],
    "properties": _envelope_properties(
        {
            "message_type": {"type": "string", "const": MESSAGE_TYPE_ERROR},
            "error_code": {"type": "string", "enum": sorted(ERROR_CODES)},
            "error_detail": {"type": "string", "minLength": 1, "maxLength": 256},
        }
    ),
}

_SCHEMAS: dict[str, dict[str, Any]] = {
    MESSAGE_TYPE_REQUEST: _REQUEST_SCHEMA,
    MESSAGE_TYPE_DELIVER: _DELIVER_SCHEMA,
    MESSAGE_TYPE_ACK: _ACK_SCHEMA,
    MESSAGE_TYPE_RESULT: _RESULT_SCHEMA,
    MESSAGE_TYPE_ERROR: _ERROR_SCHEMA,
}

_VALIDATORS = {
    name: Draft202012Validator(schema) for name, schema in _SCHEMAS.items()
}


def message_schemas() -> dict[str, dict[str, Any]]:
    """Return a deep-ish copy of the closed message schemas for discovery/tests."""
    return json.loads(json.dumps(_SCHEMAS))


def _classify_jsonschema_error(error: Any) -> str:
    message = error.message.lower()
    validator = error.validator
    if validator == "const" and list(error.absolute_path)[:1] == ["schema_version"]:
        return "bad_version"
    if validator == "enum" and list(error.absolute_path)[:1] == ["schema_version"]:
        return "bad_version"
    if validator == "additionalProperties":
        return "unknown_field"
    if "is not of type" in message or validator in {"type", "required", "minLength", "maxLength", "pattern", "enum", "const"}:
        return "bad_type"
    return "malformed"


def parse_message(raw: str | bytes | bytearray, *, max_message_bytes: int = MAX_MESSAGE_BYTES) -> dict[str, Any]:
    """Parse and validate one ticket wire message. Fail closed on any defect."""
    if isinstance(raw, (bytes, bytearray)):
        if len(raw) > max_message_bytes:
            raise TicketSchemaError("oversize", f"message exceeds {max_message_bytes} bytes")
        try:
            text = bytes(raw).decode("utf-8")
        except UnicodeDecodeError as exc:
            raise TicketSchemaError("malformed", "message is not valid UTF-8") from exc
    elif isinstance(raw, str):
        text = raw
    else:
        raise TicketSchemaError("bad_type", "message body must be a string or byte buffer")

    byte_length = len(text.encode("utf-8"))
    if byte_length > max_message_bytes:
        raise TicketSchemaError("oversize", f"message exceeds {max_message_bytes} bytes")
    if byte_length == 0:
        raise TicketSchemaError("malformed", "message body is empty")

    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as exc:
        raise TicketSchemaError("malformed", "message is not valid JSON") from exc

    if not isinstance(parsed, dict) or isinstance(parsed, bool):
        raise TicketSchemaError("bad_type", "message must be a JSON object")

    schema_version = parsed.get("schema_version")
    if schema_version != SCHEMA_VERSION:
        raise TicketSchemaError("bad_version", f"unsupported schema_version {schema_version!r}")

    message_type = parsed.get("message_type")
    if message_type not in _VALIDATORS:
        raise TicketSchemaError("bad_type", f"unsupported message_type {message_type!r}")

    unknown = sorted(set(parsed) - set(_SCHEMAS[message_type]["properties"]))
    if unknown:
        raise TicketSchemaError("unknown_field", f"unknown field(s): {','.join(unknown)}")

    validator = _VALIDATORS[message_type]
    errors = sorted(validator.iter_errors(parsed), key=lambda item: list(item.absolute_path))
    if errors:
        first = errors[0]
        raise TicketSchemaError(_classify_jsonschema_error(first), first.message)

    # Defensive second pass on id shapes after jsonschema (keeps fail-closed intent obvious).
    for key in ("ticket_id", "idempotency_key"):
        value = parsed[key]
        if not isinstance(value, str) or not _ID_RE.fullmatch(value):
            raise TicketSchemaError("bad_type", f"{key} has invalid shape")

    return parsed


def encode_message(message: dict[str, Any], *, max_message_bytes: int = MAX_MESSAGE_BYTES) -> bytes:
    """Validate then serialize a message. Rejects oversize encodings."""
    validated = parse_message(json.dumps(message, separators=(",", ":"), sort_keys=True))
    payload = json.dumps(validated, separators=(",", ":"), sort_keys=True).encode("utf-8")
    if len(payload) > max_message_bytes:
        raise TicketSchemaError("oversize", f"message exceeds {max_message_bytes} bytes")
    return payload

"""Wire constants for the CosmaBot laptop↔cloud ticket transport (CB-04).

Shared numbers also live in wire_constants.json for cross-language parity.
Transport stays off by default behind desktop_extension_pairing_enabled
(docs/flight-plans/extension-and-desktop.md section 4).
"""

from __future__ import annotations

import json
from pathlib import Path

_WIRE = json.loads((Path(__file__).with_name("wire_constants.json")).read_text(encoding="utf-8"))

SCHEMA_VERSION: int = int(_WIRE["schema_version"])
MAX_MESSAGE_BYTES: int = int(_WIRE["max_message_bytes"])
FLAG_NAME: str = str(_WIRE["flag_name"])
FLAG_DEFAULT: bool = bool(_WIRE["flag_default"])
LOOPBACK_HOSTS: frozenset[str] = frozenset(_WIRE["loopback_hosts"])
MESSAGE_TYPES: frozenset[str] = frozenset(_WIRE["message_types"])
ID_PATTERN: str = str(_WIRE["id_pattern"])
ERROR_CODES: frozenset[str] = frozenset(_WIRE["error_codes"])

MESSAGE_TYPE_REQUEST = "ticket.request"
MESSAGE_TYPE_DELIVER = "ticket.deliver"
MESSAGE_TYPE_ACK = "ticket.ack"
MESSAGE_TYPE_RESULT = "ticket.result"
MESSAGE_TYPE_ERROR = "ticket.error"

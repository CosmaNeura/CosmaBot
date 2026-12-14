"""Laptop↔cloud ticket transport contract and local fake source (CB-04)."""

from .constants import (
    FLAG_DEFAULT,
    FLAG_NAME,
    MAX_MESSAGE_BYTES,
    SCHEMA_VERSION,
)
from .contract import TicketTransportPort
from .fake_source import FakeTicketHttpServer, FakeTicketSource
from .schema import TicketSchemaError, encode_message, parse_message

__all__ = [
    "FLAG_DEFAULT",
    "FLAG_NAME",
    "FakeTicketHttpServer",
    "FakeTicketSource",
    "MAX_MESSAGE_BYTES",
    "SCHEMA_VERSION",
    "TicketSchemaError",
    "TicketTransportPort",
    "encode_message",
    "parse_message",
]

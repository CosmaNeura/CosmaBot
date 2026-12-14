/**
 * Wire constants for CosmaBot laptop↔cloud ticket transport (CB-04).
 * Keep in parity with src/cosmas_os/application/ticket_transport/wire_constants.json.
 * Transport stays off by default behind desktop_extension_pairing_enabled
 * (docs/flight-plans/extension-and-desktop.md section 4).
 */
export const SCHEMA_VERSION = 1;
export const MAX_MESSAGE_BYTES = 16_384;
export const FLAG_NAME = 'desktop_extension_pairing_enabled';
export const FLAG_DEFAULT = false;
export const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost']);
export const MESSAGE_TYPES = Object.freeze([
  'ticket.request',
  'ticket.deliver',
  'ticket.ack',
  'ticket.result',
  'ticket.error',
]);
export const ID_PATTERN = /^[A-Za-z0-9:_-]{8,128}$/;
export const ERROR_CODES = Object.freeze([
  'bad_version',
  'unknown_field',
  'oversize',
  'malformed',
  'bad_type',
  'transport_disabled',
  'not_loopback',
  'ticket_not_found',
  'idempotency_conflict',
]);

export const MESSAGE_TYPE_REQUEST = 'ticket.request';
export const MESSAGE_TYPE_DELIVER = 'ticket.deliver';
export const MESSAGE_TYPE_ACK = 'ticket.ack';
export const MESSAGE_TYPE_RESULT = 'ticket.result';
export const MESSAGE_TYPE_ERROR = 'ticket.error';

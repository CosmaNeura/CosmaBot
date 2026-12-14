/**
 * Strict ticket message schemas. Unknown versions/fields and oversize bodies fail closed.
 */
import {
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
} from './constants.mjs';

export class TicketSchemaError extends Error {
  constructor(code, detail) {
    super(detail);
    this.name = 'TicketSchemaError';
    this.code = ERROR_CODES.includes(code) ? code : 'malformed';
    this.detail = detail;
  }
}

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TicketSchemaError('bad_type', `${label} must be a plain object`);
  }
}

function assertExactKeys(object, allowed, label) {
  const keys = Object.keys(object).sort();
  const expected = [...allowed].sort();
  if (keys.length !== expected.length || keys.some((key, i) => key !== expected[i])) {
    const unknown = keys.filter((key) => !allowed.includes(key));
    if (unknown.length) {
      throw new TicketSchemaError('unknown_field', `${label} has unknown field(s): ${unknown.join(',')}`);
    }
    throw new TicketSchemaError('bad_type', `${label} is missing required field(s)`);
  }
}

function assertId(value, label) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new TicketSchemaError('bad_type', `${label} has invalid shape`);
  }
}

function assertVersion(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TicketSchemaError('bad_type', 'schema_version must be an integer');
  }
  if (value !== SCHEMA_VERSION) {
    throw new TicketSchemaError('bad_version', `unsupported schema_version ${value}`);
  }
}

function assertMessageType(value) {
  if (typeof value !== 'string' || !MESSAGE_TYPES.includes(value)) {
    throw new TicketSchemaError('bad_type', `unsupported message_type ${value}`);
  }
}

function parseFields(fields) {
  assertPlainObject(fields, 'fields');
  assertExactKeys(fields, ['slot_lab_test', 'slot_dx_text'], 'fields');
  if (typeof fields.slot_lab_test !== 'string' || fields.slot_lab_test.length < 1 || fields.slot_lab_test.length > 128) {
    throw new TicketSchemaError('bad_type', 'slot_lab_test length out of bounds');
  }
  if (typeof fields.slot_dx_text !== 'string' || fields.slot_dx_text.length < 1 || fields.slot_dx_text.length > 256) {
    throw new TicketSchemaError('bad_type', 'slot_dx_text length out of bounds');
  }
  return Object.freeze({
    slot_lab_test: fields.slot_lab_test,
    slot_dx_text: fields.slot_dx_text,
  });
}

function parseByType(parsed) {
  const type = parsed.message_type;
  if (type === MESSAGE_TYPE_REQUEST) {
    assertExactKeys(parsed, ['schema_version', 'message_type', 'ticket_id', 'idempotency_key', 'purpose'], 'ticket.request');
    if (parsed.purpose !== 'fill_eval') {
      throw new TicketSchemaError('bad_type', 'purpose must be fill_eval');
    }
    return Object.freeze({
      schema_version: parsed.schema_version,
      message_type: type,
      ticket_id: parsed.ticket_id,
      idempotency_key: parsed.idempotency_key,
      purpose: parsed.purpose,
    });
  }
  if (type === MESSAGE_TYPE_DELIVER) {
    assertExactKeys(
      parsed,
      ['schema_version', 'message_type', 'ticket_id', 'idempotency_key', 'fixture_id', 'fields'],
      'ticket.deliver',
    );
    assertId(parsed.fixture_id, 'fixture_id');
    return Object.freeze({
      schema_version: parsed.schema_version,
      message_type: type,
      ticket_id: parsed.ticket_id,
      idempotency_key: parsed.idempotency_key,
      fixture_id: parsed.fixture_id,
      fields: parseFields(parsed.fields),
    });
  }
  if (type === MESSAGE_TYPE_ACK) {
    assertExactKeys(
      parsed,
      ['schema_version', 'message_type', 'ticket_id', 'idempotency_key', 'deliver_idempotency_key'],
      'ticket.ack',
    );
    assertId(parsed.deliver_idempotency_key, 'deliver_idempotency_key');
    return Object.freeze({
      schema_version: parsed.schema_version,
      message_type: type,
      ticket_id: parsed.ticket_id,
      idempotency_key: parsed.idempotency_key,
      deliver_idempotency_key: parsed.deliver_idempotency_key,
    });
  }
  if (type === MESSAGE_TYPE_RESULT) {
    assertExactKeys(
      parsed,
      ['schema_version', 'message_type', 'ticket_id', 'idempotency_key', 'status'],
      'ticket.result',
    );
    if (parsed.status !== 'recorded') {
      throw new TicketSchemaError('bad_type', 'status must be recorded');
    }
    return Object.freeze({
      schema_version: parsed.schema_version,
      message_type: type,
      ticket_id: parsed.ticket_id,
      idempotency_key: parsed.idempotency_key,
      status: parsed.status,
    });
  }
  if (type === MESSAGE_TYPE_ERROR) {
    assertExactKeys(
      parsed,
      ['schema_version', 'message_type', 'ticket_id', 'idempotency_key', 'error_code', 'error_detail'],
      'ticket.error',
    );
    if (typeof parsed.error_code !== 'string' || !ERROR_CODES.includes(parsed.error_code)) {
      throw new TicketSchemaError('bad_type', 'error_code is unsupported');
    }
    if (typeof parsed.error_detail !== 'string' || parsed.error_detail.length < 1 || parsed.error_detail.length > 256) {
      throw new TicketSchemaError('bad_type', 'error_detail length out of bounds');
    }
    return Object.freeze({
      schema_version: parsed.schema_version,
      message_type: type,
      ticket_id: parsed.ticket_id,
      idempotency_key: parsed.idempotency_key,
      error_code: parsed.error_code,
      error_detail: parsed.error_detail,
    });
  }
  throw new TicketSchemaError('bad_type', `unsupported message_type ${type}`);
}

/**
 * Parse a raw UTF-8 buffer or string into a validated ticket message.
 * @param {string|Buffer|Uint8Array} raw
 * @param {{maxMessageBytes?: number}} [options]
 */
export function parseMessage(raw, options = {}) {
  const maxMessageBytes = options.maxMessageBytes ?? MAX_MESSAGE_BYTES;
  let text;
  if (typeof raw === 'string') {
    text = raw;
  } else if (raw instanceof Uint8Array || Buffer.isBuffer(raw)) {
    if (raw.byteLength > maxMessageBytes) {
      throw new TicketSchemaError('oversize', `message exceeds ${maxMessageBytes} bytes`);
    }
    text = Buffer.from(raw).toString('utf8');
  } else {
    throw new TicketSchemaError('bad_type', 'message body must be a string or byte buffer');
  }

  const byteLength = Buffer.byteLength(text, 'utf8');
  if (byteLength > maxMessageBytes) {
    throw new TicketSchemaError('oversize', `message exceeds ${maxMessageBytes} bytes`);
  }
  if (byteLength === 0) {
    throw new TicketSchemaError('malformed', 'message body is empty');
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new TicketSchemaError('malformed', 'message is not valid JSON');
  }

  assertPlainObject(parsed, 'message');
  assertVersion(parsed.schema_version);
  assertMessageType(parsed.message_type);
  assertId(parsed.ticket_id, 'ticket_id');
  assertId(parsed.idempotency_key, 'idempotency_key');
  return parseByType(parsed);
}

/** Validate then serialize a message. */
export function encodeMessage(message, options = {}) {
  const maxMessageBytes = options.maxMessageBytes ?? MAX_MESSAGE_BYTES;
  const validated = parseMessage(JSON.stringify(message), {maxMessageBytes});
  const payload = Buffer.from(JSON.stringify(validated), 'utf8');
  if (payload.byteLength > maxMessageBytes) {
    throw new TicketSchemaError('oversize', `message exceeds ${maxMessageBytes} bytes`);
  }
  return payload;
}

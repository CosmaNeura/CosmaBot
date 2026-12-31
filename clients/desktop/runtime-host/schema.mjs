/**
 * Strict, versioned native-messaging request schemas.
 * Unknown fields, wrong types, bad versions and oversize bodies fail closed.
 */
import {
  PROTOCOL_VERSION,
  DEFAULT_MAX_MESSAGE_BYTES,
  ALLOWED_KINDS,
  PROPOSE_FILL_DRAFT,
  PROPOSE_FILL_FIELDS,
} from './constants.mjs';

export class SchemaError extends Error {
  constructor(code, detail) {
    super(detail);
    this.name = 'SchemaError';
    this.code = code;
  }
}

const ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const CLIENT_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const CLIENT_VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,32}$/;

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new SchemaError('bad_type', `${label} must be a plain object`);
  }
}

function assertExactKeys(object, allowed, label) {
  const keys = Object.keys(object).sort();
  const expected = [...allowed].sort();
  if (keys.length !== expected.length || keys.some((key, i) => key !== expected[i])) {
    const unknown = keys.filter((key) => !allowed.includes(key));
    if (unknown.length) {
      throw new SchemaError('unknown_field', `${label} has unknown field(s): ${unknown.join(',')}`);
    }
    throw new SchemaError('bad_type', `${label} is missing required field(s)`);
  }
}

function assertString(value, label, {max = 4096, pattern = null} = {}) {
  if (typeof value !== 'string') {
    throw new SchemaError('bad_type', `${label} must be a string`);
  }
  if (value.length === 0 || value.length > max) {
    throw new SchemaError('bad_type', `${label} length out of bounds`);
  }
  if (pattern && !pattern.test(value)) {
    throw new SchemaError('bad_type', `${label} has invalid shape`);
  }
}

function assertVersion(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new SchemaError('bad_type', 'version must be an integer');
  }
  if (value !== PROTOCOL_VERSION) {
    throw new SchemaError('bad_version', `unsupported protocol version ${value}`);
  }
}

/**
 * Parse a raw UTF-8 buffer or string into a validated request.
 * @param {string|Buffer|Uint8Array} raw
 * @param {{maxMessageBytes?: number}} [options]
 */
export function parseRequest(raw, options = {}) {
  const maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
  let text;
  if (typeof raw === 'string') {
    text = raw;
  } else if (raw instanceof Uint8Array || Buffer.isBuffer(raw)) {
    text = Buffer.from(raw).toString('utf8');
  } else {
    throw new SchemaError('bad_type', 'message body must be a string or byte buffer');
  }

  const byteLength = Buffer.byteLength(text, 'utf8');
  if (byteLength > maxMessageBytes) {
    throw new SchemaError('oversize', `message exceeds ${maxMessageBytes} bytes`);
  }
  if (byteLength === 0) {
    throw new SchemaError('bad_type', 'message body is empty');
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SchemaError('bad_type', 'message is not valid JSON');
  }

  assertPlainObject(parsed, 'request');
  assertExactKeys(parsed, ['version', 'id', 'kind', 'payload'], 'request');
  assertVersion(parsed.version);
  assertString(parsed.id, 'id', {max: 128, pattern: ID_PATTERN});
  assertString(parsed.kind, 'kind', {max: 64});
  if (!ALLOWED_KINDS.includes(parsed.kind)) {
    throw new SchemaError('bad_type', `unsupported kind ${parsed.kind}`);
  }
  assertPlainObject(parsed.payload, 'payload');

  const payload = parsePayload(parsed.kind, parsed.payload);
  return Object.freeze({
    version: parsed.version,
    id: parsed.id,
    kind: parsed.kind,
    payload,
  });
}

function parsePayload(kind, payload) {
  if (kind === 'health') {
    assertExactKeys(payload, [], 'health.payload');
    return Object.freeze({});
  }
  if (kind === 'handshake') {
    assertExactKeys(payload, ['client'], 'handshake.payload');
    assertPlainObject(payload.client, 'handshake.payload.client');
    assertExactKeys(payload.client, ['name', 'version'], 'handshake.payload.client');
    assertString(payload.client.name, 'client.name', {max: 64, pattern: CLIENT_NAME_PATTERN});
    assertString(payload.client.version, 'client.version', {
      max: 32,
      pattern: CLIENT_VERSION_PATTERN,
    });
    return Object.freeze({
      client: Object.freeze({
        name: payload.client.name,
        version: payload.client.version,
      }),
    });
  }
  if (kind === 'model.infer') {
    assertExactKeys(payload, ['prompt'], 'model.infer.payload');
    assertString(payload.prompt, 'prompt', {max: 16_384});
    return Object.freeze({prompt: payload.prompt});
  }
  if (kind === 'model.propose_fill') {
    return parseProposeFillPayload(payload);
  }
  throw new SchemaError('bad_type', `unsupported kind ${kind}`);
}

const ACTION_KIND_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

function parseProposeFillPayload(payload) {
  assertExactKeys(payload, ['actions', 'fields', 'draft'], 'model.propose_fill.payload');
  if (!Array.isArray(payload.actions) || payload.actions.length === 0 || payload.actions.length > 64) {
    throw new SchemaError('bad_type', 'model.propose_fill.payload.actions must be a non-empty array');
  }
  const actions = payload.actions.map((kind, index) => {
    assertString(kind, `actions[${index}]`, {max: 32, pattern: ACTION_KIND_PATTERN});
    return kind;
  });
  if (!Array.isArray(payload.fields)) {
    throw new SchemaError('bad_type', 'model.propose_fill.payload.fields must be an array');
  }
  if (
    payload.fields.length !== PROPOSE_FILL_FIELDS.length ||
    PROPOSE_FILL_FIELDS.some((name, index) => payload.fields[index] !== name)
  ) {
    throw new SchemaError('bad_type', 'model.propose_fill.payload.fields must be Subject and Category');
  }
  assertPlainObject(payload.draft, 'model.propose_fill.payload.draft');
  assertExactKeys(payload.draft, ['slot_subject', 'slot_category'], 'model.propose_fill.payload.draft');
  assertExactStringList(
    payload.draft.slot_subject,
    PROPOSE_FILL_DRAFT.slot_subject,
    'draft.slot_subject',
  );
  assertExactStringList(
    payload.draft.slot_category,
    PROPOSE_FILL_DRAFT.slot_category,
    'draft.slot_category',
  );
  return Object.freeze({
    actions: Object.freeze([...actions]),
    fields: Object.freeze([...PROPOSE_FILL_FIELDS]),
    draft: Object.freeze({
      slot_subject: Object.freeze([...PROPOSE_FILL_DRAFT.slot_subject]),
      slot_category: Object.freeze([...PROPOSE_FILL_DRAFT.slot_category]),
    }),
  });
}

function assertExactStringList(value, expected, label) {
  if (!Array.isArray(value) || value.length !== expected.length) {
    throw new SchemaError('bad_type', `${label} must match the fixed synthetic draft`);
  }
  for (let index = 0; index < expected.length; index++) {
    if (value[index] !== expected[index]) {
      throw new SchemaError('bad_type', `${label} must match the fixed synthetic draft`);
    }
  }
}

/** Serialize a validated response object (caller builds the shape). */
export function encodeResponse(response) {
  assertPlainObject(response, 'response');
  return Buffer.from(JSON.stringify(response), 'utf8');
}

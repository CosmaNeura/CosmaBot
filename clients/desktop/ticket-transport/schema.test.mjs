import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import {
  FLAG_DEFAULT,
  FLAG_NAME,
  MAX_MESSAGE_BYTES,
  MESSAGE_TYPES,
  SCHEMA_VERSION,
} from './constants.mjs';
import {TicketSchemaError, encodeMessage, parseMessage} from './schema.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const wireConstantsPath = join(
  here,
  '../../../src/cosmas_os/application/ticket_transport/wire_constants.json',
);

const validRequest = Object.freeze({
  schema_version: SCHEMA_VERSION,
  message_type: 'ticket.request',
  ticket_id: 'synth-ticket-openemr-lab-001',
  idempotency_key: 'synth-idem-request-0001',
  purpose: 'fill_eval',
});

const validDeliver = Object.freeze({
  schema_version: SCHEMA_VERSION,
  message_type: 'ticket.deliver',
  ticket_id: 'synth-ticket-openemr-lab-001',
  idempotency_key: 'synth-idem-request-0001',
  fixture_id: 'synth-fixture-openemr-lab-001',
  fields: Object.freeze({
    slot_lab_test: 'Invented CMP Panel',
    slot_dx_text: 'Invented routine screening',
  }),
});

test('wire constants stay in parity with application/wire_constants.json', () => {
  const shared = JSON.parse(readFileSync(wireConstantsPath, 'utf8'));
  assert.equal(SCHEMA_VERSION, shared.schema_version);
  assert.equal(MAX_MESSAGE_BYTES, shared.max_message_bytes);
  assert.equal(FLAG_NAME, shared.flag_name);
  assert.equal(FLAG_DEFAULT, shared.flag_default);
  assert.deepEqual([...MESSAGE_TYPES].sort(), [...shared.message_types].sort());
});

test('accepts valid request and deliver messages', () => {
  assert.equal(parseMessage(JSON.stringify(validRequest)).message_type, 'ticket.request');
  assert.equal(parseMessage(encodeMessage(validDeliver)).fixture_id, 'synth-fixture-openemr-lab-001');
});

test('rejects version mismatch fail closed', () => {
  assert.throws(
    () => parseMessage(JSON.stringify({...validRequest, schema_version: SCHEMA_VERSION + 1})),
    (error) => error instanceof TicketSchemaError && error.code === 'bad_version',
  );
});

test('rejects unknown field fail closed', () => {
  assert.throws(
    () => parseMessage(JSON.stringify({...validRequest, extra: 'nope'})),
    (error) => error instanceof TicketSchemaError && error.code === 'unknown_field',
  );
});

test('rejects oversize message fail closed', () => {
  const padding = 'x'.repeat(MAX_MESSAGE_BYTES);
  const oversize = JSON.stringify({...validRequest, purpose: padding});
  assert.ok(Buffer.byteLength(oversize, 'utf8') > MAX_MESSAGE_BYTES);
  assert.throws(
    () => parseMessage(oversize),
    (error) => error instanceof TicketSchemaError && error.code === 'oversize',
  );
});

test('rejects malformed payload fail closed', () => {
  assert.throws(
    () => parseMessage('{not-json'),
    (error) => error instanceof TicketSchemaError && error.code === 'malformed',
  );
  assert.throws(
    () => parseMessage(''),
    (error) => error instanceof TicketSchemaError && error.code === 'malformed',
  );
});

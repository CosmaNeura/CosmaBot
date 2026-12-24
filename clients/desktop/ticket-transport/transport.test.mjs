import assert from 'node:assert/strict';
import test from 'node:test';
import {FLAG_DEFAULT, FLAG_NAME, SCHEMA_VERSION} from './constants.mjs';
import {createTransportFlag} from './flag.mjs';
import {createFakeTicketSource, startFakeTicketLoopbackServer} from './fake-loopback.mjs';
import {parseMessage} from './schema.mjs';
import {createTicketTransportClient} from './transport.mjs';

test('transport flag defaults off and matches section-4 pairing flag name', () => {
  const flag = createTransportFlag();
  assert.equal(flag.name, FLAG_NAME);
  assert.equal(flag.name, 'desktop_extension_pairing_enabled');
  assert.equal(flag.defaultEnabled, FLAG_DEFAULT);
  assert.equal(flag.isEnabled(), false);
  assert.throws(() => flag.assertEnabled(), (error) => error.code === 'transport_disabled');
  flag.setEnabled(true);
  assert.equal(flag.isEnabled(), true);
});

test('client refuses non-loopback base URLs', () => {
  assert.throws(
    () => createTicketTransportClient({baseUrl: 'https://example.com', enabled: true}),
    (error) => error.code === 'not_loopback',
  );
  assert.throws(
    () => createTicketTransportClient({baseUrl: 'http://192.168.1.10:9', enabled: true}),
    (error) => error.code === 'not_loopback',
  );
});

test('client refuses work while flag is off', async () => {
  const server = await startFakeTicketLoopbackServer();
  try {
    const client = createTicketTransportClient({baseUrl: server.baseUrl, enabled: false});
    await assert.rejects(
      () => client.requestTicket({
        ticketId: 'synth-ticket-openemr-lab-001',
        idempotencyKey: 'synth-idem-request-flag-off',
      }),
      (error) => error.code === 'transport_disabled',
    );
  } finally {
    await server.close();
  }
});

test('e2e: request fake ticket, validate deliver schema, ack once', async () => {
  const server = await startFakeTicketLoopbackServer();
  try {
    const client = createTicketTransportClient({baseUrl: server.baseUrl, enabled: true});
    const deliver = await client.requestTicket({
      ticketId: 'synth-ticket-openemr-lab-001',
      idempotencyKey: 'synth-idem-request-e2e-0001',
    });
    assert.equal(deliver.message_type, 'ticket.deliver');
    assert.equal(deliver.schema_version, SCHEMA_VERSION);
    assert.equal(deliver.fields.slot_lab_test, 'Invented CMP Panel');
    // Re-validate against the strict schema seam the host will call.
    const again = parseMessage(JSON.stringify(deliver));
    assert.equal(again.ticket_id, 'synth-ticket-openemr-lab-001');

    const result = await client.acknowledgeTicket({
      ticketId: deliver.ticket_id,
      idempotencyKey: 'synth-idem-ack-e2e-0001',
      deliverIdempotencyKey: deliver.idempotency_key,
    });
    assert.equal(result.message_type, 'ticket.result');
    assert.equal(result.status, 'recorded');
    assert.equal(server.source.recorded_acks().length, 1);
  } finally {
    await server.close();
  }
});

test('duplicate idempotency key is handled once, not twice', async () => {
  const source = createFakeTicketSource();
  const first = source.request_ticket({
    schema_version: SCHEMA_VERSION,
    message_type: 'ticket.request',
    ticket_id: 'synth-ticket-openemr-lab-001',
    idempotency_key: 'synth-idem-dup-0001',
    purpose: 'fill_eval',
  });
  const second = source.request_ticket({
    schema_version: SCHEMA_VERSION,
    message_type: 'ticket.request',
    ticket_id: 'synth-ticket-openemr-lab-002',
    idempotency_key: 'synth-idem-dup-0001',
    purpose: 'fill_eval',
  });
  assert.deepEqual(second, first);
  assert.equal(first.ticket_id, 'synth-ticket-openemr-lab-001');

  const ack1 = source.acknowledge_ticket({
    schema_version: SCHEMA_VERSION,
    message_type: 'ticket.ack',
    ticket_id: first.ticket_id,
    idempotency_key: 'synth-idem-ack-dup-0001',
    deliver_idempotency_key: first.idempotency_key,
  });
  const ack2 = source.acknowledge_ticket({
    schema_version: SCHEMA_VERSION,
    message_type: 'ticket.ack',
    ticket_id: first.ticket_id,
    idempotency_key: 'synth-idem-ack-dup-0001',
    deliver_idempotency_key: first.idempotency_key,
  });
  assert.deepEqual(ack2, ack1);
  assert.equal(source.recorded_acks().length, 1);
});

test('http path returns schema errors fail closed for malformed bodies', async () => {
  const server = await startFakeTicketLoopbackServer();
  try {
    const response = await fetch(`${server.baseUrl}/v1/ticket/request`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: '{not-json',
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.message_type, 'ticket.error');
    assert.equal(body.error_code, 'malformed');
  } finally {
    await server.close();
  }
});

test('an aborted signal stops a ticket exchange before it reaches the source; a live one does not', async (t) => {
  const server = await startFakeTicketLoopbackServer();
  t.after(() => server.close());
  const client = createTicketTransportClient({baseUrl: server.baseUrl, enabled: true});
  const stopped = new AbortController();
  stopped.abort();
  await assert.rejects(
    client.requestTicket({ticketId: 'synth-ticket-openemr-lab-001', idempotencyKey: 'synth-idem-abort-1', signal: stopped.signal}),
    {code: 'aborted'},
  );
  await assert.rejects(
    client.acknowledgeTicket({
      ticketId: 'synth-ticket-openemr-lab-001', idempotencyKey: 'synth-idem-abort-2',
      deliverIdempotencyKey: 'synth-idem-abort-1', signal: stopped.signal,
    }),
    {code: 'aborted'},
  );
  assert.deepEqual(server.source.recorded_acks(), []);

  const live = new AbortController();
  const ticket = await client.requestTicket({
    ticketId: 'synth-ticket-openemr-lab-001', idempotencyKey: 'synth-idem-abort-3', signal: live.signal,
  });
  assert.equal(ticket.message_type, 'ticket.deliver');
  // Aborting while the request is in flight rejects the call.
  const inflight = new AbortController();
  const pending = client.requestTicket({
    ticketId: 'synth-ticket-openemr-lab-002', idempotencyKey: 'synth-idem-abort-4', signal: inflight.signal,
  });
  inflight.abort();
  await assert.rejects(pending);
});

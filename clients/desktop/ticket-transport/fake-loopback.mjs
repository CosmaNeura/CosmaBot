/**
 * Loopback-only Node double of the application fake ticket source.
 * Used so desktop transport e2e can run without a Python runtime in CI.
 * Authoritative fake + fixtures live in src/cosmas_os/application/ticket_transport/.
 */
import {createServer} from 'node:http';
import {
  ID_PATTERN,
  MAX_MESSAGE_BYTES,
  MESSAGE_TYPE_ACK,
  MESSAGE_TYPE_DELIVER,
  MESSAGE_TYPE_ERROR,
  MESSAGE_TYPE_REQUEST,
  MESSAGE_TYPE_RESULT,
  SCHEMA_VERSION,
} from './constants.mjs';
import {TicketSchemaError, encodeMessage, parseMessage} from './schema.mjs';

const FIXTURES = Object.freeze({
  'synth-ticket-openemr-lab-001': Object.freeze({
    fixture_id: 'synth-fixture-openemr-lab-001',
    fields: Object.freeze({
      slot_lab_test: 'Invented CMP Panel',
      slot_dx_text: 'Invented routine screening',
    }),
  }),
  'synth-ticket-openemr-lab-002': Object.freeze({
    fixture_id: 'synth-fixture-openemr-lab-002',
    fields: Object.freeze({
      slot_lab_test: 'Invented Lipid Panel',
      slot_dx_text: 'Invented follow-up check',
    }),
  }),
});

const ERROR_TICKET = 'synth-ticket-error-placeholder';
const ERROR_IDEMPOTENCY = 'synth-idem-error-placeholder';

function safeId(value, fallback) {
  return typeof value === 'string' && ID_PATTERN.test(value) ? value : fallback;
}

function errorMessage(ticketId, idempotencyKey, code, detail) {
  return {
    schema_version: SCHEMA_VERSION,
    message_type: MESSAGE_TYPE_ERROR,
    ticket_id: safeId(ticketId, ERROR_TICKET),
    idempotency_key: safeId(idempotencyKey, ERROR_IDEMPOTENCY),
    error_code: code,
    error_detail: String(detail).slice(0, 256),
  };
}

export function createFakeTicketSource() {
  const idempotency = new Map();
  const acks = [];

  function requestTicket(message) {
    let parsed;
    try {
      parsed = parseMessage(encodeMessage(message));
    } catch (error) {
      if (error instanceof TicketSchemaError) {
        return errorMessage(message?.ticket_id, message?.idempotency_key, error.code, error.detail);
      }
      throw error;
    }
    if (parsed.message_type !== MESSAGE_TYPE_REQUEST) {
      return errorMessage(parsed.ticket_id, parsed.idempotency_key, 'bad_type', 'request_ticket requires ticket.request');
    }
    const key = parsed.idempotency_key;
    if (idempotency.has(key)) {
      return structuredClone(idempotency.get(key));
    }
    const fixture = FIXTURES[parsed.ticket_id];
    if (!fixture) {
      const missing = errorMessage(parsed.ticket_id, key, 'ticket_not_found', 'unknown synthetic ticket_id');
      idempotency.set(key, missing);
      return structuredClone(missing);
    }
    const deliver = {
      schema_version: SCHEMA_VERSION,
      message_type: MESSAGE_TYPE_DELIVER,
      ticket_id: parsed.ticket_id,
      idempotency_key: key,
      fixture_id: fixture.fixture_id,
      fields: {...fixture.fields},
    };
    parseMessage(encodeMessage(deliver));
    idempotency.set(key, deliver);
    return structuredClone(deliver);
  }

  function acknowledgeTicket(message) {
    let parsed;
    try {
      parsed = parseMessage(encodeMessage(message));
    } catch (error) {
      if (error instanceof TicketSchemaError) {
        return errorMessage(message?.ticket_id, message?.idempotency_key, error.code, error.detail);
      }
      throw error;
    }
    if (parsed.message_type !== MESSAGE_TYPE_ACK) {
      return errorMessage(parsed.ticket_id, parsed.idempotency_key, 'bad_type', 'acknowledge_ticket requires ticket.ack');
    }
    const key = parsed.idempotency_key;
    if (idempotency.has(key)) {
      return structuredClone(idempotency.get(key));
    }
    const delivered = idempotency.get(parsed.deliver_idempotency_key);
    if (!delivered || delivered.message_type !== MESSAGE_TYPE_DELIVER) {
      const missing = errorMessage(parsed.ticket_id, key, 'ticket_not_found', 'ack does not match a delivered ticket');
      idempotency.set(key, missing);
      return structuredClone(missing);
    }
    if (delivered.ticket_id !== parsed.ticket_id) {
      const conflict = errorMessage(parsed.ticket_id, key, 'idempotency_conflict', 'ack ticket_id does not match deliver');
      idempotency.set(key, conflict);
      return structuredClone(conflict);
    }
    const result = {
      schema_version: SCHEMA_VERSION,
      message_type: MESSAGE_TYPE_RESULT,
      ticket_id: parsed.ticket_id,
      idempotency_key: key,
      status: 'recorded',
    };
    parseMessage(encodeMessage(result));
    idempotency.set(key, result);
    acks.push(structuredClone(parsed));
    return structuredClone(result);
  }

  return {
    request_ticket: requestTicket,
    acknowledge_ticket: acknowledgeTicket,
    recorded_acks() {
      return acks.map((item) => structuredClone(item));
    },
  };
}

export function startFakeTicketLoopbackServer(source = createFakeTicketSource()) {
  const server = createServer((req, res) => {
    const write = (status, payload) => {
      const body = Buffer.from(JSON.stringify(payload), 'utf8');
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Content-Length': body.byteLength,
      });
      res.end(body);
    };

    if (req.method === 'GET' && req.url === '/health') {
      write(200, {ok: true, service: 'fake-ticket-source'});
      return;
    }

    if (req.method !== 'POST') {
      write(404, {ok: false, error: 'not_found'});
      return;
    }

    const chunks = [];
    let total = 0;
    let oversize = false;
    req.on('data', (chunk) => {
      total += chunk.byteLength;
      if (total > MAX_MESSAGE_BYTES) {
        oversize = true;
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (oversize) {
        write(400, errorMessage(null, null, 'oversize', 'message exceeds max message bytes'));
        return;
      }
      const raw = Buffer.concat(chunks);
      let message;
      try {
        message = parseMessage(raw);
      } catch (error) {
        let probe = {};
        try {
          probe = JSON.parse(raw.toString('utf8'));
        } catch {
          probe = {};
        }
        const code = error instanceof TicketSchemaError ? error.code : 'malformed';
        const detail = error instanceof TicketSchemaError ? error.detail : 'malformed payload';
        write(400, errorMessage(probe.ticket_id, probe.idempotency_key, code, detail));
        return;
      }
      if (req.url === '/v1/ticket/request') {
        write(200, source.request_ticket(message));
        return;
      }
      if (req.url === '/v1/ticket/ack') {
        write(200, source.acknowledge_ticket(message));
        return;
      }
      write(404, {ok: false, error: 'not_found'});
    });
  });

  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        source,
        port: address.port,
        baseUrl: `http://127.0.0.1:${address.port}`,
        async close() {
          await new Promise((closeResolve, closeReject) => {
            server.close((error) => (error ? closeReject(error) : closeResolve()));
          });
        },
      });
    });
    server.on('error', reject);
  });
}

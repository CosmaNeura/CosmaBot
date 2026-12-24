/**
 * Desktop ticket transport client behind a narrow interface.
 * A later real cloud endpoint can replace the loopback fake without changing callers.
 * Pairing/transport stays off by default (desktop_extension_pairing_enabled).
 */
import {request as httpRequest} from 'node:http';
import {URL} from 'node:url';
import {
  LOOPBACK_HOSTS,
  MAX_MESSAGE_BYTES,
  MESSAGE_TYPE_ACK,
  MESSAGE_TYPE_DELIVER,
  MESSAGE_TYPE_ERROR,
  MESSAGE_TYPE_REQUEST,
  MESSAGE_TYPE_RESULT,
  SCHEMA_VERSION,
} from './constants.mjs';
import {createTransportFlag} from './flag.mjs';
import {TicketSchemaError, encodeMessage, parseMessage} from './schema.mjs';

export class TicketTransportError extends Error {
  constructor(code, detail) {
    super(detail);
    this.name = 'TicketTransportError';
    this.code = code;
    this.detail = detail;
  }
}

function assertLoopbackBaseUrl(baseUrl) {
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new TicketTransportError('not_loopback', 'baseUrl must be a loopback http URL');
  }
  if (parsed.protocol !== 'http:') {
    throw new TicketTransportError('not_loopback', 'baseUrl must use http on loopback');
  }
  if (!LOOPBACK_HOSTS.includes(parsed.hostname)) {
    throw new TicketTransportError('not_loopback', 'baseUrl host must be loopback only');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new TicketTransportError('not_loopback', 'baseUrl must not carry credentials or query');
  }
  // Normalize to 127.0.0.1 so callers never keep a non-loopback default around.
  const port = parsed.port || '';
  return `http://127.0.0.1${port ? `:${port}` : ''}`;
}

function postJson(baseUrl, path, bodyBytes, requestImpl, signal) {
  const target = new URL(path, `${baseUrl}/`);
  return new Promise((resolve, reject) => {
    const req = requestImpl(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: 'POST',
        ...(signal ? {signal} : {}),
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': bodyBytes.byteLength,
          Accept: 'application/json',
          'Cache-Control': 'no-store',
        },
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.byteLength;
          if (total > MAX_MESSAGE_BYTES) {
            res.destroy(new TicketTransportError('oversize', 'response exceeds max message bytes'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({status: res.statusCode ?? 0, body: Buffer.concat(chunks)});
        });
      },
    );
    req.on('error', reject);
    req.write(bodyBytes);
    req.end();
  });
}

/**
 * Seam the CB-03 (or later) runtime host will call.
 * @typedef {object} TicketTransport
 * @property {(input: {ticketId: string, idempotencyKey: string, purpose?: string, signal?: AbortSignal}) => Promise<object>} requestTicket
 * @property {(input: {ticketId: string, idempotencyKey: string, deliverIdempotencyKey: string, signal?: AbortSignal}) => Promise<object>} acknowledgeTicket
 * @property {() => boolean} isEnabled
 */

/**
 * @param {{
 *   baseUrl: string,
 *   enabled?: boolean,
 *   requestImpl?: typeof httpRequest,
 * }} options
 * @returns {TicketTransport}
 */
export function createTicketTransportClient(options) {
  if (!options || typeof options !== 'object') {
    throw new TicketTransportError('bad_type', 'options must be an object');
  }
  const baseUrl = assertLoopbackBaseUrl(options.baseUrl);
  const flag = createTransportFlag({enabled: options.enabled === true});
  const requestImpl = options.requestImpl ?? httpRequest;

  async function exchange(path, message, signal) {
    flag.assertEnabled();
    if (signal?.aborted) throw new TicketTransportError('aborted', 'ticket exchange aborted');
    const body = encodeMessage(message);
    const response = await postJson(baseUrl, path, body, requestImpl, signal);
    const parsed = parseMessage(response.body);
    return parsed;
  }

  return {
    isEnabled() {
      return flag.isEnabled();
    },
    setEnabled(next) {
      flag.setEnabled(next);
    },
    /**
     * Request a synthetic ticket from the cloud-side source (fake today).
     */
    async requestTicket({ticketId, idempotencyKey, purpose = 'fill_eval', signal} = {}) {
      const message = {
        schema_version: SCHEMA_VERSION,
        message_type: MESSAGE_TYPE_REQUEST,
        ticket_id: ticketId,
        idempotency_key: idempotencyKey,
        purpose,
      };
      const result = await exchange('/v1/ticket/request', message, signal);
      if (result.message_type === MESSAGE_TYPE_ERROR) {
        return result;
      }
      if (result.message_type !== MESSAGE_TYPE_DELIVER) {
        throw new TicketSchemaError('bad_type', 'expected ticket.deliver response');
      }
      return result;
    },
    /**
     * Ack a delivered ticket. Records once per idempotency key on the source.
     */
    async acknowledgeTicket({ticketId, idempotencyKey, deliverIdempotencyKey, signal} = {}) {
      const message = {
        schema_version: SCHEMA_VERSION,
        message_type: MESSAGE_TYPE_ACK,
        ticket_id: ticketId,
        idempotency_key: idempotencyKey,
        deliver_idempotency_key: deliverIdempotencyKey,
      };
      const result = await exchange('/v1/ticket/ack', message, signal);
      if (result.message_type === MESSAGE_TYPE_ERROR) {
        return result;
      }
      if (result.message_type !== MESSAGE_TYPE_RESULT) {
        throw new TicketSchemaError('bad_type', 'expected ticket.result response');
      }
      return result;
    },
  };
}

/** In-memory adapter for unit tests that do not need HTTP. */
export function createInMemoryTicketTransport(source) {
  if (!source || typeof source.request_ticket !== 'function' || typeof source.acknowledge_ticket !== 'function') {
    throw new TicketTransportError('bad_type', 'source must implement request_ticket and acknowledge_ticket');
  }
  const flag = createTransportFlag({enabled: true});
  return {
    isEnabled() {
      return flag.isEnabled();
    },
    setEnabled(next) {
      flag.setEnabled(next);
    },
    async requestTicket({ticketId, idempotencyKey, purpose = 'fill_eval'} = {}) {
      flag.assertEnabled();
      const message = {
        schema_version: SCHEMA_VERSION,
        message_type: MESSAGE_TYPE_REQUEST,
        ticket_id: ticketId,
        idempotency_key: idempotencyKey,
        purpose,
      };
      parseMessage(encodeMessage(message));
      const result = source.request_ticket(message);
      return parseMessage(JSON.stringify(result));
    },
    async acknowledgeTicket({ticketId, idempotencyKey, deliverIdempotencyKey} = {}) {
      flag.assertEnabled();
      const message = {
        schema_version: SCHEMA_VERSION,
        message_type: MESSAGE_TYPE_ACK,
        ticket_id: ticketId,
        idempotency_key: idempotencyKey,
        deliver_idempotency_key: deliverIdempotencyKey,
      };
      parseMessage(encodeMessage(message));
      const result = source.acknowledge_ticket(message);
      return parseMessage(JSON.stringify(result));
    },
  };
}

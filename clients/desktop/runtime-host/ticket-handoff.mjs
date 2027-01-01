/**
 * Host reply -> ticket (G1 Finding A). For a ticketed model.infer, request the one
 * configured synthetic ticket and acknowledge it over the CB-04 loopback transport
 * without a free-form model generation. The recipe never enters a ticket message.
 */
import {ID_PATTERN as TICKET_ID_PATTERN} from '../ticket-transport/constants.mjs';

export class TicketHandoffError extends Error {
  constructor(code, detail) {
    super(detail);
    this.name = 'TicketHandoffError';
    this.code = code;
  }
}

export const REQUEST_KEY_PREFIX = 'rt-req:';
export const ACK_KEY_PREFIX = 'rt-ack:';

/** Both idempotency keys built from this request id fit the ticket id pattern. */
export function isTicketableRequestId(id) {
  return typeof id === 'string' &&
    TICKET_ID_PATTERN.test(REQUEST_KEY_PREFIX + id) &&
    TICKET_ID_PATTERN.test(ACK_KEY_PREFIX + id);
}

/**
 * @param {unknown} ticket
 * @returns {{transport: {requestTicket: Function, acknowledgeTicket: Function}, ticketId: string} | null}
 */
export function assertTicketOption(ticket) {
  if (ticket === undefined || ticket === null) return null;
  if (typeof ticket !== 'object' ||
      typeof ticket.transport?.requestTicket !== 'function' ||
      typeof ticket.transport?.acknowledgeTicket !== 'function' ||
      typeof ticket.ticketId !== 'string' || !TICKET_ID_PATTERN.test(ticket.ticketId)) {
    throw new TicketHandoffError('bad_config', 'ticket hand-off option is invalid');
  }
  return {transport: ticket.transport, ticketId: ticket.ticketId};
}

function refused() {
  return new TicketHandoffError('ticket_refused', 'ticket hand-off refused');
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason ?? refused();
}

/**
 * @param {{transport: any, ticketId: string}} ticket
 * @param {string} requestId
 * @param {AbortSignal} signal
 * @returns {Promise<{ticket_id: string, status: 'recorded'}>}
 */
export async function handOffTicket(ticket, requestId, signal) {
  throwIfAborted(signal);
  let deliver;
  try {
    deliver = await ticket.transport.requestTicket({
      ticketId: ticket.ticketId,
      idempotencyKey: REQUEST_KEY_PREFIX + requestId,
      signal,
    });
  } catch {
    throwIfAborted(signal);
    // Transport and schema errors can quote the source's reply; never relay their text.
    throw refused();
  }
  if (deliver?.message_type !== 'ticket.deliver' || deliver.ticket_id !== ticket.ticketId) throw refused();
  // A kill or unpair between request and ack records nothing.
  throwIfAborted(signal);
  let result;
  try {
    result = await ticket.transport.acknowledgeTicket({
      ticketId: ticket.ticketId,
      idempotencyKey: ACK_KEY_PREFIX + requestId,
      deliverIdempotencyKey: deliver.idempotency_key,
      signal,
    });
  } catch {
    throwIfAborted(signal);
    throw refused();
  }
  if (result?.message_type !== 'ticket.result' || result.status !== 'recorded' ||
      result.ticket_id !== ticket.ticketId) {
    throw refused();
  }
  return {ticket_id: ticket.ticketId, status: 'recorded'};
}

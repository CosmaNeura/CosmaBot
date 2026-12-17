/**
 * Bounded native-messaging relay: max body size, max in-flight, per-request timeout.
 * Fail closed — never queues unboundedly or waits forever.
 */
import {
  DEFAULT_MAX_IN_FLIGHT,
  DEFAULT_MAX_MESSAGE_BYTES,
  DEFAULT_REQUEST_TIMEOUT_MS,
} from './constants.mjs';

export class RelayError extends Error {
  constructor(code, detail) {
    super(detail);
    this.name = 'RelayError';
    this.code = code;
  }
}

/**
 * @param {{
 *   maxInFlight?: number,
 *   maxMessageBytes?: number,
 *   requestTimeoutMs?: number,
 *   now?: () => number,
 * }} [options]
 */
export function createBoundedRelay(options = {}) {
  const maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
  const maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  if (!Number.isInteger(maxInFlight) || maxInFlight < 1) {
    throw new RelayError('bad_config', 'maxInFlight must be a positive integer');
  }
  if (!Number.isInteger(maxMessageBytes) || maxMessageBytes < 1) {
    throw new RelayError('bad_config', 'maxMessageBytes must be a positive integer');
  }
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1) {
    throw new RelayError('bad_config', 'requestTimeoutMs must be a positive integer');
  }

  let inFlight = 0;

  function assertMessageSize(raw) {
    const bytes =
      typeof raw === 'string'
        ? Buffer.byteLength(raw, 'utf8')
        : raw instanceof Uint8Array || Buffer.isBuffer(raw)
          ? raw.byteLength
          : -1;
    if (bytes < 0) {
      throw new RelayError('bad_type', 'message body must be a string or byte buffer');
    }
    if (bytes > maxMessageBytes) {
      throw new RelayError('oversize', `message exceeds ${maxMessageBytes} bytes`);
    }
  }

  /**
   * Run work under the in-flight and timeout fences.
   * @template T
   * @param {(signal: AbortSignal) => Promise<T>} work
   * @returns {Promise<T>}
   */
  async function run(work) {
    if (typeof work !== 'function') {
      throw new RelayError('bad_type', 'work must be a function');
    }
    if (inFlight >= maxInFlight) {
      throw new RelayError('in_flight_limit', `max in-flight requests is ${maxInFlight}`);
    }
    inFlight += 1;
    const controller = new AbortController();
    let timer;
    const pending = Promise.resolve().then(() => work(controller.signal)).finally(() => {
      inFlight -= 1;
      clearTimeout(timer);
    });
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new RelayError('timeout', `request exceeded ${requestTimeoutMs} ms`);
        reject(error);
        controller.abort(error);
      }, requestTimeoutMs);
    });
    return Promise.race([pending, timeout]);
  }

  return {
    maxInFlight,
    maxMessageBytes,
    requestTimeoutMs,
    getInFlight() {
      return inFlight;
    },
    assertMessageSize,
    run,
  };
}

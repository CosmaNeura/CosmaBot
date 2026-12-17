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

  /**
   * Run work under the in-flight and timeout fences.
   * On timeout the caller gets its refusal at once and the work's signal aborts,
   * but the slot stays taken until the work really settles: a job that ignores
   * the abort still uses memory, so it must still count against the cap.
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
    const job = Promise.resolve().then(() => work(controller.signal));
    const release = () => {
      inFlight -= 1;
    };
    job.then(release, release);

    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new RelayError('timeout', `request exceeded ${requestTimeoutMs} ms`);
        reject(error);
        controller.abort(error);
      }, requestTimeoutMs);
    });
    try {
      return await Promise.race([job, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    maxInFlight,
    maxMessageBytes,
    requestTimeoutMs,
    getInFlight() {
      return inFlight;
    },
    run,
  };
}

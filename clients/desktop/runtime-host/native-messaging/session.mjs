/**
 * One native-messaging stdio conversation: bytes in, framed replies out.
 * Requests run concurrently so the relay's in-flight cap is what bounds them.
 * Replies carry the request id and may arrive out of order.
 */
import {PROTOCOL_VERSION} from '../constants.mjs';
import {encodeFrame, tryDecodeFrame, FramingError} from './framing.mjs';

/**
 * @param {{
 *   host: {handleRaw: (body: Buffer) => Promise<object>, relay: {maxMessageBytes: number}},
 *   write: (frame: Buffer) => void,
 * }} options
 */
export function createStdioSession({host, write}) {
  const {maxMessageBytes} = host.relay;
  const pending = new Set();
  let buffer = Buffer.alloc(0);
  let failed = false;

  // Host-built refusals are small and fixed, so they use the default ceiling.
  function refuse(id, code, message) {
    write(encodeFrame({version: PROTOCOL_VERSION, id, ok: false, error: {code, message}}));
  }

  function reply(response) {
    let frame;
    try {
      frame = encodeFrame(response, {maxMessageBytes});
    } catch (error) {
      if (!(error instanceof FramingError)) throw error;
      refuse(response.id, 'oversize_response', 'response exceeds the frame limit');
      return;
    }
    write(frame);
  }

  function push(chunk) {
    if (failed) return;
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      let decoded;
      try {
        decoded = tryDecodeFrame(buffer, {maxMessageBytes});
      } catch (error) {
        if (!(error instanceof FramingError)) throw error;
        // Frame boundary lost: later bytes are message body, not frames. Stop reading.
        failed = true;
        buffer = Buffer.alloc(0);
        refuse(null, error.code, error.message);
        return;
      }
      if (!decoded) return;
      buffer = decoded.rest;
      const job = host
        .handleRaw(decoded.body)
        .then(reply)
        .catch(() => refuse(null, 'internal', 'request failed'))
        .finally(() => pending.delete(job));
      pending.add(job);
    }
  }

  return {
    push,
    /** True once framing is lost; the caller must end the process. */
    hasFailed: () => failed,
    /** Resolves when every accepted request has been answered. */
    async settled() {
      await Promise.all(pending);
    },
  };
}

/**
 * Serve one host over a pair of streams until the peer closes or framing is lost.
 * Stops reading while the peer is not reading replies, so neither side's backlog
 * grows without bound.
 * @returns {Promise<number>} process exit code
 */
export function serveStdio({host, stdin, stdout}) {
  const session = createStdioSession({
    host,
    write(frame) {
      if (!stdout.write(frame)) stdin.pause();
    },
  });
  return new Promise((resolve) => {
    const finish = async () => {
      host.close();
      await session.settled();
      // Resolve from the write callback so queued replies are flushed first.
      stdout.write('', () => resolve(session.hasFailed() ? 1 : 0));
    };
    // Peer closed its end: nobody is left to answer, so stop the work and end cleanly.
    stdout.on('error', () => {
      host.close();
      resolve(session.hasFailed() ? 1 : 0);
    });
    stdout.on('drain', () => stdin.resume());
    stdin.on('end', () => void finish());
    stdin.on('data', (chunk) => {
      session.push(chunk);
      if (session.hasFailed()) {
        stdin.pause();
        void finish();
      }
    });
  });
}

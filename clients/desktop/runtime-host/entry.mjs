#!/usr/bin/env node
/**
 * Native-messaging host entry (loopback/test).
 * Reads Chromium length-prefixed JSON on stdin and writes framed replies.
 * Pairing defaults OFF — only health/handshake succeed until explicitly enabled.
 * Not wired into any shipped desktop install path.
 */
import {createRuntimeHost} from './host.mjs';
import {encodeFrame, tryDecodeFrame, FramingError} from './native-messaging/framing.mjs';

const host = createRuntimeHost();
let buffer = Buffer.alloc(0);
let writing = Promise.resolve();

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  writing = writing.then(drain).catch((error) => {
    process.stderr.write(`runtime-host framing error: ${error.message}\n`);
    process.exitCode = 1;
  });
});

process.stdin.on('end', () => {
  writing.finally(() => process.exit(process.exitCode ?? 0));
});

async function drain() {
  for (;;) {
    let decoded;
    try {
      decoded = tryDecodeFrame(buffer, {maxMessageBytes: host.relay.maxMessageBytes});
    } catch (error) {
      if (error instanceof FramingError) {
        const failure = {
          version: 1,
          id: null,
          ok: false,
          error: {code: error.code, message: error.message},
        };
        process.stdout.write(encodeFrame(failure, {maxMessageBytes: host.relay.maxMessageBytes}));
        buffer = Buffer.alloc(0);
        return;
      }
      throw error;
    }
    if (!decoded) return;
    buffer = decoded.rest;
    const response = await host.handle(decoded.message);
    process.stdout.write(
      encodeFrame(response, {maxMessageBytes: host.relay.maxMessageBytes}),
    );
  }
}

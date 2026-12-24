#!/usr/bin/env node
/**
 * Native-messaging host entry.
 * Reads Chromium length-prefixed JSON on stdin and writes framed replies.
 * Pairing defaults OFF: only health/handshake succeed unless the environment
 * turns it on (config.mjs). A bad config exits 2 before reading any request.
 * Not wired into any shipped desktop install path.
 */
import {createHostFromEnv} from './config.mjs';
import {serveStdio} from './native-messaging/session.mjs';

let host;
try {
  host = createHostFromEnv(process.env);
} catch (error) {
  process.stderr.write(`runtime host refused to start: ${error?.code === 'bad_config' ? error.message : 'bad config'}\n`);
  process.exit(2);
}

process.exit(
  await serveStdio({
    host,
    stdin: process.stdin,
    stdout: process.stdout,
  }),
);

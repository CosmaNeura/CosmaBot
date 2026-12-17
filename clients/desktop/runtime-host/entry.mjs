#!/usr/bin/env node
/**
 * Native-messaging host entry (loopback/test).
 * Reads Chromium length-prefixed JSON on stdin and writes framed replies.
 * Pairing defaults OFF — only health/handshake succeed until explicitly enabled.
 * Not wired into any shipped desktop install path.
 */
import {createRuntimeHost} from './host.mjs';
import {serveStdio} from './native-messaging/session.mjs';

process.exit(
  await serveStdio({
    host: createRuntimeHost(),
    stdin: process.stdin,
    stdout: process.stdout,
  }),
);

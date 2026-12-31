/**
 * Local model runtime provider interface.
 * Implementations talk only to localhost transports (or are pure stubs).
 * No model weights are downloaded, pulled or referenced here.
 */

import {Agent, request} from 'node:http';
import {ALLOWED_MODEL_TAGS, MAX_PROVIDER_RESPONSE_BYTES} from '../constants.mjs';

export class ProviderError extends Error {
  constructor(code, detail) {
    super(detail);
    this.name = 'ProviderError';
    this.code = code;
  }
}

/**
 * @typedef {{
 *   id: string,
 *   complete: (input: {
 *     prompt: string,
 *     signal?: AbortSignal,
 *     format?: object,
 *     temperature?: number,
 *   }) => Promise<{text: string, provider: string}>
 * }} ModelProvider
 */

/** @param {unknown} value @returns {asserts value is ModelProvider} */
export function assertModelProvider(value) {
  if (
    value === null ||
    typeof value !== 'object' ||
    typeof value.id !== 'string' ||
    value.id.length === 0 ||
    typeof value.complete !== 'function'
  ) {
    throw new ProviderError('bad_provider', 'model provider interface is invalid');
  }
}

/**
 * Accept only model tags on the exact allow-list. A deny-list would miss model
 * families it does not name, and Ollama `cloud` tags that run off the device.
 * @param {unknown} modelTag
 * @param {string} label
 */
export function assertAllowedModelTag(modelTag, label) {
  if (!ALLOWED_MODEL_TAGS.includes(modelTag)) {
    throw new ProviderError('bad_config', `${label} modelTag is not on the allow-list`);
  }
}

/**
 * POST JSON to a loopback URL. Uses node:http with its own agent because fetch
 * follows redirects and can be sent through a proxy by the environment; either
 * would carry the prompt off the device.
 * @param {{url: string, body: object, signal?: AbortSignal}} input
 */
export async function postLoopbackJson({url, body, signal}) {
  const target = assertLocalhostUrl(url);
  // Never let name resolution decide where the prompt goes.
  if (target.hostname === 'localhost') target.hostname = '127.0.0.1';
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const outgoing = request(
      target,
      {
        method: 'POST',
        agent: new Agent(),
        signal,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      (incoming) => {
        readJson(incoming)
          .then(resolve, reject)
          .finally(() => outgoing.destroy());
      },
    );
    outgoing.on('error', reject);
    // A 101 reply raises neither a response nor an error, which would hold the slot forever.
    outgoing.on('upgrade', (_incoming, socket) => {
      socket.destroy();
      reject(new ProviderError('http', 'local model HTTP 101'));
    });
    outgoing.end(payload);
  });
}

async function readJson(incoming) {
  if (incoming.statusCode !== 200) {
    throw new ProviderError('http', `local model HTTP ${incoming.statusCode}`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of incoming) {
    size += chunk.byteLength;
    if (size > MAX_PROVIDER_RESPONSE_BYTES) {
      throw new ProviderError('bad_response', 'local model response is too large');
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    // The parser's own message quotes the reply.
    throw new ProviderError('bad_response', 'invalid local model JSON');
  }
}

/**
 * Refuse any non-loopback base URL. Adapters may only reach localhost.
 * @param {string} url
 */
export function assertLocalhostUrl(url) {
  if (typeof url !== 'string' || url.length === 0 || url.length > 256) {
    throw new ProviderError('bad_url', 'provider base URL must be a short string');
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new ProviderError('bad_url', 'provider base URL is not a valid URL');
  }
  if (parsed.protocol !== 'http:') {
    throw new ProviderError('bad_url', 'provider base URL must be http');
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') {
    throw new ProviderError('bad_url', 'provider base URL must target localhost');
  }
  if (parsed.username || parsed.password) {
    throw new ProviderError('bad_url', 'provider base URL must not carry credentials');
  }
  return parsed;
}

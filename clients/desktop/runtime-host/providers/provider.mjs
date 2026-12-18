import http from 'node:http';
import https from 'node:https';

/**
 * Local model runtime provider interface.
 * Implementations talk only to localhost transports (or are pure stubs).
 * No model weights are downloaded, pulled or referenced here.
 */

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
 *   complete: (input: {prompt: string, signal?: AbortSignal}) => Promise<{text: string, provider: string}>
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
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ProviderError('bad_url', 'provider base URL must be http(s)');
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
    throw new ProviderError('bad_url', 'provider base URL must target localhost');
  }
  if (parsed.username || parsed.password) {
    throw new ProviderError('bad_url', 'provider base URL must not carry credentials');
  }
  return parsed;
}

/** Direct socket to a numeric loopback address. No redirect or proxy agent. */
export function postLoopbackJson({url, body, signal}) {
  const target = assertLocalhostUrl(url);
  if (target.hostname === 'localhost') target.hostname = '127.0.0.1';
  const transport = target.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request(target, {
      method: 'POST', agent: false, signal,
      headers: {'content-type': 'application/json'},
    }, response => {
      response.on('error', reject);
      if (response.statusCode !== 200) {
        reject(new ProviderError('http', 'local provider refused request'));
        response.destroy();
        return;
      }
      let size = 0;
      const chunks = [];
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          response.destroy(new ProviderError('bad_response', 'local provider reply exceeds limit'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(new ProviderError('bad_response', 'invalid local provider JSON')); }
      });
    });
    request.on('error', reject);
    request.end(JSON.stringify(body));
  });
}

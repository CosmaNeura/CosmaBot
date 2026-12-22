// Adapter for an explicitly configured local embedding service. No model loading.
const MAX_BYTES = 128 * 1024;

/** @returns {import('./embedder.mjs').Embedder | null} */
export function createLoopbackEmbedder({enabled = false, endpoint, fetcher = fetch} = {}) {
  if (enabled !== true) return null;
  const url = new URL(endpoint);
  if (!['http:', 'https:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.hash || url.search) {
    throw new Error('Embedding endpoint must be a loopback HTTP URL');
  }
  return {
    async embed(input, {signal} = {}) {
      const body = JSON.stringify(input);
      if (new TextEncoder().encode(body).byteLength > MAX_BYTES) throw new Error('Embedding request too large');
      const timeout = AbortSignal.timeout(5_000);
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      requestSignal.throwIfAborted();
      const response = await fetcher(url.href, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
        signal: requestSignal,
      });
      if (!response.ok || response.redirected || !response.body) throw new Error('Embedding request failed');
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8', {fatal: true});
      let size = 0;
      let text = '';
      try {
        for (;;) {
          const {done, value} = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_BYTES) throw new Error('Embedding response too large');
          text += decoder.decode(value, {stream: true});
        }
        text += decoder.decode();
      } finally {
        void reader.cancel().catch(() => {});
      }
      requestSignal.throwIfAborted();
      const {embedding} = JSON.parse(text);
      if (!Array.isArray(embedding) || !embedding.length || embedding.length > 4096 ||
          !embedding.every(Number.isFinite) || !embedding.some(value => value !== 0)) {
        throw new Error('Invalid embedding response');
      }
      return embedding;
    },
  };
}

/**
 * Stub model provider used by all unit tests.
 * Returns a fixed synthetic string. Does not load, download or name any weights.
 */
import {ProviderError} from './provider.mjs';

const STUB_TEXT = 'synthetic-stub-inference-ok';

/**
 * @param {{id?: string, text?: string, delayMs?: number}} [options]
 * @returns {import('./provider.mjs').ModelProvider}
 */
export function createStubModelProvider(options = {}) {
  const id = options.id ?? 'stub';
  const text = options.text ?? STUB_TEXT;
  const delayMs = options.delayMs ?? 0;

  if (typeof id !== 'string' || id.length === 0) {
    throw new ProviderError('bad_config', 'stub id must be a non-empty string');
  }
  if (typeof text !== 'string') {
    throw new ProviderError('bad_config', 'stub text must be a string');
  }
  if (!Number.isFinite(delayMs) || delayMs < 0) {
    throw new ProviderError('bad_config', 'stub delayMs must be a non-negative number');
  }

  return {
    id,
    async complete({prompt, signal} = {}) {
      if (typeof prompt !== 'string' || prompt.length === 0) {
        throw new ProviderError('bad_request', 'prompt must be a non-empty string');
      }
      if (signal?.aborted) {
        const error = new Error('stub aborted');
        error.name = 'AbortError';
        throw error;
      }
      if (delayMs > 0) {
        await wait(delayMs, signal);
      }
      if (signal?.aborted) {
        const error = new Error('stub aborted');
        error.name = 'AbortError';
        throw error;
      }
      return {text, provider: id};
    },
  };
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const error = new Error('stub aborted');
      error.name = 'AbortError';
      reject(error);
      return;
    }
    const timer = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const error = new Error('stub aborted');
      error.name = 'AbortError';
      reject(error);
    };
    signal?.addEventListener('abort', onAbort, {once: true});
  });
}

/**
 * Ollama adapter behind the model-provider interface.
 * Network is limited to localhost; tests inject a mocked transport.
 * Does not pull, download or pin any model weights.
 */
import {ProviderError, assertLocalhostUrl, postLoopbackJson} from './provider.mjs';

/**
 * @param {{
 *   baseUrl?: string,
 *   modelTag?: string,
 *   transport?: (input: {url: string, body: object, signal?: AbortSignal}) => Promise<object>,
 * }} [options]
 * @returns {import('./provider.mjs').ModelProvider}
 */
export function createOllamaProvider(options = {}) {
  const baseUrl = options.baseUrl ?? 'http://127.0.0.1:11434';
  const modelTag = options.modelTag ?? 'local-runtime';
  const transport = options.transport ?? postLoopbackJson;

  const parsed = assertLocalhostUrl(baseUrl);
  if (typeof modelTag !== 'string' || modelTag.length === 0 || modelTag.length > 128) {
    throw new ProviderError('bad_config', 'ollama modelTag must be a short non-empty string');
  }
  if (/qwen/i.test(modelTag)) {
    throw new ProviderError('bad_config', 'qwen-based model tags are refused');
  }
  if (typeof transport !== 'function') {
    throw new ProviderError('bad_config', 'ollama transport must be a function');
  }

  const generateUrl = new URL('/api/generate', parsed).toString();

  return {
    id: 'ollama',
    async complete({prompt, signal} = {}) {
      if (typeof prompt !== 'string' || prompt.length === 0) {
        throw new ProviderError('bad_request', 'prompt must be a non-empty string');
      }
      if (signal?.aborted) {
        const error = new Error('ollama aborted');
        error.name = 'AbortError';
        throw error;
      }
      const body = {
        model: modelTag,
        prompt,
        stream: false,
        think: false,
      };
      let response;
      try {
        response = await transport({url: generateUrl, body, signal});
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
        throw new ProviderError('transport', `ollama transport failed: ${error?.message ?? error}`);
      }
      if (
        response === null ||
        typeof response !== 'object' ||
        (typeof response.response !== 'string' || !response.response.trim())
      ) {
        throw new ProviderError('bad_response', 'ollama response missing text field');
      }
      return {text: response.response, provider: 'ollama'};
    },
  };
}

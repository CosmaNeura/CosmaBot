/**
 * Ollama adapter behind the model-provider interface.
 * Network is limited to localhost; tests inject a mocked transport.
 * Does not pull, download or pin any model weights.
 */
import {
  ProviderError,
  assertAllowedModelTag,
  assertLocalhostUrl,
  postLoopbackJson,
} from './provider.mjs';

/**
 * Fixed context window for every Ollama /api/generate call (proposal and
 * free-form/non-ticket complete). Measured free-form recipe prompt (8-action
 * invented typing recipe after host projection): 77 UTF-8 bytes (~20 tokens).
 * Propose-fill prompt ~454 bytes. Even a long action list stays under ~1 KB.
 * 4096 leaves large answer headroom and avoids Ollama reloading the model when
 * proposal and free-form complete would otherwise disagree on num_ctx
 * (default was 131072). Ticketed model.infer no longer calls generate.
 */
export const OLLAMA_NUM_CTX = 4096;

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
  assertAllowedModelTag(modelTag, 'ollama');
  if (typeof transport !== 'function') {
    throw new ProviderError('bad_config', 'ollama transport must be a function');
  }

  const generateUrl = new URL('/api/generate', parsed).toString();

  return {
    id: 'ollama',
    async complete({prompt, signal, format, temperature} = {}) {
      if (typeof prompt !== 'string' || prompt.length === 0) {
        throw new ProviderError('bad_request', 'prompt must be a non-empty string');
      }
      if (signal?.aborted) {
        const error = new Error('ollama aborted');
        error.name = 'AbortError';
        throw error;
      }
      // num_ctx is always set so proposal and free-form complete share one value.
      // format / temperature are optional and only added when the caller passes them.
      const ollamaOptions = {num_ctx: OLLAMA_NUM_CTX};
      if (temperature !== undefined) ollamaOptions.temperature = temperature;
      const body = {
        model: modelTag,
        prompt,
        stream: false,
        think: false,
        options: ollamaOptions,
      };
      if (format !== undefined) body.format = format;
      let response;
      try {
        response = await transport({url: generateUrl, body, signal});
      } catch (error) {
        if (signal?.aborted || error instanceof ProviderError) throw error;
        // The cause can quote the prompt or a path, so it stays out of the message.
        const failure = new ProviderError('transport', 'ollama transport failed');
        failure.cause = error;
        throw failure;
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

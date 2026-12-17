/**
 * MLX (mlx-lm / local HTTP) adapter behind the model-provider interface.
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
 * @param {{
 *   baseUrl?: string,
 *   modelTag?: string,
 *   transport?: (input: {url: string, body: object, signal?: AbortSignal}) => Promise<object>,
 * }} [options]
 * @returns {import('./provider.mjs').ModelProvider}
 */
export function createMlxProvider(options = {}) {
  const baseUrl = options.baseUrl ?? 'http://127.0.0.1:8080';
  const modelTag = options.modelTag ?? 'local-runtime';
  const transport = options.transport ?? postLoopbackJson;

  const parsed = assertLocalhostUrl(baseUrl);
  assertAllowedModelTag(modelTag, 'mlx');
  if (typeof transport !== 'function') {
    throw new ProviderError('bad_config', 'mlx transport must be a function');
  }

  const completeUrl = new URL('/v1/completions', parsed).toString();

  return {
    id: 'mlx',
    async complete({prompt, signal} = {}) {
      if (typeof prompt !== 'string' || prompt.length === 0) {
        throw new ProviderError('bad_request', 'prompt must be a non-empty string');
      }
      if (signal?.aborted) {
        const error = new Error('mlx aborted');
        error.name = 'AbortError';
        throw error;
      }
      const body = {
        model: modelTag,
        prompt,
        max_tokens: 256,
        stream: false,
      };
      let response;
      try {
        response = await transport({url: completeUrl, body, signal});
      } catch (error) {
        if (signal?.aborted || error instanceof ProviderError) throw error;
        // The cause can quote the prompt or a path, so it stays out of the message.
        const failure = new ProviderError('transport', 'mlx transport failed');
        failure.cause = error;
        throw failure;
      }
      const text = extractCompletionText(response);
      if (typeof text !== 'string' || !text.trim()) {
        throw new ProviderError('bad_response', 'mlx response missing completion text');
      }
      return {text, provider: 'mlx'};
    },
  };
}

function extractCompletionText(response) {
  if (response === null || typeof response !== 'object') return null;
  if (typeof response.text === 'string') return response.text;
  const choices = response.choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (first && typeof first === 'object') {
    if (typeof first.text === 'string') return first.text;
    if (first.message && typeof first.message.content === 'string') {
      return first.message.content;
    }
  }
  return null;
}

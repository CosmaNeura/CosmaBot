import test from 'node:test';
import assert from 'node:assert/strict';
import {createStubModelProvider} from './stub.mjs';
import {createOllamaProvider} from './ollama.mjs';
import {createMlxProvider} from './mlx.mjs';
import {ProviderError, assertLocalhostUrl} from './provider.mjs';

test('stub model provider returns the synthetic text and refuses empty prompts', async () => {
  const stub = createStubModelProvider({text: 'synthetic-stub-inference-ok'});
  const result = await stub.complete({prompt: 'Invented on-screen help question'});
  assert.equal(result.text, 'synthetic-stub-inference-ok');
  assert.equal(result.provider, 'stub');
  await assert.rejects(() => stub.complete({prompt: ''}), (error) => {
    assert.equal(error.code, 'bad_request');
    return true;
  });
});

test('ollama adapter posts to localhost through an injected transport', async () => {
  const calls = [];
  const ollama = createOllamaProvider({
    baseUrl: 'http://127.0.0.1:11434',
    modelTag: 'local-runtime',
    async transport({url, body, signal}) {
      calls.push({url, body, aborted: signal?.aborted === true});
      assert.match(url, /^http:\/\/127\.0\.0\.1:11434\/api\/generate$/);
      assert.equal(body.model, 'local-runtime');
      assert.equal(body.stream, false);
      assert.equal(body.prompt, 'synthetic ollama prompt');
      return {response: 'ollama-mock-text'};
    },
  });
  const result = await ollama.complete({prompt: 'synthetic ollama prompt'});
  assert.equal(result.text, 'ollama-mock-text');
  assert.equal(result.provider, 'ollama');
  assert.equal(calls.length, 1);
});

test('mlx adapter posts to localhost through an injected transport', async () => {
  const calls = [];
  const mlx = createMlxProvider({
    baseUrl: 'http://127.0.0.1:8080',
    modelTag: 'local-runtime',
    async transport({url, body}) {
      calls.push({url, body});
      assert.match(url, /^http:\/\/127\.0\.0\.1:8080\/v1\/completions$/);
      assert.equal(body.model, 'local-runtime');
      return {choices: [{text: 'mlx-mock-text'}]};
    },
  });
  const result = await mlx.complete({prompt: 'synthetic mlx prompt'});
  assert.equal(result.text, 'mlx-mock-text');
  assert.equal(result.provider, 'mlx');
  assert.equal(calls.length, 1);
});

test('adapters refuse non-localhost base URLs and qwen-based tags', () => {
  assert.throws(() => createOllamaProvider({baseUrl: 'http://example.com:11434'}), (error) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.code, 'bad_url');
    return true;
  });
  assert.throws(() => createMlxProvider({baseUrl: 'https://evil.invalid'}), (error) => {
    assert.equal(error.code, 'bad_url');
    return true;
  });
  assert.throws(() => createOllamaProvider({modelTag: 'qwen2.5:7b'}), (error) => {
    assert.equal(error.code, 'bad_config');
    return true;
  });
  assert.throws(() => createMlxProvider({modelTag: 'Qwen-VL'}), (error) => {
    assert.equal(error.code, 'bad_config');
    return true;
  });
  assert.equal(assertLocalhostUrl('http://localhost:11434').hostname, 'localhost');
});

test('mocked ollama transport never needs a real network socket', async () => {
  let hit = false;
  const ollama = createOllamaProvider({
    transport: async () => {
      hit = true;
      return {response: 'offline-ok'};
    },
  });
  const result = await ollama.complete({prompt: 'no network'});
  assert.equal(hit, true);
  assert.equal(result.text, 'offline-ok');
});

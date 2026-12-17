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

test('both default adapters accept a bounded local reply and refuse redirects and oversize replies', async t => {
  const {createServer} = await import('node:http');
  let mode = 'ok';
  const paths = [];
  const server = createServer((req, res) => {
    paths.push(req.url);
    req.resume();
    if (mode === 'redirect') res.writeHead(307, {location: '/unexpected'}).end();
    else if (mode === 'large') res.end('x'.repeat(1024 * 1024 + 1));
    else res.end(JSON.stringify({response: 'ok', text: 'ok'}));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  for (const create of [createMlxProvider, createOllamaProvider]) {
    const provider = create({baseUrl: 'http://localhost:' + server.address().port});
    const run = () => provider.complete({prompt: 'synthetic'});
    mode = 'ok';
    assert.equal((await run()).text, 'ok');
    mode = 'redirect';
    await assert.rejects(run);
    mode = 'large';
    await assert.rejects(run);
  }
  assert.deepEqual(paths, [...Array(3).fill('/v1/completions'), ...Array(3).fill('/api/generate')]);
});

test('adapters reject empty model output', async () => {
  for (const create of [createMlxProvider, createOllamaProvider]) {
    const provider = create({transport: async () => ({response: ' ', text: ''})});
    await assert.rejects(provider.complete({prompt: 'synthetic'}), {code: 'bad_response'});
  }
});

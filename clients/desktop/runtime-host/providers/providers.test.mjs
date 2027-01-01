import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {createStubModelProvider} from './stub.mjs';
import {createOllamaProvider, OLLAMA_NUM_CTX} from './ollama.mjs';
import {createMlxProvider} from './mlx.mjs';
import {ProviderError, assertLocalhostUrl, postLoopbackJson} from './provider.mjs';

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

test('adapters accept only the exact allow-listed tag', () => {
  for (const create of [createOllamaProvider, createMlxProvider]) {
    for (const modelTag of [
      'deepseek-r1:8b',
      'synthetic:cloud',
      'synthetic:120b-cloud',
      'local-runtime:cloud',
      'LOCAL-RUNTIME',
      '',
      7,
    ]) {
      assert.throws(() => create({modelTag}), {code: 'bad_config'}, String(modelTag));
    }
    assert.ok(create({modelTag: 'local-runtime'}));
    assert.throws(() => create({transport: 'http'}), {code: 'bad_config'});
  }
});

test('loopback fence refuses other schemes, hosts and credentials', () => {
  for (const url of [
    'https://127.0.0.1:1',
    'ftp://127.0.0.1',
    'http://user:pw@127.0.0.1',
    'http://user@127.0.0.1',
    'http://127.0.0.1.evil.invalid',
    'http://0.0.0.0',
    `http://127.0.0.1/${'x'.repeat(256)}`,
    'not a url',
    '',
    undefined,
  ]) {
    assert.throws(() => assertLocalhostUrl(url), {code: 'bad_url'}, String(url));
  }
  for (const url of ['http://127.0.0.1:1', 'http://localhost', 'http://[::1]:1']) {
    assert.ok(assertLocalhostUrl(url));
  }
});

async function listen(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test('default transport posts JSON, refuses redirects and reports HTTP errors', async (t) => {
  let target = 0;
  const elsewhere = await listen(t, (_, res) => {
    target += 1;
    res.end('{"response":"leaked","text":"leaked"}');
  });
  const good = await listen(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const text = JSON.parse(body).prompt;
    res.end(JSON.stringify({response: text, text}));
  });
  const redirecting = await listen(t, (_, res) => {
    res.writeHead(307, {location: `${elsewhere}/next`}).end();
  });
  const broken = await listen(t, (_, res) => {
    res.writeHead(500).end('{"response":"no","text":"no"}');
  });
  for (const create of [createOllamaProvider, createMlxProvider]) {
    assert.equal((await create({baseUrl: good}).complete({prompt: 'echo'})).text, 'echo');
    await assert.rejects(create({baseUrl: redirecting}).complete({prompt: 'p'}), {
      code: 'http',
    });
    await assert.rejects(create({baseUrl: broken}).complete({prompt: 'p'}), {code: 'http'});
  }
  assert.equal(target, 0);
});

test('default transport refuses a non-loopback URL itself', async () => {
  await assert.rejects(postLoopbackJson({url: 'http://example.invalid/', body: {}}), {code: 'bad_url'});
});

test('an abort closes the real connection to the model server', {timeout: 5_000}, async (t) => {
  const arrived = Promise.withResolvers();
  const dropped = Promise.withResolvers();
  const baseUrl = await listen(t, (req, res) => {
    req.resume();
    res.on('close', dropped.resolve);
    arrived.resolve();
  });
  const controller = new AbortController();
  const reply = createOllamaProvider({baseUrl}).complete({prompt: 'p', signal: controller.signal});
  const refused = assert.rejects(reply, {name: 'AbortError'});
  await arrived.promise;
  controller.abort();
  await refused;
  await dropped.promise;
});

test('unusable server replies are refused without quoting them', async (t) => {
  const garbled = await listen(t, (_, res) => res.end('synthetic prompt echoed'));
  const huge = await listen(t, (_, res) => res.end(JSON.stringify({response: 'x'.repeat(1_100_000)})));
  await assert.rejects(createOllamaProvider({baseUrl: garbled}).complete({prompt: 'p'}), {
    code: 'bad_response',
    message: 'invalid local model JSON',
  });
  await assert.rejects(createOllamaProvider({baseUrl: huge}).complete({prompt: 'p'}), {
    code: 'bad_response',
  });
});

test('an environment proxy never sees the prompt', async (t) => {
  let proxied = 0;
  let direct = 0;
  const proxy = createServer((_, res) => {
    proxied += 1;
    res.end('{}');
  });
  proxy.on('connect', (_, socket) => {
    proxied += 1;
    socket.destroy();
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());
  const target = await listen(t, (_, res) => {
    direct += 1;
    res.end('{}');
  });
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  const script = `
    const {postLoopbackJson} = await import(${JSON.stringify(new URL('./provider.mjs', import.meta.url).href)});
    await postLoopbackJson({url: ${JSON.stringify(`${target}/`)}, body: {prompt: 'synthetic'}});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: 'inherit',
    env: {NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxyUrl, http_proxy: proxyUrl},
  });
  const [code] = await once(child, 'close');
  assert.deepEqual({code, proxied, direct}, {code: 0, proxied: 0, direct: 1});
});

test('a protocol-switch reply is refused instead of hanging', {timeout: 5_000}, async (t) => {
  const dropped = Promise.withResolvers();
  const baseUrl = await listen(t, (req) => {
    req.socket.on('close', dropped.resolve);
    // Left open, so only the client can end it.
    req.socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n');
  });
  await assert.rejects(createOllamaProvider({baseUrl}).complete({prompt: 'p'}), {code: 'http'});
  await dropped.promise;
});

test('an error reply with an unfinished body drops the connection', {timeout: 5_000}, async (t) => {
  const dropped = Promise.withResolvers();
  const baseUrl = await listen(t, (_, res) => {
    res.on('close', dropped.resolve);
    res.writeHead(500);
    res.write('unfinished');
  });
  await assert.rejects(createOllamaProvider({baseUrl}).complete({prompt: 'p'}), {code: 'http'});
  await dropped.promise;
});

test('localhost is pinned to the numeric loopback address', async (t) => {
  let host;
  const baseUrl = await listen(t, (req, res) => {
    host = req.headers.host;
    res.end('{"response":"ok"}');
  });
  const {port} = new URL(baseUrl);
  await createOllamaProvider({baseUrl: `http://localhost:${port}`}).complete({prompt: 'p'});
  assert.equal(host, `127.0.0.1:${port}`);
});

test('ollama requests turn streaming and thinking off', async () => {
  let sent;
  const transport = async ({body}) => {
    sent = body;
    return {response: 'ok'};
  };
  await createOllamaProvider({transport}).complete({prompt: 'p'});
  assert.deepEqual(sent, {
    model: 'local-runtime',
    prompt: 'p',
    stream: false,
    think: false,
    options: {num_ctx: OLLAMA_NUM_CTX},
  });
});

test('ollama free-form complete body stays byte-identical except shared num_ctx', async () => {
  // Prior body was model/prompt/stream/think. The only intentional difference is
  // options.num_ctx so proposal and free-form complete share one context and avoid reloads.
  const expected = JSON.stringify({
    model: 'local-runtime',
    prompt: 'synthetic ticket prompt',
    stream: false,
    think: false,
    options: {num_ctx: OLLAMA_NUM_CTX},
  });
  let raw;
  const transport = async ({body}) => {
    raw = JSON.stringify(body);
    return {response: 'ok'};
  };
  await createOllamaProvider({transport}).complete({prompt: 'synthetic ticket prompt'});
  assert.equal(raw, expected);
  assert.equal(raw.includes('"format"'), false);
  assert.equal(raw.includes('"temperature"'), false);
  assert.equal(raw.includes('num_predict'), false);
  assert.equal(raw.includes('max_tokens'), false);
  assert.equal(OLLAMA_NUM_CTX, 4096);
});

test('ollama sends format and temperature only when the caller passes them, with no output cap', async () => {
  const format = {
    type: 'object',
    properties: {
      slot_subject: {type: 'string', enum: ['Invented follow-up']},
      slot_category: {type: 'string', enum: ['review', 'practice']},
    },
    required: ['slot_subject', 'slot_category'],
    additionalProperties: false,
  };
  let sent;
  const transport = async ({body}) => {
    sent = body;
    return {response: '{"slot_subject":"Invented follow-up","slot_category":"review"}'};
  };
  await createOllamaProvider({transport}).complete({
    prompt: 'Assign one allowed draft value to each field.',
    format,
    temperature: 0,
  });
  assert.deepEqual(sent, {
    model: 'local-runtime',
    prompt: 'Assign one allowed draft value to each field.',
    stream: false,
    think: false,
    options: {num_ctx: OLLAMA_NUM_CTX, temperature: 0},
    format,
  });
  assert.equal(Object.hasOwn(sent, 'num_predict'), false);
  assert.equal(Object.hasOwn(sent, 'max_tokens'), false);
});

test('ollama proposal and free-form complete calls send the same num_ctx', async () => {
  const bodies = [];
  const transport = async ({body}) => {
    bodies.push(body);
    return {response: 'ok'};
  };
  const ollama = createOllamaProvider({transport});
  await ollama.complete({
    prompt: 'proposal',
    format: {type: 'object'},
    temperature: 0,
  });
  await ollama.complete({prompt: 'ticket'});
  assert.equal(bodies[0].options.num_ctx, OLLAMA_NUM_CTX);
  assert.equal(bodies[1].options.num_ctx, OLLAMA_NUM_CTX);
  assert.equal(bodies[0].options.num_ctx, bodies[1].options.num_ctx);
  assert.equal(bodies[0].options.temperature, 0);
  assert.equal(Object.hasOwn(bodies[1].options, 'temperature'), false);
});

test('Mac tools scripts import without running', async () => {
  const probe = await import('../tools/proposal-enum-probe.mjs');
  const sampler = await import('../tools/memory-sampler.mjs');
  assert.ok(probe.ProposalEnumProbe.cases().length >= 20);
  assert.equal(sampler.MemorySampler.parseArgs(['--out', 'x.jsonl', '--seconds', '1']).intervalMs, 220);
});

test('proposal-enum-probe: off-list other than Inventory tracking is flagged; exit codes', async () => {
  const {ProposalEnumProbe, PROBE_MODEL_TAG} = await import('../tools/proposal-enum-probe.mjs');
  const {createOllamaProvider} = await import('./ollama.mjs');
  const {ALLOWED_MODEL_TAGS} = await import('../constants.mjs');

  // Documented usage tag must pass the provider allow-list (alias mapping).
  assert.equal(PROBE_MODEL_TAG, 'local-runtime');
  assert.equal(ALLOWED_MODEL_TAGS.includes(PROBE_MODEL_TAG), true);
  assert.ok(createOllamaProvider({
    modelTag: PROBE_MODEL_TAG,
    transport: async () => ({response: '{"slot_subject":"Invented follow-up","slot_category":"review"}'}),
  }));

  // Loose classify: any off-list value, not only Inventory tracking.
  const other = ProposalEnumProbe.classifyOffList(
    '{"slot_subject":"Billing audit","slot_category":"review"}',
  );
  assert.equal(other.offList, true);
  assert.deepEqual(other.rawValues, {slot_subject: 'Billing audit', slot_category: 'review'});
  const junk = ProposalEnumProbe.classifyOffList('not-json');
  assert.equal(junk.offList, true);
  assert.equal(junk.parseable, false);
  const clean = ProposalEnumProbe.classifyOffList(
    '{"slot_subject":"Invented follow-up","slot_category":"practice"}',
  );
  assert.equal(clean.offList, false);

  const cases = ProposalEnumProbe.cases().slice(0, 20);
  const good = '{"slot_subject":"Invented follow-up","slot_category":"review"}';
  const offAccepted = '{"slot_subject":"Billing audit","slot_category":"sales"}';

  // Clean fake Ollama → exit 0.
  const cleanProvider = {
    async complete() { return {text: good}; },
  };
  const cleanRun = await ProposalEnumProbe.runWithProvider(cleanProvider, {cases, log: () => {}});
  assert.equal(cleanRun.exitCode, 0);
  assert.equal(cleanRun.summary.offList, 0);

  // Off-list refused by strict check → exit 1.
  const refusedProvider = {
    async complete() { return {text: 'Inventory tracking / sales'}; },
  };
  const refusedRun = await ProposalEnumProbe.runWithProvider(refusedProvider, {cases, log: () => {}});
  assert.equal(refusedRun.exitCode, 1);
  assert.ok(refusedRun.summary.offList > 0);
  assert.equal(refusedRun.summary.acceptedOffList, 0);

  // Off-list ACCEPTED by a broken strict path simulation: classify off-list but
  // ProposeFillAnswer would refuse Billing audit — so acceptedOffList stays 0.
  // Drive exit 2 by feeding a response that classify marks off-list while we
  // stub the row after runWithProvider via exitCode helper on a crafted summary.
  assert.equal(ProposalEnumProbe.exitCode({offList: 1, acceptedOffList: 1}), 2);
  assert.equal(ProposalEnumProbe.exitCode({offList: 1, acceptedOffList: 0}), 1);
  assert.equal(ProposalEnumProbe.exitCode({offList: 0, acceptedOffList: 0}), 0);

  // Fake loopback that returns an off-list JSON object; ProposeFillAnswer refuses it.
  const offProvider = {
    async complete() { return {text: offAccepted}; },
  };
  const offRun = await ProposalEnumProbe.runWithProvider(offProvider, {cases, log: () => {}});
  assert.equal(offRun.results[0].offList, true);
  assert.equal(offRun.results[0].rawValues.slot_subject, 'Billing audit');
  assert.equal(offRun.results[0].strictRefused, true);
  assert.equal(offRun.exitCode, 1);

  // Distinct exit 2: simulate a row the strict check wrongly accepted.
  const acceptedSummary = ProposalEnumProbe.summarize([{
    offList: true, strictRefused: false,
  }]);
  assert.equal(acceptedSummary.acceptedOffList, 1);
  assert.equal(ProposalEnumProbe.exitCode(acceptedSummary), 2);
});

test('memory-sampler filters to ollama process rows only', async () => {
  const {MemorySampler} = await import('../tools/memory-sampler.mjs');
  const rows = MemorySampler.filterOllamaProcessRows([
    '  101  2000 /usr/bin/zsh',
    '  202  8000 /usr/local/bin/ollama',
    '  303  1000 /Applications/Safari.app',
    '  404  9000 ollama runner',
  ].join('\n'));
  assert.deepEqual(rows, [
    '  202  8000 /usr/local/bin/ollama',
    '  404  9000 ollama runner',
  ]);
  assert.deepEqual(MemorySampler.filterOllamaProcessRows(''), []);
});

test('mlx requests turn streaming off and bound the reply length', async () => {
  let sent;
  const transport = async ({body}) => {
    sent = body;
    return {text: 'ok'};
  };
  await createMlxProvider({transport}).complete({prompt: 'p'});
  assert.deepEqual(sent, {model: 'local-runtime', prompt: 'p', max_tokens: 256, stream: false});
});

/**
 * Runtime host start-up config (G1 Finding A): off by default, strict when on,
 * no silent fallback. In-process proof with the real ollama adapter and the
 * real ticket client; spawned-entry proof of the off, refused and Linux
 * fail-closed paths. Invented data only; no model weights.
 */
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {
  ENV_PAIRING, ENV_PROVIDER, ENV_PROVIDER_URL, ENV_TICKET_ID, ENV_TICKET_URL, createHostFromEnv,
} from './config.mjs';
import {PROTOCOL_VERSION} from './constants.mjs';
import {encodeFrame, tryDecodeFrame} from './native-messaging/framing.mjs';
import {OLLAMA_NUM_CTX} from './providers/ollama.mjs';
import {RECIPE_PROMPT} from './test-fixtures/recipe-prompt.mjs';
import {createFakeTicketSource, startFakeTicketLoopbackServer} from '../ticket-transport/fake-loopback.mjs';

const entry = fileURLToPath(new URL('./entry.mjs', import.meta.url));
const TICKET_ID = 'synth-ticket-openemr-lab-001';
const RECIPE_ID = 'synth-recipe-0001';
const quietMemory = () => ({rssBytes: 1, swapUsedBytes: 0});

/** Loopback stand-in for a local model server (Ollama /api/generate shape). */
async function fakeModelServer(t) {
  const bodies = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      bodies.push({url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8'))});
      const out = JSON.stringify({response: 'synthetic-mapping-ok'});
      res.writeHead(200, {'content-type': 'application/json', 'content-length': Buffer.byteLength(out)});
      res.end(out);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return {bodies, baseUrl: `http://127.0.0.1:${server.address().port}`};
}

async function fakeTicketServer(t) {
  const inner = createFakeTicketSource();
  const requests = [];
  const source = {
    request_ticket(message) { requests.push(message); return inner.request_ticket(message); },
    acknowledge_ticket: message => inner.acknowledge_ticket(message),
    recorded_acks: () => inner.recorded_acks(),
  };
  const server = await startFakeTicketLoopbackServer(source);
  t.after(() => server.close());
  return {...server, requests};
}

function validEnv(model, tickets) {
  return {
    [ENV_PAIRING]: '1',
    [ENV_PROVIDER]: 'ollama',
    [ENV_PROVIDER_URL]: model.baseUrl,
    [ENV_TICKET_URL]: tickets.baseUrl,
    [ENV_TICKET_ID]: TICKET_ID,
  };
}

const infer = (id, prompt) => ({version: PROTOCOL_VERSION, id, kind: 'model.infer', payload: {prompt}});

async function runEntry(env, frames) {
  const child = spawn(process.execPath, [entry], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {PATH: process.env.PATH, ...env},
  });
  const out = [];
  const err = [];
  child.stdout.on('data', chunk => out.push(chunk));
  child.stderr.on('data', chunk => err.push(chunk));
  child.stdin.on('error', () => {});
  child.stdin.end(Buffer.concat(frames.map(message => encodeFrame(message))));
  const [code] = await once(child, 'close');
  let buffer = Buffer.concat(out);
  const replies = [];
  for (let next; (next = tryDecodeFrame(buffer)); buffer = next.rest) replies.push(JSON.parse(next.body));
  return {code, replies, stderr: Buffer.concat(err).toString('utf8')};
}

test('off unless the pairing env is exactly "1": today\'s unpaired stub host', async () => {
  for (const value of [undefined, '', '0', 'true', 'yes', ' 1', '1 ', 'TRUE']) {
    const host = createHostFromEnv({
      [ENV_PAIRING]: value, [ENV_PROVIDER]: 'ollama',
      [ENV_TICKET_URL]: 'http://127.0.0.1:9', [ENV_TICKET_ID]: TICKET_ID,
    });
    assert.equal(host.pairing.isEnabled(), false, String(value));
    assert.equal(host.provider.id, 'stub', String(value));
    const reply = await host.handle(infer(RECIPE_ID, RECIPE_PROMPT));
    assert.equal(reply.error.code, 'pairing_disabled', String(value));
  }
  assert.equal(createHostFromEnv({}).pairing.isEnabled(), false);
  assert.equal(createHostFromEnv(undefined).pairing.isEnabled(), false);
});

test('when on, every missing or malformed value refuses start-up', () => {
  const base = {
    [ENV_PAIRING]: '1', [ENV_PROVIDER]: 'ollama',
    [ENV_TICKET_URL]: 'http://127.0.0.1:9', [ENV_TICKET_ID]: TICKET_ID,
  };
  // The base itself starts (both providers), so each case below fails for its own reason.
  assert.equal(createHostFromEnv(base).pairing.isEnabled(), true);
  assert.equal(createHostFromEnv({...base, [ENV_PROVIDER]: 'mlx'}).provider.id, 'mlx');
  // Each case names the check that must refuse it (the message), not just any refusal.
  const provider = /COSMABOT_RUNTIME_PROVIDER must be ollama or mlx/;
  const ticketUrl = /COSMABOT_TICKET_BASE_URL is required/;
  const ticketId = /COSMABOT_TICKET_ID is missing or malformed/;
  const loopback = /loopback http only/;
  const bad = {
    'no provider': [{[ENV_PROVIDER]: undefined}, provider],
    'stub provider': [{[ENV_PROVIDER]: 'stub'}, provider],
    'unknown provider': [{[ENV_PROVIDER]: 'OLLAMA'}, provider],
    'prototype key': [{[ENV_PROVIDER]: 'toString'}, provider],
    'no ticket url': [{[ENV_TICKET_URL]: undefined}, ticketUrl],
    'empty ticket url': [{[ENV_TICKET_URL]: ''}, ticketUrl],
    'remote ticket url': [{[ENV_TICKET_URL]: 'http://cloud.example.invalid:8080'}, loopback],
    'no ticket id': [{[ENV_TICKET_ID]: undefined}, ticketId],
    'malformed ticket id': [{[ENV_TICKET_ID]: 'bad id'}, ticketId],
    'empty provider url': [{[ENV_PROVIDER_URL]: ''}, /COSMABOT_RUNTIME_BASE_URL is empty/],
    'remote provider url': [{[ENV_PROVIDER_URL]: 'http://model.example.invalid:11434'}, loopback],
  };
  for (const [label, [change, message]] of Object.entries(bad)) {
    assert.throws(() => createHostFromEnv({...base, ...change}), {code: 'bad_config', message}, label);
  }
});

test('valid env: real ollama adapter and real ticket client, one recipe in, one ticket out', async t => {
  const model = await fakeModelServer(t);
  const tickets = await fakeTicketServer(t);
  const host = createHostFromEnv(validEnv(model, tickets), {readMemory: quietMemory});
  assert.equal(host.pairing.isEnabled(), true);
  assert.equal(host.provider.id, 'ollama');
  const reply = await host.handle(infer(RECIPE_ID, RECIPE_PROMPT));
  assert.deepEqual(reply, {
    version: PROTOCOL_VERSION, id: RECIPE_ID, ok: true, kind: 'model.infer',
    result: {text: 'synthetic-mapping-ok', provider: 'ollama', ticket: {ticket_id: TICKET_ID, status: 'recorded'}},
  });
  // The model sees the allow-listed tag, action kinds only, and shared num_ctx.
  assert.deepEqual(model.bodies, [{
    url: '/api/generate',
    body: {
      model: 'local-runtime',
      prompt: '{"actions":["click"]}',
      stream: false,
      think: false,
      options: {num_ctx: OLLAMA_NUM_CTX},
    },
  }]);
  assert.equal(tickets.requests.length, 1);
  assert.deepEqual(tickets.source.recorded_acks().map(ack => ack.idempotency_key), [`rt-ack:${RECIPE_ID}`]);
});

test('spawned entry with no env answers health as today: unpaired stub', async () => {
  const {code, replies} = await runEntry({}, [{version: PROTOCOL_VERSION, id: 'h1', kind: 'health', payload: {}}]);
  assert.equal(code, 0);
  assert.deepEqual(
    {pairingEnabled: replies[0].result.pairingEnabled, provider: replies[0].result.provider},
    {pairingEnabled: false, provider: 'stub'},
  );
});

test('spawned entry with a bad config exits 2 and answers nothing', async () => {
  const {code, replies, stderr} = await runEntry(
    {[ENV_PAIRING]: '1', [ENV_PROVIDER]: 'stub'},
    [{version: PROTOCOL_VERSION, id: 'h1', kind: 'health', payload: {}}],
  );
  assert.equal(code, 2);
  assert.deepEqual(replies, []);
  assert.match(stderr, /refused to start/);
});

test('spawned entry with a valid env off a Mac: the memory watchdog refuses before any model or ticket call',
  {skip: process.platform === 'darwin' ? 'the Mac memory reader runs instead (runbook)' : false},
  async t => {
    const model = await fakeModelServer(t);
    const tickets = await fakeTicketServer(t);
    const {code, replies} = await runEntry(validEnv(model, tickets), [
      {version: PROTOCOL_VERSION, id: 'h1', kind: 'health', payload: {}},
      infer(RECIPE_ID, RECIPE_PROMPT),
    ]);
    assert.equal(code, 0);
    const health = replies.find(({id}) => id === 'h1');
    assert.deepEqual(
      {pairingEnabled: health.result.pairingEnabled, provider: health.result.provider},
      {pairingEnabled: true, provider: 'ollama'},
    );
    const reply = replies.find(({id}) => id === RECIPE_ID);
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'bad_snapshot');
    assert.deepEqual(model.bodies, []);
    assert.deepEqual(tickets.requests, []);
    assert.deepEqual(tickets.source.recorded_acks(), []);
  });

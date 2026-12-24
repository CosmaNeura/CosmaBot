/**
 * G1 Finding A, wired: recorder dump -> stored recipe -> native messaging to the
 * runtime host -> local model (non-stub provider fake) -> ticket over loopback.
 * The fake chrome port is backed by the real host, its real stdio session and
 * framing, and the real ticket client against the fake loopback ticket source.
 * Every fence is tested on both sides. Invented data only; no model weights.
 * Plan and mutation list: docs/cosmabot/g1-wired-spine.md.
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {buildTypingSession, PAGE_PHI_SECRETS, TYPED_SECRETS} from './fixtures/openemr-watch-session.mjs';
import {initSqlJs, wasmBinary} from './sqljs.mjs';
import {createMemoryPersist, createStubEmbedder, openRecipeStore, persistWatchDump, validateRecipe} from '../src/recipes/index.mjs';
import {hostRecipeMetadata, isHostRecipeId} from '../src/recipes/host-metadata.mjs';
import {createRuntimeHostRelay, isTicketedReply, RUNTIME_HOST_NAME} from '../src/recipes/host-relay.mjs';
import {createSpineWiring} from '../src/recipes/spine-wiring.mjs';
import {createFillWorker} from '../src/approval/worker.mjs';
import {resolveDesktopPairing} from '../build-config.mjs';
import {HOST_NAME, PROTOCOL_VERSION} from '../../desktop/runtime-host/constants.mjs';
import {createRuntimeHost} from '../../desktop/runtime-host/host.mjs';
import {encodeFrame, tryDecodeFrame} from '../../desktop/runtime-host/native-messaging/framing.mjs';
import {createStdioSession} from '../../desktop/runtime-host/native-messaging/session.mjs';
import {createFakeTicketSource, startFakeTicketLoopbackServer} from '../../desktop/ticket-transport/fake-loopback.mjs';
import {createTicketTransportClient} from '../../desktop/ticket-transport/transport.mjs';

const TICKET_ID = 'synth-ticket-openemr-lab-001';
const CANARIES = [...TYPED_SECRETS, ...PAGE_PHI_SECRETS];
const PANEL = Object.freeze({id: 'invented-panel'});
const quietMemory = () => ({rssBytes: 1, swapUsedBytes: 0});

function assertNoCanary(value, where) {
  const text = JSON.stringify(value);
  for (const canary of CANARIES) assert.equal(text.includes(canary), false, `${canary} in ${where}`);
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return {promise, resolve};
}

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

async function until(check, label) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await tick(5);
  }
  assert.fail(`timed out waiting for ${label}`);
}

/** chrome.storage.session stand-in; `gate` can hold a get() open. */
function memoryStorage() {
  const data = {};
  const storage = {
    gate: null,
    async get(keys) {
      if (storage.gate) await storage.gate;
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter(key => key in data).map(key => [key, data[key]]));
    },
    async set(values) { Object.assign(data, values); },
    async remove(key) { delete data[key]; },
  };
  return storage;
}

/** Ticket source that also keeps every request body it was sent. */
function recordingSource(inner = createFakeTicketSource()) {
  const requests = [];
  return {
    requests,
    request_ticket(message) { requests.push(structuredClone(message)); return inner.request_ticket(message); },
    acknowledge_ticket: message => inner.acknowledge_ticket(message),
    recorded_acks: () => inner.recorded_acks(),
  };
}

async function ticketServer(t, source = recordingSource()) {
  const server = await startFakeTicketLoopbackServer(source);
  t.after(() => server.close());
  return server;
}

/** A non-stub provider fake: records prompts; optionally blocks until aborted. */
function modelProvider({block = false} = {}) {
  const prompts = [];
  const aborted = [];
  return {
    prompts,
    aborted,
    id: 'synthetic-local',
    async complete({prompt, signal}) {
      prompts.push(prompt);
      if (block) {
        await new Promise((_, reject) => signal.addEventListener('abort', () => {
          aborted.push(true);
          reject(signal.reason);
        }, {once: true}));
      }
      return {text: 'synthetic-mapping-ok', provider: 'synthetic-local'};
    },
  };
}

function pairedHost(server, provider, overrides = {}) {
  return createRuntimeHost({
    pairingEnabled: true,
    provider,
    readMemory: quietMemory,
    ticket: {
      transport: createTicketTransportClient({baseUrl: server.baseUrl, enabled: true}),
      ticketId: TICKET_ID,
    },
    ...overrides,
  });
}

/**
 * chrome.runtime stand-in. Each connectNative starts makeHost() behind the real
 * stdio session and framing. makeHost returning null = host not installed.
 */
function nativeRuntime(makeHost) {
  const runtime = {calls: [], posted: [], ports: [], lastError: undefined};
  runtime.connectNative = (name) => {
    runtime.calls.push(name);
    const onMessage = [];
    const onDisconnect = [];
    let connected = true;
    const host = makeHost();
    const port = {
      onMessage: {addListener: fn => onMessage.push(fn)},
      onDisconnect: {addListener: fn => onDisconnect.push(fn)},
      disconnect() { connected = false; host?.close(); },
      /** Host process dies: Chrome fires onDisconnect on the extension side. */
      crash() {
        if (!connected) return;
        connected = false;
        host?.close();
        for (const fn of onDisconnect) fn();
      },
      postMessage: () => {},
    };
    runtime.ports.push(port);
    if (!host) {
      setTimeout(() => port.crash(), 0);
      return port;
    }
    let pending = Buffer.alloc(0);
    const session = createStdioSession({
      host,
      write(frame) {
        pending = Buffer.concat([pending, frame]);
        for (let next; (next = tryDecodeFrame(pending)); pending = next.rest) {
          const reply = JSON.parse(next.body);
          if (connected) for (const fn of onMessage) fn(reply);
        }
      },
    });
    port.postMessage = (message) => {
      if (!connected) throw new Error('port disconnected');
      runtime.posted.push(structuredClone(message));
      session.push(encodeFrame(message));
    };
    return port;
  };
  return runtime;
}

/** CB-01 dump fixture -> CB-02 store through persistWatchDump (the worker's own call). */
async function persisted(t) {
  const store = await openRecipeStore({initSqlJs, wasmBinary, persist: createMemoryPersist()});
  t.after(() => store.close());
  const dump = buildTypingSession();
  assert.ok(JSON.stringify(dump).includes(TYPED_SECRETS[0]), 'fixture must carry the typed canary');
  const result = await persistWatchDump(dump, {store, embedder: createStubEmbedder()});
  assert.equal(result.stored, true);
  const [row] = (await store.list()).filter(candidate => candidate.id === result.id);
  return {store, result, recipe: row.recipe, id: row.id};
}

function fillWorker(storage) {
  return createFillWorker({
    extensionOrigin: 'chrome-extension://invented', extensionId: 'invented',
    allowedPanel: sender => sender === PANEL, tabs: {}, storage, api: async () => null,
  });
}

function wiring({enabled = true, runtime, storage = memoryStorage(), fill = fillWorker(storage)}) {
  return {spine: createSpineWiring({enabled, runtime, fill, storage}), fill, storage};
}

test('flags off: no native-messaging call and no ticket, and the persist result is untouched', async t => {
  const server = await ticketServer(t);
  const runtime = nativeRuntime(() => pairedHost(server, modelProvider()));
  const {result, store, recipe, id} = await persisted(t);
  const before = structuredClone(result);
  const {spine} = wiring({enabled: false, runtime});
  assert.equal(spine.afterPersist(result, store), null);
  assert.deepEqual(result, before);
  assert.deepEqual(await spine.relay.sendRecipe(recipe, id), {state: 'disabled'});
  // Only the exact boolean true enables the relay.
  for (const enabled of ['1', 1, 'true', {}]) {
    const relay = createRuntimeHostRelay({runtime, enabled, isHalted: () => false});
    assert.deepEqual(await relay.sendRecipe(recipe, id), {state: 'disabled'});
  }
  await tick(20);
  assert.deepEqual(runtime.calls, []);
  assert.equal(server.source.requests.length, 0);
  assert.deepEqual(server.source.recorded_acks(), []);
  assert.deepEqual(spine.status(), {state: 'disabled'});
});

test('flags on: one stored recipe in, action kinds to the model, exactly one ticket out', async t => {
  const server = await ticketServer(t);
  const provider = modelProvider();
  const runtime = nativeRuntime(() => pairedHost(server, provider));
  const {result, store, recipe, id} = await persisted(t);
  const before = structuredClone(result);
  const {spine} = wiring({runtime});

  const outcome = await spine.afterPersist(result, store);
  assert.deepEqual(outcome, {state: 'ok', ticketId: TICKET_ID});
  assert.deepEqual(result, before, 'finishSession result is returned unchanged');
  assert.deepEqual(spine.status(), outcome);
  assert.deepEqual(runtime.calls, [RUNTIME_HOST_NAME]);
  assert.equal(runtime.ports.length, 1);
  assert.equal(spine.relay.openPorts, 0, 'the port is closed after the reply');

  // What crossed native messaging is the metadata projection, keyed by the stored id.
  assert.deepEqual(runtime.posted, [{
    version: PROTOCOL_VERSION, id, kind: 'model.infer',
    payload: {prompt: JSON.stringify(hostRecipeMetadata(recipe).metadata)},
  }]);
  assert.ok(recipe.actions.length > 0);
  assert.deepEqual(provider.prompts, [JSON.stringify({actions: recipe.actions.map(action => action.kind)})]);

  // The ticket messages carry ids only: no recipe, no model text.
  assert.deepEqual(server.source.requests, [{
    schema_version: 1, message_type: 'ticket.request', ticket_id: TICKET_ID,
    idempotency_key: `rt-req:${id}`, purpose: 'fill_eval',
  }]);
  assert.deepEqual(server.source.recorded_acks(), [{
    schema_version: 1, message_type: 'ticket.ack', ticket_id: TICKET_ID,
    idempotency_key: `rt-ack:${id}`, deliver_idempotency_key: `rt-req:${id}`,
  }]);
  assertNoCanary(runtime.posted, 'native messages');
  assertNoCanary(provider.prompts, 'provider prompts');
  assertNoCanary(server.source.requests, 'ticket requests');
  assertNoCanary(outcome, 'relay outcome');

  // The same stored recipe again replays the source's cached ack: still one recorded.
  assert.deepEqual(await spine.relay.sendRecipe(recipe, id), {state: 'ok', ticketId: TICKET_ID});
  assert.equal(server.source.recorded_acks().length, 1);
});

test('a recipe outside the allowed set is refused by the extension and by the host, nothing sent', async t => {
  const server = await ticketServer(t);
  const {recipe, id} = await persisted(t);
  const variants = {
    'extra key': r => { r.notes = 'INVENTED-NOTE'; },
    'kept title': r => { r.screens[0].title = 'Patient Summary'; },
    'kept target name': r => { r.actions[0].target.name = 'Save'; },
    'kept nearest name': r => { r.actions[0].target.nearest_interactive.name = 'Save'; },
    'kept landmark name': r => { r.screens[0].landmarks = [{role: 'main', name: 'Chart'}]; },
    'page-chosen role': r => { r.actions[0].target.role = 'doe'; },
    'page-chosen tag': r => { r.actions[0].target.locator.tag = 'smith'; },
    'css attribute value': r => { r.actions[0].target.locator.css = 'input[name="jane_doe"]'; },
    'css index': r => { r.actions[0].target.locator.css = 'div:nth-of-type(3)'; },
    'unscrubbed url': r => { r.screens[0].url_pattern = '/patient/Testpatient/summary'; },
  };
  const provider = modelProvider();
  const host = pairedHost(server, provider);
  const runtime = nativeRuntime(() => host);
  const relay = createRuntimeHostRelay({runtime, enabled: true, isHalted: () => false});

  assert.equal(hostRecipeMetadata(recipe).ok, true, 'the stored recipe itself passes');
  for (const [label, mutate] of Object.entries(variants)) {
    const variant = structuredClone(recipe);
    mutate(variant);
    if (label !== 'extra key') {
      assert.equal(validateRecipe(variant).ok, true, `${label} must pass the schema, so the fence is what refuses it`);
    }
    assert.equal(hostRecipeMetadata(variant).ok, false, label);
    assert.deepEqual(await relay.sendRecipe(variant, id), {state: 'refused'}, label);
    const reply = await host.handle({
      version: PROTOCOL_VERSION, id: 'parity-check-1', kind: 'model.infer',
      payload: {prompt: JSON.stringify(variant)},
    });
    assert.equal(reply.ok, false, label);
    assert.equal(reply.error.code, 'bad_request', label);
  }
  assert.deepEqual(runtime.calls, []);
  assert.deepEqual(provider.prompts, []);
  assert.equal(server.source.requests.length, 0);
});

test('the projection is rebuilt from allowed keys, and ids must fit both id patterns', async t => {
  const {recipe, id} = await persisted(t);
  const {metadata} = hostRecipeMetadata(recipe);
  assert.deepEqual(metadata, recipe);
  assert.notEqual(metadata, recipe);
  assert.notEqual(metadata.actions[0].target, recipe.actions[0].target);
  assert.equal(isHostRecipeId(id), true);
  for (const bad of ['short', 'has.dot-in-it', 'has space here', 'x'.repeat(121), 42, null]) {
    assert.equal(isHostRecipeId(bad), false, String(bad));
  }
  assert.equal(isHostRecipeId('x'.repeat(120)), true);

  const runtime = nativeRuntime(() => { throw new Error('must not connect'); });
  const relay = createRuntimeHostRelay({runtime, enabled: true, isHalted: () => false});
  assert.deepEqual(await relay.sendRecipe(recipe, 'has.dot-in-it'), {state: 'refused'});
  assert.deepEqual(runtime.calls, []);
});

test('the host refuses a request id that cannot key a ticket before the model runs', async t => {
  const server = await ticketServer(t);
  const provider = modelProvider();
  const host = pairedHost(server, provider);
  const {recipe} = await persisted(t);
  const reply = await host.handle({
    version: PROTOCOL_VERSION, id: 'dotted.request.id', kind: 'model.infer',
    payload: {prompt: JSON.stringify(recipe)},
  });
  assert.equal(reply.error.code, 'bad_request');
  assert.deepEqual(provider.prompts, []);
  assert.equal(server.source.requests.length, 0);
});

test('halted before send: kill, pause, take over, sign-out and a persisted kill send nothing', async t => {
  const server = await ticketServer(t);
  const {result, store} = await persisted(t);
  const cases = {
    kill: async ({spine, fill}) => spine.guardFill({action: 'kill'}, () => fill.request({action: 'kill'}, PANEL)),
    pause: async ({spine, fill}) => spine.guardFill({action: 'pause'}, () => fill.request({action: 'pause'}, PANEL)),
    takeover: async ({spine, fill}) =>
      spine.guardFill({action: 'takeover'}, () => fill.request({action: 'takeover'}, PANEL)),
    // worker.mjs sends sign-out to the fill worker as Pause.
    'sign-out': async ({spine, fill}) => spine.guardFill({action: 'pause'}, () => fill.request({action: 'pause'}, PANEL)),
  };
  for (const [label, halt] of Object.entries(cases)) {
    const runtime = nativeRuntime(() => pairedHost(server, modelProvider()));
    const wired = wiring({runtime});
    await halt(wired);
    assert.equal(wired.fill.halted(), true, label);
    assert.deepEqual(await wired.spine.afterPersist(result, store), {state: 'halted'}, label);
    assert.deepEqual(runtime.calls, [], label);
  }

  // A restarted service worker: fresh fill worker, the kill survives in session storage.
  const storage = memoryStorage();
  await fillWorker(storage).request({action: 'kill'}, PANEL);
  const runtime = nativeRuntime(() => pairedHost(server, modelProvider()));
  const restarted = wiring({runtime, storage});
  assert.equal(restarted.fill.halted(), false, 'the new fill worker itself has no kill');
  assert.deepEqual(await restarted.spine.afterPersist(result, store), {state: 'halted'});
  assert.deepEqual(runtime.calls, []);
  assert.equal(server.source.requests.length, 0);
});

test('a non-halting fill message does not stop the relay', async t => {
  const server = await ticketServer(t);
  const {result, store} = await persisted(t);
  const runtime = nativeRuntime(() => pairedHost(server, modelProvider()));
  const {spine, fill} = wiring({runtime});
  await spine.guardFill({action: 'probe'}, () => fill.request({action: 'probe'}, PANEL));
  assert.equal(fill.halted(), false);
  assert.deepEqual(await spine.afterPersist(result, store), {state: 'ok', ticketId: TICKET_ID});
  assert.equal(server.source.recorded_acks().length, 1);
});

test('race: a stop while the halt check is still pending wins, nothing is sent', async t => {
  const {recipe, id, result, store} = await persisted(t);
  const runtime = nativeRuntime(() => { throw new Error('must not connect'); });

  const gate = deferred();
  const relay = createRuntimeHostRelay({runtime, enabled: true, isHalted: () => gate.promise});
  const sending = relay.sendRecipe(recipe, id);
  relay.stop();
  gate.resolve(false);
  assert.deepEqual(await sending, {state: 'halted'});

  // Through the wiring: a kill arrives while the persisted-kill read is still open.
  const storage = memoryStorage();
  const {spine, fill} = wiring({runtime, storage});
  const held = deferred();
  storage.gate = held.promise;
  const send = spine.afterPersist(result, store);
  await tick(5);
  const killing = spine.guardFill({action: 'kill'}, () => fill.request({action: 'kill'}, PANEL));
  storage.gate = null;
  held.resolve();
  assert.deepEqual(await send, {state: 'halted'});
  await killing;

  // A pause still in the fill worker (before it records "paused") already halts a new send.
  const storage2 = memoryStorage();
  const paused = wiring({runtime, storage: storage2});
  const held2 = deferred();
  storage2.gate = held2.promise;
  const pausing = paused.spine.guardFill({action: 'pause'}, () => paused.fill.request({action: 'pause'}, PANEL));
  assert.equal(paused.fill.halted(), false, 'the fill worker has not recorded the pause yet');
  storage2.gate = null;
  assert.deepEqual(await paused.spine.afterPersist(result, store), {state: 'halted'});
  held2.resolve();
  await pausing;
  assert.deepEqual(runtime.calls, []);
});

test('kill, pause (also sign-out) or take over mid-flight: the port closes at once, the job aborts, no ticket', async t => {
  const server = await ticketServer(t);
  const {result, store} = await persisted(t);
  // worker.mjs sends sign-out to the fill worker as Pause.
  const cases = {kill: {action: 'kill'}, pause: {action: 'pause'}, takeover: {action: 'takeover'}};
  for (const [label, message] of Object.entries(cases)) {
    const provider = modelProvider({block: true});
    const runtime = nativeRuntime(() => pairedHost(server, provider));
    const {spine, fill} = wiring({runtime});
    let outcome = null;
    const send = spine.afterPersist(result, store).then(value => { outcome = value; return value; });
    await until(() => provider.prompts.length === 1, `${label}: the model call`);
    assert.equal(spine.relay.openPorts, 1, label);
    const halting = spine.guardFill(message, () => fill.request(message, PANEL));
    // Synchronous: the port is gone before the fill worker has even run.
    assert.equal(spine.relay.openPorts, 0, label);
    await halting;
    await tick(0);
    assert.deepEqual(outcome, {state: 'halted'}, label);
    assert.deepEqual(await send, {state: 'halted'}, label);
    await until(() => provider.aborted.length === 1, `${label}: the model abort`);
  }
  await tick(30);
  assert.equal(server.source.requests.length, 0);
  assert.deepEqual(server.source.recorded_acks(), []);
});

test('a non-halting fill message in flight leaves the send running to its ticket', async t => {
  const server = await ticketServer(t);
  const {result, store} = await persisted(t);
  const gate = deferred();
  const provider = {
    id: 'synthetic-local', prompts: [],
    async complete({prompt}) {
      this.prompts.push(prompt);
      await gate.promise;
      return {text: 'synthetic-mapping-ok', provider: 'synthetic-local'};
    },
  };
  const runtime = nativeRuntime(() => pairedHost(server, provider));
  const {spine, fill} = wiring({runtime});
  const send = spine.afterPersist(result, store);
  await until(() => provider.prompts.length === 1, 'the model call');
  await spine.guardFill({action: 'probe'}, () => fill.request({action: 'probe'}, PANEL));
  assert.equal(spine.relay.openPorts, 1);
  gate.resolve();
  assert.deepEqual(await send, {state: 'ok', ticketId: TICKET_ID});
  assert.equal(server.source.recorded_acks().length, 1);
});

test('host not installed, or crashing mid-request: host_unavailable and no ticket', async t => {
  const server = await ticketServer(t);
  const {recipe, id} = await persisted(t);

  const missing = nativeRuntime(() => null);
  const relay = createRuntimeHostRelay({runtime: missing, enabled: true, isHalted: () => false});
  assert.deepEqual(await relay.sendRecipe(recipe, id), {state: 'host_unavailable'});
  assert.deepEqual(missing.calls, [RUNTIME_HOST_NAME]);

  const throwing = {connectNative() { throw new Error('Specified native messaging host not found.'); }};
  const relay2 = createRuntimeHostRelay({runtime: throwing, enabled: true, isHalted: () => false});
  assert.deepEqual(await relay2.sendRecipe(recipe, id), {state: 'host_unavailable'});

  const provider = modelProvider({block: true});
  const crashing = nativeRuntime(() => pairedHost(server, provider));
  const relay3 = createRuntimeHostRelay({runtime: crashing, enabled: true, isHalted: () => false});
  const send = relay3.sendRecipe(recipe, id);
  await until(() => provider.prompts.length === 1, 'the model call');
  crashing.ports[0].crash();
  assert.deepEqual(await send, {state: 'host_unavailable'});
  await until(() => provider.aborted.length === 1, 'the model abort');
  assert.equal(server.source.requests.length, 0);
  assert.deepEqual(server.source.recorded_acks(), []);
});

test('a host reply outside the ticketed shape is a host_error', async t => {
  const {recipe, id} = await persisted(t);
  const good = {
    version: 1, id, ok: true, kind: 'model.infer',
    result: {text: 'x', provider: 'synthetic-local', ticket: {ticket_id: TICKET_ID, status: 'recorded'}},
  };
  assert.equal(isTicketedReply(good, id), true);
  assert.equal(isTicketedReply(good, id, TICKET_ID), true);
  const bad = {
    'no ticket': r => { delete r.result.ticket; },
    'wrong id': r => { r.id = 'another-recipe-id'; },
    'extra top field': r => { r.extra = true; },
    'extra result field': r => { r.result.raw = 'x'; },
    'extra ticket field': r => { r.result.ticket.fields = {}; },
    'not recorded': r => { r.result.ticket.status = 'pending'; },
    'ok false': r => { r.ok = false; },
    'wrong version': r => { r.version = 2; },
    'wrong kind': r => { r.kind = 'health'; },
    'text not string': r => { r.result.text = 1; },
  };
  for (const [label, mutate] of Object.entries(bad)) {
    const reply = structuredClone(good);
    mutate(reply);
    assert.equal(isTicketedReply(reply, id), false, label);
    const runtime = {connectNative() {
      const listeners = [];
      return {
        onMessage: {addListener: fn => listeners.push(fn)},
        onDisconnect: {addListener() {}},
        postMessage() { setTimeout(() => listeners.forEach(fn => fn(reply)), 0); },
        disconnect() {},
      };
    }};
    const relay = createRuntimeHostRelay({runtime, enabled: true, isHalted: () => false});
    assert.deepEqual(await relay.sendRecipe(recipe, id), {state: 'host_error'}, label);
  }
  assert.equal(isTicketedReply(good, id, 'synth-ticket-other-0001'), false);
});

test('no reply in time: the relay disconnects and reports host_error', async t => {
  const {recipe, id} = await persisted(t);
  let disconnected = false;
  const runtime = {connectNative: () => ({
    onMessage: {addListener() {}}, onDisconnect: {addListener() {}},
    postMessage() {}, disconnect() { disconnected = true; },
  })};
  const relay = createRuntimeHostRelay({runtime, enabled: true, isHalted: () => false, timeoutMs: 20});
  assert.deepEqual(await relay.sendRecipe(recipe, id), {state: 'host_error'});
  assert.equal(disconnected, true);
  assert.equal(relay.openPorts, 0);
});

test('mixed flags: extension on, host unpaired -> host_error and no ticket', async t => {
  const server = await ticketServer(t);
  const {recipe, id} = await persisted(t);
  const runtime = nativeRuntime(() => createRuntimeHost());
  const relay = createRuntimeHostRelay({runtime, enabled: true, isHalted: () => false});
  assert.deepEqual(await relay.sendRecipe(recipe, id), {state: 'host_error'});
  assert.equal(runtime.posted.length, 1);
  assert.equal(server.source.requests.length, 0);
});

test('a ticket reply that fails the ticket schema, or an unknown ticket, earns no ack', async t => {
  const {recipe, id} = await persisted(t);
  const prompt = JSON.stringify(recipe);

  // The source answers with a ticket.deliver missing its fill slots.
  const inner = createFakeTicketSource();
  const broken = recordingSource({
    ...inner,
    request_ticket(message) {
      const deliver = inner.request_ticket(message);
      return {...deliver, fields: {slot_lab_test: 'Invented CMP Panel'}};
    },
  });
  const brokenServer = await ticketServer(t, broken);
  const provider = modelProvider();
  const host = pairedHost(brokenServer, provider);
  const reply = await host.handle({version: 1, id, kind: 'model.infer', payload: {prompt}});
  assert.deepEqual(reply.error, {code: 'ticket_refused', message: 'ticket hand-off refused'});
  assert.equal(provider.prompts.length, 1);
  assert.deepEqual(brokenServer.source.recorded_acks(), []);
  const runtime = nativeRuntime(() => pairedHost(brokenServer, modelProvider()));
  const relay = createRuntimeHostRelay({runtime, enabled: true, isHalted: () => false});
  assert.deepEqual(await relay.sendRecipe(recipe, id), {state: 'host_error'});

  // Unknown synthetic ticket: the source answers ticket.error.
  const server = await ticketServer(t);
  const unknown = pairedHost(server, modelProvider(), {
    ticket: {
      transport: createTicketTransportClient({baseUrl: server.baseUrl, enabled: true}),
      ticketId: 'synth-ticket-unknown-0999',
    },
  });
  const missing = await unknown.handle({version: 1, id, kind: 'model.infer', payload: {prompt}});
  assert.equal(missing.error.code, 'ticket_refused');
  assert.deepEqual(server.source.recorded_acks(), []);
});

test('the host checks the deliver and the ack itself, whatever transport it is given', async t => {
  const {recipe, id} = await persisted(t);
  const deliver = {
    schema_version: 1, message_type: 'ticket.deliver', ticket_id: TICKET_ID, idempotency_key: `rt-req:${id}`,
    fixture_id: 'synth-fixture-openemr-lab-001', fields: {slot_lab_test: 'Invented CMP Panel', slot_dx_text: 'Invented'},
  };
  const recorded = {
    schema_version: 1, message_type: 'ticket.result', ticket_id: TICKET_ID,
    idempotency_key: `rt-ack:${id}`, status: 'recorded',
  };
  const cases = {
    'deliver for another ticket': [{...deliver, ticket_id: 'synth-ticket-openemr-lab-002'}, recorded, false],
    'deliver is an error': [{...deliver, message_type: 'ticket.error'}, recorded, false],
    'ack not recorded': [deliver, {...recorded, status: 'pending'}, true],
    'ack is an error': [deliver, {...recorded, message_type: 'ticket.error'}, true],
    'ack for another ticket': [deliver, {...recorded, ticket_id: 'synth-ticket-openemr-lab-002'}, true],
    'request throws': [new Error('INVENTED transport text'), recorded, false],
    'ack throws': [deliver, new Error('INVENTED transport text'), true],
  };
  for (const [label, [requestReply, ackReply, expectAck]] of Object.entries(cases)) {
    let acks = 0;
    const transport = {
      async requestTicket() { if (requestReply instanceof Error) throw requestReply; return requestReply; },
      async acknowledgeTicket() { acks++; if (ackReply instanceof Error) throw ackReply; return ackReply; },
    };
    const host = createRuntimeHost({
      pairingEnabled: true, provider: modelProvider(), readMemory: quietMemory,
      ticket: {transport, ticketId: TICKET_ID},
    });
    const reply = await host.handle({version: 1, id, kind: 'model.infer', payload: {prompt: JSON.stringify(recipe)}});
    assert.deepEqual(reply.error, {code: 'ticket_refused', message: 'ticket hand-off refused'}, label);
    assert.equal(acks, expectAck ? 1 : 0, label);
  }
  // Control: the same stand-in with good replies earns the ticket.
  const host = createRuntimeHost({
    pairingEnabled: true, provider: modelProvider(), readMemory: quietMemory,
    ticket: {transport: {requestTicket: async () => deliver, acknowledgeTicket: async () => recorded}, ticketId: TICKET_ID},
  });
  const ok = await host.handle({version: 1, id, kind: 'model.infer', payload: {prompt: JSON.stringify(recipe)}});
  assert.deepEqual(ok.result.ticket, {ticket_id: TICKET_ID, status: 'recorded'});
});

test('an unpair between ticket request and ack records nothing', async t => {
  const server = await ticketServer(t);
  const {recipe, id} = await persisted(t);
  const client = createTicketTransportClient({baseUrl: server.baseUrl, enabled: true});
  let host;
  let acks = 0;
  const transport = {
    async requestTicket(input) {
      const deliver = await client.requestTicket(input);
      host.pairing.setEnabled(false);
      return deliver;
    },
    async acknowledgeTicket(input) { acks++; return client.acknowledgeTicket(input); },
  };
  host = createRuntimeHost({
    pairingEnabled: true, provider: modelProvider(), readMemory: quietMemory,
    ticket: {transport, ticketId: TICKET_ID},
  });
  const reply = await host.handle({version: 1, id, kind: 'model.infer', payload: {prompt: JSON.stringify(recipe)}});
  assert.equal(reply.error.code, 'pairing_disabled');
  assert.equal(server.source.requests.length, 1);
  assert.equal(acks, 0);
  assert.deepEqual(server.source.recorded_acks(), []);
});

test('a recipe over the host prompt cap is refused before the model runs', async t => {
  const server = await ticketServer(t);
  const {recipe, id} = await persisted(t);
  const big = structuredClone(recipe);
  while (JSON.stringify(big).length <= 16_384) big.actions.push(structuredClone(recipe.actions[0]));
  assert.equal(hostRecipeMetadata(big).ok, true);
  const provider = modelProvider();
  const runtime = nativeRuntime(() => pairedHost(server, provider));
  const relay = createRuntimeHostRelay({runtime, enabled: true, isHalted: () => false});
  assert.deepEqual(await relay.sendRecipe(big, id), {state: 'host_error'});
  assert.deepEqual(provider.prompts, []);
  assert.equal(server.source.requests.length, 0);
});

test('a ticket hand-off is refused with the stub provider, which skips the recipe check', async t => {
  const server = await ticketServer(t);
  const transport = createTicketTransportClient({baseUrl: server.baseUrl, enabled: true});
  assert.throws(() => createRuntimeHost({pairingEnabled: true, ticket: {transport, ticketId: TICKET_ID}}),
    {code: 'bad_config'});
  assert.throws(() => createRuntimeHost({pairingEnabled: true, provider: modelProvider(),
    ticket: {transport, ticketId: 'bad id'}}), {code: 'bad_config'});
  assert.throws(() => createRuntimeHost({pairingEnabled: true, provider: modelProvider(),
    ticket: {transport: {}, ticketId: TICKET_ID}}), {code: 'bad_config'});
  // Without a ticket option the host is unchanged.
  assert.equal(createRuntimeHost().pairing.isEnabled(), false);
});

test('host name parity: the extension connects to the runtime host by its own name', () => {
  assert.equal(RUNTIME_HOST_NAME, HOST_NAME);
  assert.notEqual(RUNTIME_HOST_NAME, 'com.cosmasos.watch_raw');
});

test('build flag: only the exact string "1" turns the desktop pairing define on', () => {
  assert.equal(resolveDesktopPairing({COSMABOT_EXTENSION_DESKTOP_PAIRING_ENABLED: '1'}), true);
  for (const value of [undefined, '', '0', 'true', 'yes', ' 1', '1 ', 'TRUE', 1, true]) {
    assert.equal(resolveDesktopPairing({COSMABOT_EXTENSION_DESKTOP_PAIRING_ENABLED: value}), false, String(value));
  }
  assert.equal(resolveDesktopPairing({}), false);
  assert.equal(resolveDesktopPairing(undefined), false);
});

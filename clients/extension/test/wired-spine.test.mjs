/**
 * G1 Finding A, wired: recorder dump -> stored recipe -> native messaging to the
 * runtime host -> local model (non-stub provider fake) -> ticket over loopback.
 * The fake chrome port is backed by the real host, its real stdio session and
 * framing, and the real ticket client against the fake loopback ticket source.
 * Every fence is tested on both sides. Invented data only; no model weights.
 * Plan and mutation list: docs/cosmabot/g1-wired-spine.md.
 */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {build} from 'esbuild';
import {buildTypingSession, PAGE_PHI_SECRETS, TYPED_SECRETS} from './fixtures/openemr-watch-session.mjs';
import {initSqlJs, wasmBinary} from './sqljs.mjs';
import {createMemoryPersist, createStubEmbedder, openRecipeStore, persistWatchDump, validateRecipe} from '../src/recipes/index.mjs';
import {hostRecipeMetadata, isHostRecipeId} from '../src/recipes/host-metadata.mjs';
import {createRuntimeHostRelay, isTicketedReply, RUNTIME_HOST_NAME} from '../src/recipes/host-relay.mjs';
import {createSpineWiring, LaptopStageLog} from '../src/recipes/spine-wiring.mjs';
import {createFillWorker, FillRpcLog} from '../src/approval/worker.mjs';
import {resolveDesktopPairing} from '../build-config.mjs';
import {HOST_NAME, PROTOCOL_VERSION} from '../../desktop/runtime-host/constants.mjs';
import {createRuntimeHost} from '../../desktop/runtime-host/host.mjs';
import {isTicketableRequestId} from '../../desktop/runtime-host/ticket-handoff.mjs';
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

/** Wait on a deferred gate, or reject immediately when the abort signal fires. */
async function waitForGate(gate, signal) {
  if (!gate) return;
  if (signal?.aborted) throw signal.reason ?? new Error('aborted');
  await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => finish(reject, signal.reason ?? new Error('aborted'));
    signal?.addEventListener('abort', onAbort, {once: true});
    gate.promise.then(() => finish(resolve), (error) => finish(reject, error));
  });
}

/**
 * Shared ticket transport factory that can hold requestTicket until a gate opens.
 * Each connectNative host gets its own client; counters stay shared for the run.
 */
function createSharedGateTransport(baseUrl, gate) {
  const stats = {started: 0, aborted: 0};
  return {
    stats,
    make() {
      const inner = createTicketTransportClient({baseUrl, enabled: true});
      return {
        isEnabled: () => inner.isEnabled(),
        async requestTicket(input) {
          stats.started += 1;
          try {
            await waitForGate(gate, input?.signal);
          } catch (error) {
            stats.aborted += 1;
            throw error;
          }
          return inner.requestTicket(input);
        },
        async acknowledgeTicket(input) {
          return inner.acknowledgeTicket(input);
        },
      };
    },
  };
}

/** Proposal-only provider: ticketed model.infer no longer calls complete. */
function proposalProvider(text = '{"slot_subject":"Invented follow-up","slot_category":"review"}') {
  const prompts = [];
  const aborted = [];
  return {
    prompts,
    aborted,
    id: 'synthetic-local',
    async complete({prompt, signal}) {
      prompts.push(prompt);
      if (signal?.aborted) {
        aborted.push(true);
        throw signal.reason ?? new Error('aborted');
      }
      if (prompt.includes('slot_subject')) {
        return {text, provider: 'synthetic-local'};
      }
      // Ticket path must not reach here after CB-PROTO-4.
      assert.fail('ticketed model.infer must not call the provider');
    },
  };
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
  const ticket = overrides.ticket ?? {
    transport: createTicketTransportClient({baseUrl: server.baseUrl, enabled: true}),
    ticketId: TICKET_ID,
  };
  const {ticket: _ticketOverride, ...rest} = overrides;
  return createRuntimeHost({
    pairingEnabled: true,
    provider,
    readMemory: quietMemory,
    ticket,
    ...rest,
  });
}

/** Host factory whose ticket transport can be held open for mid-ticket abort tests. */
function gatedTicketHost(server, provider, gateTransport) {
  return createRuntimeHost({
    pairingEnabled: true,
    provider,
    readMemory: quietMemory,
    ticket: {transport: gateTransport.make(), ticketId: TICKET_ID},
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

function wiring({enabled = true, runtime, storage = memoryStorage(), fill = fillWorker(storage), timeoutMs, log = () => {}} = {}) {
  return {spine: createSpineWiring({enabled, runtime, fill, storage, timeoutMs, log}), fill, storage};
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
  await until(() => spine.proposalStatus().state !== 'idle', 'the proposal settles');
  // Ticket send and propose-fill each open one native port.
  assert.deepEqual(runtime.calls, [RUNTIME_HOST_NAME, RUNTIME_HOST_NAME]);
  assert.equal(runtime.ports.length, 2);
  assert.equal(spine.relay.openPorts, 0, 'the ticket port is closed after the reply');
  assert.equal(spine.proposeRelay.openPorts, 0, 'the propose port is closed after the reply');

  const inferPosted = runtime.posted.filter((message) => message.kind === 'model.infer');
  const proposePosted = runtime.posted.filter((message) => message.kind === 'model.propose_fill');
  assert.deepEqual(inferPosted, [{
    version: PROTOCOL_VERSION, id, kind: 'model.infer',
    payload: {prompt: JSON.stringify(hostRecipeMetadata(recipe).metadata)},
  }]);
  assert.equal(proposePosted.length, 1);
  assert.deepEqual(proposePosted[0].payload.fields, ['Subject', 'Category']);
  const proposeAt = runtime.posted.findIndex((message) => message.kind === 'model.propose_fill');
  const inferAt = runtime.posted.findIndex((message) => message.kind === 'model.infer');
  assert.ok(proposeAt >= 0 && inferAt > proposeAt, 'proposal is posted before the ticket');
  assert.ok(recipe.actions.length > 0);
  // Exactly one provider call: the proposal. Ticketed model.infer creates the ticket
  // without a free-form generation (CB-PROTO-4).
  assert.equal(provider.prompts.length, 1);
  assert.equal(provider.prompts[0].includes('slot_subject'), true);

  // The ticket messages carry ids only: no recipe, no model text. propose_fill adds none.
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

test('recipe id parity: every id the extension accepts, the host schema and the ticket keys accept too', async t => {
  const server = await ticketServer(t);
  const {recipe} = await persisted(t);
  const ids = [
    'a'.repeat(7), 'a'.repeat(8), 'a'.repeat(120), 'a'.repeat(121), 'a'.repeat(128),
    'Ab_-0123', 'has.dot-1', 'has:colon', 'has space1', 'ünïcode-id',
  ];
  // The extension accepts exactly these; each must also pass the host schema and both ticket keys.
  assert.deepEqual(ids.filter(isHostRecipeId), ['a'.repeat(8), 'a'.repeat(120), 'Ab_-0123']);
  for (const id of ids.filter(isHostRecipeId)) {
    assert.equal(isTicketableRequestId(id), true, id);
    const reply = await pairedHost(server, modelProvider())
      .handle({version: 1, id, kind: 'model.infer', payload: {prompt: JSON.stringify(recipe)}});
    assert.equal(reply.ok, true, id);
  }
  // The host's ticket-key limit sits just above the extension's 120.
  assert.equal(isTicketableRequestId('a'.repeat(121)), true);
  assert.equal(isTicketableRequestId('a'.repeat(122)), false);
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
  await until(() => spine.proposeRelay.openPorts === 0, 'the proposal port closes');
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

test('CB-PROTO-2: Pause or Take over during proposal never sends the ticket', async t => {
  const server = await ticketServer(t);
  for (const action of ['pause', 'takeover']) {
    const provider = modelProvider({block: true});
    const runtime = nativeRuntime(() => pairedHost(server, provider));
    const storage = memoryStorage();
    const fill = createFillWorker({
      extensionOrigin: 'chrome-extension://invented', extensionId: 'invented',
      allowedPanel: sender => sender === PANEL, tabs: {}, storage,
      laptopPath: true,
      api: async () => assert.fail('must not call the local-server fill path'),
    });
    const {spine} = wiring({runtime, storage, fill});
    const {result, store} = await persisted(t);
    const send = spine.afterPersist(result, store);
    await until(() => provider.prompts.length === 1, `${action}: proposal started`);
    assert.equal(runtime.posted.some((message) => message.kind === 'model.infer'), false, action);
    await spine.guardFill({action}, () => fill.request({action}, PANEL));
    assert.deepEqual(await send, {state: 'halted'}, action);
    assert.equal(runtime.posted.some((message) => message.kind === 'model.infer'), false, action);
    assert.equal(server.source.requests.length, 0, action);
    assert.equal(provider.prompts.length, 1, action);
    assert.equal(provider.prompts[0].includes('slot_subject'), true, action);
  }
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
    // Proposal reaches the model first; the ticket has not started yet.
    await until(() => provider.prompts.length === 1, `${label}: the proposal model call`);
    assert.equal(spine.relay.openPorts, 0, label);
    assert.equal(spine.proposeRelay.openPorts, 1, label);
    const halting = spine.guardFill(message, () => fill.request(message, PANEL));
    // Synchronous: the open proposal port is gone before the fill worker has even run.
    assert.equal(spine.relay.openPorts, 0, label);
    assert.equal(spine.proposeRelay.openPorts, 0, label);
    await halting;
    assert.deepEqual(await send, {state: 'halted'}, label);
    assert.deepEqual(outcome, {state: 'halted'}, label);
    await until(() => provider.aborted.length === 1, `${label}: the proposal aborts`);
    assert.equal(provider.prompts.length, 1, label);
  }
  await tick(30);
  assert.equal(server.source.requests.length, 0);
  assert.deepEqual(server.source.recorded_acks(), []);
});

test('CB-PROTO-2: Kill, Pause or Take over while the ticket is in flight closes the port, aborts, no ack', async t => {
  const server = await ticketServer(t);
  // One case each. Fails if spine-wiring guardFill drops relay.stop() while the ticket runs.
  // Ticket is held open on the transport (not provider.complete) after CB-PROTO-4.
  const cases = {kill: {action: 'kill'}, pause: {action: 'pause'}, takeover: {action: 'takeover'}};
  for (const [label, message] of Object.entries(cases)) {
    const gate = deferred();
    const tickets = createSharedGateTransport(server.baseUrl, gate);
    const provider = proposalProvider();
    const runtime = nativeRuntime(() => gatedTicketHost(server, provider, tickets));
    const storage = memoryStorage();
    const fill = createFillWorker({
      extensionOrigin: 'chrome-extension://invented', extensionId: 'invented',
      allowedPanel: sender => sender === PANEL, tabs: {}, storage,
      laptopPath: true,
      api: async () => assert.fail('must not call the local-server fill path'),
    });
    const {spine} = wiring({runtime, storage, fill});
    const {result, store} = await persisted(t);
    const acksBefore = server.source.recorded_acks().length;
    const send = spine.afterPersist(result, store);
    await until(() => spine.ticketInFlight() === true, `${label}: ticket in flight`);
    assert.equal(spine.relay.openPorts, 1, `${label}: ticket port open`);
    assert.equal(provider.prompts.length, 1, `${label}: proposal only`);
    assert.equal(tickets.stats.started, 1, `${label}: ticket transport started`);
    const halting = spine.guardFill(message, () => fill.request(message, PANEL));
    // relay.stop() must close the ticket port before the fill worker returns.
    assert.equal(spine.relay.openPorts, 0, `${label}: ticket port closed by stop`);
    await halting;
    assert.deepEqual(await send, {state: 'halted'}, label);
    await until(() => tickets.stats.aborted === 1, `${label}: ticket transport aborts`);
    assert.equal(server.source.recorded_acks().length, acksBefore, `${label}: no new ack`);
    gate.resolve();
  }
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
      assert.equal(prompt.includes('slot_subject'), true, 'only the proposal calls the provider');
      return {
        text: '{"slot_subject":"Invented follow-up","slot_category":"review"}',
        provider: 'synthetic-local',
      };
    },
  };
  const runtime = nativeRuntime(() => pairedHost(server, provider));
  const {spine, fill} = wiring({runtime});
  const send = spine.afterPersist(result, store);
  await until(() => provider.prompts.length === 1, 'the proposal model call');
  await spine.guardFill({action: 'probe'}, () => fill.request({action: 'probe'}, PANEL));
  assert.equal(spine.relay.openPorts, 0);
  assert.equal(spine.proposeRelay.openPorts, 1);
  gate.resolve();
  assert.deepEqual(await send, {state: 'ok', ticketId: TICKET_ID});
  assert.equal(server.source.recorded_acks().length, 1);
  assert.equal(provider.prompts.length, 1);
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

  // Ticket path no longer calls the provider; hold the ticket transport instead.
  const gate = deferred();
  const tickets = createSharedGateTransport(server.baseUrl, gate);
  const crashing = nativeRuntime(() => gatedTicketHost(server, proposalProvider(), tickets));
  const relay3 = createRuntimeHostRelay({runtime: crashing, enabled: true, isHalted: () => false});
  const send = relay3.sendRecipe(recipe, id);
  await until(() => tickets.stats.started === 1, 'the ticket transport call');
  crashing.ports[0].crash();
  assert.deepEqual(await send, {state: 'host_unavailable'});
  await until(() => tickets.stats.aborted === 1, 'the ticket transport abort');
  assert.equal(server.source.requests.length, 0);
  assert.deepEqual(server.source.recorded_acks(), []);
  gate.resolve();
});

test('a host reply outside the ticketed shape is a host_error', async t => {
  const {recipe, id} = await persisted(t);
  const good = {
    version: 1, id, ok: true, kind: 'model.infer',
    result: {text: 'x', provider: 'synthetic-local', ticket: {ticket_id: TICKET_ID, status: 'recorded'}},
  };
  assert.equal(isTicketedReply(good, id), true);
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
    'ticket id not string': r => { r.result.ticket.ticket_id = 7; },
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
  // Ticketed model.infer does not call the provider (CB-PROTO-4).
  assert.equal(provider.prompts.length, 0);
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

// ---- The shipped service worker (src/worker.mjs) wired end to end ----------------

const profile = JSON.parse(readFileSync(new URL('../local-profile.json', import.meta.url)));
const WATCH_ORIGIN = 'http://127.0.0.1:8765';
const PANEL_SENDER = Object.freeze({id: profile.extensionId, url: `${profile.extensionOrigin}/panel.html`});
const tabSender = tabId => ({
  id: profile.extensionId, url: `${WATCH_ORIGIN}/openemr-watch.html`,
  tab: {id: tabId, url: `${WATCH_ORIGIN}/openemr-watch.html`}, frameId: 0,
});

/**
 * Bundle and start src/worker.mjs with a stub chrome whose connectNative is
 * `runtime` (real host behind real framing). The stub stays installed until the
 * test ends, because the worker reads chrome.storage.local and fetch lazily.
 */
async function loadServiceWorker(t, {pairing, runtime}) {
  const bundle = await build({
    absWorkingDir: new URL('..', import.meta.url).pathname,
    entryPoints: ['src/worker.mjs'], bundle: true, format: 'esm', write: false, platform: 'node',
    // As build.mjs does: sql.js's Node-only branches get the stub, so it loads the packaged wasm.
    alias: {fs: './sqljs-node-stub.mjs', path: './sqljs-node-stub.mjs', crypto: './sqljs-node-stub.mjs'},
    // sql.js reads __dirname only to locate a wasm file; the packaged bytes are passed in instead.
    define: {__CLERK_CONFIG__: '{"publishableKey":"","organization":""}', __DESKTOP_PAIRING__: JSON.stringify(pairing),
      __dirname: '"/"'},
    plugins: [{name: 'stub-clerk', setup(b) {
      b.onResolve({filter: /^@clerk\//}, args => ({path: args.path, namespace: 'stub-clerk'}));
      b.onLoad({filter: /.*/, namespace: 'stub-clerk'}, () => ({contents: 'export const createClerkClient = async () => null;'}));
    }}],
  });
  const listeners = {};
  const event = name => ({addListener(listener) { listeners[name] = listener; }, removeListener() {}});
  const session = {};
  const local = {};
  const previous = {chrome: globalThis.chrome, fetch: globalThis.fetch};
  globalThis.chrome = {
    runtime: {
      id: profile.extensionId, getPlatformInfo: async () => ({os: 'linux'}),
      onConnect: event('connect'), onMessage: event('message'),
      getURL: path => `chrome-extension://${profile.extensionId}/${path}`,
      connectNative: name => runtime.connectNative(name),
      get lastError() { return undefined; },
    },
    tabs: {onRemoved: event('removed'), onReplaced: event('replaced'), onUpdated: event('updated'),
      sendMessage: async () => {}},
    storage: {
      session: {get: async () => session, set: async v => Object.assign(session, v), remove: async k => { delete session[k]; }},
      local: {get: async key => ({[key]: local[key]}), set: async v => Object.assign(local, v), remove: async k => { delete local[k]; }},
    },
    sidePanel: {setPanelBehavior: async () => {}},
  };
  // The packaged sql.js wasm, as chrome.runtime.getURL + fetch would serve it.
  globalThis.fetch = async url => {
    assert.equal(url, `chrome-extension://${profile.extensionId}/sql-wasm.wasm`);
    return {ok: true, arrayBuffer: async () => wasmBinary.buffer.slice(
      wasmBinary.byteOffset, wasmBinary.byteOffset + wasmBinary.byteLength)};
  };
  t.after(() => {
    globalThis.chrome = previous.chrome;
    globalThis.fetch = previous.fetch;
  });
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}#${Math.random()}`);
  const status = globalThis.__cosmabotSpineStatus;
  const message = (body, from) => new Promise(resolve => listeners.message(body, from, resolve));
  return {message, status, session};
}

/** Record the invented typing session in tab 1 and press Stop; returns the stop reply. */
async function recordAndStop(sw) {
  const accepted = await sw.message({watch: true, t: 'watch-control', action: 'accept'}, tabSender(1));
  assert.equal(accepted.capturing, true);
  for (const act of buildTypingSession().acts) {
    assert.equal((await sw.message({watch: true, t: 'act', a: act}, tabSender(1))).ok, true);
  }
  return sw.message({watch: true, t: 'watch-control', action: 'stop'}, tabSender(1));
}

test('service worker, flag off: Stop stores the recipe and never calls connectNative', async t => {
  const server = await ticketServer(t);
  const runtime = nativeRuntime(() => pairedHost(server, modelProvider()));
  const sw = await loadServiceWorker(t, {pairing: false, runtime});
  const stopped = await recordAndStop(sw);
  assert.equal(stopped.recipe.stored, true);
  assert.deepEqual(Object.keys(stopped.recipe).sort(), ['id', 'reason', 'recipeCount', 'recipes', 'stored']);
  await tick(50);
  assert.deepEqual(runtime.calls, []);
  assert.deepEqual(sw.status(), {state: 'disabled'});
  assert.equal(server.source.requests.length, 0);
});

test('service worker, flag on: Stop sends the stored recipe and one ticket is recorded', async t => {
  const server = await ticketServer(t);
  const provider = modelProvider();
  const runtime = nativeRuntime(() => pairedHost(server, provider));
  const sw = await loadServiceWorker(t, {pairing: true, runtime});
  const stopped = await recordAndStop(sw);
  assert.equal(stopped.recipe.stored, true);
  await until(() => sw.status().state !== 'idle', 'the spine send');
  assert.deepEqual(sw.status(), {state: 'ok', ticketId: TICKET_ID});
  await until(() => provider.prompts.length === 1, 'propose-fill prompt only');
  assert.deepEqual(runtime.calls, [RUNTIME_HOST_NAME, RUNTIME_HOST_NAME]);
  assert.equal(runtime.posted.some((message) => message.kind === 'model.infer' && message.id === stopped.recipe.id), true);
  assert.equal(runtime.posted.some((message) => message.kind === 'model.propose_fill'), true);
  assert.equal(provider.prompts.length, 1);
  assert.equal(provider.prompts[0].includes('slot_subject'), true);
  assertNoCanary(runtime.posted, 'native messages from the service worker');
  assert.equal(server.source.recorded_acks().length, 1);
});

test('service worker: panel Kill, Pause, Take over and sign-out end an in-flight send, no ticket', async t => {
  const server = await ticketServer(t);
  const cases = {
    kill: {type: 'synthetic-fill', action: 'kill'},
    pause: {type: 'synthetic-fill', action: 'pause'},
    takeover: {type: 'synthetic-fill', action: 'takeover'},
    'sign-out': {type: 'sign-out'},
  };
  for (const [label, halt] of Object.entries(cases)) {
    const provider = modelProvider({block: true});
    const runtime = nativeRuntime(() => pairedHost(server, provider));
    const sw = await loadServiceWorker(t, {pairing: true, runtime});
    await recordAndStop(sw);
    // Proposal runs first; the ticket has not started while it is blocked.
    await until(() => provider.prompts.length === 1, `${label}: the proposal model call`);
    assert.equal(provider.prompts.length, 1, label);
    const reply = sw.message(halt, PANEL_SENDER);
    await reply;
    await until(() => sw.status().state === 'halted', `${label}: spine halted`);
    await until(() => provider.aborted.length === 1, `${label}: the proposal aborts`);
    // Ticket may follow after the halted proposal, then refuse without a model call.
    await tick(20);
    assert.equal(provider.prompts.length, 1, label);
  }
  await tick(30);
  assert.equal(server.source.requests.length, 0);
  assert.deepEqual(server.source.recorded_acks(), []);
});

test('service worker: panel Kill, Pause or Take over while the ticket is in flight aborts, no ack', async t => {
  const server = await ticketServer(t);
  const cases = {
    kill: {type: 'synthetic-fill', action: 'kill'},
    pause: {type: 'synthetic-fill', action: 'pause'},
    takeover: {type: 'synthetic-fill', action: 'takeover'},
  };
  for (const [label, halt] of Object.entries(cases)) {
    const gate = deferred();
    const tickets = createSharedGateTransport(server.baseUrl, gate);
    const provider = proposalProvider();
    const runtime = nativeRuntime(() => gatedTicketHost(server, provider, tickets));
    const sw = await loadServiceWorker(t, {pairing: true, runtime});
    const acksBefore = server.source.recorded_acks().length;
    await recordAndStop(sw);
    // Wait until the ticket transport is in flight (proposal already settled).
    await until(() => tickets.stats.started === 1, `${label}: ticket transport call`);
    assert.equal(provider.prompts.length, 1, label);
    assert.equal(provider.prompts[0].includes('slot_subject'), true, label);
    await sw.message(halt, PANEL_SENDER);
    await until(() => sw.status().state === 'halted', `${label}: spine halted`);
    await until(() => tickets.stats.aborted === 1, `${label}: ticket transport aborts`);
    assert.equal(server.source.recorded_acks().length, acksBefore, `${label}: no new ack`);
    gate.resolve();
  }
});

test('CB-PROTO-1: propose_fill does not record a ticket; pairing off refuses the proposal', async t => {
  const server = await ticketServer(t);
  const goodText = '{"slot_subject":"Invented follow-up","slot_category":"review"}';
  const provider = {
    prompts: [],
    aborted: [],
    id: 'synthetic-local',
    async complete({prompt}) {
      this.prompts.push(prompt);
      if (prompt.includes('slot_subject')) return {text: goodText, provider: 'synthetic-local'};
      return {text: 'synthetic-mapping-ok', provider: 'synthetic-local'};
    },
  };
  const runtime = nativeRuntime(() => pairedHost(server, provider));
  const storage = memoryStorage();
  const fill = createFillWorker({
    extensionOrigin: 'chrome-extension://invented', extensionId: 'invented',
    allowedPanel: sender => sender === PANEL, tabs: {}, storage,
    laptopPath: true,
    api: async () => assert.fail('must not call the local-server fill path'),
  });
  const {spine} = wiring({runtime, storage, fill});
  const {result, store} = await persisted(t);
  const outcome = await spine.afterPersist(result, store);
  assert.deepEqual(outcome, {state: 'ok', ticketId: TICKET_ID});
  assert.equal(server.source.requests.length, 1);
  await until(() => spine.proposalStatus().state === 'ok', 'the proposal');
  assert.deepEqual(spine.proposalStatus().values, {
    slot_subject: 'Invented follow-up',
    slot_category: 'review',
  });
  assert.equal(typeof spine.proposalStatus().runId, 'number');
  const probed = await fill.request({action: 'probe'}, PANEL);
  assert.equal(probed.state, 'ready');
  assert.equal(probed.path, 'laptop');

  // Pairing off: propose-fill is disabled and never opens a port.
  const offRuntime = nativeRuntime(() => pairedHost(server, modelProvider()));
  const off = wiring({enabled: false, runtime: offRuntime});
  assert.equal(off.spine.afterPersist(result, store), null);
  assert.deepEqual(await off.spine.proposeRelay.sendProposal({}, result.id), {state: 'disabled'});
  await tick(20);
  assert.deepEqual(offRuntime.calls, []);
});

test('CB-PROTO-1 M1: pause holds late proposals; next Stop sends nothing', async t => {
  const server = await ticketServer(t);
  const storage = memoryStorage();
  const fill = createFillWorker({
    extensionOrigin: 'chrome-extension://invented', extensionId: 'invented',
    allowedPanel: sender => sender === PANEL, tabs: {}, storage,
    laptopPath: true,
    api: async () => assert.fail('must not call the local-server fill path'),
  });
  const runtime = nativeRuntime(() => pairedHost(server, modelProvider()));
  const {spine} = wiring({runtime, storage, fill});
  const {result, store} = await persisted(t);
  await spine.guardFill({action: 'pause'}, () => fill.request({action: 'pause'}, PANEL));
  assert.equal(fill.halted(), true);
  await fill.acceptLaptopProposal({state: 'halted'});
  await fill.acceptLaptopProposal({
    state: 'ok',
    values: {slot_subject: 'Invented follow-up', slot_category: 'review'},
  });
  assert.equal((await fill.request({action: 'probe'}, PANEL)).state, 'paused');
  assert.equal(fill.halted(), true);
  assert.deepEqual(await spine.afterPersist(result, store), {state: 'halted'});
  assert.deepEqual(runtime.calls, []);
  assert.equal(server.source.requests.length, 0);
});

test('CB-PROTO-2: proposal settles before ticket; ticket still runs when proposal fails or times out', async t => {
  const server = await ticketServer(t);
  const goodText = '{"slot_subject":"Invented follow-up","slot_category":"review"}';
  const order = [];

  // Happy path: ticket must not start until the proposal has settled.
  {
    const proposalGate = deferred();
    const ticketGate = deferred();
    const tickets = createSharedGateTransport(server.baseUrl, ticketGate);
    const provider = {
      prompts: [],
      id: 'synthetic-local',
      async complete({prompt}) {
        this.prompts.push(prompt);
        assert.equal(prompt.includes('slot_subject'), true, 'only the proposal calls the provider');
        order.push('proposal_started');
        await proposalGate.promise;
        order.push('proposal_settled');
        return {text: goodText, provider: 'synthetic-local'};
      },
    };
    const originalMake = tickets.make.bind(tickets);
    tickets.make = () => {
      const transport = originalMake();
      const requestTicket = transport.requestTicket.bind(transport);
      transport.requestTicket = async (input) => {
        order.push('ticket_started');
        return requestTicket(input);
      };
      return transport;
    };
    // Release the ticket gate immediately so hand-off can finish after it starts.
    ticketGate.resolve();
    const runtime = nativeRuntime(() => gatedTicketHost(server, provider, tickets));
    const storage = memoryStorage();
    let sets = 0;
    const failingStorage = {
      ...storage,
      async set(values) {
        sets += 1;
        if ('syntheticFillLaptopProposal' in values) throw new Error('session write failed');
        return storage.set(values);
      },
    };
    const fill = createFillWorker({
      extensionOrigin: 'chrome-extension://invented', extensionId: 'invented',
      allowedPanel: sender => sender === PANEL, tabs: {}, storage: failingStorage,
      laptopPath: true,
      api: async () => assert.fail('must not call the local-server fill path'),
    });
    const {spine} = wiring({runtime, storage: failingStorage, fill});
    const {result, store} = await persisted(t);
    const send = spine.afterPersist(result, store);
    await until(() => provider.prompts.length === 1, 'proposal started');
    assert.equal(provider.prompts.length, 1);
    assert.equal(order.includes('ticket_started'), false);
    // Ticket must not settle while the proposal is still blocked.
    let ticketDone = false;
    void send.then(() => { ticketDone = true; });
    await tick(30);
    assert.equal(ticketDone, false);
    proposalGate.resolve();
    const outcome = await send;
    assert.deepEqual(outcome, {state: 'ok', ticketId: TICKET_ID});
    assert.deepEqual(order, ['proposal_started', 'proposal_settled', 'ticket_started']);
    assert.deepEqual(spine.status(), {state: 'ok', ticketId: TICKET_ID});
    assert.equal(server.source.recorded_acks().length, 1);
    assert.equal(provider.prompts.length, 1);
    await until(() => sets >= 1, 'proposal publish attempted');
    // A failed proposal publish must not rewrite the recorded ticket outcome.
    assert.deepEqual(spine.status(), {state: 'ok', ticketId: TICKET_ID});
  }

  // Proposal fails (bad model text): ticket still runs with the same outcome.
  {
    const provider = {
      prompts: [],
      id: 'synthetic-local',
      async complete({prompt}) {
        this.prompts.push(prompt);
        assert.equal(prompt.includes('slot_subject'), true, 'only the proposal calls the provider');
        return {text: '{"slot_subject":"Inventory tracking","slot_category":"sales"}', provider: 'synthetic-local'};
      },
    };
    const runtime = nativeRuntime(() => pairedHost(server, provider));
    const storage = memoryStorage();
    const fill = createFillWorker({
      extensionOrigin: 'chrome-extension://invented', extensionId: 'invented',
      allowedPanel: sender => sender === PANEL, tabs: {}, storage,
      laptopPath: true,
      api: async () => assert.fail('must not call the local-server fill path'),
    });
    const {spine} = wiring({runtime, storage, fill});
    const {result, store} = await persisted(t);
    const outcome = await spine.afterPersist(result, store);
    assert.deepEqual(outcome, {state: 'ok', ticketId: TICKET_ID});
    assert.equal(spine.proposalStatus().state, 'no_proposal');
    assert.equal(provider.prompts.length, 1);
    assert.equal(provider.prompts[0].includes('slot_subject'), true);
  }

  // Proposal times out: ticket still runs with the same outcome.
  {
    const provider = {
      prompts: [],
      aborted: [],
      id: 'synthetic-local',
      async complete({prompt, signal}) {
        this.prompts.push(prompt);
        assert.equal(prompt.includes('slot_subject'), true, 'only the proposal calls the provider');
        await new Promise((_, reject) => {
          const fail = () => {
            this.aborted.push(true);
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          };
          if (signal?.aborted) fail();
          else signal?.addEventListener('abort', fail, {once: true});
        });
      },
    };
    const runtime = nativeRuntime(() => pairedHost(server, provider));
    const storage = memoryStorage();
    const fill = createFillWorker({
      extensionOrigin: 'chrome-extension://invented', extensionId: 'invented',
      allowedPanel: sender => sender === PANEL, tabs: {}, storage,
      laptopPath: true,
      api: async () => assert.fail('must not call the local-server fill path'),
    });
    const {spine} = wiring({runtime, storage, fill, timeoutMs: 40});
    const {result, store} = await persisted(t);
    const outcome = await spine.afterPersist(result, store);
    assert.deepEqual(outcome, {state: 'ok', ticketId: TICKET_ID});
    assert.equal(spine.proposalStatus().state, 'host_error');
    assert.equal(provider.prompts.length, 1);
    assert.equal(provider.prompts[0].includes('slot_subject'), true);
    const proposeIndex = runtime.posted.findIndex((message) => message.kind === 'model.propose_fill');
    const inferIndex = runtime.posted.findIndex((message) => message.kind === 'model.infer');
    assert.ok(proposeIndex >= 0 && inferIndex > proposeIndex);
  }
});

test('CB-PROTO-1 M4: identical proposals carry distinct run ids', async t => {
  const server = await ticketServer(t);
  const goodText = '{"slot_subject":"Invented follow-up","slot_category":"review"}';
  const provider = {
    prompts: [],
    aborted: [],
    id: 'synthetic-local',
    async complete({prompt}) {
      this.prompts.push(prompt);
      if (prompt.includes('slot_subject')) return {text: goodText, provider: 'synthetic-local'};
      return {text: 'synthetic-mapping-ok', provider: 'synthetic-local'};
    },
  };
  const runtime = nativeRuntime(() => pairedHost(server, provider));
  const storage = memoryStorage();
  const published = [];
  const trackingStorage = {
    ...storage,
    async set(values) {
      if (values.syntheticFillLaptopProposal) published.push(values.syntheticFillLaptopProposal);
      return storage.set(values);
    },
  };
  const fill = createFillWorker({
    extensionOrigin: 'chrome-extension://invented', extensionId: 'invented',
    allowedPanel: sender => sender === PANEL, tabs: {}, storage: trackingStorage,
    laptopPath: true,
    api: async () => assert.fail('must not call the local-server fill path'),
  });
  const {spine} = wiring({runtime, storage: trackingStorage, fill});
  const first = await persisted(t);
  const second = await persisted(t);
  assert.deepEqual(await spine.afterPersist(first.result, first.store), {state: 'ok', ticketId: TICKET_ID});
  await until(() => published.length === 1, 'first proposal');
  assert.deepEqual(await spine.afterPersist(second.result, second.store), {state: 'ok', ticketId: TICKET_ID});
  await until(() => published.length === 2, 'second proposal');
  assert.deepEqual(published[0].values, published[1].values);
  assert.equal(published[0].state, 'ok');
  assert.equal(published[1].state, 'ok');
  assert.notEqual(published[0].runId, published[1].runId);
});

test('CB-PROTO-2: Stop while previous ticket is running logs once and does not wait', async t => {
  const server = await ticketServer(t);
  const ticketGate = deferred();
  const tickets = createSharedGateTransport(server.baseUrl, ticketGate);
  const provider = proposalProvider();
  const lines = [];
  const runtime = nativeRuntime(() => gatedTicketHost(server, provider, tickets));
  const storage = memoryStorage();
  const fill = createFillWorker({
    extensionOrigin: 'chrome-extension://invented', extensionId: 'invented',
    allowedPanel: sender => sender === PANEL, tabs: {}, storage,
    laptopPath: true,
    api: async () => assert.fail('must not call the local-server fill path'),
  });
  const {spine} = wiring({runtime, storage, fill, log: (line) => lines.push(line)});
  const first = await persisted(t);
  const second = await persisted(t);
  const firstSend = spine.afterPersist(first.result, first.store);
  await until(() => spine.ticketInFlight() === true, 'first ticket running');
  assert.equal(tickets.stats.started, 1);
  assert.equal(provider.prompts.length, 1);
  const beforeSecond = Date.now();
  const secondSend = spine.afterPersist(second.result, second.store);
  // No wait/queue: afterPersist returns immediately even while the first ticket runs.
  assert.ok(Date.now() - beforeSecond < 50);
  assert.equal(
    lines.some((line) => line.event === 'stop_while_ticket_inflight' && line.recipeId === second.result.id),
    true,
  );
  ticketGate.resolve();
  assert.deepEqual(await firstSend, {state: 'ok', ticketId: TICKET_ID});
  assert.deepEqual(await secondSend, {state: 'ok', ticketId: TICKET_ID});
});

test('CB-PROTO-2: unscored practice run logs the same per-stage events as a measured run', async t => {
  const server = await ticketServer(t);
  const goodText = '{"slot_subject":"Invented follow-up","slot_category":"review"}';
  const provider = {
    prompts: [],
    id: 'synthetic-local',
    async complete({prompt}) {
      this.prompts.push(prompt);
      if (prompt.includes('slot_subject')) return {text: goodText, provider: 'synthetic-local'};
      return {text: 'synthetic-mapping-ok', provider: 'synthetic-local'};
    },
  };
  const lines = [];
  const runtime = nativeRuntime(() => pairedHost(server, provider));
  const storage = memoryStorage();
  const fill = createFillWorker({
    extensionOrigin: 'chrome-extension://invented', extensionId: 'invented',
    allowedPanel: sender => sender === PANEL, tabs: {}, storage,
    laptopPath: true,
    api: async () => assert.fail('must not call the local-server fill path'),
  });
  const {spine} = wiring({runtime, storage, fill, log: (line) => lines.push(line)});
  const {result, store} = await persisted(t);
  // Default / practice: scored is not true. Warm-up uses the same stage stream.
  assert.deepEqual(await spine.afterPersist(result, store, {scored: false}), {state: 'ok', ticketId: TICKET_ID});
  const events = lines.map((line) => line.event);
  for (const needed of [
    'run_start', 'proposal_start', 'proposal_settle',
    'ticket_start', 'ticket_settle', 'run_complete',
  ]) {
    assert.equal(events.includes(needed), true, needed);
  }
  const start = lines.find((line) => line.event === 'run_start');
  const done = lines.find((line) => line.event === 'run_complete');
  assert.equal(start.scored, false);
  assert.equal(start.practice, true);
  assert.equal(done.practice, true);
  assert.equal(done.proposalState, 'ok');
  assert.equal(done.ticketState, 'ok');
  assert.equal(typeof done.elapsedMs, 'number');
  assert.equal(LaptopStageLog.write('probe', {}, () => {}).event, 'probe');
  assert.equal(FillRpcLog.write('probe', {}, () => {}).event, 'probe');
});

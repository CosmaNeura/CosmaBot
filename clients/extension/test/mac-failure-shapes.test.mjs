/**
 * CB-PROTO-3 MAC-HARNESS: CI reproductions of the two Mac failure shapes.
 * Synthetic fixtures and fake chrome only — no real model, no network.
 *
 * 1) Proposal queued behind a slow ticket (regression for #484 proposal-first).
 * 2) Background-tab fill whose reply arrives after fillRpcTimeout (12s), then
 *    the next Approve must fill (reset + busy clear + tab focus).
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {buildTypingSession, PAGE_PHI_SECRETS, TYPED_SECRETS} from './fixtures/openemr-watch-session.mjs';
import {initSqlJs, wasmBinary} from './sqljs.mjs';
import {createMemoryPersist, createStubEmbedder, openRecipeStore, persistWatchDump} from '../src/recipes/index.mjs';
import {createSpineWiring} from '../src/recipes/spine-wiring.mjs';
import {createFillWorker, LAPTOP_FILL_RPC_TIMEOUT_MS} from '../src/approval/worker.mjs';
import {HOST_NAME, PROTOCOL_VERSION} from '../../desktop/runtime-host/constants.mjs';
import {createRuntimeHost} from '../../desktop/runtime-host/host.mjs';
import {encodeFrame, tryDecodeFrame} from '../../desktop/runtime-host/native-messaging/framing.mjs';
import {createStdioSession} from '../../desktop/runtime-host/native-messaging/session.mjs';
import {createFakeTicketSource, startFakeTicketLoopbackServer} from '../../desktop/ticket-transport/fake-loopback.mjs';
import {createTicketTransportClient} from '../../desktop/ticket-transport/transport.mjs';

// Must match a fixture id known to the fake ticket source.
const TICKET_ID = 'synth-ticket-openemr-lab-001';
const PANEL = Object.freeze({id: 'invented-panel'});
const GOOD_PROPOSAL = '{"slot_subject":"Invented follow-up","slot_category":"review"}';
const CANARIES = [...TYPED_SECRETS, ...PAGE_PHI_SECRETS];
const quietMemory = () => ({rssBytes: 1, swapUsedBytes: 0});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return {promise, resolve};
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, label) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await tick(5);
  }
  assert.fail(`timed out waiting for ${label}`);
}

/** Wait on a deferred gate, or reject when the abort signal fires. */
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
 * Shared ticket transport that can hold requestTicket open. Ticketed model.infer
 * no longer calls the provider (CB-PROTO-4), so mid-ticket lag lives here.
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

async function flushMicrotasks(times = 40) {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function memoryStorage() {
  const data = {};
  return {
    async get(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((key) => key in data).map((key) => [key, data[key]]));
    },
    async set(values) { Object.assign(data, values); },
    async remove(key) { delete data[key]; },
  };
}

function recordingSource(inner = createFakeTicketSource()) {
  const requests = [];
  return {
    requests,
    request_ticket(message) {
      requests.push(structuredClone(message));
      return inner.request_ticket(message);
    },
    acknowledge_ticket: (message) => inner.acknowledge_ticket(message),
    recorded_acks: () => inner.recorded_acks(),
  };
}

async function ticketServer(t, source = recordingSource()) {
  const server = await startFakeTicketLoopbackServer(source);
  t.after(() => server.close());
  return server;
}

function pairedHost(server, provider, ticketTransport) {
  return createRuntimeHost({
    pairingEnabled: true,
    provider,
    readMemory: quietMemory,
    ticket: {
      transport: ticketTransport ?? createTicketTransportClient({baseUrl: server.baseUrl, enabled: true}),
      ticketId: TICKET_ID,
    },
  });
}

function nativeRuntime(makeHost) {
  const runtime = {calls: [], posted: [], ports: [], lastError: undefined};
  runtime.connectNative = () => {
    runtime.calls.push(HOST_NAME);
    const onMessage = [];
    const onDisconnect = [];
    let connected = true;
    const host = makeHost();
    const port = {
      onMessage: {addListener: (fn) => onMessage.push(fn)},
      onDisconnect: {addListener: (fn) => onDisconnect.push(fn)},
      disconnect() { connected = false; host?.close(); },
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

async function persisted(t) {
  const store = await openRecipeStore({initSqlJs, wasmBinary, persist: createMemoryPersist()});
  t.after(() => store.close());
  const dump = buildTypingSession();
  assert.ok(JSON.stringify(dump).includes(TYPED_SECRETS[0]), 'fixture must carry the typed canary');
  const result = await persistWatchDump(dump, {store, embedder: createStubEmbedder()});
  assert.equal(result.stored, true);
  return {store, result};
}

/**
 * Invented-form fill harness that can hold the fill_run reply past fillRpcTimeout
 * while still writing the fields (background-tab Mac shape).
 */
function backgroundTabFillHarness({
  fillRpcTimeout = LAPTOP_FILL_RPC_TIMEOUT_MS,
  lateReplyMs = fillRpcTimeout + 7,
  logLines = [],
} = {}) {
  const sender = {panel: true};
  const values = {};
  const commands = [];
  const tabUpdates = [];
  const windowUpdates = [];
  const consumed = new Set();
  let formBusy = false;
  let formStopped = false;
  let reply;
  let subject = '';
  let category = '';
  let afterFill = false;
  let lateRepliesLeft = 1;
  const observation = () => ({
    document: 'a'.repeat(32),
    encounter: {patient_id: '92001', visit_id: '91001', encounter_id: 'synth-fill-encounter'},
    before: {slot_subject: subject, slot_category: category},
    script_digest: null,
  });
  const publishFormState = (event, fields = {}) => {
    reply?.({
      scope: 'laptop-fill-rpc',
      event,
      busy: formBusy,
      stopped: formStopped,
      t: Date.now(),
      ...fields,
    });
  };
  const worker = createFillWorker({
    extensionOrigin: 'chrome-extension://invented',
    extensionId: 'invented',
    laptopPath: true,
    rpcTimeout: 50,
    fillRpcTimeout,
    log: (line) => logLines.push(line),
    allowedPanel: (candidate) => candidate?.panel === true,
    tabs: {
      create: async () => ({id: 17}),
      get: async (id) => ({id, windowId: 99, active: false}),
      update: async (id, patch) => { tabUpdates.push({id, ...patch}); },
    },
    windows: {
      update: async (windowId, patch) => { windowUpdates.push({windowId, ...patch}); },
    },
    storage: {
      get: async () => values,
      set: async (data) => Object.assign(values, data),
      remove: async (key) => { delete values[key]; },
    },
    api: async () => assert.fail('laptop path must not call /workspace/synthetic-fill'),
  });
  const port = {
    name: 'synthetic-fill-fixture',
    sender: {
      id: 'invented',
      url: 'chrome-extension://invented/fill-fixture.html',
      frameId: 0,
      tab: {id: 17},
    },
    onMessage: {addListener: (listener) => { reply = listener; }},
    onDisconnect: {addListener() {}},
    postMessage(message) {
      commands.push(message.command);
      if (message.command === 'observe') {
        reply({id: message.id, result: observation()});
        return;
      }
      if (message.command === 'run') {
        const key = `${message.grant.operation_id}/${message.grant.attempt}`;
        if (formBusy || consumed.has(key)) {
          publishFormState('fill_refused', {reason: formBusy ? 'busy' : 'consumed'});
          reply({id: message.id, result: 'unknown'});
          return;
        }
        consumed.add(key);
        formBusy = true;
        formStopped = false;
        publishFormState('fill_start');
        // Form work completes even when the tab is in the background; only the
        // RPC reply is late (Mac scored-run-2 shape).
        const intentFields = message.grant.intent.fields;
        subject = intentFields.find((f) => f.slot === 'slot_subject').after;
        category = intentFields.find((f) => f.slot === 'slot_category').after;
        afterFill = true;
        const delay = lateRepliesLeft > 0 ? lateReplyMs : 0;
        if (lateRepliesLeft > 0) lateRepliesLeft -= 1;
        const finish = () => {
          // Busy clears when fill finishes, even if nobody is listening any more.
          formBusy = false;
          publishFormState('fill_end', {outcome: 'succeeded'});
          reply({id: message.id, result: 'succeeded'});
        };
        if (delay > 0) setTimeout(finish, delay);
        else finish();
        return;
      }
      if (message.command === 'reset') {
        formBusy = false;
        formStopped = true;
        publishFormState('fill_state', {reason: 'reset'});
      }
    },
  };
  return {
    worker, port, sender, commands, values, tabUpdates, windowUpdates, logLines,
    getFields: () => ({subject, category, afterFill}),
    resetFields() { subject = ''; category = ''; afterFill = false; },
  };
}

test('MAC-HARNESS 1: proposal is shown before a slow ticket starts or finishes', async (t) => {
  // Mutation: await ticket before proposal in spine-wiring afterPersist → this fails
  // (proposal waits on the 5s ticket; shown only after ticket_settled).
  // After CB-PROTO-4 the slow ticket is the transport hand-off, not provider.complete.
  const server = await ticketServer(t);
  const order = [];
  const ticketGate = deferred();
  const tickets = createSharedGateTransport(server.baseUrl, ticketGate);
  const originalMake = tickets.make.bind(tickets);
  tickets.make = () => {
    const transport = originalMake();
    const requestTicket = transport.requestTicket.bind(transport);
    transport.requestTicket = async (input) => {
      order.push('ticket_started');
      const result = await requestTicket(input);
      order.push('ticket_settled');
      return result;
    };
    return transport;
  };
  const provider = {
    prompts: [],
    id: 'synthetic-local',
    async complete({prompt}) {
      this.prompts.push(prompt);
      assert.equal(prompt.includes('slot_subject'), true, 'only the proposal calls the provider');
      order.push('proposal_started');
      // Fast proposal (~immediate).
      order.push('proposal_settled');
      return {text: GOOD_PROPOSAL, provider: 'synthetic-local'};
    },
  };
  // Safety release so a failed assertion cannot leave the ticket hung forever.
  const slowTicket = setTimeout(() => ticketGate.resolve(), 5000);
  t.after(() => clearTimeout(slowTicket));

  const runtime = nativeRuntime(() => pairedHost(server, provider, tickets.make()));
  const storage = memoryStorage();
  const shown = [];
  const fill = createFillWorker({
    extensionOrigin: 'chrome-extension://invented',
    extensionId: 'invented',
    allowedPanel: (sender) => sender === PANEL,
    tabs: {},
    storage,
    laptopPath: true,
    api: async () => assert.fail('must not call the local-server fill path'),
  });
  const originalAccept = fill.acceptLaptopProposal.bind(fill);
  fill.acceptLaptopProposal = async (outcome) => {
    shown.push({t: Date.now(), state: outcome?.state, hasValues: Boolean(outcome?.values)});
    return originalAccept(outcome);
  };
  const spine = createSpineWiring({
    enabled: true, runtime, fill, storage, log: () => {},
  });
  const {result, store} = await persisted(t);
  const startedAt = Date.now();
  const send = spine.afterPersist(result, store);

  await until(() => shown.length === 1, 'proposal shown to fill worker');
  assert.equal(shown[0].state, 'ok');
  assert.equal(shown[0].hasValues, true);
  // Proposal visible while the ticket is still blocked (no wait on the ticket).
  assert.equal(order.includes('ticket_settled'), false);
  assert.ok(
    Date.now() - startedAt < 1000,
    'proposal shown without waiting for the 5s ticket',
  );
  assert.equal(spine.proposalStatus().state, 'ok');
  assert.deepEqual(
    (await fill.request({action: 'probe'}, PANEL)).state,
    'ready',
  );
  assert.equal(
    (await fill.request({action: 'probe'}, PANEL)).draft.fields[0].after,
    'Invented follow-up',
  );
  // Proposal settled before the ticket call (order so far).
  assert.deepEqual(order.slice(0, 2), ['proposal_started', 'proposal_settled']);
  assert.equal(provider.prompts.length, 1);
  await until(() => order.includes('ticket_started'), 'slow ticket transport started');

  ticketGate.resolve();
  assert.deepEqual(await send, {state: 'ok', ticketId: TICKET_ID});
  assert.deepEqual(order, [
    'proposal_started', 'proposal_settled', 'ticket_started', 'ticket_settled',
  ]);
  assert.equal(provider.prompts.length, 1);
  for (const canary of CANARIES) {
    assert.equal(JSON.stringify(shown).includes(canary), false);
  }
  assert.equal(PROTOCOL_VERSION >= 1, true);
});

test('MAC-HARNESS 2: background-tab late fill_run reply; next Approve fills', async (t) => {
  // Mutations (each must fail this test):
  //  - skip fill_form_reset on timeout
  //  - leave form busy after late fill (no busy clear on finish)
  //  - skip tab activation before fill_run
  assert.equal(LAPTOP_FILL_RPC_TIMEOUT_MS, 12_000);
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});

  const logLines = [];
  const h = backgroundTabFillHarness({
    fillRpcTimeout: LAPTOP_FILL_RPC_TIMEOUT_MS,
    lateReplyMs: LAPTOP_FILL_RPC_TIMEOUT_MS + 7,
    logLines,
  });
  await h.worker.request({action: 'open'}, h.sender);
  h.worker.connect(h.port);
  await h.worker.acceptLaptopProposal({
    state: 'ok',
    values: {slot_subject: 'Invented follow-up', slot_category: 'review'},
  });
  const ready = await h.worker.request({action: 'probe'}, h.sender);
  assert.equal(ready.state, 'ready');

  h.tabUpdates.length = 0;
  h.windowUpdates.length = 0;
  const firstPending = h.worker.request({
    action: 'approve',
    revisionId: ready.draft.revisionId,
    payloadHash: ready.draft.payloadHash,
  }, h.sender);
  // Let observe RPCs settle and the fill_run 12s timer register.
  await flushMicrotasks();
  t.mock.timers.tick(LAPTOP_FILL_RPC_TIMEOUT_MS);
  await flushMicrotasks();
  const first = await firstPending;
  assert.equal(first.state, 'unknown');
  assert.equal(h.commands.includes('reset'), true, 'timeout must reset form in-progress');
  assert.ok(logLines.some((line) => line.event === 'fill_rpc_timeout' && line.step === 'fill_run'));
  assert.ok(logLines.some((line) => line.event === 'fill_form_reset'));
  assert.ok(
    h.tabUpdates.some((row) => row.active === true && row.id === 17),
    'tab activated before fill_run',
  );
  assert.ok(
    h.windowUpdates.some((row) => row.windowId === 99 && row.focused === true),
    'window focused when needed',
  );
  // Form did fill even though the reply was late (background tab).
  assert.equal(h.getFields().subject, 'Invented follow-up');
  // Deliver the late reply; busy must already be clear so the next Approve works.
  t.mock.timers.tick(20);
  await flushMicrotasks();
  assert.ok(logLines.some((line) => line.event === 'fill_end' && line.busy === false));

  h.resetFields();
  assert.equal(h.getFields().subject, '');
  const reopened = await h.worker.request({action: 'open'}, h.sender);
  assert.equal(reopened.state, 'ready');
  h.tabUpdates.length = 0;
  const secondPending = h.worker.request({
    action: 'approve',
    revisionId: reopened.draft.revisionId,
    payloadHash: reopened.draft.payloadHash,
  }, h.sender);
  await flushMicrotasks();
  // Second fill replies immediately (lateRepliesLeft exhausted).
  t.mock.timers.tick(0);
  await flushMicrotasks();
  const second = await secondPending;
  assert.equal(second.state, 'matched');
  assert.equal(h.getFields().subject, 'Invented follow-up');
  assert.equal(h.getFields().category, 'review');
  assert.ok(h.tabUpdates.some((row) => row.active === true));
  assert.equal(JSON.stringify(logLines).includes('Invented follow-up'), false);
});

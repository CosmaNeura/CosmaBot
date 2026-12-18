import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createElement} from './dom-mock.mjs';
import {buildTypingSession, PAGE_PHI_SECRETS, TYPED_SECRETS} from './fixtures/openemr-watch-session.mjs';
import {initSqlJs, wasmBinary} from './sqljs.mjs';

const origin = 'http://127.0.0.1:8765';
const url = origin + '/openemr-watch.html';
const extensionId = 'a'.repeat(32);
const sender = {id: extensionId, url, tab: {id: 1, url}, frameId: 0};
const typedValue = 'INVENTED-W1-TYPED-CANARY';
const domText = 'INVENTED-W1-DOM-CANARY';

test('watch capture and recipe storage stay local alongside the stub host and loopback tickets', async t => {
  const attempts = [];
  function refuse(api) {
    return function () {
      attempts.push(api);
      throw new Error(`Unexpected outbound call through ${api}`);
    };
  }

  function replace(object, key, value) {
    const original = Object.getOwnPropertyDescriptor(object, key);
    Object.defineProperty(object, key, {configurable: true, writable: true, value});
    t.after(() => {
      if (original) Object.defineProperty(object, key, original);
      else delete object[key];
    });
  }

  // Record attempted calls even when the application catches the exception.
  for (const api of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource',
    'WebTransport', 'RTCPeerConnection', 'Image']) {
    replace(globalThis, api, refuse(api));
  }
  replace(globalThis.navigator, 'sendBeacon', refuse('sendBeacon'));
  const localStorage = {};
  const localWrites = [];
  replace(globalThis, 'chrome', {
    runtime: {
      connect: refuse('runtime.connect'),
      connectNative: refuse('runtime.connectNative'),
      sendNativeMessage: refuse('runtime.sendNativeMessage'),
      sendMessage: refuse('runtime.sendMessage outside the watch channel'),
    },
    storage: {
      local: {
        async get(key) { return {[key]: localStorage[key]}; },
        async set(values) {
          const write = structuredClone(values);
          localWrites.push(write);
          Object.assign(localStorage, write);
        },
      },
      sync: {set: refuse('storage.sync.set')},
    },
  });

  const {createCaptureController} = await import('../src/recorder/capture.mjs');
  const {createSession} = await import('../src/recorder/session.mjs');
  const {createWatchWorker} = await import('../src/recorder/watch-worker.mjs');
  const {createChromeStoragePersist, createStubEmbedder, ingestWatchSession,
    openRecipeStore, recipeFromSession, STORAGE_KEY} = await import('../src/recipes/index.mjs');

  const worker = createWatchWorker({extensionId});
  const captureMessages = [];
  const send = message => worker.ingest({...message, watch: true}, sender);
  const session = createSession();
  const listeners = new Map();
  let emitRrweb;
  let flush;
  const window = {
    document: {
      addEventListener(type, listener) { listeners.set(type, listener); },
      removeEventListener(type) { listeners.delete(type); },
    },
    location: new URL(url),
    innerWidth: 800,
    innerHeight: 600,
    setInterval(callback) { flush = callback; return 1; },
    clearInterval() { flush = undefined; },
  };
  window.top = window;
  const capture = createCaptureController({
    window, session,
    send(message) {
      captureMessages.push(structuredClone({...message, watch: true}));
      send(message);
    },
    record({emit}) { emitRrweb = emit; return () => { emitRrweb = undefined; }; },
  });
  t.after(() => capture.stop());

  function control(action) {
    session.sync(send({t: 'watch-control', action}).state);
    capture.sync();
  }

  function assertWorkerIgnoresCapture(state) {
    const attempt = {type: 'type', value: 'INVENTED-REFUSED-INPUT'};
    assert.deepEqual(send({t: 'act', a: attempt}), {state, ignored: true, storage: 'memory'});
    assert.deepEqual(send({t: 'rr', events: [attempt]}), {state, ignored: true, storage: 'memory'});
  }

  capture.sync();
  assert.equal(listeners.has('input'), false);
  assertWorkerIgnoresCapture('needs_consent');
  control('accept');
  const input = createElement('input', {type: 'text', value: typedValue, 'aria-label': 'Name'});
  listeners.get('input')({target: input});
  listeners.get('focusout')();
  const snapshot = {type: 2, data: {textContent: domText}};
  emitRrweb(snapshot);
  flush();
  control('pause');
  assert.equal(listeners.has('input'), false);
  assert.equal(emitRrweb, undefined);
  assertWorkerIgnoresCapture('paused');
  control('resume');
  emitRrweb(snapshot);
  flush();
  control('pause');

  // Product path: explicit stop → finishSession → local recipe store (0 typed values).
  const persist = createChromeStoragePersist();
  const store = await openRecipeStore({initSqlJs, wasmBinary, persist});
  t.after(() => store.close());
  const embedder = createStubEmbedder();
  const {persistWatchDump, listRecipeMetadata} = await import('../src/recipes/index.mjs');

  const wired = createWatchWorker({
    extensionId,
    async finishSession(dump) {
      return persistWatchDump(dump, {store, embedder});
    },
  });
  const wiredSend = message => wired.ingest({...message, watch: true}, sender);
  assert.equal(wiredSend({t: 'watch-control', action: 'accept'}).state, 'recording');
  for (const message of captureMessages) {
    wiredSend({t: message.t, ...(message.a ? {a: message.a} : {}), ...(message.events ? {events: message.events} : {})});
  }
  // Also seed dirty typed values on the finish boundary so masking cannot hide a regression.
  const fixture = buildTypingSession();
  const dirtySeed = {
    ...fixture,
    acts: [...fixture.acts],
  };
  const withoutValues = {...dirtySeed, acts: dirtySeed.acts.map(({value, ...action}) => action)};
  const draft = recipeFromSession(dirtySeed);
  assert.deepEqual(draft, recipeFromSession(withoutValues));
  assert.equal(JSON.stringify(draft).includes(domText), false);

  const stopped = await wiredSend({t: 'watch-control', action: 'stop'});
  assert.equal(stopped.state, 'needs_consent');
  assert.equal(stopped.recipe.stored, true);
  assert.ok(stopped.recipe.recipeCount >= 1);
  assert.ok(Array.isArray(stopped.recipe.recipes));
  assert.ok(stopped.recipe.recipes.every(row => row.id && Number.isFinite(row.created_at)));
  assert.equal(JSON.stringify(stopped.recipe).includes(typedValue), false);
  assert.equal(JSON.stringify(stopped.recipe).includes(domText), false);

  // Direct ingest still works for dirty dumps (defense in depth / library path).
  const clean = await ingestWatchSession({dump: withoutValues, embedder});
  const result = await ingestWatchSession({dump: dirtySeed, store, embedder});
  assert.equal(result.stored, true);
  assert.deepEqual(result.recipe, clean.recipe);
  assert.ok(Array.isArray(result.embedding) && result.embedding.length > 0);

  const reopened = await openRecipeStore({initSqlJs, wasmBinary, persist});
  t.after(() => reopened.close());
  const rows = await reopened.list();
  assert.ok(rows.length >= 2);
  const meta = await listRecipeMetadata(reopened);
  assert.equal(meta.recipeCount, rows.length);
  assert.ok(meta.recipes.every(row => !('recipe' in row) && row.id));
  assert.ok(Array.isArray(localWrites[0][STORAGE_KEY]));
  const sqliteText = Buffer.from(localStorage[STORAGE_KEY]).toString('utf8');
  for (const canary of [typedValue, domText, ...TYPED_SECRETS, ...PAGE_PHI_SECRETS]) {
    assert.equal(JSON.stringify(rows).includes(canary), false);
    assert.equal(JSON.stringify(meta).includes(canary), false);
    assert.equal(sqliteText.includes(canary), false);
  }
  assert.deepEqual(attempts, []);

  // Keep the earlier capture dump assertions (pre-stop buffers).
  const dump = worker.dump(sender.tab.id, origin);
  assert.deepEqual(dump.rr, [snapshot, snapshot]);
  assert.equal(dump.acts.length, 1);
  assert.equal(dump.acts[0].type, 'type');
  assert.deepEqual(dump.acts[0].value, {masked: true, length: typedValue.length});
  assert.equal(JSON.stringify(captureMessages).includes(typedValue), false);

  // A test-only handoff exercises the adjacent interfaces without wiring a
  // product flow. Only the sanitized recipe goes to the deterministic stub.
  const {PROTOCOL_VERSION} = await import('../../desktop/runtime-host/constants.mjs');
  const {createRuntimeHost} = await import('../../desktop/runtime-host/host.mjs');
  const {startFakeTicketLoopbackServer} = await import('../../desktop/ticket-transport/fake-loopback.mjs');
  const {createTicketTransportClient} = await import('../../desktop/ticket-transport/transport.mjs');
  const host = createRuntimeHost({pairingEnabled: true});
  const reply = await host.handle({
    version: PROTOCOL_VERSION,
    id: 'w1-synthetic-recipe',
    kind: 'model.infer',
    payload: {prompt: JSON.stringify(rows[0].recipe)},
  });
  assert.equal(reply.ok, true);
  assert.equal(reply.result.provider, 'stub');

  const server = await startFakeTicketLoopbackServer();
  t.after(() => server.close());
  const client = createTicketTransportClient({baseUrl: server.baseUrl, enabled: true});
  const ticket = await client.requestTicket({
    ticketId: 'synth-ticket-openemr-lab-001',
    idempotencyKey: 'synth-idem-request-w1',
  });
  assert.equal(ticket.fields.slot_lab_test, 'Invented CMP Panel');
  const ack = await client.acknowledgeTicket({
    ticketId: ticket.ticket_id,
    idempotencyKey: 'synth-idem-ack-w1',
    deliverIdempotencyKey: ticket.idempotency_key,
  });
  assert.equal(ack.status, 'recorded');
  assert.deepEqual(server.source.recorded_acks(), [{
    schema_version: ticket.schema_version,
    message_type: 'ticket.ack',
    ticket_id: 'synth-ticket-openemr-lab-001',
    idempotency_key: 'synth-idem-ack-w1',
    deliver_idempotency_key: 'synth-idem-request-w1',
  }]);
  assert.deepEqual(attempts, []);
});

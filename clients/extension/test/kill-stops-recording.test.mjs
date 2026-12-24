// E0 Finding C: the panel's kill switch also stops watch-mode recording.
// Synthetic senders and invented events only. Runs in CI job `web-test-build`,
// step "Extension unit tests" (`pnpm test` = `node --test test/*.test.mjs`).
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {build} from 'esbuild';
import {createFillWorker} from '../src/approval/worker.mjs';
import {attachApprovalPanel} from '../src/approval/panel.mjs';
import {createWatchWorker} from '../src/recorder/watch-worker.mjs';
import {STATES} from '../src/recorder/session.mjs';
import {mountWatchBanner, killedText} from '../src/recorder/banner.mjs';
import {bootWatchContent} from '../src/recorder/watch-content.mjs';
import {createInteractiveDocument, shadowOf} from './dom-mock.mjs';

const profile = JSON.parse(readFileSync(new URL('../local-profile.json', import.meta.url)));
const ORIGIN = 'http://127.0.0.1:8765';
const sender = tabId => ({
  id: profile.extensionId,
  url: `${ORIGIN}/openemr-watch.html`,
  tab: {id: tabId, url: `${ORIGIN}/openemr-watch.html`},
  frameId: 0,
});

function memoryHarness({finishSession} = {}) {
  const sent = [];
  const tabs = {sendMessage(tabId, message) { sent.push([tabId, message]); return Promise.resolve(); }};
  const worker = createWatchWorker({extensionId: profile.extensionId, tabs, finishSession});
  const send = (tabId, message) => worker.ingest({watch: true, ...message}, sender(tabId));
  const control = (tabId, action) => send(tabId, {t: 'watch-control', action});
  const bucket = tabId => worker.buckets.get(`${tabId}\0${ORIGIN}`);
  return {worker, sent, send, control, bucket};
}

function fillDeps(overrides = {}) {
  const values = {};
  const order = [];
  return {
    values, order,
    deps: {
      extensionOrigin: 'chrome-extension://invented', extensionId: 'invented',
      allowedPanel: s => s?.panel === true, tabs: {},
      storage: {
        get: async () => values,
        set: async data => { order.push('storage'); Object.assign(values, data); },
        remove: async key => { delete values[key]; },
      },
      api: async () => ({state: 'available'}),
      ...overrides,
    },
  };
}

// ---- Fill worker: the kill hook ----

test('fill kill calls onKill synchronously, before any await, and still kills fill', async () => {
  const {deps, values, order} = fillDeps();
  const worker = createFillWorker({...deps, onKill: () => order.push('watch')});
  const pending = worker.request({action: 'kill'}, {panel: true});
  // Only the synchronous part of request() has run: watch is already stopped,
  // before the kill latch is written.
  assert.deepEqual(order, ['watch', 'storage']);
  assert.equal((await pending).state, 'killed');
  assert.deepEqual(order, ['watch', 'storage']);
  assert.equal(values.syntheticFillKilled, true);
  assert.equal((await worker.request({action: 'open'}, {panel: true})).state, 'killed');
});

test('fill kill from a refused sender, pause, takeover and probe never call onKill', async () => {
  const {deps} = fillDeps();
  let kills = 0;
  const worker = createFillWorker({...deps, onKill: () => { kills++; }});
  assert.equal((await worker.request({action: 'kill'}, null)).state, 'refused');
  assert.equal((await worker.request({action: 'kill'}, {panel: false})).state, 'refused');
  for (const action of ['probe', 'pause', 'takeover']) await worker.request({action}, {panel: true});
  assert.equal(kills, 0);
  await worker.request({action: 'kill'}, {panel: true});
  assert.equal(kills, 1);
});

test('fill kill still posts kill to the fixture and stores the latch when onKill throws', async () => {
  const {deps, values} = fillDeps({tabs: {create: async () => ({id: 17}), update: async () => {}}});
  const worker = createFillWorker({...deps, onKill: () => { throw new Error('invented watch failure'); }});
  assert.equal((await worker.request({action: 'open'}, {panel: true})).state, 'fixture_open');
  const commands = [];
  worker.connect({
    name: 'synthetic-fill-fixture',
    sender: {id: 'invented', url: 'chrome-extension://invented/fill-fixture.html', frameId: 0, tab: {id: 17}},
    onMessage: {addListener() {}}, onDisconnect: {addListener() {}},
    postMessage(message) { commands.push(message.command); },
  });
  await assert.rejects(worker.request({action: 'kill'}, {panel: true}), /invented watch failure/);
  assert.deepEqual(commands, ['kill']);
  assert.equal(values.syntheticFillKilled, true);
  assert.equal((await worker.request({action: 'open'}, {panel: true})).state, 'killed');
});

test('fill kill without onKill behaves as before', async () => {
  const {deps, values} = fillDeps();
  const worker = createFillWorker(deps);
  assert.equal((await worker.request({action: 'kill'}, {panel: true})).state, 'killed');
  assert.equal(values.syntheticFillKilled, true);
});

test('panel: after a kill the kill button stays usable so it can stop a recording started again', async () => {
  const element = () => {
    const handlers = {};
    return {hidden: false, disabled: false, textContent: '', children: [], handlers,
      append(...nodes) { this.children.push(...nodes); }, replaceChildren() { this.children = []; },
      addEventListener(type, handler) { handlers[type] = handler; }, setAttribute() {}, focus() {}};
  };
  const controls = Object.fromEntries(['open', 'approve', 'edit', 'save', 'reject', 'retry', 'pause', 'takeover', 'kill']
    .map(fill => [fill, {...element(), dataset: {fill}}]));
  const status = element();
  const section = {querySelector: selector => selector === '#fill-fields' ? element() : status,
    querySelectorAll: () => Object.values(controls)};
  const sent = [];
  const refresh = attachApprovalPanel({querySelector: () => section, createElement: element}, async message => {
    sent.push(message.action);
    return {state: message.action === 'probe' ? 'available' : 'killed'};
  });
  await refresh();
  controls.kill.handlers.click({isTrusted: true});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(status.textContent, 'Fill stopped for this extension session. Watch recording paused; recording again needs a new consent.');
  assert.equal(controls.pause.disabled, true);
  assert.equal(controls.takeover.disabled, true);
  assert.equal(controls.kill.disabled, false);
  controls.kill.handlers.click({isTrusted: true});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, ['probe', 'kill', 'kill']);
});

// ---- Watch worker: kill in memory mode ----

test('kill pauses recording in every tab at once and broadcasts the kill to each', () => {
  const h = memoryHarness();
  h.control(1, 'accept');
  h.control(2, 'accept');
  h.control(3, 'accept');
  h.control(3, 'pause');
  h.send(4, {t: 'watch-hello'});
  h.send(1, {t: 'act', a: {type: 'click', ts: 1}});
  h.send(2, {t: 'rr', events: [{type: 2}]});
  h.sent.length = 0;

  h.worker.kill();

  for (const tab of [1, 2, 3]) {
    assert.deepEqual(h.bucket(tab).session.snapshot(), {state: STATES.PAUSED, capturing: false});
    assert.equal(h.bucket(tab).killed, true);
  }
  assert.deepEqual(h.sent.map(([tab]) => tab).sort(), [1, 2, 3]);
  for (const [, message] of h.sent) {
    assert.deepEqual(message, {watch: true, t: 'watch-state', state: STATES.PAUSED, killed: true});
  }
  // A tab that never consented is left alone: still waiting for consent.
  assert.equal(h.bucket(4).session.state, STATES.NEEDS_CONSENT);
  assert.equal(h.bucket(4).killed, undefined);

  // A repeated kill is a no-op: no second broadcast.
  h.sent.length = 0;
  h.worker.kill();
  assert.deepEqual(h.sent, []);
});

test('capture messages arriving after the kill are not stored; captured data stays as a pause leaves it', () => {
  const h = memoryHarness();
  h.control(1, 'accept');
  h.send(1, {t: 'act', a: {type: 'click', ts: 1}});
  h.send(1, {t: 'rr', events: [{type: 2}]});
  h.worker.kill();
  const late = [
    h.send(1, {t: 'act', a: {type: 'click', ts: 2}}),
    h.send(1, {t: 'rr', events: [{type: 3}]}),
  ];
  for (const reply of late) {
    assert.equal(reply.ignored, true);
    assert.equal(reply.killed, true);
    assert.equal(reply.state, STATES.PAUSED);
  }
  assert.deepEqual(h.bucket(1).acts, [{type: 'click', ts: 1}]);
  assert.deepEqual(h.bucket(1).rr, [{type: 2}]);
  assert.equal(h.worker.buckets.size, 1);
});

test('a killed session refuses resume and accept; Stop then a fresh consent records again', async () => {
  const dumps = [];
  const h = memoryHarness({async finishSession(dump) { dumps.push(dump); return {stored: true}; }});
  h.control(1, 'accept');
  h.send(1, {t: 'act', a: {type: 'click', ts: 1}});
  h.worker.kill();

  assert.deepEqual(h.control(1, 'resume'), {state: STATES.PAUSED, capturing: false, killed: true, storage: 'memory'});
  assert.deepEqual(h.sent.at(-1), [1, {watch: true, t: 'watch-state', state: STATES.PAUSED, killed: true}]);
  assert.deepEqual(h.control(1, 'accept'), {state: STATES.PAUSED, capturing: false, killed: true, storage: 'memory'});
  assert.deepEqual(h.send(1, {t: 'watch-hello'}), {state: STATES.PAUSED, capturing: false, killed: true, storage: 'memory'});
  assert.equal(h.send(1, {t: 'act', a: {type: 'click', ts: 2}}).ignored, true);

  // Stop treats the killed session exactly as a paused one.
  const stopped = await h.control(1, 'stop');
  assert.equal(stopped.state, STATES.NEEDS_CONSENT);
  assert.equal(dumps.length, 1);
  assert.deepEqual(dumps[0].acts, [{type: 'click', ts: 1}]);
  assert.equal(dumps[0].state, STATES.PAUSED);

  // Restarting needs the consent step a first start needs, and is not killed.
  assert.equal(h.send(1, {t: 'act', a: {type: 'click', ts: 3}}).ignored, true);
  assert.deepEqual(h.control(1, 'accept'), {state: STATES.RECORDING, capturing: true, storage: 'memory'});
  assert.equal(h.send(1, {t: 'act', a: {type: 'click', ts: 4}}).ok, true);
  assert.deepEqual(h.bucket(1).acts, [{type: 'click', ts: 4}]);
});

test('without a kill, pause and resume work as before and carry no kill mark', () => {
  const h = memoryHarness();
  h.control(1, 'accept');
  assert.deepEqual(h.control(1, 'pause'), {state: STATES.PAUSED, capturing: false, storage: 'memory'});
  assert.deepEqual(h.control(1, 'resume'), {state: STATES.RECORDING, capturing: true, storage: 'memory'});
  assert.equal(h.send(1, {t: 'act', a: {type: 'click', ts: 1}}).ok, true);
  assert.deepEqual(h.sent.map(([, m]) => m.killed), [undefined, undefined, undefined]);
});

test('a tab consenting after the kill records normally; the kill does not latch new consents', () => {
  const h = memoryHarness();
  h.control(1, 'accept');
  h.worker.kill();
  assert.deepEqual(h.control(2, 'accept'), {state: STATES.RECORDING, capturing: true, storage: 'memory'});
  assert.equal(h.send(2, {t: 'act', a: {type: 'click', ts: 1}}).ok, true);
  assert.equal(h.send(1, {t: 'act', a: {type: 'click', ts: 1}}).ignored, true);
});

test('kill leaves the expiry timer as a pause does: expiry still discards a killed session', () => {
  let clock = 1_000;
  const worker = createWatchWorker({extensionId: profile.extensionId, now: () => clock});
  worker.ingest({watch: true, t: 'watch-control', action: 'accept'}, sender(1));
  worker.ingest({watch: true, t: 'act', a: {type: 'click', ts: 1}}, sender(1));
  worker.kill();
  assert.equal(worker.buckets.get(`1\0${ORIGIN}`).acts.length, 1);
  clock += 15 * 60 * 1000;
  assert.deepEqual(worker.dump(1, ORIGIN), {state: STATES.NEEDS_CONSENT, rr: [], acts: []});
  clearTimeout(worker.buckets.get(`1\0${ORIGIN}`)?.timer);
});

test('kill during an explicit stop does not interrupt it; the stop persists once', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const dumps = [];
  const h = memoryHarness({async finishSession(dump) { dumps.push(dump); await gate; return {stored: true}; }});
  h.control(1, 'accept');
  h.send(1, {t: 'act', a: {type: 'click', ts: 1}});
  const stopping = h.control(1, 'stop');
  h.worker.kill();
  release();
  const stopped = await stopping;
  assert.equal(stopped.recipe.stored, true);
  assert.equal(dumps.length, 1);
  assert.deepEqual(dumps[0].acts, [{type: 'click', ts: 1}]);
});

// ---- Watch worker: kill with the Mac host session ----

function macHarness() {
  const writes = [];
  const appends = [];
  let ready;
  let closes = 0;
  let opened = 0;
  const sent = [];
  const tabs = {sendMessage(tabId, message) { sent.push([tabId, message]); return Promise.resolve(); }};
  const worker = createWatchWorker({
    extensionId: profile.extensionId, tabs,
    openRawSession() {
      opened++;
      return {
        ready: new Promise(resolve => { ready = resolve; }),
        close() { closes++; },
        append(kind, data) {
          return new Promise(resolve => appends.push(() => { writes.push([kind, data]); resolve(); }));
        },
        async drain() { return {rr: writes.filter(w => w[0] === 'rr').flatMap(w => w[1]), acts: writes.filter(w => w[0] === 'act').map(w => w[1])}; },
      };
    },
  });
  const send = (tabId, message) => worker.ingest({watch: true, ...message}, sender(tabId));
  return {
    worker, writes, appends, sent, send,
    ready: () => ready(),
    get closes() { return closes; },
    get opened() { return opened; },
  };
}

test('Mac host: a capture in flight when the kill lands completes; later captures never reach the host', async () => {
  const h = macHarness();
  const accepted = h.send(1, {t: 'watch-control', action: 'accept'});
  await Promise.resolve();
  h.ready();
  assert.equal((await accepted).state, STATES.RECORDING);

  const inFlight = h.send(1, {t: 'rr', events: [{type: 2}]});
  assert.equal(h.appends.length, 1);
  h.worker.kill();
  const latePending = h.send(1, {t: 'rr', events: [{type: 3}]});
  const appended = h.appends.length;
  for (const release of h.appends) release();
  const late = await latePending;
  assert.equal(appended, 1, 'no append after the kill');
  assert.equal(late.ignored, true);
  assert.equal(late.killed, true);

  assert.equal((await inFlight).ok, true);
  // Captured before the kill: kept in the host session as a pause keeps it.
  assert.deepEqual(h.writes, [['rr', [{type: 2}]]]);
  assert.equal(h.closes, 0);
  assert.deepEqual((await h.worker.dump(1, ORIGIN)).rr, [{type: 2}]);
});

test('Mac host: a consent still waiting for the host when the kill lands never starts recording', async () => {
  const h = macHarness();
  const accepted = h.send(1, {t: 'watch-control', action: 'accept'});
  await Promise.resolve();
  assert.equal(h.opened, 1);
  h.worker.kill();
  assert.equal(h.closes, 1);
  h.ready();
  const result = await accepted;
  assert.deepEqual(result, {state: STATES.NEEDS_CONSENT, capturing: false, storage: 'mac-host'});
  assert.equal(h.send(1, {t: 'rr', events: [{type: 2}]}).ignored, true);
  assert.equal(h.appends.length, 0);
  assert.deepEqual(h.sent.at(-1), [1, {watch: true, t: 'watch-state', state: STATES.NEEDS_CONSENT}]);

  // A fresh consent after the kill works.
  const again = h.send(1, {t: 'watch-control', action: 'accept'});
  await Promise.resolve();
  h.ready();
  assert.equal((await again).state, STATES.RECORDING);
});

test('Mac host: a consent killed before the host opens never opens it', async () => {
  const h = macHarness();
  const accepted = h.send(1, {t: 'watch-control', action: 'accept'});
  h.worker.kill();
  const result = await accepted;
  assert.equal(result.state, STATES.NEEDS_CONSENT);
  assert.equal(result.custodyUnavailable, undefined);
  assert.equal(h.opened, 0);
});

test('Mac host: a kill while Stop drains the host session does not cut the drain short', async () => {
  let releaseDrain;
  const drainGate = new Promise(resolve => { releaseDrain = resolve; });
  const dumps = [];
  let closes = 0;
  let ready;
  const worker = createWatchWorker({
    extensionId: profile.extensionId,
    openRawSession() {
      let closed = false;
      return {
        ready: new Promise(resolve => { ready = resolve; }),
        close() { closed = true; closes++; },
        async append() {},
        async drain() {
          await drainGate;
          if (closed) throw new Error('host session closed');
          return {rr: [{type: 2}], acts: []};
        },
      };
    },
    async finishSession(dump) { dumps.push(dump); return {stored: true}; },
  });
  const send = message => worker.ingest({watch: true, ...message}, sender(1));
  const accepted = send({t: 'watch-control', action: 'accept'});
  await Promise.resolve();
  ready();
  assert.equal((await accepted).state, STATES.RECORDING);
  const stopping = send({t: 'watch-control', action: 'stop'});
  worker.kill();
  assert.equal(closes, 0);
  releaseDrain();
  assert.equal((await stopping).recipe.stored, true);
  assert.deepEqual(dumps.map(d => d.rr), [[{type: 2}]]);
});

// ---- Banner ----

function banner(state, killed) {
  const doc = createInteractiveDocument();
  const api = mountWatchBanner(doc, {state, killed, onAccept() {}, onPause() {}, onResume() {}, onStop() {}});
  const shadow = shadowOf(api.host);
  const has = id => Boolean(shadow.querySelector(`[data-cosmabot-watch="${id}"]`));
  return {api, has};
}

test('banner: a killed paused session shows the kill text, Stop and no Resume', () => {
  const killed = banner(STATES.PAUSED, true);
  assert.equal(killed.api.statusText(), killedText());
  assert.match(killedText(), /kill switch/);
  assert.equal(killed.has('resume'), false);
  assert.equal(killed.has('stop'), true);
  assert.equal(killed.has('accept'), false);
  assert.equal(killed.api.indicatorText(), '❚❚ Paused');

  const paused = banner(STATES.PAUSED, false);
  assert.equal(paused.has('resume'), true);
  assert.equal(paused.has('stop'), true);
  assert.notEqual(paused.api.statusText(), killedText());
  assert.equal(banner(STATES.PAUSED, undefined).has('resume'), true);
  assert.equal(banner(STATES.PAUSED, 'yes').has('resume'), true);
});

// ---- Content script ----

function contentHarness({record} = {}) {
  const doc = createInteractiveDocument();
  doc.readyState = 'complete';
  doc.addEventListener ??= () => {};
  doc.removeEventListener ??= () => {};
  const win = {location: {origin: ORIGIN}, document: doc, setInterval, clearInterval};
  win.top = win;
  let onMessage;
  let helloReply;
  const captures = [];
  const runtime = {
    sendMessage(message, callback) {
      if (message.t === 'watch-hello') helloReply = callback;
      else captures.push([message, callback]);
    },
    onMessage: {addListener(listener) { onMessage = listener; }, removeListener() {}},
  };
  const content = bootWatchContent({window: win, runtime, isTop: true, record});
  const host = doc.getElementById('cosmabot-watch-recorder-banner');
  const has = id => Boolean(shadowOf(doc.getElementById('cosmabot-watch-recorder-banner'))
    .querySelector(`[data-cosmabot-watch="${id}"]`));
  return {content, has, host, captures, hello: r => helloReply(r), push: m => onMessage({watch: true, t: 'watch-state', ...m})};
}

test('content: the kill broadcast pauses capture and hides Resume; a plain pause shows it', () => {
  const h = contentHarness();
  h.hello({state: STATES.PAUSED, capturing: false});
  assert.equal(h.has('resume'), true);
  h.push({state: STATES.PAUSED, killed: true});
  assert.equal(h.content.session.capturing, false);
  assert.equal(h.has('resume'), false);
  assert.equal(h.has('stop'), true);
  h.push({state: STATES.PAUSED});
  assert.equal(h.has('resume'), true);
  h.content.stop();
});

test('content: a killed session reported at hello shows no Resume', () => {
  const h = contentHarness();
  h.hello({state: STATES.PAUSED, capturing: false, killed: true});
  assert.equal(h.has('resume'), false);
  assert.equal(h.content.session.state, STATES.PAUSED);
  h.content.stop();
});

test('content: a capture refused because of the kill shows the killed banner, not Resume', async () => {
  let emit;
  let stops = 0;
  const h = contentHarness({record: options => { emit = options.emit; return () => { stops++; }; }});
  h.hello({state: STATES.RECORDING, capturing: true});
  assert.equal(h.content.session.capturing, true);
  // The kill broadcast was missed; the next capture is refused by the worker.
  emit({type: 3});
  await new Promise(resolve => setTimeout(resolve, 450));
  const [message, reply] = h.captures.find(([m]) => m.t === 'rr');
  assert.deepEqual(message.events, [{type: 3}]);
  reply({state: STATES.PAUSED, ignored: true, killed: true});
  assert.equal(h.content.session.capturing, false);
  assert.equal(stops, 1);
  assert.equal(h.has('resume'), false);
  assert.equal(h.has('stop'), true);
  h.content.stop();
});

// ---- The real service worker wiring ----

async function loadServiceWorker({platform = async () => ({os: 'linux'})} = {}) {
  const bundle = await build({
    absWorkingDir: new URL('..', import.meta.url).pathname,
    entryPoints: ['src/worker.mjs'], bundle: true, format: 'esm', write: false, platform: 'node',
    // The G1 spine stays off here; wired-spine.test.mjs drives it on and off.
    define: {__CLERK_CONFIG__: '{"publishableKey":"","organization":""}', __DESKTOP_PAIRING__: 'false'},
    plugins: [{name: 'stub-clerk', setup(b) {
      b.onResolve({filter: /^@clerk\//}, args => ({path: args.path, namespace: 'stub-clerk'}));
      b.onLoad({filter: /.*/, namespace: 'stub-clerk'}, () => ({contents: 'export const createClerkClient = async () => null;'}));
    }}],
  });
  const listeners = {};
  const event = name => ({addListener(listener) { listeners[name] = listener; }, removeListener() {}});
  const sent = [];
  const session = {};
  const previous = globalThis.chrome;
  globalThis.chrome = {
    runtime: {id: profile.extensionId, getPlatformInfo: platform,
      onConnect: event('connect'), onMessage: event('message')},
    tabs: {onRemoved: event('removed'), onReplaced: event('replaced'), onUpdated: event('updated'),
      sendMessage: async (tabId, message) => { sent.push([tabId, message]); }},
    storage: {session: {get: async () => session, set: async v => Object.assign(session, v), remove: async k => { delete session[k]; }}},
    sidePanel: {setPanelBehavior: async () => {}},
  };
  try {
    await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}#${Math.random()}`);
  } finally {
    globalThis.chrome = previous;
  }
  const message = (body, from) => new Promise(resolve => listeners.message(body, from, resolve));
  return {message, sent, session};
}

test('service worker: the panel kill message stops watch recording in every tab', async () => {
  const sw = await loadServiceWorker();
  const panel = {id: profile.extensionId, url: `${profile.extensionOrigin}/panel.html`};
  for (const tab of [1, 2]) {
    const reply = await sw.message({watch: true, t: 'watch-control', action: 'accept'}, sender(tab));
    assert.equal(reply.state, STATES.RECORDING);
    assert.equal((await sw.message({watch: true, t: 'act', a: {type: 'click', ts: 1}}, sender(tab))).ok, true);
  }
  sw.sent.length = 0;

  // A non-panel sender cannot kill.
  const forged = await sw.message({type: 'synthetic-fill', action: 'kill'}, sender(1));
  assert.equal(forged.state, 'refused');
  assert.equal((await sw.message({watch: true, t: 'act', a: {type: 'click', ts: 2}}, sender(1))).ok, true);

  const killed = await sw.message({type: 'synthetic-fill', action: 'kill'}, panel);
  assert.equal(killed.state, 'killed');
  assert.equal(sw.session.syntheticFillKilled, true);
  assert.deepEqual(sw.sent.map(([tab, m]) => [tab, m.state, m.killed]).sort(),
    [[1, STATES.PAUSED, true], [2, STATES.PAUSED, true]]);
  for (const tab of [1, 2]) {
    const late = await sw.message({watch: true, t: 'act', a: {type: 'click', ts: 3}}, sender(tab));
    assert.equal(late.ignored, true);
    const resumed = await sw.message({watch: true, t: 'watch-control', action: 'resume'}, sender(tab));
    assert.equal(resumed.state, STATES.PAUSED);
  }
});

test('service worker: a kill landing while the worker wakes also stops an Accept clicked just before it', async () => {
  let wake;
  const sw = await loadServiceWorker({platform: () => new Promise(resolve => { wake = resolve; })});
  const panel = {id: profile.extensionId, url: `${profile.extensionOrigin}/panel.html`};
  const nextTask = () => new Promise(resolve => setImmediate(resolve));
  // Each message arrives in its own task, as in Chrome, all while the worker wakes.
  const accepted = sw.message({watch: true, t: 'watch-control', action: 'accept'}, sender(1));
  await nextTask();
  const killed = sw.message({type: 'synthetic-fill', action: 'kill'}, panel);
  await nextTask();
  const afterKill = sw.message({watch: true, t: 'act', a: {type: 'click', ts: 1}}, sender(1));
  await nextTask();
  wake({os: 'linux'});
  assert.equal((await killed).state, 'killed');
  await accepted;
  // Sent after the kill, so refused even though the worker was still waking.
  const sentAfterKill = await afterKill;
  assert.equal(sentAfterKill.ignored, true);
  assert.equal(sentAfterKill.killed, true);
  const late = await sw.message({watch: true, t: 'act', a: {type: 'click', ts: 2}}, sender(1));
  assert.equal(late.ignored, true);
  assert.equal(late.killed, true);
  // A consent given after the kill still records.
  const fresh = await sw.message({watch: true, t: 'watch-control', action: 'accept'}, sender(2));
  assert.equal(fresh.state, STATES.RECORDING);
});

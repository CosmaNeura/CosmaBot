import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createSession, STATES, mayCapture} from '../src/recorder/session.mjs';
import {createWatchWorker} from '../src/recorder/watch-worker.mjs';
import {isPasswordField, maskTypedValue, storedActionValue} from '../src/recorder/mask.mjs';
import {accessibilitySnapshot, accessibleName, roleOf, elementStates} from '../src/recorder/a11y.mjs';
import {describeAction, describeTarget} from '../src/recorder/describe.mjs';
import {buildRrwebOptions, createCaptureController} from '../src/recorder/capture.mjs';
import {isWatchOrigin, WATCH_CONTENT_MATCHES, WATCH_HOST_PERMISSIONS, WATCH_ORIGINS} from '../src/recorder/constants.mjs';
import {createElement, mountDocument} from './dom-mock.mjs';

const profile = JSON.parse(readFileSync(new URL('../local-profile.json', import.meta.url)));
const watchSender = (overrides = {}) => ({
  id: profile.extensionId,
  url: 'http://127.0.0.1:8765/openemr-watch.html',
  tab: {id: 7, url: 'http://127.0.0.1:8765/openemr-watch.html'},
  frameId: 0,
  ...overrides,
});

test('nothing captures until consent is accepted', () => {
  const session = createSession();
  assert.equal(session.state, STATES.NEEDS_CONSENT);
  assert.equal(mayCapture(session), false);
  session.pause();
  assert.equal(session.state, STATES.NEEDS_CONSENT);
  session.resume();
  assert.equal(session.state, STATES.NEEDS_CONSENT);
  assert.equal(session.acceptConsent(), STATES.RECORDING);
  assert.equal(mayCapture(session), true);
});

test('mutation fence: inverting consent would record early — mayCapture stays false before accept', () => {
  const worker = createWatchWorker({extensionId: profile.extensionId});
  const sender = watchSender();
  assert.equal(worker.ingest({watch: true, t: 'rr', events: [{type: 3}]}, sender).ignored, true);
  assert.equal(worker.bucketFor(7, 'http://127.0.0.1:8765').rr.length, 0);
  assert.equal(worker.ingest({watch: true, t: 'act', a: {type: 'click'}}, sender).ignored, true);
  assert.equal(worker.bucketFor(7, 'http://127.0.0.1:8765').acts.length, 0);
  worker.ingest({watch: true, t: 'watch-control', action: 'accept'}, sender);
  assert.equal(worker.ingest({watch: true, t: 'act', a: {type: 'click', ts: 1}}, sender).ok, true);
  assert.equal(worker.bucketFor(7, 'http://127.0.0.1:8765').acts.length, 1);
});

test('pause stops DOM and action capture; resume restarts; state is visible via snapshot', () => {
  const worker = createWatchWorker({extensionId: profile.extensionId});
  const sender = watchSender();
  worker.ingest({watch: true, t: 'watch-control', action: 'accept'}, sender);
  const bucket = worker.bucketFor(7, 'http://127.0.0.1:8765');
  assert.deepEqual(bucket.session.snapshot(), {state: STATES.RECORDING, capturing: true});
  worker.ingest({watch: true, t: 'act', a: {type: 'click', ts: 1}}, sender);
  const afterPause = worker.ingest({watch: true, t: 'watch-control', action: 'pause'}, sender);
  assert.deepEqual(afterPause, {state: STATES.PAUSED, capturing: false, storage: 'memory'});
  const before = {rr: bucket.rr.length, acts: bucket.acts.length};
  worker.ingest({watch: true, t: 'rr', events: [{type: 3}]}, sender);
  worker.ingest({watch: true, t: 'act', a: {type: 'click', ts: 2}}, sender);
  assert.equal(bucket.rr.length, before.rr);
  assert.equal(bucket.acts.length, before.acts);
  worker.ingest({watch: true, t: 'watch-control', action: 'resume'}, sender);
  assert.equal(bucket.session.capturing, true);
  worker.ingest({watch: true, t: 'rr', events: [{type: 2}]}, sender);
  assert.equal(bucket.rr.length, before.rr + 1);
});

test('password fields are never stored; typed values are masked', () => {
  const password = createElement('input', {type: 'password', value: 'invented-secret'});
  const text = createElement('input', {type: 'text', value: 'Morgan Example'});
  assert.equal(isPasswordField(password), true);
  assert.equal(isPasswordField(text), false);
  assert.deepEqual(maskTypedValue('Morgan Example'), {masked: true, length: 14});
  assert.equal(storedActionValue('type', password, 'invented-secret'), null);
  assert.deepEqual(storedActionValue('type', text, 'Morgan Example'), {masked: true, length: 14});
  assert.ok(!JSON.stringify(storedActionValue('type', text, 'Morgan Example')).includes('Morgan'));
});

test('emitted actions never include typed text or password values, including Enter', () => {
  const text = createElement('input', {
    type: 'text', value: 'Morgan Example', 'aria-label': 'Name', id: 'q',
  });
  const password = createElement('input', {
    type: 'password', value: 'invented-secret', id: 'secret',
  });
  const secrets = ['Morgan Example', 'invented-secret'];

  for (const el of [text, password]) {
    assert.equal(describeTarget(el).element_text, null);
    const {target, a11y} = describeAction(el);
    const typed = {
      type: 'type',
      target,
      a11y,
      value: storedActionValue('type', el, el.value),
      ts: 1,
      viewport: [800, 600],
    };
    const key = {
      type: 'key',
      target,
      a11y,
      value: 'Enter',
      ts: 2,
      viewport: [800, 600],
    };
    for (const action of [typed, key]) {
      const json = JSON.stringify(action);
      for (const secret of secrets) assert.ok(!json.includes(secret), json);
    }
  }

  // Password Enter must not emit through the capture controller.
  const emitted = [];
  const listeners = new Map();
  const session = createSession(STATES.RECORDING);
  const doc = {
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
  };
  const win = {
    document: doc,
    location: {pathname: '/openemr-watch.html', origin: 'http://127.0.0.1:8765'},
    innerWidth: 800,
    innerHeight: 600,
    setInterval() { return 1; },
    clearInterval() {},
  };
  win.top = win;
  createCaptureController({
    window: win,
    session,
    send: message => emitted.push(message),
    isTop: true,
    record: () => () => {},
  }).sync();
  listeners.get('keydown')({isTrusted: true, key: 'Enter', target: password});
  assert.equal(emitted.length, 0);
  listeners.get('keydown')({isTrusted: true, key: 'Enter', target: text});
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].a.type, 'key');
  const json = JSON.stringify(emitted[0]);
  for (const secret of secrets) assert.ok(!json.includes(secret), json);
});

test('rrweb options mask all inputs and contenteditable text', () => {
  const options = buildRrwebOptions(() => {});
  assert.equal(options.maskAllInputs, true);
  assert.equal(typeof options.maskInputFn, 'function');
  assert.match(options.maskTextSelector, /contenteditable/);

  let seen;
  const session = createSession(STATES.RECORDING);
  const doc = {
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    document: doc,
    location: {pathname: '/', origin: 'http://127.0.0.1:8765'},
    innerWidth: 800,
    innerHeight: 600,
    setInterval() { return 1; },
    clearInterval() {},
  };
  win.top = win;
  createCaptureController({
    window: win,
    session,
    send() {},
    isTop: true,
    record(opts) { seen = opts; return () => {}; },
  }).sync();
  assert.equal(seen.maskAllInputs, true);
  assert.equal(typeof seen.maskInputFn, 'function');
  assert.match(seen.maskTextSelector, /contenteditable/);
});

test('accessibility snapshot includes role, name, states, landmarks and form context', () => {
  const legend = createElement('legend', {}, ['Lookup']);
  const input = createElement('input', {
    type: 'text', id: 'q', 'aria-label': 'Name', required: true,
  });
  const fieldset = createElement('fieldset', {}, [legend, input]);
  const form = createElement('form', {'aria-label': 'Invented patient lookup'}, [fieldset]);
  const main = createElement('main', {}, [form]);
  const root = createElement('div', {}, [
    createElement('header', {role: 'banner'}, [createElement('h1', {}, ['Invented OpenEMR'])]),
    main,
  ]);
  mountDocument(root);
  input.parentElement = fieldset;
  fieldset.parentElement = form;
  form.parentElement = main;
  main.parentElement = root;

  assert.equal(roleOf(input), 'textbox');
  assert.equal(accessibleName(input), 'Name');
  assert.equal(elementStates(input).required, true);
  const snap = accessibilitySnapshot(input);
  assert.equal(snap.target.role, 'textbox');
  assert.equal(snap.target.name, 'Name');
  assert.equal(snap.form.legend, 'Lookup');
  assert.equal(snap.form.form_name, 'Invented patient lookup');
  assert.ok(snap.landmarks.some(item => item.role === 'main' || item.role === 'form'));
});

test('watch origins stay loopback or test OpenEMR only (full origin with host:port)', () => {
  assert.deepEqual(WATCH_ORIGINS, [
    'http://127.0.0.1:8765', 'http://localhost:8765', 'http://openemr',
  ]);
  for (const origin of WATCH_ORIGINS) assert.equal(isWatchOrigin(origin), true);
  assert.equal(isWatchOrigin('http://127.0.0.1'), false);
  assert.equal(isWatchOrigin('http://127.0.0.1:80'), false);
  assert.equal(isWatchOrigin('http://example.com'), false);
  assert.equal(isWatchOrigin('https://openemr'), false);
});

test('manifest watch fences: no debugger, no tabs, no all_urls, origin allowlist matches', () => {
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url)));
  assert.ok(!manifest.permissions.includes('debugger'));
  assert.ok(!manifest.permissions.includes('tabs'));
  assert.ok(!manifest.host_permissions.includes('<all_urls>'));
  assert.deepEqual(manifest.host_permissions, [...WATCH_HOST_PERMISSIONS]);
  assert.deepEqual(manifest.content_scripts[0].matches, [...WATCH_CONTENT_MATCHES]);
  assert.equal(manifest.content_scripts[0].all_frames, true);
  assert.equal(manifest.content_scripts[0].run_at, 'document_start');
  assert.ok(!JSON.stringify(manifest).includes('debugger'));
  assert.ok(!JSON.stringify(manifest).includes('captureVisibleTab'));
});

test('watch messages require extension id, tab, allowlisted origin; control only from frame 0', () => {
  const worker = createWatchWorker({extensionId: profile.extensionId});
  assert.equal(worker.ingest({watch: true, t: 'watch-hello'}, {}).state, 'request_refused');
  assert.equal(worker.ingest({watch: true, t: 'watch-hello'}, watchSender({id: 'a'.repeat(32)})).state, 'request_refused');
  assert.equal(worker.ingest({watch: true, t: 'watch-hello'}, watchSender({tab: undefined})).state, 'request_refused');
  assert.equal(worker.ingest({watch: true, t: 'watch-hello'}, watchSender({
    url: 'https://example.com/', tab: {id: 7, url: 'https://example.com/'},
  })).state, 'request_refused');
  assert.equal(worker.ingest({watch: true, t: 'watch-control', action: 'accept'}, watchSender({frameId: 1})).state, 'request_refused');
  assert.equal(worker.ingest({watch: true, t: 'watch-hello'}, watchSender()).state, STATES.NEEDS_CONSENT);
});

test('sessions and buffers are keyed by tabId plus origin and reset on a new tab or origin', () => {
  const worker = createWatchWorker({extensionId: profile.extensionId});
  const a = watchSender({tab: {id: 1, url: 'http://127.0.0.1:8765/a'}, url: 'http://127.0.0.1:8765/a'});
  const b = watchSender({tab: {id: 2, url: 'http://127.0.0.1:8765/b'}, url: 'http://127.0.0.1:8765/b'});
  const c = watchSender({
    tab: {id: 1, url: 'http://localhost:8765/c'}, url: 'http://localhost:8765/c',
  });
  worker.ingest({watch: true, t: 'watch-control', action: 'accept'}, a);
  worker.ingest({watch: true, t: 'act', a: {type: 'click', ts: 1}}, a);
  assert.equal(worker.bucketFor(1, 'http://127.0.0.1:8765').session.state, STATES.RECORDING);
  assert.equal(worker.bucketFor(1, 'http://127.0.0.1:8765').acts.length, 1);
  assert.equal(worker.ingest({watch: true, t: 'watch-hello'}, b).state, STATES.NEEDS_CONSENT);
  assert.equal(worker.ingest({watch: true, t: 'watch-hello'}, c).state, STATES.NEEDS_CONSENT);
  assert.equal(worker.bucketFor(2, 'http://127.0.0.1:8765').acts.length, 0);
  assert.equal(worker.bucketFor(1, 'http://localhost:8765').acts.length, 0);
});

test('mutation fence: removing pause would keep capturing — pause clears capturing flag', () => {
  const session = createSession(STATES.RECORDING);
  assert.equal(mayCapture(session), true);
  session.pause();
  assert.equal(mayCapture(session), false);
  assert.equal(session.state, STATES.PAUSED);
});

test('watch replies carry storage mac-host vs memory from requiresRawSession', () => {
  const macWorker = createWatchWorker({
    extensionId: profile.extensionId,
    requiresRawSession: () => true,
  });
  const memWorker = createWatchWorker({
    extensionId: profile.extensionId,
    requiresRawSession: () => false,
  });
  const sender = watchSender();
  assert.equal(macWorker.ingest({watch: true, t: 'watch-hello'}, sender).storage, 'mac-host');
  assert.equal(memWorker.ingest({watch: true, t: 'watch-hello'}, sender).storage, 'memory');
  assert.equal(
    memWorker.ingest({watch: true, t: 'watch-control', action: 'accept'}, sender).storage,
    'memory',
  );
  assert.equal(
    memWorker.ingest({watch: true, t: 'watch-control', action: 'pause'}, sender).storage,
    'memory',
  );
});

test('rrweb is a runtime dependency from npm (MIT), not a committed bundle', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  assert.equal(pkg.dependencies.rrweb, '2.4.0');
  const license = readFileSync(new URL('../node_modules/rrweb/package.json', import.meta.url));
  assert.match(license.toString(), /"license":\s*"MIT"/);
});

test('expiry, navigation, tab close and replacement discard data and consent', async t => {
  const {WATCH_WINDOW_MS} = await import('../src/recorder/watch-worker.mjs');
  assert.equal(WATCH_WINDOW_MS, 15 * 60 * 1000);
  t.mock.timers.enable({apis: ['setTimeout']});
  const handlers = {};
  const tabs = Object.fromEntries(['onUpdated', 'onRemoved', 'onReplaced'].map(name =>
    [name, {addListener(fn) { handlers[name] = fn; }}]));
  let clock = 0;
  const worker = createWatchWorker({extensionId: profile.extensionId, tabs, now: () => clock});
  const origin = 'http://127.0.0.1:8765';
  const send = (tabId, message) => worker.ingest({watch: true, ...message},
    watchSender({tab: {id: tabId, url: origin}}));
  const seed = id => {
    send(id, {t: 'watch-control', action: 'accept'});
    send(id, {t: 'rr', events: ['INVENTED']});
    send(id, {t: 'act', a: {type: 'click'}});
  };
  for (const id of [1, 2, 3, 4, 5, 6]) seed(id);
  handlers.onUpdated(1, {status: 'loading'});
  handlers.onUpdated(2, {url: origin + '/new'});
  handlers.onRemoved(3);
  handlers.onReplaced(7, 4);
  handlers.onUpdated(5, {status: 'complete'});
  assert.equal(send(5, {t: 'act', a: {type: 'focus'}}).ok, true);
  for (const id of [1, 2, 3, 4]) {
    assert.deepEqual(worker.dump(id, origin), {state: 'needs_consent', rr: [], acts: []});
    assert.equal(send(id, {t: 'act', a: {type: 'click'}}).ignored, true);
  }
  clock += WATCH_WINDOW_MS;
  // The deadline is enforced even before a delayed timer fires.
  assert.deepEqual(worker.dump(5, origin), {state: 'needs_consent', rr: [], acts: []});
  t.mock.timers.tick(WATCH_WINDOW_MS);
  assert.equal(worker.buckets.has('6\u0000' + origin), false);
  seed(6);
  send(6, {t: 'watch-control', action: 'pause'});
  await send(6, {t: 'watch-control', action: 'stop'});
  assert.deepEqual(worker.dump(6, origin), {state: 'needs_consent', rr: [], acts: []});
  seed(6);
  assert.equal(worker.dump(6, origin).rr.length, 1);
});

test('explicit stop persists via finishSession then discards buffers', async () => {
  const dumps = [];
  const worker = createWatchWorker({
    extensionId: profile.extensionId,
    async finishSession(dump) {
      dumps.push({
        rr: dump.rr.length,
        acts: dump.acts.length,
        typed: JSON.stringify(dump).includes('INVENTED-TYPED'),
      });
      return {stored: true, recipeCount: 1, recipes: [{id: 'recipe-synth-1', created_at: 1}]};
    },
  });
  const sender = watchSender();
  worker.ingest({watch: true, t: 'watch-control', action: 'accept'}, sender);
  worker.ingest({watch: true, t: 'act', a: {type: 'type', value: {masked: true, length: 8}}}, sender);
  worker.ingest({watch: true, t: 'rr', events: [{type: 2}]}, sender);
  const stopped = await worker.ingest({watch: true, t: 'watch-control', action: 'stop'}, sender);
  assert.equal(stopped.state, STATES.NEEDS_CONSENT);
  assert.equal(stopped.recipe.stored, true);
  assert.equal(stopped.recipe.recipeCount, 1);
  assert.deepEqual(dumps, [{rr: 1, acts: 1, typed: false}]);
  assert.deepEqual(worker.dump(7, 'http://127.0.0.1:8765'), {state: 'needs_consent', rr: [], acts: []});
});

test('duplicate stop persists at most once; post-stop events are dropped', async () => {
  let releasePersist;
  const persistGate = new Promise((resolve) => { releasePersist = resolve; });
  const dumps = [];
  const worker = createWatchWorker({
    extensionId: profile.extensionId,
    async finishSession(dump) {
      dumps.push({rr: dump.rr.length, acts: dump.acts.length});
      await persistGate;
      return {stored: true, recipeCount: dumps.length};
    },
  });
  const sender = watchSender();
  worker.ingest({watch: true, t: 'watch-control', action: 'accept'}, sender);
  worker.ingest({watch: true, t: 'act', a: {type: 'click', ts: 1}}, sender);
  worker.ingest({watch: true, t: 'rr', events: [{type: 2}]}, sender);

  const first = worker.ingest({watch: true, t: 'watch-control', action: 'stop'}, sender);
  // While finishSession is awaiting, session must already be non-capturing.
  assert.equal(worker.bucketFor(7, 'http://127.0.0.1:8765')?.session?.capturing, false);
  assert.equal(
    worker.ingest({watch: true, t: 'act', a: {type: 'click', ts: 99}}, sender).ignored,
    true,
  );
  assert.equal(
    worker.ingest({watch: true, t: 'rr', events: [{type: 3}]}, sender).ignored,
    true,
  );

  const second = worker.ingest({watch: true, t: 'watch-control', action: 'stop'}, sender);
  releasePersist();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.state, STATES.NEEDS_CONSENT);
  assert.equal(b.state, STATES.NEEDS_CONSENT);
  assert.equal(dumps.length, 1, 'finishSession must run once');
  assert.deepEqual(dumps[0], {rr: 1, acts: 1});
  assert.equal(a.recipe.stored, true);
  assert.equal(b.recipe.stored, true);
});

test('durable capture waits for custody, drops pending consent on navigation and fails closed on loss', async () => {
  let ready, lost, updated;
  let closeCount = 0;
  let writes = [];
  const tabs = {onUpdated: {addListener(callback) { updated = callback; }}};
  const worker = createWatchWorker({extensionId: profile.extensionId, tabs,
    openRawSession(deadline, onLost) {
      assert.ok(deadline > Date.now());
      lost = onLost;
      return {
        ready: new Promise(resolve => { ready = resolve; }),
        close() { closeCount++; },
        async append(kind, data) { writes.push([kind, data]); },
        async drain() { const rr = writes.flatMap(pair => pair[1]); writes = []; return {rr, acts: []}; },
      };
    },
  });
  const sender = watchSender();
  const send = m => worker.ingest({watch: true, ...m}, sender);
  const accept = () => send({t: 'watch-control', action: 'accept'});
  const record = () => send({t: 'rr', events: [{type: 2}]});
  const first = accept();
  await Promise.resolve();
  assert.equal(record().ignored, true);
  updated(sender.tab.id, {status: 'loading'});
  ready();
  assert.equal((await first).custodyUnavailable, true);
  assert.equal(closeCount, 1);
  const second = accept();
  await Promise.resolve();
  ready();
  assert.equal((await second).state, 'recording');
  assert.equal((await record()).ok, true);
  assert.deepEqual(writes, [['rr', [{type: 2}]]]);
  const origin = new URL(sender.url).origin;
  assert.deepEqual(worker.bucketFor(sender.tab.id, origin).rr, []);
  assert.deepEqual((await worker.dump(sender.tab.id, origin)).rr, [{type: 2}]);
  lost();
  assert.equal(record().ignored, true);
  assert.equal(closeCount, 2);
});

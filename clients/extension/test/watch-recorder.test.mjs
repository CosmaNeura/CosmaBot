import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createSession, STATES, mayCapture} from '../src/recorder/session.mjs';
import {createWatchWorker} from '../src/recorder/watch-worker.mjs';
import {isPasswordField, maskTypedValue, storedActionValue} from '../src/recorder/mask.mjs';
import {accessibilitySnapshot, accessibleName, roleOf, elementStates} from '../src/recorder/a11y.mjs';
import {isWatchHost} from '../src/recorder/watch-content.mjs';
import {createElement, mountDocument} from './dom-mock.mjs';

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
  const worker = createWatchWorker({
    tabs: {captureVisibleTab: async () => 'data:image/jpeg;base64,xx'},
    runtime: {sendMessage() {}},
  });
  assert.equal(worker.ingest({watch: true, t: 'rr', events: [{type: 3}]}).ignored, true);
  assert.equal(worker.buffers.rr.length, 0);
  assert.equal(worker.ingest({watch: true, t: 'act', a: {type: 'click'}}).ignored, true);
  assert.equal(worker.buffers.acts.length, 0);
  worker.control('accept');
  assert.equal(worker.ingest({watch: true, t: 'act', a: {type: 'click', ts: 1}}).ok, true);
  assert.equal(worker.buffers.acts.length, 1);
});

test('pause stops all capture at once; resume restarts; state is visible via snapshot', async () => {
  let shots = 0;
  const worker = createWatchWorker({
    tabs: {captureVisibleTab: async () => { shots++; return 'data:image/jpeg;base64,yy'; }},
    runtime: {sendMessage() {}},
    settleMs: 5,
    minShotGapMs: 0,
  });
  worker.control('accept');
  assert.deepEqual(worker.session.snapshot(), {state: STATES.RECORDING, capturing: true});
  worker.ingest({watch: true, t: 'act', a: {type: 'click', ts: 1}});
  await new Promise(r => setTimeout(r, 20));
  assert.ok(shots >= 1);
  const afterPause = worker.control('pause');
  assert.deepEqual(afterPause, {state: STATES.PAUSED, capturing: false});
  const before = {rr: worker.buffers.rr.length, acts: worker.buffers.acts.length, shots};
  worker.ingest({watch: true, t: 'rr', events: [{type: 3}]});
  worker.ingest({watch: true, t: 'act', a: {type: 'click', ts: 2}});
  await worker.shotNow();
  assert.equal(worker.buffers.rr.length, before.rr);
  assert.equal(worker.buffers.acts.length, before.acts);
  assert.equal(shots, before.shots);
  worker.control('resume');
  assert.equal(worker.session.capturing, true);
  worker.ingest({watch: true, t: 'rr', events: [{type: 2}]});
  assert.equal(worker.buffers.rr.length, before.rr + 1);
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

test('watch hosts stay loopback or test OpenEMR only', () => {
  assert.equal(isWatchHost('127.0.0.1'), true);
  assert.equal(isWatchHost('localhost'), true);
  assert.equal(isWatchHost('openemr'), true);
  assert.equal(isWatchHost('example.com'), false);
  assert.equal(isWatchHost('athenahealth.com'), false);
});

test('manifest watch fences: tabs present, no debugger, no all_urls, loopback matches only', () => {
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url)));
  assert.ok(manifest.permissions.includes('tabs'));
  assert.ok(!manifest.permissions.includes('debugger'));
  assert.ok(!manifest.host_permissions.includes('<all_urls>'));
  assert.deepEqual(manifest.host_permissions, [
    'http://127.0.0.1/*', 'http://localhost/*', 'http://openemr/*',
  ]);
  assert.deepEqual(manifest.content_scripts[0].matches, [
    'http://127.0.0.1/*', 'http://localhost/*', 'http://openemr/*',
  ]);
  assert.equal(manifest.content_scripts[0].all_frames, true);
  assert.equal(manifest.content_scripts[0].run_at, 'document_start');
  assert.ok(!JSON.stringify(manifest).includes('debugger'));
});

test('mutation fence: removing pause would keep capturing — pause clears capturing flag', () => {
  const session = createSession(STATES.RECORDING);
  assert.equal(mayCapture(session), true);
  session.pause();
  assert.equal(mayCapture(session), false);
  assert.equal(session.state, STATES.PAUSED);
});

test('rrweb is a runtime dependency from npm (MIT), not a committed bundle', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  assert.equal(pkg.dependencies.rrweb, '2.4.0');
  const license = readFileSync(new URL('../node_modules/rrweb/package.json', import.meta.url));
  assert.match(license.toString(), /"license":\s*"MIT"/);
});

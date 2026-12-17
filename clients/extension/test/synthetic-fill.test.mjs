import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createExecutor, matchesFixture, preflight, stepsFor, validateSteps} from '../src/executor/fill.mjs';
import {compileRecipe, recipeFromActions} from '../src/scripts/teaching.mjs';
import {createFillWorker} from '../src/approval/worker.mjs';

function harness({yieldTurn, guard = () => true, now = () => 1} = {}) {
  const observed = [];
  const listeners = new Map();
  const field = {slot: 'slot_subject', target: 'Subject', before: '', after: 'Invented', verb: 'set-value'};
  const control = {
    type: 'text', value: '', labels: [{textContent: field.target}], form: null,
    matches: () => false, closest: () => null, checkVisibility: () => true,
    focus: () => observed.push('focus'), dispatchEvent: event => observed.push(event.type)
  };
  const select = {
    ...control, type: 'select-one', labels: [{textContent: 'Category'}],
    options: [{value: 'review', matches: () => false}]
  };
  const document = {
    matches: [control],
    querySelectorAll(selector) { return selector.includes('slot_category') ? [select] : this.matches; },
    addEventListener(name, handler) { listeners.set(name, handler); }
  };
  const grant = {intent: {button: null, fields: [field]}, operation_id: 'fake', attempt: 1, deadline_ms: 10};
  const executor = createExecutor({document, checkGuard: guard, now, yieldTurn});
  return {executor, document, select, control, observed, listeners, grant, field};
}

test('closed executor sets values and selects an enabled option once', async () => {
  const h = harness();
  h.grant.intent.fields.push({slot: 'slot_category', target: 'Category', before: '', after: 'review', verb: 'select-option'});
  assert.equal(await h.executor.run(h.grant), 'succeeded');
  assert.equal(h.control.value, 'Invented');
  assert.equal(h.select.value, 'review');
  assert.deepEqual(h.observed, ['focus', 'input', 'change', 'focus', 'input', 'change']);
  assert.equal(await h.executor.run(h.grant), 'unknown');
  assert.equal(h.observed.length, 6);
});

test('all edits to the target boundary fail before any verb', async () => {
  for (const mutate of [
    h => { h.grant.intent.button = 'Save'; },
    h => { delete h.grant.intent.button; },
    h => { h.field.verb = 'click'; },
    h => { h.field.slot = '__proto__'; },
    h => { h.control.value = 'changed manually'; },
    h => { h.control.labels = []; },
    h => { h.document.matches.push({...h.control}); },
    h => { h.control.checkVisibility = () => false; },
    h => { h.control.readOnly = true; },
    h => { h.control.form = {}; },
    h => { h.control.matches = () => true; },
    h => { h.control.closest = () => ({}); },
    ...['Sign', 'EPCS', 'Password', 'MFA', 'Send'].map(label => h => { h.control.labels[0].textContent = label; }),
    h => { h.control.type = 'password'; },
    h => { h.grant.deadline_ms = 1; }
  ]) {
    const h = harness();
    mutate(h);
    assert.equal(await h.executor.run(h.grant), 'failed');
    assert.deepEqual(h.observed, []);
  }
  const h = harness({guard: () => false});
  assert.equal(await h.executor.run(h.grant), 'failed');
  assert.equal(preflight(h.document, h.grant.intent, undefined), null);
});

test('guard drift, trusted input, replaced targets, kill and expiry after focus are unknown', async () => {
  for (const interrupt of [
    h => h.listeners.get('keydown')({isTrusted: true}),
    h => h.listeners.get('pointerdown')({isTrusted: true}),
    h => h.executor.pause(),
    h => h.executor.kill(),
    h => { h.document.matches = [{...h.control}]; },
    h => { h.grant.deadline_ms = 1; },
    h => { h.valid = false; }
  ]) {
    const h = harness({yieldTurn: async () => interrupt(h), guard: () => h.valid});
    h.valid = true;
    assert.equal(await h.executor.run(h.grant), 'unknown');
    assert.deepEqual(h.observed, ['focus']);
    assert.equal(h.control.value, '');
  }
  const h = harness({yieldTurn: async () => h.listeners.get('keydown')({isTrusted: false})});
  assert.equal(await h.executor.run(h.grant), 'succeeded');
  h.executor.kill();
  assert.equal(await h.executor.run({...h.grant, attempt: 2}), 'unknown');
});

test('only an exact, top-level extension fixture is eligible', () => {
  const extensionOrigin = 'chrome-extension://invented';
  const page = {location: {href: extensionOrigin + '/fill-fixture.html'},
    document: {documentElement: {dataset: {fixture: 'cosmabot-synthetic-fill'}}}};
  page.top = page;
  assert(matchesFixture(page, extensionOrigin));
  for (const url of ['http://openemr/fill-fixture.html', 'http://localhost:8765/fill-fixture.html',
    extensionOrigin + '/panel.html', extensionOrigin + '/fill-fixture.html?demo=1']) {
    page.location.href = url;
    assert(!matchesFixture(page, extensionOrigin));
  }
  page.location.href = extensionOrigin + '/fill-fixture.html';
  page.top = {};
  assert(!matchesFixture(page, extensionOrigin));
  page.top = page;
  delete page.document.documentElement.dataset.fixture;
  assert(!matchesFixture(page, extensionOrigin));
});

test('recipe compiler permits 25 expanded steps and rejects the 26th and unsupported steps', async () => {
  const focus = {slot: 'slot_subject', kind: 'focus', value: 'Invented value to discard'};
  const actions = [...Array(18).fill(focus), {slot: 'slot_subject', kind: 'type', typed: 'Invented input'},
    {slot: 'slot_category', kind: 'focus'}, {slot: 'slot_category', kind: 'select'}];
  const recipe = recipeFromActions(actions);
  assert(!JSON.stringify(recipe).includes('Invented'));
  const script = await compileRecipe(recipe);
  assert.equal(script.steps.length, 25);
  assert.match(script.digest, /^[0-9a-f]{64}$/);
  assert.equal(await compileRecipe(recipeFromActions([focus, ...actions])), null);
  for (const kind of ['click', 'navigate', 'unknown']) {
    assert.equal(await compileRecipe(recipeFromActions([{...focus, kind}, ...actions])), null);
  }
  assert(!validateSteps([{slot: 'slot_subject', action: 'click'}], [{slot: 'slot_subject', verb: 'set-value'}]));
  assert.deepEqual(stepsFor({fields: [{slot: 'slot_subject', verb: 'set-value'}]}).map(step => step.action),
    ['focus', 'set-value', 'input', 'change']);
});

test('worker refuses an untrusted sender and remembers the kill on a new worker', async () => {
  const values = {};
  let callCount = 0;
  const deps = {
    extensionOrigin: 'chrome-extension://invented', extensionId: 'invented',
    allowedPanel: sender => sender?.panel === true,
    tabs: {}, storage: {get: async () => values, set: async value => Object.assign(values, value)},
    api: async () => { callCount++; return {state: 'available'}; }
  };
  const worker = createFillWorker(deps);
  assert.equal((await worker.request({action: 'probe'}, null)).state, 'refused');
  assert.equal(callCount, 0);
  assert.equal((await worker.request({action: 'probe'}, {panel: true})).state, 'available');
  assert.equal((await worker.request({action: 'kill'}, {panel: true})).state, 'killed');
  assert.equal((await createFillWorker(deps).request({action: 'open'}, {panel: true})).state, 'killed');
  assert.equal(callCount, 1);
});

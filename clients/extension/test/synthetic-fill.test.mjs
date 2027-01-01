import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createExecutor, matchesFixture, preflight, stepsFor, validateSteps} from '../src/executor/fill.mjs';
import {createFixtureProtocol, replyOrKill} from '../src/executor/protocol.mjs';
import {attachApprovalPanel} from '../src/approval/panel.mjs';
import {attachTeaching, compileRecipe, recipeFromActions} from '../src/scripts/teaching.mjs';
import {createFillWorker, PRACTICE_CONSUMED_KEY} from '../src/approval/worker.mjs';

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

function workerHarness({
  onApi, onRun, deadline = Date.now() + 1000, timeout = 30, laptopPath = false, logLines = null,
} = {}) {
  const sender = {panel: true};
  const draft = {revisionId: 'revision-1', payloadHash: 'hash-1', fields: []};
  const binding = {revisionId: draft.revisionId, payloadHash: draft.payloadHash};
  const observation = {document: 'fixture-1', before: {}, script_digest: null};
  const grant = {operation_id: 'operation-1', attempt: 1, request_hash: 'request-1', intent: {}, deadline_ms: deadline};
  const calls = [];
  const commands = [];
  const tabUpdates = [];
  const windowUpdates = [];
  const values = {};
  let reply;
  let disconnect;
  const worker = createFillWorker({
    extensionOrigin: 'chrome-extension://invented', extensionId: 'invented', rpcTimeout: timeout,
    laptopPath,
    log: logLines ? (line) => logLines.push(line) : undefined,
    allowedPanel: candidate => candidate?.panel === true,
    tabs: {
      create: async () => ({id: 17}),
      get: async (id) => ({id, windowId: 99, active: false}),
      update: async (id, patch) => { tabUpdates.push({id, ...patch}); },
    },
    windows: {
      update: async (windowId, patch) => { windowUpdates.push({windowId, ...patch}); },
    },
    storage: {
      get: async () => values, set: async data => Object.assign(values, data),
      remove: async key => { delete values[key]; }
    },
    api: async (_path, body) => {
      if (!body) return {state: 'available'};
      calls.push(body);
      const intercepted = await onApi?.(body, grant);
      if (intercepted !== undefined) return intercepted;
      if (body.action === 'propose') return {state: 'ready', draft};
      if (body.action === 'approve') return {grant};
      if (body.action === 'receipt') return {state: body.status};
      if (body.action === 'reconcile') return {state: 'unknown'};
      assert.fail(body.action);
    }
  });
  const port = {
    name: 'synthetic-fill-fixture',
    sender: {id: 'invented', url: 'chrome-extension://invented/fill-fixture.html', frameId: 0, tab: {id: 17}},
    onMessage: {addListener: listener => { reply = listener; }},
    onDisconnect: {addListener: listener => { disconnect = listener; }},
    postMessage(message) {
      commands.push(message.command);
      if (message.command === 'observe') reply({id: message.id, result: observation});
      if (message.command === 'run') {
        assert.equal(message.grant, grant);
        assert.equal(message.revisionId, draft.revisionId);
        assert.equal(message.payloadHash, draft.payloadHash);
        if (onRun) onRun(disconnect);
        else reply({id: message.id, result: 'succeeded'});
      }
    }
  };
  async function prepare() {
    assert.equal((await worker.request({action: 'open'}, sender)).state, 'fixture_open');
    for (const change of [{frameId: 1}, {id: 'other'}, {tab: {id: 18}}, {url: 'http://openemr/'}]) {
      worker.connect({...port, sender: {...port.sender, ...change}});
      assert.equal(reply, undefined);
    }
    worker.connect(port);
    assert.equal((await worker.request({action: 'open'}, sender)).state, 'ready');
  }
  return {
    prepare, request: message => worker.request(message, sender), binding, calls, commands,
    tabUpdates, windowUpdates, values, worker,
  };
}

test('the panel worker requires the displayed revision, owns the fixture port, and reports the exact F-8 receipt', async () => {
  const h = workerHarness();
  await h.prepare();
  assert.equal((await h.request({action: 'approve', revisionId: 'stale', payloadHash: 'hash-1'})).state, 'refused');
  assert.equal((await h.request({action: 'approve', revisionId: 'revision-1', payloadHash: 'stale'})).state, 'refused');
  assert.deepEqual(h.commands, ['observe']);
  assert.equal((await h.request({action: 'approve', ...h.binding})).state, 'succeeded');
  assert.deepEqual(h.commands, ['observe', 'observe', 'run']);
  assert.deepEqual(h.calls.at(-1), {action: 'receipt', revision_id: 'revision-1', payload_hash: 'hash-1',
    operation_id: 'operation-1', request_hash: 'request-1', attempt: 1, status: 'succeeded'});
});

const flush = () => new Promise(resolve => setImmediate(resolve));

test('pause while claiming stops a late grant and a denied retry cannot execute', async () => {
  let releaseClaim;
  const h = workerHarness({onApi: (body, grant) => {
    if (body.action === 'approve') return new Promise(resolve => { releaseClaim = () => resolve({grant}); });
    if (body.action === 'retry') return null;
  }});
  await h.prepare();
  assert.equal((await h.request({action: 'retry', ...h.binding})).state, 'refused');
  assert(!h.commands.includes('run'));
  const approval = h.request({action: 'approve', ...h.binding});
  await flush();
  assert.equal((await h.request({action: 'pause'})).state, 'paused');
  releaseClaim();
  assert.equal((await approval).state, 'paused');
  assert(!h.commands.includes('run'));
  assert.equal(h.calls.at(-1).status, 'failed');
});

test('run timeout and disconnect pause before settling through expiry without a second grant', async () => {
  for (const disconnect of [false, true]) {
    const deadline = Date.now() + 35;
    const h = workerHarness({deadline, timeout: 5, onRun: close => { if (disconnect) close(); },
      onApi: body => { if (body.action === 'reconcile') assert(Date.now() >= deadline); }});
    await h.prepare();
    assert.equal((await h.request({action: 'approve', ...h.binding})).state, 'unknown');
    // Pairing-off / server-grant path: identical command order to main@23ec768d.
    assert.deepEqual(h.commands, ['observe', 'observe', 'run', 'pause']);
    assert.equal(h.calls.at(-1).action, 'reconcile');
    assert.equal(h.calls.filter(call => call.action === 'approve').length, 1);
    assert(!h.calls.some(call => call.action === 'receipt'));
  }
});

test('pairing off: timeout is a strict no-op for tab focus, reset, and new logs', async () => {
  // Mutation: call activateFixtureTab / abandonFormFill on server path, or ungate
  // fill_refused / clearLaptopPracticeMark → fails. Command order must match main@23ec768d.
  const logLines = [];
  const deadline = Date.now() + 35;
  const h = workerHarness({
    laptopPath: false,
    deadline,
    timeout: 5,
    logLines,
    onRun: () => {},
    onApi: (body) => { if (body.action === 'reconcile') assert(Date.now() >= deadline); },
  });
  await h.prepare();
  h.tabUpdates.length = 0;
  h.windowUpdates.length = 0;
  logLines.length = 0;
  // Stale approve hits refuse(); pairing-off must not emit fill_refused console lines.
  assert.equal((await h.request({action: 'approve', revisionId: 'stale', payloadHash: 'hash-1'})).state, 'refused');
  assert.equal(logLines.some((line) => line.event === 'fill_refused'), false);
  logLines.length = 0;
  assert.equal((await h.request({action: 'approve', ...h.binding})).state, 'unknown');
  assert.deepEqual(h.commands, ['observe', 'observe', 'run', 'pause']);
  assert.equal(h.commands.includes('reset'), false);
  assert.equal(h.tabUpdates.some((row) => row.active === true), false);
  assert.equal(h.windowUpdates.some((row) => row.focused === true), false);
  assert.equal(logLines.some((line) => line.event === 'fill_form_reset'), false);
  assert.equal(logLines.some((line) => line.event === 'fill_tab_activated'), false);
  assert.equal(logLines.some((line) => line.event === 'fill_refused'), false);
  // Seed a practice mark: Kill must leave it alone when pairing is off.
  h.values[PRACTICE_CONSUMED_KEY] = true;
  await h.request({action: 'kill'});
  assert.equal(h.values[PRACTICE_CONSUMED_KEY], true);
  // Source gates: activateFixtureTab / abandonFormFill must check laptopPath.
  const {readFile} = await import('node:fs/promises');
  const workerSrc = await readFile(new URL('../src/approval/worker.mjs', import.meta.url), 'utf8');
  assert.match(workerSrc, /async function activateFixtureTab\(\) \{\s*if \(laptopPath !== true/);
  assert.match(workerSrc, /function abandonFormFill\([^)]*\) \{\s*if \(laptopPath !== true\) return;/);
});

test('script dry run is single-use and bound to revision, payload, digest and user input', async () => {
  const draft = {revisionId: 'rev', payloadHash: 'hash', scriptDigest: 'script', fields: []};
  const run = {command: 'run', revisionId: 'rev', payloadHash: 'hash', grant: {intent: {script_digest: 'script'}}};
  let calls = 0;
  let proofOK = true;
  const protocol = createFixtureProtocol({
    observe: () => ({document: 'fixture', encounter: {}, before: {}}),
    script: async () => ({digest: 'script', steps: ['invented-sentinel']}),
    check: () => proofOK,
    executor: {run: async (grant, steps) => {
      assert.equal(grant, run.grant);
      assert.deepEqual(steps, ['invented-sentinel']);
      calls++;
      return 'succeeded';
    }, pause() {}},
    capturing: () => false
  });
  assert.equal(await protocol.handle(run), 'failed');
  for (const invalid of [
    {...run, revisionId: 'other'}, {...run, payloadHash: 'other'},
    {...run, grant: {intent: {script_digest: 'other'}}}
  ]) {
    await protocol.handle({command: 'observe', draft});
    assert.equal(await protocol.handle(invalid), 'failed');
  }
  await protocol.handle({command: 'observe', draft});
  protocol.invalidate();
  assert.equal(await protocol.handle(run), 'failed');
  await protocol.handle({command: 'observe', draft});
  await protocol.handle({command: 'pause'});
  assert.equal(await protocol.handle(run), 'failed');
  proofOK = false;
  assert.equal(await protocol.handle({command: 'observe', draft}), null);
  assert.equal(await protocol.handle(run), 'failed');
  proofOK = true;
  assert(await protocol.handle({command: 'observe', draft}));
  assert.equal(await protocol.handle(run), 'succeeded');
  assert.equal(await protocol.handle(run), 'failed');
  assert.equal(calls, 1);
});

function mockElement() {
  const handlers = {};
  return {
    handlers, children: [], hidden: false, disabled: false, textContent: '',
    addEventListener(name, listener) { handlers[name] = listener; },
    append(...children) { this.children.push(...children); },
    replaceChildren() { this.children.length = 0; },
    setAttribute() {}
  };
}

test('a page without an approval section creates no UI or fill request', async () => {
  const document = {
    querySelector(selector) {
      assert.equal(selector, '#fill-approval');
      return null;
    },
    createElement: () => assert.fail('approval UI must remain absent')
  };
  const sent = [];
  const refresh = attachApprovalPanel(document, message => { sent.push(message); });
  await refresh?.();
  assert.equal(refresh, undefined);
  assert.deepEqual(sent, []);
});

test('panel ignores untrusted clicks and late responses after Take over', async () => {
  const controls = Object.fromEntries(['open', 'approve', 'edit', 'save', 'reject', 'retry', 'pause', 'takeover', 'kill']
    .map(fill => [fill, {...mockElement(), dataset: {fill}}]));
  const fields = mockElement();
  const status = mockElement();
  const draft = {revisionId: 'rev', payloadHash: 'hash', fields: [{target: 'Subject', before: '', after: '<example>', source: 'Invented'}]};
  const section = {querySelector: selector => selector === '#fill-fields' ? fields : status,
    querySelectorAll: () => Object.values(controls)};
  const sent = [];
  let resolveApproval;
  const refresh = attachApprovalPanel({querySelector: () => section, createElement: mockElement}, async message => {
    sent.push(message);
    if (message.action === 'probe') return {state: 'ready', draft};
    if (message.action === 'takeover') return {state: 'manual'};
    return new Promise(resolve => { resolveApproval = resolve; });
  });
  await refresh();
  assert.deepEqual(sent, [{type: 'synthetic-fill', action: 'probe'}]);
  assert.equal(controls.approve.hidden, false);
  assert.equal(fields.children[0].children[1].textContent, '(empty) → <example>');
  controls.approve.handlers.click({isTrusted: false});
  assert.equal(sent.length, 1);
  controls.approve.handlers.click({isTrusted: true});
  assert.deepEqual(sent.at(-1), {type: 'synthetic-fill', action: 'approve', revisionId: 'rev', payloadHash: 'hash'});
  controls.takeover.handlers.click({isTrusted: true});
  await flush();
  resolveApproval({state: 'succeeded'});
  await flush();
  assert.equal(status.textContent, 'You have control of the fixture.');
});

test('teaching uses consent and persists only the stripped structure; unsupported controls discard the lesson', async () => {
  const nodes = Object.fromEntries(['teach', 'finish', 'discard', 'teaching-status'].map(id => [id, mockElement()]));
  const global = {};
  const values = {};
  const document = {querySelector: selector => nodes[selector.slice(1)],
    addEventListener: (name, handler) => { global[name] = handler; }};
  const lesson = attachTeaching(document, () => true, {get: async () => values, set: async data => Object.assign(values, data)});
  const event = (slot, type) => ({isTrusted: true, type,
    target: {dataset: {slot}, value: 'Private-looking invented text', closest: () => null}});
  global.change(event('slot_subject', 'change'));
  nodes.teach.handlers.click({isTrusted: false});
  assert(!lesson.capturing());
  nodes.teach.handlers.click({isTrusted: true});
  global.click(event('slot_unknown', 'click'));
  assert(!lesson.capturing());
  assert.deepEqual(values, {});
  nodes.teach.handlers.click({isTrusted: true});
  for (const slot of ['slot_subject', 'slot_category']) {
    global.focusin(event(slot, 'focusin'));
    global.change(event(slot, 'change'));
  }
  await nodes.finish.handlers.click({isTrusted: true});
  assert.match(nodes['teaching-status'].textContent, /^Saved recipe/);
  assert(!JSON.stringify(values).includes('Private-looking'));
  const {recipe} = values.syntheticFillLesson;
  assert.equal(recipe.screens[0].url_pattern, '/');
  assert.deepEqual(recipe.actions.map(action => action.target.locator.css), ['input', 'input', 'select', 'select']);
  assert.equal((await lesson.script()).steps.length, 8);
});

// --- CB-PROTO-3 Fable follow-up (real fill.mjs / protocol.mjs / fixture helpers) ---

test('H1: stale grant after reset cannot fill or clear busy under the next run', async () => {
  // Mutation: reset() without bumping generation, or finally always clears running → fails.
  const field = {slot: 'slot_subject', target: 'Subject', before: '', after: 'OLD-VALUE', verb: 'set-value'};
  const control = {
    type: 'text', value: '', labels: [{textContent: 'Subject'}], form: null,
    matches: () => false, closest: () => null, checkVisibility: () => true,
    focus() {}, dispatchEvent() {},
  };
  const listeners = new Map();
  let releaseOld;
  let releaseNew;
  let phase = 0;
  const executor = createExecutor({
    document: {
      querySelectorAll: () => [control],
      addEventListener(name, handler) { listeners.set(name, handler); },
    },
    checkGuard: () => true,
    now: () => 1,
    yieldTurn: () => {
      phase += 1;
      if (phase === 1) {
        // Old run suspended after focus, before set-value.
        return new Promise((resolve) => { releaseOld = resolve; });
      }
      if (phase === 2) {
        // New run suspended after focus while still busy.
        return new Promise((resolve) => { releaseNew = resolve; });
      }
      return Promise.resolve();
    },
  });
  const oldPending = executor.run({
    operation_id: 'op-old', attempt: 1, deadline_ms: 10,
    intent: {button: null, fields: [field]},
  });
  await flush();
  assert.equal(typeof releaseOld, 'function');
  // Timed-out Approve: reset while the old run is still in flight.
  executor.reset();
  control.value = '';
  const newPending = executor.run({
    operation_id: 'op-new', attempt: 1, deadline_ms: 10,
    intent: {button: null, fields: [{...field, after: 'NEW-VALUE'}]},
  });
  await flush();
  assert.equal(typeof releaseNew, 'function');
  // Wake the stale run; it must abort without landing OLD-VALUE.
  releaseOld();
  assert.equal(await oldPending, 'unknown');
  assert.notEqual(control.value, 'OLD-VALUE');
  // Stale finally must not clear busy: a third run is refused, and onInput
  // pause is still armed (trusted keydown would pause the live run).
  assert.equal(await executor.run({
    operation_id: 'op-third', attempt: 1, deadline_ms: 10,
    intent: {button: null, fields: [{...field, after: 'THIRD'}]},
  }), 'unknown');
  assert.equal(typeof listeners.get('keydown'), 'function');
  releaseNew();
  assert.equal(await newPending, 'succeeded');
  assert.equal(control.value, 'NEW-VALUE');
  // Both reset() and run() must bump the generation token (belt-and-suspenders).
  const {readFile} = await import('node:fs/promises');
  const fillSrc = await readFile(new URL('../src/executor/fill.mjs', import.meta.url), 'utf8');
  assert.match(fillSrc, /function reset\(\)[\s\S]*?runGeneration\+\+/);
  assert.match(fillSrc, /const myGeneration = \+\+runGeneration/);
  assert.equal(
    (fillSrc.match(/runGeneration\+\+|\+\+runGeneration/g) || []).length,
    2,
    'reset() and run() must each bump the generation token',
  );
});

test('M1: real reset() and protocol reset branch are required', async () => {
  // Mutation: empty reset() body → second run stays refused / race fails.
  const field = {slot: 'slot_subject', target: 'Subject', before: '', after: 'Invented', verb: 'set-value'};
  const control = {
    type: 'text', value: '', labels: [{textContent: 'Subject'}], form: null,
    matches: () => false, closest: () => null, checkVisibility: () => true,
    focus() {}, dispatchEvent() {},
  };
  const document = {querySelectorAll: () => [control], addEventListener() {}};
  let release;
  let phase = 0;
  const executor = createExecutor({
    document,
    checkGuard: () => true,
    now: () => 1,
    yieldTurn: () => {
      phase += 1;
      if (phase === 1) return new Promise((resolve) => { release = resolve; });
      return Promise.resolve();
    },
  });
  const first = executor.run({
    operation_id: 'm1-a', attempt: 1, deadline_ms: 10,
    intent: {button: null, fields: [field]},
  });
  await flush();
  executor.reset();
  control.value = '';
  const second = executor.run({
    operation_id: 'm1-b', attempt: 1, deadline_ms: 10,
    intent: {button: null, fields: [{...field, after: 'Next'}]},
  });
  release();
  assert.equal(await first, 'unknown');
  assert.equal(await second, 'succeeded');
  assert.equal(control.value, 'Next');

  // Mutation: delete protocol.mjs reset branch → handle('reset') never calls executor.reset.
  let resetCalls = 0;
  const protocol = createFixtureProtocol({
    observe: () => ({document: 'd', encounter: {}, before: {}}),
    script: async () => null,
    check: () => true,
    executor: {
      run: async () => 'succeeded',
      pause() {},
      kill() {},
      reset() { resetCalls += 1; },
    },
    capturing: () => false,
  });
  await protocol.handle({command: 'reset'});
  assert.equal(resetCalls, 1, 'protocol reset branch must call executor.reset');
});

test('M3: replyOrKill sticky-kills when postMessage fails (never reset)', () => {
  // Mutation: catch calls executor.reset() instead of kill() → fails.
  const calls = [];
  const executor = {
    kill() { calls.push('kill'); },
    reset() { calls.push('reset'); },
  };
  const port = {
    postMessage() { throw new Error('port gone'); },
  };
  replyOrKill(port, 7, 'succeeded', executor);
  assert.deepEqual(calls, ['kill']);
});

test('M1/H2: fixture.mjs gates onState on pairing and uses replyOrKill (not reset)', async () => {
  // Mutation: remove isDesktopPairingEnabled gate, or catch → executor.reset() in fixture → fails.
  const {readFile} = await import('node:fs/promises');
  const source = await readFile(new URL('../src/executor/fixture.mjs', import.meta.url), 'utf8');
  assert.match(source, /isDesktopPairingEnabled\s*\(/);
  assert.match(source, /isDesktopPairingEnabled\(\)\s*\?/);
  assert.match(source, /onState:\s*publishState/);
  assert.match(source, /replyOrKill\s*\(/);
  assert.equal(/catch\s*\{[^}]*executor\.reset\s*\(/.test(source), false);
  assert.match(source, /import\s*\{[^}]*replyOrKill[^}]*\}\s*from\s*'\.\/protocol\.mjs'/);
});

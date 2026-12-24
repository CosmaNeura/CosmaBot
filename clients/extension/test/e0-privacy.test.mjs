/**
 * Gate E0 (privacy) evidence that Linux can produce. Invented data only.
 * Verdict sheet: docs/cosmabot/e0-privacy-verdict.md
 */
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {test} from 'node:test';
import {createFillWorker} from '../src/approval/worker.mjs';
import {approveChartFieldReview, patientGuardTokenFor, prepareChartFieldReview, previewChartFieldPayload,
  releaseApprovedChartPayload} from '../src/chart/index.mjs';
import {createExecutor} from '../src/executor/fill.mjs';
import {createFixtureProtocol} from '../src/executor/protocol.mjs';
import {bannerHostId} from '../src/recorder/banner.mjs';
import {createWatchWorker} from '../src/recorder/watch-worker.mjs';
import {createMemoryPersist, createStubEmbedder, ingestRecipe, ingestWatchSession,
  openRecipeStore} from '../src/recipes/index.mjs';
import {recipeFromActions} from '../src/scripts/teaching.mjs';
import {createElement, createInteractiveDocument, shadowOf} from './dom-mock.mjs';
import {buildTypingSession, PAGE_PHI_SECRETS, TYPED_SECRETS} from './fixtures/openemr-watch-session.mjs';
import {initSqlJs, wasmBinary} from './sqljs.mjs';

// rrweb needs a real DOM. Stand in for the package only, so the shipped wiring
// from banner to recorder to worker runs unchanged and page batches are visible.
globalThis.e0Rrweb = {emit: null};
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== 'rrweb') return next(specifier, context);
    const source = `export function record({emit}) {
      globalThis.e0Rrweb.emit = emit;
      return () => { globalThis.e0Rrweb.emit = null; };
    }`;
    return {url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true};
  },
});
const {bootWatchContent} = await import('../src/recorder/watch-content.mjs');
hooks.deregister();

const flush = () => new Promise(resolve => setImmediate(resolve));

// --- Criterion 1: 0 typed values and 0 PHI in 100% of stored recipes ---

// Written out here, not imported, so widening a product list fails this test.
const ROLES = 'banner button checkbox combobox dialog form grid gridcell heading link list listbox listitem main menu menuitem navigation option radio region row search searchbox spinbutton switch tab table tablist tabpanel textbox toolbar'.split(' ');
const TAGS = 'a article aside body button div fieldset footer form h1 h2 h3 header html img input label legend li main nav ol option p section select span table tbody td textarea th thead tr ul'.split(' ');
const ROUTES = ['/', '/openemr-watch.html', '/schedule.html', '/find', '/chart/view',
  '/patient/{id}/chart', '/openemr/interface/patient_file/{id}/summary'];
const FIXED = {
  'trigger.kind': ['screen', 'user_action', 'show_me_once'],
  'actions.kind': ['click', 'focus', 'type', 'select', 'navigate'],
  'outcome.signal': ['saved', 'staged', 'abandoned', 'unknown'],
};

/** Every string a stored recipe holds that is not one of the fixed structural words. */
function unexpectedStrings(node, path = []) {
  if (Array.isArray(node)) return node.flatMap(item => unexpectedStrings(item, path));
  if (node && typeof node === 'object') {
    return Object.entries(node).flatMap(([key, value]) => unexpectedStrings(value, [...path, key]));
  }
  if (typeof node !== 'string') return [];
  const key = path.at(-1);
  const where = path.join('.');
  const ok = key === 'role' ? ROLES.includes(node)
    : key === 'tag' ? TAGS.includes(node)
      : key === 'css' ? node.split(' > ').every(tag => TAGS.includes(tag))
        : key === 'url_pattern' ? ROUTES.includes(node) || /^(\/\{id\})+$/.test(node)
          : key === 'title' ? node === ''
            : FIXED[where]?.includes(node) === true;
  return ok ? [] : [`${where}=${node}`];
}

function stringLeaves(node, path = []) {
  if (typeof node === 'string') return [path];
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) => stringLeaves(value, [...path, key]));
}

function objectPaths(node, path = []) {
  if (!node || typeof node !== 'object') return [];
  const here = Array.isArray(node) ? [] : [path];
  return [...here, ...Object.entries(node).flatMap(([key, value]) => objectPaths(value, [...path, key]))];
}

const at = (node, path) => path.reduce((value, key) => value[key], node);

// A bare lower-case word looks like a role or a tag, so pattern checks alone miss it.
const CANARIES = ['zqcanary', 'Zqcanary Testperson DOB 1984-03-17 MRN 99102 zqcanary@example.test',
  'http://127.0.0.1:8765/patient/zqcanary/chart?name=zqcanary#zqcanary',
  'input[name="zqcanary"] > zqcanary'];

test('E0-1: every stored recipe holds only fixed structural words, whichever field the page text arrives in', async t => {
  const persist = createMemoryPersist();
  const store = await openRecipeStore({initSqlJs, wasmBinary, persist});
  t.after(() => store.close());
  const embedder = createStubEmbedder();
  let stored = 0;
  const count = result => { stored += result.stored === true ? 1 : 0; return result.stored; };

  // Clean arms: the OpenEMR watch session and the show-me-once lesson must be stored.
  assert.equal(count(await ingestWatchSession({dump: buildTypingSession(), store, embedder})), true);
  const lesson = recipeFromActions([
    {slot: 'slot_subject', kind: 'type'}, {slot: 'slot_category', kind: 'select'},
  ]);
  assert.equal(count(await ingestRecipe({recipe: lesson, store, embedder})), true);

  // Hostile arms: put each canary into every string field in turn, then add
  // unknown fields to every object. Refusing to store is fine; leaking is not.
  const sources = [
    {make: buildTypingSession, save: dump => ingestWatchSession({dump, store, embedder})},
    {make: () => structuredClone(lesson), save: recipe => ingestRecipe({recipe, store, embedder})},
  ];
  for (const {make, save} of sources) {
    const leaves = stringLeaves(make());
    assert.ok(leaves.length > 10);
    let kept = 0;
    for (const canary of CANARIES) {
      for (const path of leaves) {
        const hostile = make();
        at(hostile, path.slice(0, -1))[path.at(-1)] = canary;
        if (count(await save(hostile))) kept++;
      }
    }
    assert.ok(kept > leaves.length, 'most hostile inputs must reach the store, or the scan proves nothing');
  }
  for (const path of objectPaths(buildTypingSession())) {
    const hostile = buildTypingSession();
    Object.assign(at(hostile, path), {value: 'zqcanary', note: 'zqcanary', patient: {name: 'zqcanary'}});
    count(await ingestWatchSession({dump: hostile, store, embedder}));
  }

  const rows = await store.list();
  assert.equal(rows.length, stored);
  for (const {recipe} of rows) assert.deepEqual(unexpectedStrings(recipe), []);
  const bytes = Buffer.from(await persist.load()).toString('latin1').toLowerCase();
  for (const secret of ['zqcanary', 'testperson', ...TYPED_SECRETS, ...PAGE_PHI_SECRETS]) {
    assert.equal(bytes.includes(secret.toLowerCase()), false, `stored bytes contain ${secret}`);
  }
});

test('E0-1: the recipe scan itself reports planted text in every kind of field', () => {
  const recipe = recipeFromActions([{slot: 'slot_subject', kind: 'type'}]);
  assert.deepEqual(unexpectedStrings(recipe), []);
  for (const path of stringLeaves(recipe)) {
    const planted = structuredClone(recipe);
    at(planted, path.slice(0, -1))[path.at(-1)] = 'zqcanary';
    assert.equal(unexpectedStrings(planted).length, 1, path.join('.'));
  }
  assert.deepEqual(unexpectedStrings({...recipe, extra: 'zqcanary'}), ['extra=zqcanary']);
});

// --- Criterion 2: only the allowlisted chart fields, and the preview shows exactly them ---

// Invented banner values for the chart tests. The subject must give the chart read's patient-guard token.
const CHART_SUBJECT = {names: ['Quillon Marrowby'], datesOfBirth: ['02/03/1961'], recordIds: ['SYN-40417']};
const CHART_TOKEN = patientGuardTokenFor({name: 'Quillon Marrowby', dob: '02/03/1961', pid: 'SYN-40417'});
const chartRead = snapshot => ({ok: true, snapshot, patientGuardToken: CHART_TOKEN});

test('E0-2: chart payload drops extra snapshot, section and item fields and the preview equals what would be sent', () => {
  const extra = {note: 'zqcanary', patient: 'zqcanary', html: '<b>zqcanary</b>', screenshot: 'zqcanary'};
  const section = item => ({state: 'found', items: [{...item, ...extra}], ...extra});
  const snapshot = {
    ...extra,
    meds: section({name: 'Synthorin', dose: '3 units', route: 'oral', frequency: 'daily', status: 'Active'}),
    allergies: section({substance: 'Inventedcillin', reaction: 'rash'}),
    problems: section({name: 'Invented condition', status: 'Active'}),
    lastNote: {state: 'found', note: {text: 'zqcanary', date: null}},
    vitals: {state: 'found', items: [
      {kind: 'BP', value: '120/80', unit: 'mmHg', date: null, ...extra},
      {kind: 'HR', value: 'zqcanary', unit: 'bpm', date: null},
    ]},
  };
  const options = {quotedVitalKinds: ['bp'], subject: CHART_SUBJECT};
  const prepared = prepareChartFieldReview(chartRead(snapshot), options);
  assert.equal(prepared.ok, true, prepared.reason);
  const {review} = prepared;
  const sent = {
    meds: [{name: 'Synthorin', dose: '3 units', route: 'oral', frequency: 'daily', status: 'Active'}],
    allergies: [{substance: 'Inventedcillin', reaction: 'rash'}],
    problems: [{name: 'Invented condition', status: 'Active'}],
    vitals: [{kind: 'BP', value: '120/80', unit: 'mmHg', date: null}],
    held: {meds: 0, allergies: 0, problems: 0, vitals: 0},
  };
  assert.deepEqual(review.sections, sent);
  assert.equal(review.bytes, JSON.stringify(sent));
  assert.equal(review.bytes.includes('zqcanary'), false);
  // The preview lists exactly what the approved release sends, byte for byte.
  const preview = previewChartFieldPayload(chartRead(snapshot), options);
  const {held, ...lists} = sent;
  assert.deepEqual(Object.fromEntries(preview.sections.map(({key, items}) => [key, items])), lists);
  assert.deepEqual(preview.sections.map(({count}) => count), [1, 1, 1, 1]);
  assert.deepEqual(preview.sections.map(section => section.held), [[], [], [], []]);
  assert.equal(preview.payloadHash, review.payloadHash);
  const {approval} = approveChartFieldReview(preview.review, {shownSections: preview.review.sections});
  const out = releaseApprovedChartPayload(approval, {chartRead: chartRead(snapshot), ...options});
  assert.equal(out.ok, true, out.reason);
  assert.equal(out.bytes, review.bytes);
  // A section the reader could not trust sends nothing, even if it carries items.
  for (const key of ['meds', 'allergies', 'problems', 'vitals']) {
    const doubtful = {...snapshot, [key]: {...snapshot[key], state: 'ambiguous'}};
    const doubtfulReview = prepareChartFieldReview(chartRead(doubtful), options).review;
    assert.deepEqual(doubtfulReview.sections[key], []);
    assert.equal(doubtfulReview.sections.held[key], 0);
  }
});

test('E0-2 Finding B: a planted identifier is held with a reason, and only approved bytes can leave', () => {
  const probe = 'Penicillin per daughter Invented Person 555-0142';
  const snapshot = {
    meds: {state: 'found', items: [{name: 'Synthorin', dose: '3 units', route: 'oral', frequency: 'daily', status: 'Active'}]},
    allergies: {state: 'found', items: [{substance: probe, reaction: 'rash'}, {substance: 'Inventedcillin', reaction: 'hives'}]},
    problems: {state: 'empty', items: []},
    lastNote: {state: 'empty', note: null},
    vitals: {state: 'empty', items: []},
  };
  const options = {quotedVitalKinds: [], subject: CHART_SUBJECT};
  const preview = previewChartFieldPayload(chartRead(snapshot), options);
  assert.equal(preview.ok, true, preview.reason);
  const allergies = preview.sections.find(({key}) => key === 'allergies');
  assert.deepEqual(allergies.items, [{substance: 'Inventedcillin', reaction: 'hives'}]);
  assert.deepEqual(allergies.held, [{section: 'allergies', index: 0, field: 'substance', kind: 'phone',
    reason: 'Held: it looks like a phone number.'}]);
  const {review} = preview;
  for (const piece of ['555', 'Invented Person', 'daughter', 'Penicillin']) {
    assert.equal(review.bytes.includes(piece), false, piece);
    assert.equal(JSON.stringify(preview).includes(piece), false, piece);
  }
  assert.equal(JSON.parse(review.bytes).held.allergies, 1);

  // Without an approval, with an approval of something else, or after the chart changed, nothing leaves.
  const release = (approval, snap = snapshot) => releaseApprovedChartPayload(approval, {chartRead: chartRead(snap), ...options});
  assert.deepEqual(release(undefined), {ok: false, reason: 'approval-missing'});
  assert.deepEqual(release({}), {ok: false, reason: 'approval-missing'});
  const edited = structuredClone(review.sections);
  edited.allergies.push({substance: probe, reaction: 'rash'});
  assert.deepEqual(approveChartFieldReview(review, {shownSections: edited}), {ok: false, reason: 'shown-mismatch'});
  const changed = structuredClone(snapshot);
  changed.allergies.items[1].reaction = 'anaphylaxis';
  let {approval} = approveChartFieldReview(review, {shownSections: review.sections});
  assert.deepEqual(release(approval, changed), {ok: false, reason: 'stale'});
  assert.deepEqual(release(approval), {ok: false, reason: 'approval-used'});
  ({approval} = approveChartFieldReview(review, {shownSections: review.sections}));
  const out = release(approval);
  assert.equal(out.ok, true, out.reason);
  assert.equal(out.bytes, review.bytes);
  assert.equal(out.bytes.includes('555'), false);
});

// --- Criterion 5: the consent banner and pause, wired from button to buffer ---

function watchPage(t) {
  const origin = 'http://127.0.0.1:8765';
  const url = `${origin}/openemr-watch.html`;
  const extensionId = 'a'.repeat(32);
  const sender = {id: extensionId, url, tab: {id: 1, url}, frameId: 0};
  const document = createInteractiveDocument();
  const listeners = new Map();
  document.readyState = 'complete';
  document.addEventListener = (type, listener) => listeners.set(type, listener);
  document.removeEventListener = type => listeners.delete(type);
  let sendBatch;
  const window = {document, location: new URL(url), innerWidth: 800, innerHeight: 600,
    setInterval(callback) { sendBatch = callback; return 1; }, clearInterval() { sendBatch = null; }};
  window.top = window;
  let toPage;
  let answerHello;
  const worker = createWatchWorker({extensionId,
    tabs: {sendMessage: async (_tab, message) => toPage(message)}});
  const page = bootWatchContent({window, isTop: true, runtime: {
    onMessage: {addListener(listener) { toPage = listener; }, removeListener() {}},
    sendMessage(message, reply) {
      const answer = () => reply?.(worker.ingest(message, sender));
      if (message.t === 'watch-hello') answerHello = answer;
      else answer();
    },
  }});
  t.after(() => page.stop());
  const banner = selector => shadowOf(document.getElementById(bannerHostId()))
    .querySelector(`[data-cosmabot-watch="${selector}"]`);
  return {
    listeners,
    answerHello: () => answerHello(),
    banner,
    press: (id, isTrusted = true) => banner(id).dispatchEvent(
      {type: 'click', isTrusted, preventDefault() {}, stopPropagation() {}}),
    // Typing and page changes reach the recorder only through hooks it has registered.
    type(value) {
      const input = createElement('input', {type: 'text', value, 'aria-label': 'Name'});
      listeners.get('input')?.({target: input});
      listeners.get('focusout')?.();
      globalThis.e0Rrweb.emit?.({type: 3, data: {text: value}});
      sendBatch?.();
    },
    captured() {
      const {acts, rr} = worker.bucketFor(1, origin);
      assert.equal(acts.length, rr.length);
      return acts.length;
    },
  };
}

test('E0-5: the banner is shown first, only a real Accept starts capture, and Pause stops it', t => {
  const page = watchPage(t);
  // Before the worker has answered, the page must already be asking and not listening.
  assert.equal(page.listeners.size, 0);
  assert.equal(globalThis.e0Rrweb.emit, null);
  assert.ok(page.banner('accept'));
  page.answerHello();
  assert.match(page.banner('status').textContent, /Nothing is recorded until you accept/);
  assert.equal(page.banner('pause'), null);
  page.type('before consent');
  page.press('accept', false);
  page.type('scripted click');
  assert.equal(page.captured(), 0);
  assert.equal(page.listeners.size, 0);

  page.press('accept');
  assert.match(page.banner('status').textContent, /recording/);
  assert.equal(page.banner('accept'), null);
  page.type('while recording');
  assert.equal(page.captured(), 1);

  page.press('pause', false);
  page.type('scripted pause');
  assert.equal(page.captured(), 2);
  page.press('pause');
  assert.match(page.banner('status').textContent, /paused/);
  page.type('while paused');
  assert.equal(page.captured(), 2);
  assert.equal(page.listeners.size, 0);

  page.press('resume');
  page.type('after resume');
  assert.equal(page.captured(), 3);
});

// --- Criterion 6: the kill switch, from the panel request to the page ---

test('E0-6: kill stops a claimed fill before it runs or part-way through, and stays off', async () => {
  for (const when of ['claiming', 'running', 'never']) {
    const session = {};
    const panel = {panel: true};
    const draft = {revisionId: 'revision-1', payloadHash: 'hash-1',
      fields: [{slot: 'slot_subject', target: 'Subject', before: '', after: 'Invented', verb: 'set-value'}]};
    const binding = {revisionId: draft.revisionId, payloadHash: draft.payloadHash};
    const control = {type: 'text', value: '', labels: [{textContent: 'Subject'}], form: null,
      matches: () => false, closest: () => null, checkVisibility: () => true, focus() {}, dispatchEvent() {}};
    const document = {addEventListener() {}, querySelectorAll: () => [control]};
    let worker;
    let turns = 0;
    const calls = [];
    const kill = () => worker.request({action: 'kill'}, panel);
    const executor = createExecutor({document, checkGuard: () => true, now: () => 1, async yieldTurn() {
      if (when === 'running' && ++turns === 1) await kill();
    }});
    const protocol = createFixtureProtocol({observe: () => ({document: 'fixture-1', encounter: {}, before: {}}),
      script: async () => null, check: () => true, executor, capturing: () => false});
    const deps = {
      extensionOrigin: 'chrome-extension://invented', extensionId: 'invented', rpcTimeout: 500,
      allowedPanel: sender => sender?.panel === true,
      tabs: {create: async () => ({id: 17}), update: async () => {}},
      storage: {get: async () => session, set: async data => Object.assign(session, data),
        remove: async key => { delete session[key]; }},
      async api(_path, body) {
        calls.push(body?.action ?? 'status');
        if (!body) return {state: 'available'};
        if (body.action === 'propose') return {state: 'ready', draft};
        if (body.action === 'receipt') return {state: body.status};
        assert.equal(body.action, 'approve');
        if (when === 'claiming') await kill();
        return {grant: {operation_id: 'operation-1', attempt: 1, request_hash: 'request-1', deadline_ms: 10,
          intent: {document: 'fixture-1', button: null, fields: draft.fields, script_digest: null}}};
      },
    };
    worker = createFillWorker(deps);
    let toWorker;
    const port = {name: 'synthetic-fill-fixture',
      sender: {id: 'invented', url: 'chrome-extension://invented/fill-fixture.html', frameId: 0, tab: {id: 17}},
      onMessage: {addListener(listener) { toWorker = listener; }}, onDisconnect: {addListener() {}},
      postMessage(message) { void protocol.handle(message).then(result => toWorker({id: message.id, result})); }};
    await worker.request({action: 'open'}, panel);
    worker.connect(port);
    assert.equal((await worker.request({action: 'open'}, panel)).state, 'ready');
    const outcome = await worker.request({action: 'approve', ...binding}, panel);
    await flush();

    if (when === 'never') {
      assert.equal(outcome.state, 'succeeded');
      assert.equal(control.value, 'Invented');
      continue;
    }
    assert.equal(outcome.state, 'killed', when);
    assert.equal(control.value, '', `${when}: no value may be written after the kill`);
    const before = calls.length;
    // The kill holds in this worker and in a restarted one, and sends nothing.
    for (const next of [worker, createFillWorker(deps)]) {
      for (const action of ['open', 'approve', 'retry', 'pause', 'probe']) {
        assert.equal((await next.request({action, ...binding}, panel)).state, 'killed', `${when}: ${action}`);
      }
    }
    assert.equal(calls.length, before);
  }
});

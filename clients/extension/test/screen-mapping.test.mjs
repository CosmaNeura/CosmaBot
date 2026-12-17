import assert from 'node:assert/strict';
import test from 'node:test';

import {createLoopbackEmbedder} from '../src/recipes/loopback-embedder.mjs';
import {mapScreen} from '../src/understand/map-screen.mjs';

const workRef = 'a'.repeat(32);
const identity = {
  name: 'Invented Lane', dob: [1, 2, 1985].join('/'), patient_id: 'synth-patient-42', visit_id: 'synth-visit-17',
};

function control(label, {
  tag = 'input', type = 'text', role = null, readOnly = false, hidden = false,
  disabled = false, visible = true, width = 20, attrs = {}, form = null,
} = {}) {
  return {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    isConnected: true,
    type,
    readOnly,
    form: form && {getAttribute: () => null, ...form},
    getAttribute: name => ({'aria-label': label, type, role, ...attrs})[name] ?? null,
    matches: selector => selector === ':disabled' && disabled,
    closest: selector => selector.includes('[hidden]') && hidden ? {} : null,
    checkVisibility: () => visible && !hidden,
    getBoundingClientRect: () => ({width, height: 20}),
  };
}

const replies = {
  classify: {kind: 'visit_note', confidence: 0.98},
  map: {confidence: 0.98, assignments: [{slot: 'slot_note', field: 'field_0'}]},
  guard: {verdict: 'clear', confidence: 0.98},
};

function fixture({controls = [control('Notes')], slots = ['slot_note'], model, store, embedder} = {}) {
  const calls = [];
  const document = {querySelectorAll: () => controls};
  document.defaultView = {document};
  const observed = {...identity};
  return {
    observed,
    document,
    controls,
    calls,
    run: (overrides = {}) => mapScreen({
      document, expectedIdentity: identity, workRef, readIdentity: () => observed, slots,
      store: store ?? {list: async () => { calls.push('retrieve'); return []; }},
      model: async (task, data, options) => {
        calls.push(task);
        return model ? model(task, data, options) : replies[task];
      },
      embedder,
      ...overrides,
    }),
  };
}

test('maps a verified screen, retrieves before mapping, and keeps actual targets on device', async () => {
  const subject = fixture();
  const mapped = await subject.run({expectedIdentity: {...identity, name: ' invented  LANE '}});
  assert.equal(mapped.ok, true);
  assert.deepEqual(subject.calls, ['classify', 'retrieve', 'map', 'guard']);
  assert.deepEqual(mapped.targets, [{slot: 'slot_note', element: subject.controls[0]}]);
  assert.deepEqual(mapped.handoff, {
    version: 1,
    work_ref: workRef,
    page_read: {
      patient_id: identity.patient_id,
      visit_id: identity.visit_id,
      screen_kind: 'visit_note',
      tree_shape_hash: mapped.handoff.page_read.tree_shape_hash,
    },
    slots: ['slot_note'],
  });
  assert.match(mapped.handoff.page_read.tree_shape_hash, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(mapped.handoff), /Invented Lane|Notes/);
  assert.equal(JSON.stringify(mapped.handoff).includes(identity.dob), false);
});

test('missing, ambiguous, partial and independently mismatching identities refuse before inference', async () => {
  for (const changes of [
    {name: ''}, {dob: undefined}, {patient_id: ''}, {visit_id: undefined},
    {patient_id: 'synth-other'}, {visit_id: 'synth-other-visit'},
    {name: 'Invented Other'}, {dob: [2, 3, 1985].join('/')},
  ]) {
    const subject = fixture();
    Object.assign(subject.observed, changes);
    assert.equal((await subject.run()).ok, false, JSON.stringify(changes));
    assert.deepEqual(subject.calls, []);
  }
  const subject = fixture();
  assert.equal((await subject.run({readIdentity: () => null})).ok, false);
  assert.equal((await subject.run({expectedIdentity: null})).ok, false);
});

test('only visible writable labelled native controls reach the model', async () => {
  const good = control('Notes', {tag: 'textarea'});
  const observedControls = [];
  const subject = fixture({
    controls: [
      control(null), control('Notes', {disabled: true}), control('Notes', {hidden: true}),
      control('Notes', {readOnly: true}), control('Notes', {role: 'button'}),
      control('Notes', {visible: false}), control('Notes', {width: 0}),
      control('Notes', {type: 'password'}), control('Notes', {type: 'number'}),
      control('Sign'), control('Electronically Sign note'), control('EPCS'),
      control('Notes', {attrs: {type: 'invalid-browser-text-fallback'}}),
      control('Notes', {form: {id: 'MFA'}}), control('One-time code'), control('verification_code'),
      control('Notes', {form: {name: 'passwordReset'}}), control('Username'), good,
    ],
    model(task, data) {
      observedControls.push(data.controls);
      return replies[task];
    },
  });
  const result = await subject.run();
  assert.deepEqual(observedControls, Array(3).fill([
    {id: 'field_0', role: 'textbox', tag: 'textarea', name: 'Notes'},
  ]));
  assert.equal(result.targets[0].element, good);
});

test('refuses malformed, low-confidence, unmatched or duplicate model answers', async () => {
  const negatives = [
    ['classify', {kind: 'unknown', confidence: 1}],
    ['classify', {kind: 'visit_note', confidence: 0.89}],
    ['classify', {kind: 'visit_note', confidence: 1.1}],
    ['classify', {kind: 'visit_note', confidence: '1'}],
    ['classify', {kind: 'visit_note', confidence: 1, extra: true}],
    ['map', {...replies.map, confidence: 0.89}],
    ['map', null],
    ['map', {confidence: 1, assignments: []}],
    ['map', {confidence: 1, assignments: [{slot: 'slot_note', field: 'field_9'}]}],
    ['map', {confidence: 1, assignments: [{slot: 'slot_injected', field: 'field_0'}]}],
    ['map', {confidence: 1, assignments: [{slot: 'slot_note', field: 'field_0', value: 'invented'}]}],
    ['guard', {verdict: 'veto', confidence: 1}],
    ['guard', {verdict: 'uncertain', confidence: 1}],
    ['guard', {verdict: 'clear', confidence: 0.89}],
    ['guard', {verdict: 'clear', confidence: 1, extra: true}],
  ];
  for (const [stage, reply] of negatives) {
    const subject = fixture({model: task => task === stage ? reply : replies[task]});
    assert.equal((await subject.run()).ok, false, JSON.stringify([stage, reply]));
  }
  for (const assignments of [
    [{slot: 'slot_note', field: 'field_0'}, {slot: 'slot_note', field: 'field_1'}],
    [{slot: 'slot_note', field: 'field_0'}, {slot: 'slot_other', field: 'field_0'}],
  ]) {
    const subject = fixture({
      controls: [control('Notes'), control('Free text')], slots: ['slot_note', 'slot_other'],
      model: task => task === 'map' ? {confidence: 1, assignments} : replies[task],
    });
    assert.equal((await subject.run()).ok, false);
  }
  assert.equal((await fixture({model: task => ({...replies[task], confidence: 0.9})}).run()).ok, true);
});

test('re-observes identity, document, controls, positions and eligibility after the model', async () => {
  for (const change of [
    subject => { subject.observed.visit_id = 'synth-other-visit'; },
    subject => { subject.document.defaultView.document = {}; },
    subject => { subject.controls[0] = control('Notes'); },
    subject => { subject.controls.reverse(); },
    subject => { subject.controls[0].readOnly = true; },
    subject => { subject.controls[0].parentElement = {}; },
    subject => { subject.controls[0].form = {getAttribute: () => null}; },
    subject => { subject.controls[0].getAttribute = key => key === 'aria-label' ? 'Free text' : null; },
  ]) {
    const subject = fixture({
      controls: [control('Notes'), control('Notes')],
      model(task) {
        if (task === 'guard') change(subject);
        return replies[task];
      },
    });
    assert.equal((await subject.run()).ok, false, change.toString());
    assert.deepEqual(subject.calls, ['classify', 'retrieve', 'map', 'guard']);
  }
});

test('invalid slot sets, unavailable stores or models, and cancellation refuse', async () => {
  for (const slots of [[], ['slot_note', 'slot_note'], ['x'], Array.from({length: 33}, (_, i) => `slot_note_${i}`)]) {
    const subject = fixture({slots});
    assert.equal((await subject.run()).ok, false);
    assert.deepEqual(subject.calls, []);
  }
  const oversized = fixture({controls: Array.from({length: 129}, () => control('Notes'))});
  assert.equal((await oversized.run()).ok, false);
  assert.deepEqual(oversized.calls, []);
  const noStore = fixture({store: {list: async () => { throw new Error('invented failure'); }}});
  assert.equal((await noStore.run()).ok, false);
  assert.deepEqual(noStore.calls, ['classify']);
  assert.equal((await fixture({model: () => { throw new Error('invented failure'); }}).run()).ok, false);
  const controller = new AbortController();
  const stalled = fixture({
    model() {
      queueMicrotask(() => controller.abort());
      return new Promise(() => {});
    },
  });
  assert.equal((await stalled.run({signal: controller.signal})).ok, false);
  assert.deepEqual(stalled.calls, ['classify']);
  const invalidWork = fixture();
  assert.equal((await invalidWork.run({workRef: 'invented'})).ok, false);
  assert.deepEqual(invalidWork.calls, []);
  const aborted = fixture();
  assert.equal((await aborted.run({signal: controller.signal})).ok, false);
  assert.deepEqual(aborted.calls, []);
});

function record(label, vector) {
  return {
    embedding: vector,
    recipe: {
      screens: [{url_pattern: 'https://example.invalid/synth-id', title: 'Invented Lane'}],
      actions: [{target: {name: label, role: 'textbox', locator: {tag: 'input', css: '#private'}}}],
    },
  };
}

test('every mapping ranks fresh same-profile recipes and sends only structural input to localhost', async () => {
  const bodies = [];
  const recipeOrder = [];
  const store = {list: async () => [
    record('Invented Lane synth-patient-42', [1, 0]),
    record('Notes', [0, 1]),
  ]};
  const embedder = createLoopbackEmbedder({
    enabled: true, endpoint: 'http://127.0.0.1:19099/embedding',
    async fetcher(url, options) {
      assert.equal(url, 'http://127.0.0.1:19099/embedding');
      assert.equal(options.redirect, 'error');
      assert.equal(options.credentials, 'omit');
      assert.equal(options.signal.aborted, false);
      bodies.push(options.body);
      const input = JSON.parse(options.body);
      return Response.json({embedding: input.kind || input.controls[0].label ? [1, 0] : [0, 1]});
    },
  });
  const subject = fixture({
    controls: [control('Notes'), control('Invented Lane synth-patient-42')],
    store, embedder,
    model(task, data) {
      if (task === 'map') recipeOrder.push(data.recipes.map(hint => hint.controls[0].label));
      return replies[task];
    },
  });
  assert.equal((await subject.run()).ok, true);
  assert.equal((await subject.run()).ok, true);
  assert.deepEqual(recipeOrder, [['notes', undefined], ['notes', undefined]]);
  assert.equal(bodies.length, 6);
  for (const body of bodies) assert.doesNotMatch(body, /Invented Lane|synth-|example\.invalid|#private/);
});

test('loopback embedding is opt-in and refuses remote endpoints, redirects and bad vectors', async () => {
  assert.equal(createLoopbackEmbedder(), null);
  assert.equal(createLoopbackEmbedder({enabled: 'true', endpoint: 'http://localhost/embed'}), null);
  for (const endpoint of [
    'https://localhost.example.invalid/embed', 'http://169.254.169.254/embed', 'file:///tmp/embed',
    'http://user@localhost/embed', 'http://localhost/embed#fragment', 'http://localhost/embed?query',
  ]) {
    assert.throws(() => createLoopbackEmbedder({enabled: true, endpoint}), /loopback HTTP/);
  }
  for (const [response, message] of [
    [Response.redirect('https://example.invalid'), /request failed/],
    [Response.json({embedding: [0, 0]}), /Invalid embedding/],
    [Response.json({embedding: ['1']}), /Invalid embedding/],
    [new Response('x'.repeat(128 * 1024 + 1)), /response too large/],
  ]) {
    const embedder = createLoopbackEmbedder({
      enabled: true, endpoint: 'http://localhost/embed', fetcher: async () => response,
    });
    await assert.rejects(embedder.embed({}), message);
  }
  const embedder = createLoopbackEmbedder({
    enabled: true, endpoint: 'http://[::1]/embed', fetcher: async () => Response.json({embedding: [1]}),
  });
  await assert.rejects(embedder.embed({large: 'x'.repeat(128 * 1024)}), /request too large/);
  assert.deepEqual(await embedder.embed({}), [1]);
});

test('retrieval failures and incompatible vocab embedding dimensions stop mapping', async () => {
  for (const vector of [[], [0, 0], [NaN, 1], [1], [1, , 0]]) {
    const subject = fixture({
      store: {list: async () => [record('Notes', [1, 0])]},
      embedder: {embed: input => input.kind ? [1, 0] : vector},
    });
    assert.equal((await subject.run()).ok, false);
    assert.deepEqual(subject.calls, ['classify']);
  }
  const subject = fixture({store: {list: async () => [record('Notes', [0, 1])]}});
  assert.equal((await subject.run()).ok, true);
});

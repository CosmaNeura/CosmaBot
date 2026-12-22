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
  disabled = false, visible = true, width = 20, offscreen = false, obscured = false, attrs = {}, form = null,
  connected = true, ancestor = null, opacity = false, cssHidden = false, contentSkipped = false, legend = null,
  id, name, autocomplete, placeholder, title, visibleLabel,
} = {}) {
  return {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    isConnected: connected,
    type,
    readOnly,
    id, name, autocomplete, placeholder, title, visibleLabel,
    form: form && {getAttribute: () => null, ...form},
    labels: visibleLabel ? [{textContent: visibleLabel}] : [],
    getAttribute: name => ({'aria-label': label, type, role, ...attrs})[name] ?? null,
    hasAttribute: name => Object.hasOwn(attrs, name),
    matches: selector => selector === ':disabled' && disabled,
    closest(selector) {
      if (selector === 'fieldset' && legend) return {querySelector: () => ({textContent: legend})};
      return selector.includes(ancestor ?? '[hidden]') && (ancestor || hidden) ? {} : null;
    },
    checkVisibility(options) {
      return visible && !(options.opacityProperty && opacity) &&
        !(options.visibilityProperty && cssHidden) && !(options.contentVisibilityAuto && contentSkipped);
    },
    obscured,
    getBoundingClientRect() {
      const left = offscreen ? 2000 : this.position * 30;
      return {left, top: 0, right: left + width, bottom: 20};
    },
  };
}

const replies = {
  classify: {kind: 'visit_note', confidence: 0.98},
  map: {confidence: 0.98, assignments: [{slot: 'slot_note', field: 'field_0'}]},
  guard: {verdict: 'clear', confidence: 0.98},
};

function fixture({controls = [control('Notes')], outside = [], slots = ['slot_note'], model, store, embedder} = {}) {
  const calls = [];
  function positionControls(elements) {
    elements.forEach((element, position) => Object.assign(element, {ownerDocument: document, position}));
    return elements;
  }
  const document = {
    URL: 'http://localhost/invented',
    querySelectorAll: () => positionControls([...controls, ...outside]),
    elementFromPoint(x) {
      const element = [...controls, ...outside][Math.floor(x / 30)];
      return element?.obscured ? {} : element;
    },
  };
  document.defaultView = {document, innerWidth: 1500, innerHeight: 800};
  const scope = {
    nodeType: 1, isConnected: true, ownerDocument: document,
    querySelectorAll: () => positionControls(controls),
    contains: element => element?.insideScope === true,
  };
  const observed = {...identity, scope};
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
  for (const scope of [null, {...subject.observed.scope, ownerDocument: {}}, {...subject.observed.scope, isConnected: false}]) {
    assert.equal((await subject.run({readIdentity: () => ({...identity, scope})})).ok, false);
  }
  assert.deepEqual(subject.calls, []);
});

test('only visible writable labelled native controls reach the model', async () => {
  const good = control('Notes', {tag: 'textarea'});
  const observedControls = [];
  const subject = fixture({
    outside: [control('Subject')],
    controls: [
      control(null), control('Notes', {disabled: true}), control('Notes', {hidden: true}),
      control('Notes', {readOnly: true}), control('Notes', {role: 'button'}),
      control('Notes', {visible: false}), control('Notes', {width: 0}),
      control('Notes', {offscreen: true}), control('Notes', {obscured: true}),
      control('Notes', {type: 'password'}), control('Notes', {type: 'number'}),
      control('Sign'), control('Electronically Sign note'), control('EPCS'),
      control('Notes', {attrs: {type: 'invalid-browser-text-fallback'}}),
      control('Notes', {connected: false}),
      control('Notes', {opacity: true}), control('Notes', {cssHidden: true}),
      control('Notes', {contentSkipped: true}),
      ...['[inert]', '[aria-hidden="true"]', '[aria-disabled="true"]', '[aria-readonly="true"]']
        .map(ancestor => control('Notes', {ancestor})),
      control('One-time code'), control('verification_code'), control('Username'),
      control('Code', {id: 'otp1'}), control('Entry code', {id: 'PINCode'}), control('Secondary code', {id: 'MFACode'}),
      control('Code', {id: 'pincode'}), control('Challenge response', {id: 'MFAPrompt'}), control('Notes', {id: 'cosignature'}), control('Notes', {id: 'esignature'}),
      control('Notes', {legend: 'Password reset'}), control('Notes', {autocomplete: 'one-time-code'}),
      control('Notes', {placeholder: 'MFA'}), control('Notes', {title: 'MFA'}),
      control('Notes', {form: {
        id: control('Invented form control'),
        getAttribute: attribute => attribute === 'id' ? 'MFA' : null,
      }}),
      control('Notes', {form: {
        name: control('Invented form control'),
        getAttribute: attribute => attribute === 'name' ? 'passwordReset' : null,
      }}),
      control('Notes', {form: {getAttribute: attribute => attribute === 'aria-label' ? 'EPCS' : null}}),
      control('Notes', {visibleLabel: 'Signing PIN'}),
      control('Notes', {attrs: {form: 'synth-other-chart-form'}, form: {insideScope: false}}),
      control('Notes', {attrs: {form: 'synth-unavailable-form'}}), good,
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
  for (const label of ['Vital signs', 'Signs and symptoms', 'Significant history']) {
    assert.equal((await fixture({controls: [control(label)]}).run()).ok, true, label);
  }
  const associated = control('Notes', {attrs: {form: 'synth-chart-form'}, form: {insideScope: true}});
  assert.equal((await fixture({controls: [associated]}).run()).targets[0].element, associated);
});

test('credential words are blocked before and after splitting case and number boundaries', async () => {
  for (const label of [
    'WebAuthn', 'PINcode', 'OTPcode', 'MFAcode', 'field1PIN', 'TOTP', 'passphrase', 'Login ID',
    'PINCode', 'slot2FA', 'MFAField', 'OTP1',
    'Pass phrase', 'pass-phrase', 'pass_phrase', 'PassPhraseInput', 'passPhrase1',
    'WebAuthnResponse', 'WeBauthn', 'PINcode1', 'OTPcode1', 'MFAcodeInput',
    'passwd', 'pwd', 'signin', 'Login name', 'Access code', 'txtpassword', 'otpinput',
  ]) {
    const subject = fixture({controls: [control('Notes', {id: label})]});
    assert.equal((await subject.run()).ok, false, label);
    assert.deepEqual(subject.calls, [], label);
  }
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
    subject => { subject.document.URL += '/other'; },
    subject => { subject.observed.scope = {...subject.observed.scope}; },
    subject => { subject.observed.scope.isConnected = false; },
    subject => { subject.controls[0] = control('Notes'); },
    subject => { subject.controls.reverse(); },
    subject => { subject.controls[0].readOnly = true; },
    subject => { subject.controls[0].parentElement = {}; },
    subject => { subject.controls[0].form = {getAttribute: () => null}; },
    subject => { subject.controls[0].getAttribute = key => key === 'aria-label' ? 'Free text' : null; },
  ]) {
    const subject = fixture({
      controls: [control('Notes'), control('Free text')],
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
  const unknown = fixture({controls: [control('Invented control')]});
  assert.equal((await unknown.run()).ok, false);
  assert.deepEqual(unknown.calls, []);
  const oversized = fixture({controls: Array.from({length: 129}, (_, index) => control(index === 0 ? 'Notes' : 'Note ' + index))});
  assert.equal((await oversized.run()).ok, false);
  assert.deepEqual(oversized.calls, []);
  const ambiguous = fixture({controls: [control('Notes'), control(' notes ')]});
  assert.equal((await ambiguous.run()).ok, false);
  assert.deepEqual(ambiguous.calls, []);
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
      assert.equal(options.referrerPolicy, 'no-referrer');
      assert.equal(options.signal.aborted, false);
      bodies.push(options.body);
      const input = JSON.parse(options.body);
      return Response.json({embedding: input.kind || input.controls[0].label ? [1, 0] : [0, 1]});
    },
  });
  const subject = fixture({
    controls: [control('Notes'), control('Subject'), control('Invented Lane synth-patient-42')],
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
  assert.equal((await subject.run({embedder: createLoopbackEmbedder()})).ok, true);
});

test('mapping deadline bounds inference and cancellation after shape hashing prevents handoff', async t => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 15_000);
    queueMicrotask(() => deadline.abort());
    return deadline.signal;
  });
  const stalled = fixture({model: task => new Promise(resolve => setImmediate(() => resolve(replies[task])))});
  assert.equal((await stalled.run()).ok, false);
  assert.deepEqual(stalled.calls, ['classify']);
  timeout.mock.restore();

  const controller = new AbortController();
  t.mock.method(crypto.subtle, 'digest', async () => {
    controller.abort();
    return new ArrayBuffer(32);
  });
  const mapped = fixture();
  assert.equal((await mapped.run({signal: controller.signal})).ok, false);
  assert.deepEqual(mapped.calls, ['classify', 'retrieve', 'map', 'guard']);
});

test('loopback embedding propagates the caller cancellation and sets its own deadline', async t => {
  const timeout = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
  const controller = new AbortController();
  let requestSignal;
  const embedder = createLoopbackEmbedder({
    enabled: true, endpoint: 'http://localhost/embed',
    fetcher: async (_, options) => {
      requestSignal = options.signal;
      controller.abort();
      return Response.json({embedding: [1]});
    },
  });
  await assert.rejects(embedder.embed({}, {signal: controller.signal}), {name: 'AbortError'});
  assert.equal(requestSignal.aborted, true);
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[5_000]]);
});

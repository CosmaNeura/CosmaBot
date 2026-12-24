/** Chart fields leave only as the exact bytes the clinician saw and approved (gate E0 finding B).
 * Invented people, numbers and charts only. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as chart from '../src/chart/index.mjs';
import {
  MAX_CELL_LENGTH,
  approveChartFieldReview,
  buildChartFieldAuditRecord,
  canonicalChartFieldBytes,
  chartSubjectFromBanner,
  prepareChartFieldReview,
  previewChartFieldPayload,
  readChart,
  readPatientBanner,
  releaseApprovedChartPayload,
  validateChartFieldBytes,
  patientGuardTokenFor,
} from '../src/chart/index.mjs';
import {parseHtml} from './dom-mock.mjs';

const PROBE = 'Penicillin per daughter Invented Person 555-0142';
const SUBJECT = Object.freeze({names: ['Quillon Marrowby'], datesOfBirth: ['02/03/1961'], recordIds: ['SYN-40417']});
const OTHER_SUBJECT = Object.freeze({names: ['Zebulon Thackwray'], datesOfBirth: ['10/29/1953'], recordIds: ['SYN-55120']});
const tokenOf = (subject) => patientGuardTokenFor({
  name: subject.names[0], dob: subject.datesOfBirth[0], pid: subject.recordIds[0],
});
const TOKEN = tokenOf(SUBJECT);
const OTHER_TOKEN = tokenOf(OTHER_SUBJECT);

function snapshot(changes = {}) {
  return {
    meds: {state: 'found', items: [
      {name: 'Lisinopril', dose: '10 mg', route: 'PO', frequency: 'daily', status: 'Active'},
      {name: 'Metformin', dose: '500 mg', route: null, frequency: 'twice daily', status: 'Active'},
    ]},
    allergies: {state: 'found', items: [{substance: 'Sulfa', reaction: 'Hives'}, {substance: 'Latex', reaction: null}]},
    problems: {state: 'found', items: [{name: 'Essential hypertension', status: 'Active'}]},
    lastNote: {state: 'found', note: {text: 'Synthetic visit note text', date: null}},
    vitals: {state: 'found', items: [{kind: 'BP', value: '128/82', unit: 'mmHg', date: null},
      {kind: 'HR', value: '72', unit: 'bpm', date: null}]},
    ...changes,
  };
}

function chartRead(snap = snapshot(), token = TOKEN) {
  return {ok: true, snapshot: snap, patientGuardToken: token};
}

const OPTIONS = Object.freeze({quotedVitalKinds: ['BP'], subject: SUBJECT});

function reviewOf(read = chartRead(), options = OPTIONS) {
  const prepared = prepareChartFieldReview(read, options);
  assert.equal(prepared.ok, true, prepared.reason);
  return prepared.review;
}

function approved(read = chartRead(), options = OPTIONS) {
  const review = reviewOf(read, options);
  const result = approveChartFieldReview(review, {shownSections: review.sections});
  assert.equal(result.ok, true, result.reason);
  return {review, approval: result.approval};
}

function release(approval, read = chartRead(), options = OPTIONS) {
  return releaseApprovedChartPayload(approval, {chartRead: read, ...options});
}

const copy = (value) => JSON.parse(JSON.stringify(value));

test('the exact approved payload is released once, as the bytes that were shown', () => {
  const {review, approval} = approved();
  const out = release(approval);
  assert.equal(out.ok, true, out.reason);
  assert.equal(out.bytes, review.bytes);
  assert.equal(out.payloadHash, review.payloadHash);
  assert.deepEqual(validateChartFieldBytes(out.bytes), {ok: true});
  assert.deepEqual(JSON.parse(out.bytes), {
    meds: [
      {name: 'Lisinopril', dose: '10 mg', route: 'PO', frequency: 'daily', status: 'Active'},
      {name: 'Metformin', dose: '500 mg', route: null, frequency: 'twice daily', status: 'Active'},
    ],
    allergies: [{substance: 'Sulfa', reaction: 'Hives'}, {substance: 'Latex', reaction: null}],
    problems: [{name: 'Essential hypertension', status: 'Active'}],
    vitals: [{kind: 'BP', value: '128/82', unit: 'mmHg', date: null}],
    held: {meds: 0, allergies: 0, problems: 0, vitals: 0},
  });
  assert.ok(!out.bytes.includes('Synthetic visit'));
  assert.deepEqual(release(approval), {ok: false, reason: 'approval-used'});
});

test('what the panel showed must be byte for byte what the review holds', () => {
  const review = reviewOf();
  const edits = {
    edited: (shown) => { shown.meds[0].dose = '20 mg'; },
    missingRow: (shown) => { shown.allergies.pop(); },
    reordered: (shown) => { shown.meds.reverse(); },
    extraRow: (shown) => { shown.problems.push({name: 'Asthma', status: 'Active'}); },
    extraField: (shown) => { shown.meds[0].note = 'x'; },
    missingField: (shown) => { delete shown.meds[0].status; },
    extraSection: (shown) => { shown.lastNote = []; },
    heldCountChanged: (shown) => { shown.held.allergies = 1; },
    heldCountsMissing: (shown) => { delete shown.held; },
    numberValue: (shown) => { shown.vitals[0].value = 128; },
  };
  for (const [name, edit] of Object.entries(edits)) {
    const shown = copy(review.sections);
    edit(shown);
    assert.deepEqual(approveChartFieldReview(review, {shownSections: shown}), {ok: false, reason: 'shown-mismatch'}, name);
  }
  for (const shown of [undefined, null, 'text', review.bytes]) {
    assert.deepEqual(approveChartFieldReview(review, {shownSections: shown}), {ok: false, reason: 'shown-mismatch'});
  }
  assert.deepEqual(approveChartFieldReview(review), {ok: false, reason: 'shown-mismatch'});
  // A key order change in what was shown is not a content change: the canonical bytes are the same.
  const reorderedKeys = copy(review.sections);
  reorderedKeys.meds[0] = {status: 'Active', frequency: 'daily', route: 'PO', dose: '10 mg', name: 'Lisinopril'};
  assert.equal(approveChartFieldReview(review, {shownSections: reorderedKeys}).ok, true);
  assert.equal(approveChartFieldReview(review, {shownSections: copy(review.sections)}).ok, true);
});

test('the review cannot be changed after it is made', () => {
  const review = reviewOf();
  assert.throws(() => { review.sections.meds[0].dose = '20 mg'; }, TypeError);
  assert.throws(() => { review.sections.meds.push({}); }, TypeError);
  assert.throws(() => { review.bytes = '{}'; }, TypeError);
});

test('a copied or hand-made review or approval is refused', () => {
  const {review, approval} = approved();
  assert.deepEqual(approveChartFieldReview({...review}, {shownSections: review.sections}),
    {ok: false, reason: 'review-unknown'});
  assert.deepEqual(approveChartFieldReview(undefined, {shownSections: review.sections}),
    {ok: false, reason: 'review-unknown'});
  for (const fake of [{...approval}, {}, undefined, null, 'approval', review]) {
    assert.deepEqual(release(fake), {ok: false, reason: 'approval-missing'});
  }
  assert.equal(buildChartFieldAuditRecord({...review}), null);
  assert.equal(release(approval).ok, true);
});

test('an edit to the chart after approval is refused as stale', () => {
  const cases = {
    doseEdited: snapshot({meds: {state: 'found', items: [
      {name: 'Lisinopril', dose: '20 mg', route: 'PO', frequency: 'daily', status: 'Active'},
      {name: 'Metformin', dose: '500 mg', route: null, frequency: 'twice daily', status: 'Active'},
    ]}}),
    reordered: snapshot({allergies: {state: 'found', items: [{substance: 'Latex', reaction: null},
      {substance: 'Sulfa', reaction: 'Hives'}]}}),
    rowAdded: snapshot({problems: {state: 'found', items: [{name: 'Essential hypertension', status: 'Active'},
      {name: 'Asthma', status: 'Active'}]}}),
    rowGone: snapshot({problems: {state: 'empty', items: []}}),
    nowHeld: snapshot({allergies: {state: 'found', items: [{substance: 'Sulfa', reaction: 'Hives'},
      {substance: 'Latex', reaction: 'call 555-014-2233'}]}}),
  };
  for (const [name, changed] of Object.entries(cases)) {
    const {approval} = approved();
    assert.deepEqual(release(approval, chartRead(changed)), {ok: false, reason: 'stale'}, name);
  }
  const {approval} = approved();
  assert.deepEqual(release(approval, chartRead(), {...OPTIONS, quotedVitalKinds: ['BP', 'HR']}),
    {ok: false, reason: 'stale'});
});

test('an approval is bound to its patient and subject, and is used up by any attempt', () => {
  let {approval} = approved();
  // Another patient with the very same lists: only the patient guard tells them apart.
  assert.deepEqual(release(approval, chartRead(snapshot(), OTHER_TOKEN)), {ok: false, reason: 'patient-changed'});
  assert.deepEqual(release(approval), {ok: false, reason: 'approval-used'});

  ({approval} = approved());
  assert.deepEqual(release(approval, chartRead(), {...OPTIONS, subject: OTHER_SUBJECT}),
    {ok: false, reason: 'subject-changed'});
  assert.deepEqual(release(approval), {ok: false, reason: 'approval-used'});

  ({approval} = approved());
  assert.deepEqual(release(approval, {ok: false, reason: 'banner-missing', snapshot: null, patientGuardToken: null}),
    {ok: false, reason: 'patient-changed'});

  ({approval} = approved());
  assert.deepEqual(release(approval, chartRead(), {...OPTIONS, subject: undefined}), {ok: false, reason: 'subject-changed'});

  ({approval} = approved());
  assert.deepEqual(release(approval, {ok: true, snapshot: null, patientGuardToken: TOKEN}),
    {ok: false, reason: 'chart-unread'});
  assert.deepEqual(release(approval), {ok: false, reason: 'approval-used'});

  // Each field of the subject is bound on its own, including those outside the patient-guard token.
  for (const change of [{recordIds: ['SYN-40418']}, {datesOfBirth: ['02/04/1961']}, {names: ['Quillon Marrowbe']},
    {mrns: ['SYN-88121']}, {phones: ['555-0199']}]) {
    ({approval} = approved());
    assert.deepEqual(release(approval, chartRead(), {...OPTIONS, subject: {...SUBJECT, ...change}}),
      {ok: false, reason: 'subject-changed'}, JSON.stringify(change));
  }

  ({approval} = approved());
  assert.deepEqual(release(approval, chartRead(snapshot({problems: {state: 'empty', items: []}}))),
    {ok: false, reason: 'stale'});
  assert.deepEqual(release(approval), {ok: false, reason: 'approval-used'});
});

test('the subject must be the patient whose chart was read', () => {
  // Another patient's banner values on this chart read: the name and record checks would look for the wrong person.
  assert.deepEqual(prepareChartFieldReview(chartRead(), {...OPTIONS, subject: OTHER_SUBJECT}),
    {ok: false, reason: 'subject-mismatch'});
  for (const change of [{recordIds: ['SYN-40418']}, {datesOfBirth: ['02/04/1961']}, {names: ['Quillon Marrowbe']},
    {recordIds: []}]) {
    assert.deepEqual(prepareChartFieldReview(chartRead(), {...OPTIONS, subject: {...SUBJECT, ...change}}),
      {ok: false, reason: 'subject-mismatch'}, JSON.stringify(change));
  }
  // Extra known values beyond the banner's are allowed: they only widen the check.
  assert.equal(prepareChartFieldReview(chartRead(), {...OPTIONS, subject: {...SUBJECT, mrns: ['SYN-88121']}}).ok, true);
  assert.equal(prepareChartFieldReview(chartRead(snapshot(), OTHER_TOKEN), {...OPTIONS, subject: OTHER_SUBJECT}).ok, true);
});

test('a held item points at its own row in the chart', () => {
  const review = reviewOf(chartRead(snapshot({
    meds: {state: 'found', items: [
      {name: 'NoDose', dose: null, route: 'PO', frequency: 'daily', status: 'Active'},
      {name: 'Lisinopril', dose: '10 mg', route: 'PO', frequency: 'daily', status: 'call 555-014-2233'},
    ]},
    vitals: {state: 'found', items: [
      {kind: 'HR', value: '72', unit: 'bpm', date: null},
      {kind: 'BP', value: '128/82', unit: 'mmHg', date: '2026-12-01'},
    ]},
  })));
  assert.deepEqual(review.held.map((entry) => [entry.section, entry.index]), [['meds', 1], ['vitals', 1]]);
});

test('nothing is approvable without a chart read and a usable subject', () => {
  for (const read of [undefined, null, {ok: false, snapshot: null, patientGuardToken: null},
    {ok: true, snapshot: snapshot(), patientGuardToken: null}, {ok: true, snapshot: snapshot(), patientGuardToken: ''},
    {ok: true, snapshot: null, patientGuardToken: TOKEN}]) {
    assert.deepEqual(prepareChartFieldReview(read, OPTIONS), {ok: false, reason: 'chart-unread'});
  }
  for (const subject of [undefined, {names: ['Jr'], datesOfBirth: ['02/03/1961']},
    {names: ['Quillon Marrowby'], datesOfBirth: ['2/3/61']}, {names: ['Quillon Marrowby']}]) {
    assert.deepEqual(prepareChartFieldReview(chartRead(), {...OPTIONS, subject}), {ok: false, reason: 'subject_unknown'});
  }
  const preview = previewChartFieldPayload(chartRead(), {quotedVitalKinds: ['BP']});
  assert.equal(preview.ok, false);
  assert.equal(previewChartFieldPayload(chartRead(), {...OPTIONS, subject: OTHER_SUBJECT}).reason, 'subject-mismatch');
  assert.deepEqual(preview.sections, []);
  assert.ok(!JSON.stringify(preview).includes('Lisinopril'));
});

test('the E0 probe in an allergy is held with a reason, not rewritten and not silently dropped', () => {
  const read = chartRead(snapshot({allergies: {state: 'found', items: [
    {substance: 'Sulfa', reaction: 'Hives'}, {substance: PROBE, reaction: 'Rash'},
  ]}}));
  const preview = previewChartFieldPayload(read, OPTIONS);
  const allergies = preview.sections.find((section) => section.key === 'allergies');
  assert.deepEqual(allergies.items, [{substance: 'Sulfa', reaction: 'Hives'}]);
  assert.deepEqual(allergies.held, [{section: 'allergies', index: 1, field: 'substance', kind: 'phone',
    reason: 'Held: it looks like a phone number.'}]);
  const {review} = preview;
  assert.equal(review.sections.held.allergies, 1);
  assert.ok(!review.bytes.includes('555'));
  assert.ok(!review.bytes.includes('Invented Person'));
  assert.ok(!review.bytes.includes('Penicillin'));
  assert.ok(!JSON.stringify(review.held).includes('555'));
  const result = approveChartFieldReview(review, {shownSections: review.sections});
  const out = release(result.approval, read);
  assert.equal(out.ok, true);
  assert.equal(JSON.parse(out.bytes).held.allergies, 1, 'the receiver sees the list is incomplete');
  assert.deepEqual(buildChartFieldAuditRecord(review).heldByKind, {phone: 1});
});

test('banner values in a cell are held, and the subject is never kept on what is made', () => {
  const read = chartRead(snapshot({
    problems: {state: 'found', items: [{name: 'Seen with Quillon', status: 'Active'},
      {name: 'Essential hypertension', status: 'Active'}]},
    meds: {state: 'found', items: [{name: 'Lisinopril', dose: '10 mg', route: 'PO', frequency: 'daily', status: 'syn 40417'},
      {name: 'Metformin', dose: '500 mg', route: 'PO', frequency: 'since Feb 3rd', status: 'Active'}]},
  }));
  const review = reviewOf(read);
  assert.deepEqual(review.held.map((entry) => [entry.section, entry.field, entry.kind]),
    [['meds', 'status', 'known_id'], ['meds', 'frequency', 'known_id'], ['problems', 'name', 'known_name']]);
  const approval = approveChartFieldReview(review, {shownSections: review.sections}).approval;
  const preview = previewChartFieldPayload(read, OPTIONS);
  for (const made of [review, approval, buildChartFieldAuditRecord(review), preview]) {
    const text = JSON.stringify(made);
    for (const value of ['Quillon', 'Marrowby', '02/03/1961', 'SYN-40417', '40417']) {
      assert.ok(!text.includes(value), value);
    }
  }
});

test('null cells stay null, other non-text cells and over-long cells are held unreadable', () => {
  const review = reviewOf(chartRead(snapshot({
    meds: {state: 'found', items: [
      {name: 'Lisinopril', dose: '10 mg', route: null, frequency: null, status: null},
      {name: 'Metformin', dose: 500, route: 'PO', frequency: 'daily', status: 'Active'},
      {name: 'x'.repeat(MAX_CELL_LENGTH), dose: '1 mg', route: 'PO', frequency: 'daily', status: 'Active'},
      {name: 'x'.repeat(MAX_CELL_LENGTH + 1), dose: '1 mg', route: 'PO', frequency: 'daily', status: 'Active'},
    ]},
  })));
  assert.deepEqual(review.sections.meds.map((med) => med.name.length), [10, MAX_CELL_LENGTH]);
  assert.equal(review.sections.meds[0].route, null);
  assert.deepEqual(review.held.map((entry) => [entry.index, entry.field, entry.kind]),
    [[1, 'dose', 'unreadable'], [3, 'name', 'unreadable']]);
});

test('a quoted vital with a full date is held: the rules hold any full date', () => {
  const review = reviewOf(chartRead(snapshot({vitals: {state: 'found', items: [
    {kind: 'BP', value: '128/82', unit: 'mmHg', date: '2026-12-01'},
    {kind: 'BP', value: '126/80', unit: 'mmHg', date: null},
  ]}})));
  assert.deepEqual(review.sections.vitals, [{kind: 'BP', value: '126/80', unit: 'mmHg', date: null}]);
  assert.deepEqual(review.held.map((entry) => [entry.field, entry.kind]), [['date', 'date']]);
});

test('canonical bytes and their validator refuse every other shape', () => {
  const review = reviewOf();
  assert.deepEqual(validateChartFieldBytes(review.bytes), {ok: true});
  const document = JSON.parse(review.bytes);
  const bad = {
    'extra key': review.bytes.replace('"held":', '"lastNote":[],"held":'),
    'key order': JSON.stringify({allergies: document.allergies, meds: document.meds, problems: document.problems,
      vitals: document.vitals, held: document.held}),
    'field order': review.bytes.replace('"name":"Lisinopril","dose":"10 mg"', '"dose":"10 mg","name":"Lisinopril"'),
    'extra field': review.bytes.replace('"status":"Active"}', '"status":"Active","note":"x"}'),
    'non-string': review.bytes.replace('"value":"128/82"', '"value":128'),
    'duplicate key': review.bytes.replace('{"meds":', '{"meds":[],"meds":'),
    whitespace: JSON.stringify(document, null, 1),
    'escaped differently': review.bytes.replace('Lisinopril', 'Lisinopri\\u006c'),
    'negative count': review.bytes.replace('"meds":0', '"meds":-1'),
    'fraction count': review.bytes.replace('"meds":0', '"meds":0.5'),
    'held missing': review.bytes.replace(/,"held":\{[^}]*\}/, ''),
    'held key missing': review.bytes.replace(',"vitals":0', ''),
    'not json': '{"meds":',
  };
  for (const [name, bytes] of Object.entries(bad)) {
    assert.notEqual(bytes, review.bytes, name);
    assert.equal(validateChartFieldBytes(bytes).ok, false, name);
  }
  for (const value of [undefined, null, 42, {}, Buffer.from(review.bytes)]) {
    assert.deepEqual(validateChartFieldBytes(value), {ok: false, reason: 'not-text'});
  }
  class Section { constructor() { this.meds = []; } }
  assert.throws(() => canonicalChartFieldBytes(Object.assign(new Section(), {
    allergies: [], problems: [], vitals: [], held: {meds: 0, allergies: 0, problems: 0, vitals: 0},
  })));
  assert.throws(() => canonicalChartFieldBytes({...document, meds: 'x'}));
  assert.throws(() => canonicalChartFieldBytes({...document, meds: [{...document.meds[0], dose: undefined}]}));
});

test('the chart reader feeds the review: banner subject in, banner never out', () => {
  const doc = parseHtml(`<!doctype html><html><body>
    <header class="patient-banner" data-chart-banner="1" data-pid="SYN-40417">
      <span class="patient-name" data-patient-name="1">Quillon Marrowby</span>
      <span>DOB 02/03/1961</span>
    </header>
    <section aria-label="Allergies"><h2>Allergies</h2><table><thead><tr><th>Substance</th><th>Reaction</th></tr></thead>
      <tbody><tr><td>Sulfa</td><td>Hives</td></tr><tr><td>${PROBE}</td><td>Rash</td></tr>
      <tr><td>Latex</td><td>per Quillon</td></tr></tbody></table></section>
  </body></html>`);
  const read = readChart(doc);
  assert.equal(read.ok, true);
  const subject = chartSubjectFromBanner(readPatientBanner(doc));
  assert.deepEqual(subject, {names: ['Quillon Marrowby'], datesOfBirth: ['02/03/1961'], recordIds: ['SYN-40417']});
  const review = reviewOf(read, {subject});
  assert.deepEqual(review.sections.allergies, [{substance: 'Sulfa', reaction: 'Hives'}]);
  assert.deepEqual(review.held.map((entry) => entry.kind), ['phone', 'known_name']);
  const approval = approveChartFieldReview(review, {shownSections: review.sections}).approval;
  assert.equal(releaseApprovedChartPayload(approval, {chartRead: readChart(doc), subject}).ok, true);
  assert.equal(chartSubjectFromBanner({name: 'A', dob: null, pid: '2', refused: true}), null);
  assert.equal(chartSubjectFromBanner(null), null);
  assert.deepEqual(chartSubjectFromBanner({name: ' ', dob: null, pid: null, refused: false}),
    {names: [], datesOfBirth: [], recordIds: []});
});

test('the chart module exports no unchecked payload builder', () => {
  assert.equal('buildChartFieldPayload' in chart, false);
  assert.deepEqual(Object.keys(chart).filter((name) => /payload|bytes|review|release|approve/i.test(name)).sort(), [
    'allowedPayloadKeys', 'approveChartFieldReview', 'canonicalChartFieldBytes', 'prepareChartFieldReview', 'previewChartFieldPayload',
    'releaseApprovedChartPayload', 'validateChartFieldBytes',
  ]);
  assert.deepEqual(chart.allowedPayloadKeys(), ['meds', 'allergies', 'problems', 'vitals']);
});

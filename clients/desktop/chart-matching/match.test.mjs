import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {createChartMatcher} from './match.mjs';

const seed = JSON.parse(readFileSync(new URL(
  '../../../fixtures/synthetic/chart_matching/visits.json', import.meta.url,
))).visits;
const context = {visitId: 'synthetic-visit', patientGuardToken: 'synthetic-guard'};
const turn = (id, text, speaker = 'patient') => ({id, text, speaker});
const bundle = (...turns) => ({visitId: context.visitId, turns});
const med = (name, dose = '10 mg', status = 'active') => ({name, dose, status, route: null, frequency: null});

function snapshot(...items) {
  const chart = structuredClone(seed[0].chart);
  if (items.length) chart.meds.items = items;
  return chart;
}

function setup(chart = snapshot(), options = {}) {
  const matcher = createChartMatcher(options);
  const generation = matcher.capture({...context, snapshot: chart});
  return {...matcher, generation, run: (...turns) => matcher.reconcile(context, bundle(...turns))};
}

test('keeps every row, list date and distinct discussion status on no-change visits', async () => {
  const chart = snapshot(med('Belvador'), med('Belvador', '5 mg'), med('Caldemer'));
  const result = await setup(chart).run(turn('a', 'No medicine changes.'), turn('b', 'I take Caldemer.'));
  assert.equal(result.noChange.state, 'unchanged-from-chart');
  assert.equal(result.noChange.asOf, '2026-12-12');
  assert.equal(result.generation, 1);
  assert.equal(result.visitId, context.visitId);
  assert.deepEqual(result.medications.map(({discussion}) => discussion), ['not-discussed', 'not-discussed', 'discussed']);
  assert.deepEqual(result.medications.map(({discussion, ...row}) => row), chart.meds.items);
  assert.doesNotMatch(JSON.stringify(result), /Invented narrative|synthetic-guard/);
});

test('distinguishes missing date, empty chart, not-found and ambiguous', async () => {
  const chart = snapshot();
  chart.meds.listUpdatedAt = null;
  assert.equal((await setup(chart).run(turn('a', 'No medicine changes.', 'clinician'))).noChange.asOf, null);
  for (const state of ['empty', 'not-found', 'ambiguous']) {
    chart.meds = {state};
    const result = await setup(chart, {catalog: ['Belvador']}).run(turn('a', 'No medicine changes.'));
    assert.equal(result.chartState, state);
    assert.deepEqual(result.medications, []);
    assert.equal(result.noChange.state, 'chart-list-unconfirmed');
  }
});

test('validates every section and refuses invalid or surprising payloads', () => {
  const invalid = [
    {state: 'missing'}, {state: 'found', items: []}, {state: 'found', items: [, med('Belvador')]},
    {state: 'found', items: [{name: 'Only a name'}]}, {state: 'found', items: [med('')]},
    {state: 'empty', items: [med('Belvador')]}, {state: 'ambiguous', items: []},
    {state: 'not-found', items: [med('Belvador')]}, {state: 'empty', listUpdatedAt: 3},
  ];
  for (const meds of invalid) assert.throws(() => setup({...snapshot(), meds}), /Invalid chart/);
  assert.throws(() => setup({...snapshot(), patientId: 'invented'}), /Invalid chart snapshot/);
  for (const [section, value] of [
    ['allergies', {state: 'found', items: [{substance: 'test'}]}],
    ['problems', {state: 'found', items: [{name: 'test', status: 5}]}],
    ['vitals', {state: 'found', items: [{kind: 'pulse', value: 72, unit: 'bpm', date: null}]}],
    ['lastNote', {state: 'found', note: null}],
    ['lastNote', {state: 'empty', note: {text: 'invented', date: null}}],
  ]) assert.throws(() => setup({...snapshot(), [section]: value}), /Invalid/);
});

test('requires both the current chart and turn bundle to belong to the bound visit', async () => {
  const matcher = setup();
  assert.throws(() => matcher.capture({snapshot: snapshot(), visitId: context.visitId}), /Missing chart binding/);
  await assert.rejects(matcher.run(turn('a', 'I take Belvador.')), /Chart binding/);
  for (const candidate of [{}, {...context, patientGuardToken: 'different'}, {...context, visitId: 'different'}]) {
    const next = setup();
    await assert.rejects(next.reconcile(candidate, bundle()), /Chart binding/);
    await assert.rejects(next.run(), /Chart binding/);
  }
  for (const candidate of [{turns: []}, {visitId: 'different', turns: []}]) {
    await assert.rejects(setup().reconcile(context, candidate), /Invalid visit turn bundle/);
  }
  for (const candidate of [turn('', 'text'), turn('a', 'text', 'other'), turn('a', '')]) {
    await assert.rejects(setup().run(candidate), /Invalid visit turn/);
  }
  await assert.rejects(setup().run(turn('a', 'A'), turn('a', 'B')), /Invalid visit turn/);
  assert.throws(() => createChartMatcher({catalog: [null]}), /Invalid drug catalog/);
  assert.throws(() => createChartMatcher({propose: true}), /Invalid proposal port/);
});

test('retains a private snapshot and drops stale async results after invalidation', async () => {
  const chart = snapshot();
  let resolve;
  const matcher = setup(chart, {propose: () => new Promise((done) => { resolve = done; })});
  chart.meds.items[0].name = 'Swapped';
  const input = bundle(turn('a', 'I take Belvadar.'));
  const pending = matcher.reconcile(context, input);
  input.turns[0].text = 'I take Swapped.';
  resolve('Belvador');
  const result = await pending;
  assert.equal(result.mentions[0].heard, 'Belvadar');
  assert.equal(result.mentions[0].visit.text, 'I take Belvadar.');
  assert.equal(result.medications[0].name, 'Belvador');
  result.mentions[0].chart[0].row.name = 'Also swapped';

  const oldChart = matcher.run(turn('b', 'I take Belvadar.'));
  matcher.capture({snapshot: snapshot(med('Caldemer')), ...context, patientGuardToken: 'new-guard'});
  resolve('Belvador');
  await assert.rejects(oldChart, /changed during reconciliation/);
  await assert.rejects(matcher.run(), /Chart binding/);
});

test('takes chart exact, then whole-token related before fuzzy or catalog', async () => {
  const catalog = ['Belvador', 'Lunetril', 'Caldemer', 'Lunet', 'Belvodor', 'hydroxyzine'];
  const mentions = async (rows, name) => (await setup(snapshot(...rows), {catalog}).run(
    turn('a', 'I take ' + name + '.'),
  )).mentions[0];
  assert.equal((await mentions([med('Belvador')], 'belvador')).kind, 'chart-exact');
  assert.equal((await mentions([med('Belvador')], 'Belvadur')).kind, 'chart-fuzzy');
  assert.equal((await mentions([med('Belvador')], 'Belvodor')).kind, 'ambiguous');
  assert.equal((await mentions([med('hydralazine')], 'hydroxyzine')).kind, 'catalog-exact');
  assert.equal((await mentions([med('Lunetril 4 mg ER')], 'Lunetril')).kind, 'chart-related');
  assert.equal((await mentions([med('Lunetril 4 mg ER')], 'Lunet')).kind, 'catalog-exact');
  assert.equal((await mentions([med('Caldemer')], 'Feravin')).kind, 'unmatched');
  assert.equal((await mentions([med('Caldemer')], 'Lunetrol')).kind, 'catalog-fuzzy');

  for (const rows of [
    [med('Lunetril 4 mg ER'), med('Lunetril 8 mg ER')],
    [med('Lunetril tartrate'), med('Lunetril succinate')],
  ]) {
    const result = await setup(snapshot(...rows), {catalog}).run(turn('a', 'I never take Lunetril.'));
    assert.equal(result.mentions[0].kind, 'ambiguous');
    assert.deepEqual(result.mentions[0].chart.map(({row}) => row.name), rows.map(({name}) => name));
    assert.deepEqual(result.medications.map(({discussion}) => discussion), ['unresolved', 'unresolved']);
    assert.equal(result.conflicts.length, 0);
    assert.equal(result.review[0].visit.id, 'a');
  }
  const result = await setup(snapshot(med('Lunetril'), med('Lunetril ER')), {catalog}).run(
    turn('a', 'Stop Lunetril.', 'clinician'),
  );
  assert.deepEqual(result.medications.map(({status, discussion}) => [status, discussion]),
    [['stopped', 'discussed'], ['active', 'not-discussed']]);
});

test('applies only supported unambiguous clinician changes and retains stopped rows', async () => {
  const matcher = setup(snapshot(), {catalog: ['Ferovin', 'Belvador']});
  const adjusted = await matcher.run(
    turn('a', 'Change Belvador to 15 mg.', 'clinician'), turn('b', 'Stop Caldemer.', 'clinician'),
    turn('c', 'Start Ferovin at 2 mg.', 'clinician'),
  );
  assert.deepEqual(adjusted.medications.map(({dose, status}) => [dose, status]),
    [['15 mg', 'active'], ['5 mg', 'stopped']]);
  assert.equal(adjusted.medications[0].change.chart.row.dose, '10 mg');
  assert.equal(adjusted.medications[0].change.visit.text, 'Change Belvador to 15 mg.');
  assert.deepEqual(adjusted.pendingStarts.map(({name, status}) => [name, status]), [['Ferovin', 'active']]);

  const unconfirmed = snapshot();
  unconfirmed.meds = {state: 'not-found'};
  const pending = await setup(unconfirmed, {catalog: ['Ferovin']}).run(turn('a', 'Start Ferovin at 2 mg.', 'clinician'));
  assert.equal(pending.pendingStarts.length, 1);
  assert.deepEqual(pending.medications, []);
  assert.equal(pending.chartState, 'not-found');

  for (const turns of [
    [turn('a', 'Stop Belvador.')], [turn('a', 'Stop Belvador.', 'unknown')],
    [turn('a', 'Stop Belvador if headaches recur.', 'clinician')],
    [turn('a', 'Yesterday the doctor said stop Belvador.', 'clinician')],
    [turn('a', '"Stop Belvador."', 'clinician')],
    [turn('a', 'Stop Belvador. Actually keep taking it.', 'clinician')],
    [turn('a', 'Stop Belvador.', 'clinician'), turn('b', 'Actually keep taking it.', 'clinician')],
    [turn('a', 'Stop Belvador.', 'clinician'), turn('b', 'Change Belvador to 8 mg.', 'clinician')],
    [turn('a', 'No medicine changes.'), turn('b', 'Stop Belvador.', 'clinician')],
    [turn('a', 'Start Belvador at 10 mg.', 'clinician')],
  ]) {
    const result = await matcher.run(...turns);
    assert.equal(result.medications[0].status, 'active');
    assert.equal(result.medications[0].dose, '10 mg');
    assert.equal(result.pendingStarts.length, 0);
    assert.ok(result.review.length);
  }
  const duplicate = await setup(snapshot(med('Belvador'), med('Belvador', '5 mg'))).run(
    turn('a', 'Stop Belvador.', 'clinician'),
  );
  assert.deepEqual(duplicate.medications.map(({status}) => status), ['active', 'active']);
  const inactive = await setup(snapshot(med('Belvador', '10 mg', 'inactive'))).run(
    turn('a', 'Change Belvador to 8 mg.', 'clinician'),
  );
  assert.equal(inactive.medications[0].dose, '10 mg');
});

test('reports both raw sources for denial, dose mismatch and same-date vital mismatch', async () => {
  const visit = seed[2];
  const result = await setup(visit.chart).run(...visit.turns);
  assert.deepEqual(result.conflicts.map(({kind, chart, visit: source}) => ({
    kind, section: chart.section, index: chart.index, turn: source.id,
  })).sort((a, b) => a.turn.localeCompare(b.turn)), visit.truth.conflicts);
  assert.deepEqual(result.conflicts.find(({kind}) => kind === 'dose-mismatch').chart.row.dose, '10 mg');
  assert.equal(result.mentions.at(-1).heardDose, '20 mg');
  assert.equal(result.medications[1].dose, '10 mg');
});

test('does not flag stale vitals, changed units, NKDA, inactive diagnoses or equivalent doses', async () => {
  const chart = structuredClone(seed[2].chart);
  chart.problems.items[0].status = 'resolved';
  chart.allergies.items[0].substance = 'NKDA';
  chart.meds.items[0].status = 'stopped';
  const result = await setup(chart).run(
    turn('a', 'I have no known allergies.'), turn('b', 'I never take Caldemer.'),
    turn('c', 'I do not have Invented condition.'), turn('d', 'My pulse on 2026-12-11 was 90 bpm.'),
    turn('e', 'My pulse on 2026-12-12 was 90 hz.'), turn('f', 'I take Belvador at 10mg.'),
  );
  assert.deepEqual(result.conflicts, []);
  const unusual = await setup(snapshot(med('Belvador', '10² mg'))).run(turn('a', 'I take Belvador at 102 mg.'));
  assert.equal(unusual.review[0].kind, 'dose-uncomparable');
});

test('a switch during the first proposal prevents any further stale requests', async () => {
  const requests = [];
  let finish;
  const matcher = setup(snapshot(), {propose: (request) => {
    requests.push(request);
    if (requests.length > 1) return null;
    return new Promise((resolve) => { finish = resolve; });
  }});
  const pending = matcher.run(turn('a', 'I take Belvadar.'), turn('b', 'I take Caldemar.'));
  matcher.capture({snapshot: snapshot(med('Ferovin')), ...context, patientGuardToken: 'another-chart'});
  finish('Belvador');
  await assert.rejects(pending, /changed during reconciliation/);
  assert.deepEqual(requests, [{heard: 'Belvadar', candidates: ['Belvador']}]);
});

test('competing continuation preserves the chart row and exposes both visit sources', async () => {
  const matcher = setup();
  const stop = turn('a', 'Stop Belvador.', 'clinician');
  for (const correction of [
    turn('b', 'Continue Belvador.', 'clinician'),
    turn('b', 'Keep taking Belvador.', 'clinician'),
    turn('b', 'Continue taking Belvador.', 'clinician'),
    turn('b', 'Continue Belvador.', 'unknown'),
    turn('b', 'Belvador should stay on the list.', 'clinician'),
    turn('b', 'Continue another unrecognized drug.', 'clinician'),
  ]) {
    const result = await matcher.run(stop, correction);
    assert.equal(result.medications[0].status, 'active');
    assert.deepEqual(result.review.map(({visit}) => visit.id).sort(), ['a', 'b']);
  }
  const unrelated = await matcher.run(stop, turn('b', 'Belvadorine is under review.', 'unknown'));
  assert.equal(unrelated.medications[0].status, 'stopped');
  assert.deepEqual((await matcher.run(turn('a', 'Continue Belvador.', 'clinician'))).review, []);
  const inactive = await setup(snapshot(med('Belvador', '10 mg', 'stopped'))).run(
    turn('a', 'Continue Belvador.', 'clinician'),
  );
  assert.equal(inactive.medications[0].status, 'stopped');
  assert.equal(inactive.review[0].reason, 'pending-continuation');
});

test('returns applicability of every contradiction section', async () => {
  const chart = snapshot();
  chart.allergies = {state: 'not-found'};
  chart.problems = {state: 'ambiguous'};
  chart.vitals = {state: 'empty'};
  const result = await setup(chart).run();
  assert.deepEqual(result.sectionStates, {
    meds: 'found', allergies: 'not-found', problems: 'ambiguous', vitals: 'empty',
  });
  assert.deepEqual(result.conflicts, []);
});

test('canonicalizes literal decimal doses and detects exact current use against stopped rows', async () => {
  const active = setup();
  assert.deepEqual((await active.run(turn('a', 'I take Belvador at 10.0 mg.'))).conflicts, []);
  assert.equal((await active.run(turn('a', 'I take Belvador at 10.1 mg.'))).conflicts[0].kind, 'dose-mismatch');
  const micrograms = await setup(snapshot(med('Belvador', '10 µg'))).run(turn('a', 'I take Belvador at 10 mcg.'));
  assert.deepEqual(micrograms.conflicts, []);
  const stopped = await setup(snapshot(med('Belvador', '10 mg', 'stopped'))).run(
    turn('a', 'I take Belvador at 10.0 mg.'),
  );
  assert.deepEqual(stopped.conflicts.map(({kind}) => kind), ['medication-status-mismatch']);
  assert.equal(stopped.conflicts[0].chart.row.status, 'stopped');
  assert.equal(stopped.conflicts[0].visit.text, 'I take Belvador at 10.0 mg.');
});

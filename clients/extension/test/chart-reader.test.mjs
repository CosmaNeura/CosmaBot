import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import {parseHtml, createElement, mountDocument} from './dom-mock.mjs';
import {
  readChart,
  REFUSED_PIDS,
  buildChartFieldPayload,
  previewChartFieldPayload,
  buildChartFieldAuditRecord,
} from '../src/chart/index.mjs';

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'charts');

function loadPair(name) {
  const html = readFileSync(join(FIXTURE_DIR, `${name}.html`), 'utf8');
  const truth = JSON.parse(readFileSync(join(FIXTURE_DIR, `${name}.truth.json`), 'utf8'));
  return {doc: parseHtml(html), truth, name};
}

function sectionCounts(section) {
  if (!section || section.state !== 'found') return 0;
  if (section.items) return section.items.length;
  if (section.note) return 1;
  return 0;
}

function reportCounts(snapshot, truth) {
  const keys = ['meds', 'allergies', 'problems', 'lastNote', 'vitals'];
  return keys.map((key) => ({
    section: key,
    read: sectionCounts(snapshot[key]),
    truth: sectionCounts(truth[key]),
    stateRead: snapshot[key]?.state,
    stateTruth: truth[key]?.state,
  }));
}

const FIXTURE_NAMES = ['jane-empty', 'morgan-many', 'alex-missing-vitals', 'riley-ambiguous'];

test('ground-truth: every fixture ChartSnapshot equals its truth exactly', () => {
  const files = readdirSync(FIXTURE_DIR);
  for (const name of FIXTURE_NAMES) {
    assert.ok(files.includes(`${name}.html`), `missing ${name}.html`);
    assert.ok(files.includes(`${name}.truth.json`), `missing ${name}.truth.json`);
  }

  const table = [];
  for (const name of FIXTURE_NAMES) {
    const {doc, truth} = loadPair(name);
    const result = readChart(doc);
    assert.equal(result.ok, true, `${name} should read ok`);
    assert.deepEqual(result.snapshot, truth, `${name} snapshot must equal ground truth`);
    // Missing section must never come back as an empty list.
    for (const [key, section] of Object.entries(result.snapshot)) {
      if (section.state === 'not-found') {
        assert.equal(Object.prototype.hasOwnProperty.call(section, 'items'), false, `${name}.${key}`);
      }
      if (section.state === 'ambiguous') {
        assert.equal(Object.prototype.hasOwnProperty.call(section, 'items'), false, `${name}.${key}`);
      }
    }
    const counts = reportCounts(result.snapshot, truth);
    table.push({fixture: name, counts});
    for (const row of counts) {
      assert.equal(row.read, row.truth, `${name} ${row.section} count`);
      assert.equal(row.stateRead, row.stateTruth, `${name} ${row.section} state`);
    }
  }
  // Surface the per-fixture table for the PR description.
  console.log(JSON.stringify({readVsTruth: table}, null, 2));
});

test('reader refuses locked OpenEMR/GNU Health test pids', () => {
  for (const pid of REFUSED_PIDS) {
    const banner = createElement('header', {
      role: 'banner',
      'data-pid': String(pid),
      class: 'patient-banner',
    }, [
      createElement('span', {'data-patient-name': '1', class: 'patient-name'}, ['ZZ Locked']),
      createElement('span', {}, [`DOB 01/01/2000 PID ${pid}`]),
    ]);
    const main = createElement('main', {}, [
      createElement('section', {'aria-label': 'Medications', class: 'card'}, [
        createElement('h2', {}, ['Medications']),
        createElement('p', {}, ['No medications']),
      ]),
    ]);
    const body = createElement('body', {}, [banner, main]);
    const doc = mountDocument(body);
    const result = readChart(doc);
    assert.equal(result.ok, false, `pid ${pid} must be refused`);
    assert.equal(result.reason, 'refused-pid');
    assert.equal(result.snapshot, null);
    assert.equal(result.patientGuardToken, null);
  }
});

test('patient banner fields never appear on the snapshot', () => {
  const {doc} = loadPair('morgan-many');
  const result = readChart(doc);
  assert.equal(result.ok, true);
  const json = JSON.stringify(result.snapshot);
  assert.ok(!json.includes('Morgan'));
  assert.ok(!json.includes('Examplepatient'));
  assert.ok(!json.includes('ZZTEST-22018'));
  assert.ok(!json.includes('07/04/1975'));
  assert.ok(!Object.prototype.hasOwnProperty.call(result.snapshot, 'patient'));
  assert.ok(!Object.prototype.hasOwnProperty.call(result.snapshot, 'banner'));
  assert.ok(typeof result.patientGuardToken === 'string');
  assert.equal(result.patientGuardToken.length, 32);
});

test('recipe section pin hook can disambiguate a duplicated section', () => {
  const {doc} = loadPair('riley-ambiguous');
  const ambiguous = readChart(doc);
  assert.equal(ambiguous.snapshot.meds.state, 'ambiguous');

  const pinned = readChart(doc, {
    sectionPins: {meds: {css: '#meds-a'}},
  });
  assert.equal(pinned.ok, true);
  assert.equal(pinned.snapshot.meds.state, 'found');
  assert.equal(pinned.snapshot.meds.items.length, 1);
  assert.equal(pinned.snapshot.meds.items[0].name, 'Ibuprofen');
});

test('chart-field payload omits last note, banner, page text, and unquoted vitals', () => {
  const {doc} = loadPair('morgan-many');
  const {snapshot} = readChart(doc);
  const payload = buildChartFieldPayload(snapshot, {quotedVitalKinds: ['BP', 'Weight']});
  assert.deepEqual(Object.keys(payload).sort(), ['allergies', 'meds', 'problems', 'vitals']);
  assert.equal(payload.meds.length, 6);
  assert.equal(payload.allergies.length, 2);
  assert.equal(payload.problems.length, 3);
  assert.equal(payload.vitals.length, 4); // BP and Weight on two dates
  assert.ok(payload.vitals.every((v) => v.kind === 'BP' || v.kind === 'Weight'));
  assert.ok(!payload.vitals.some((v) => v.kind === 'HR'));

  const json = JSON.stringify(payload);
  assert.ok(!json.includes('Synthetic visit'));
  assert.ok(!json.includes('lastNote'));
  assert.ok(!json.includes('Morgan'));
  assert.ok(!json.includes('DOB'));
  assert.ok(!json.includes('screenshot'));
  assert.ok(!json.includes('innerHTML'));

  const preview = previewChartFieldPayload(snapshot, {quotedVitalKinds: ['BP']});
  assert.ok(preview.omitted.includes('lastNote'));
  assert.ok(preview.omitted.includes('patientBanner'));
  const audit = buildChartFieldAuditRecord(snapshot, {quotedVitalKinds: ['BP']});
  assert.equal(audit.hasLastNote, false);
  assert.equal(audit.counts.vitals, 2);
  assert.ok(!JSON.stringify(audit).includes('Synthetic visit'));
});

test('payload with no quoted vitals sends an empty vitals array', () => {
  const {doc} = loadPair('jane-empty');
  const {snapshot} = readChart(doc);
  const payload = buildChartFieldPayload(snapshot);
  assert.deepEqual(payload.vitals, []);
  assert.deepEqual(payload.meds, []);
  assert.deepEqual(payload.allergies, []);
  assert.equal(payload.problems.length, 1);
});

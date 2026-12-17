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
  sectionLooksEmpty,
  sectionRootFrom,
  readPatientBanner,
  computePatientGuardToken,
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

test('patient guard: prefer chart banner markers; refuse zero-padded pid; fail closed incomplete', () => {
  // Explicit .patient-banner wins over a generic role=banner chrome header.
  const chrome = createElement('header', {role: 'banner', id: 'site-chrome'}, [
    createElement('span', {}, ['Clinic Home']),
  ]);
  const chartBanner = createElement('div', {
    class: 'patient-banner',
    'data-pid': 'ZZTEST-55102',
  }, [
    createElement('span', {'data-patient-name': '1', class: 'patient-name'}, ['Casey Chartbanner']),
    createElement('span', {}, ['DOB 05/05/1995']),
    createElement('span', {'data-patient-pid': '1', class: 'patient-pid'}, ['PID ZZTEST-55102']),
  ]);
  const preferDoc = mountDocument(createElement('body', {}, [chrome, chartBanner]));
  const prefer = readPatientBanner(preferDoc);
  assert.equal(prefer.pid, 'ZZTEST-55102');
  assert.equal(prefer.name, 'Casey Chartbanner');
  assert.equal(prefer.refused, false);

  // "PID 02" canonicalises to "2" and is refused.
  const padded = createElement('div', {class: 'patient-banner'}, [
    createElement('span', {'data-patient-name': '1', class: 'patient-name'}, ['Zero Pad']),
    createElement('span', {}, ['DOB 01/01/2000']),
    createElement('span', {'data-patient-pid': '1', class: 'patient-pid'}, ['PID 02']),
  ]);
  const paddedDoc = mountDocument(createElement('body', {}, [padded]));
  const refused = readPatientBanner(paddedDoc);
  assert.equal(refused.refused, true);
  assert.equal(refused.reason, 'refused-pid');
  assert.equal(refused.pid, '2');
  assert.equal(computePatientGuardToken(paddedDoc).ok, false);

  // Bare "ID" must not be treated as a pid label.
  const bareId = createElement('div', {class: 'patient-banner'}, [
    createElement('span', {'data-patient-name': '1', class: 'patient-name'}, ['No Label']),
    createElement('span', {}, ['DOB 01/01/2000 ID ZZTEST-99999']),
  ]);
  const bareDoc = mountDocument(createElement('body', {}, [bareId]));
  assert.equal(readPatientBanner(bareDoc).pid, null);

  // Fail closed: pid alone, or name/DOB without pid → banner-incomplete.
  const pidOnly = createElement('div', {class: 'patient-banner', 'data-pid': 'ZZTEST-80001'}, []);
  const pidOnlyDoc = mountDocument(createElement('body', {}, [pidOnly]));
  assert.deepEqual(computePatientGuardToken(pidOnlyDoc), {ok: false, reason: 'banner-incomplete'});

  const nameOnly = createElement('div', {class: 'patient-banner'}, [
    createElement('span', {'data-patient-name': '1', class: 'patient-name'}, ['Name Only']),
    createElement('span', {}, ['DOB 02/02/1990']),
  ]);
  const nameOnlyDoc = mountDocument(createElement('body', {}, [nameOnly]));
  assert.deepEqual(computePatientGuardToken(nameOnlyDoc), {ok: false, reason: 'banner-incomplete'});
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

test('buildChartFieldPayload excludes meds with null, empty, or whitespace-only doses', () => {
  const snapshot = {
    meds: {
      state: 'found',
      items: [
        {name: 'Lisinopril', dose: '10 mg', route: 'PO', frequency: 'daily', status: 'Active'},
        {name: 'MysteryMed', dose: null, route: 'PO', frequency: 'daily', status: 'Active'},
        {name: 'BlankDose', dose: '', route: 'PO', frequency: 'daily', status: 'Active'},
        {name: 'SpacesOnly', dose: '   ', route: 'PO', frequency: 'daily', status: 'Active'},
        {name: 'Metformin', dose: '500 mg', route: 'PO', frequency: 'twice daily', status: 'Active'},
      ],
    },
    allergies: {state: 'empty', items: []},
    problems: {state: 'empty', items: []},
    lastNote: {state: 'empty', note: null},
    vitals: {state: 'empty', items: []},
  };
  const payload = buildChartFieldPayload(snapshot);
  assert.deepEqual(payload.meds.map((m) => m.name), ['Lisinopril', 'Metformin']);
  assert.ok(payload.meds.every((m) => String(m.dose).trim().length > 0));
  assert.equal(payload.meds.length, 2);

  const allMissing = structuredClone(snapshot);
  allMissing.meds.items = [
    {name: 'A', dose: null, route: null, frequency: null, status: null},
    {name: 'B', dose: '  ', route: null, frequency: null, status: null},
  ];
  assert.deepEqual(buildChartFieldPayload(allMissing).meds, []);
});

test('populated section mentioning empty-phrase substring is not empty', () => {
  const noteSection = createElement('section', {'aria-label': 'Clinical Notes', class: 'card'}, [
    createElement('h2', {class: 'card-title'}, ['Clinical Notes']),
    createElement('div', {'data-note-body': '1', class: 'note-body'}, [
      'Patient reports no medications changed this visit. Continues lisinopril 10 mg.',
    ]),
  ]);
  assert.equal(sectionLooksEmpty(noteSection, 'lastNote'), false);

  const medSection = createElement('section', {'aria-label': 'Medications', class: 'card'}, [
    createElement('h2', {class: 'card-title'}, ['Medications']),
    createElement('p', {}, ['Discussed none recorded previously; current list below.']),
    createElement('table', {class: 'table'}, [
      createElement('thead', {}, [
        createElement('tr', {}, [
          createElement('th', {}, ['Medication']),
          createElement('th', {}, ['Dose']),
          createElement('th', {}, ['Route']),
          createElement('th', {}, ['Frequency']),
          createElement('th', {}, ['Status']),
        ]),
      ]),
      createElement('tbody', {}, [
        createElement('tr', {}, [
          createElement('td', {}, ['Lisinopril']),
          createElement('td', {}, ['10 mg']),
          createElement('td', {}, ['PO']),
          createElement('td', {}, ['daily']),
          createElement('td', {}, ['Active']),
        ]),
      ]),
    ]),
  ]);
  assert.equal(sectionLooksEmpty(medSection, 'meds'), false);
});

test('sectionRootFrom returns nested section rather than outer wrapper', () => {
  const inner = createElement('section', {'aria-label': 'Medications', class: 'card', id: 'inner-meds'}, [
    createElement('h2', {}, ['Medications']),
  ]);
  const outer = createElement('section', {class: 'panel', id: 'outer-panel'}, [inner]);
  mountDocument(createElement('body', {}, [outer]));
  assert.equal(sectionRootFrom(inner), inner);
  assert.notEqual(sectionRootFrom(inner), outer);

  const heading = createElement('h2', {class: 'card-title'}, ['Allergies']);
  const card = createElement('section', {class: 'card', 'aria-label': 'Allergies'}, [heading]);
  mountDocument(createElement('body', {}, [card]));
  assert.equal(sectionRootFrom(heading), card);
});

test('blank matched header cell does not fall back to a positional column', () => {
  // Columns reordered: Dose is column 0 (blank), Medication is column 1.
  const html = `<!doctype html><html><body>
    <header role="banner" data-pid="ZZTEST-55101" class="patient-banner">
      <span data-patient-name="1" class="patient-name">Casey Columnpatient</span>
      <span>DOB 05/05/1995</span>
      <span data-patient-pid="1">PID ZZTEST-55101</span>
    </header>
    <main>
      <section class="card" aria-label="Medications">
        <h2 class="card-title">Medications</h2>
        <table>
          <thead><tr><th>Dose</th><th>Medication</th><th>Route</th><th>Frequency</th><th>Status</th></tr></thead>
          <tbody><tr><td></td><td>Lisinopril</td><td>PO</td><td>daily</td><td>Active</td></tr></tbody>
        </table>
      </section>
      <section class="card" aria-label="Allergies"><h2>Allergies</h2><p>No known allergies</p></section>
      <section class="card" aria-label="Medical Problems"><h2>Medical Problems</h2><p>No known problems</p></section>
      <section class="card" aria-label="Clinical Notes">
        <h2>Clinical Notes</h2>
        <div data-note-body="1">Synthetic note.</div>
      </section>
      <section class="card" aria-label="Vitals"><h2>Vitals</h2><p>No vitals</p></section>
    </main>
  </body></html>`;
  const doc = parseHtml(html);
  const result = readChart(doc);
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.meds.state, 'found');
  assert.equal(result.snapshot.meds.items.length, 1);
  assert.equal(result.snapshot.meds.items[0].name, 'Lisinopril');
  // Blank Dose header cell must stay blank — not pull "Lisinopril" from col 1.
  assert.equal(result.snapshot.meds.items[0].dose, '');
  assert.equal(result.snapshot.meds.items[0].route, 'PO');
});

test('header row without Dose column does not fabricate dose from Frequency', () => {
  const html = `<!doctype html><html><body>
    <div class="patient-banner" data-pid="ZZTEST-55103">
      <span data-patient-name="1" class="patient-name">Drew Nodose</span>
      <span>DOB 06/06/1996</span>
      <span data-patient-pid="1">PID ZZTEST-55103</span>
    </div>
    <main>
      <section class="card" aria-label="Medications">
        <h2 class="card-title">Medications</h2>
        <table>
          <thead><tr><th>Medication</th><th>Frequency</th><th>Status</th></tr></thead>
          <tbody><tr><td>Lisinopril</td><td>daily</td><td>Active</td></tr></tbody>
        </table>
      </section>
      <section class="card" aria-label="Allergies"><h2>Allergies</h2><p>No known allergies</p></section>
      <section class="card" aria-label="Medical Problems"><h2>Medical Problems</h2><p>No known problems</p></section>
      <section class="card" aria-label="Clinical Notes">
        <h2>Clinical Notes</h2>
        <div data-note-body="1">Synthetic note.</div>
      </section>
      <section class="card" aria-label="Vitals"><h2>Vitals</h2><p>No vitals</p></section>
    </main>
  </body></html>`;
  const doc = parseHtml(html);
  const result = readChart(doc);
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.meds.state, 'found');
  assert.equal(result.snapshot.meds.items.length, 1);
  assert.equal(result.snapshot.meds.items[0].name, 'Lisinopril');
  assert.equal(result.snapshot.meds.items[0].dose, null);
  assert.equal(result.snapshot.meds.items[0].route, null);
  assert.equal(result.snapshot.meds.items[0].frequency, 'daily');
  assert.equal(result.snapshot.meds.items[0].status, 'Active');
});

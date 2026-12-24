import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import {parseHtml, createElement, mountDocument} from './dom-mock.mjs';
import {
  readChart,
  REFUSED_PIDS,
  UNREADABLE_REASON,
  prepareChartFieldReview,
  previewChartFieldPayload,
  buildChartFieldAuditRecord,
  chartSubjectFromBanner,
  patientGuardTokenFor,
  sectionLooksEmpty,
  sectionRootFrom,
  readPatientBanner,
  computePatientGuardToken,
  canonicalizePid,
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

function reviewOf(doc, options = {}) {
  const chartRead = readChart(doc);
  const subject = chartSubjectFromBanner(readPatientBanner(doc));
  const prepared = prepareChartFieldReview(chartRead, {...options, subject});
  assert.equal(prepared.ok, true, prepared.reason);
  return {chartRead, subject, review: prepared.review};
}

const UNDATED_SUBJECT = {names: ['Morgan Examplepatient'], datesOfBirth: ['07/04/1975'], recordIds: ['ZZTEST-22018']};

test('chart-field payload omits last note, banner, page text, and unquoted vitals', () => {
  const {doc} = loadPair('morgan-many');
  const {chartRead, review} = reviewOf(doc, {quotedVitalKinds: ['BP', 'Weight']});
  const payload = review.sections;
  assert.deepEqual(Object.keys(payload), ['meds', 'allergies', 'problems', 'vitals', 'held']);
  assert.equal(payload.meds.length, 6);
  assert.equal(payload.allergies.length, 2);
  assert.equal(payload.problems.length, 3);
  // Every quoted vital carries a full date, and the identifier rules hold any full date (E0 finding B note).
  assert.equal(payload.vitals.length, 0);
  assert.equal(payload.held.vitals, 4); // BP and Weight on two dates
  assert.ok(review.held.every((entry) => entry.section === 'vitals' && entry.kind === 'date'));

  const json = review.bytes;
  assert.ok(!json.includes('Synthetic visit'));
  assert.ok(!json.includes('lastNote'));
  assert.ok(!json.includes('Morgan'));
  assert.ok(!json.includes('DOB'));
  assert.ok(!json.includes('screenshot'));
  assert.ok(!json.includes('innerHTML'));

  const preview = previewChartFieldPayload(chartRead, {quotedVitalKinds: ['BP'], subject: UNDATED_SUBJECT});
  assert.equal(preview.ok, true);
  assert.ok(preview.omitted.includes('lastNote'));
  assert.ok(preview.omitted.includes('patientBanner'));
  assert.equal(preview.sections.find((section) => section.key === 'vitals').held.length, 2);
  const audit = buildChartFieldAuditRecord(preview.review);
  assert.equal(audit.hasLastNote, false);
  assert.equal(audit.counts.vitals, 0);
  assert.equal(audit.held.vitals, 2);
  assert.deepEqual(audit.heldByKind, {date: 2});
  assert.ok(!JSON.stringify(audit).includes('Synthetic visit'));
});

test('payload with no quoted vitals sends an empty vitals array', () => {
  const {doc} = loadPair('jane-empty');
  const {review} = reviewOf(doc);
  assert.deepEqual(review.sections.vitals, []);
  assert.deepEqual(review.sections.meds, []);
  assert.deepEqual(review.sections.allergies, []);
  assert.equal(review.sections.problems.length, 1);
});

test('the review excludes meds with null, empty, or whitespace-only doses', () => {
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
  const token = patientGuardTokenFor({name: 'Morgan Examplepatient', dob: '07/04/1975', pid: 'ZZTEST-22018'});
  const read = (snap) => prepareChartFieldReview(
    {ok: true, snapshot: snap, patientGuardToken: token}, {subject: UNDATED_SUBJECT},
  ).review.sections.meds;
  const meds = read(snapshot);
  assert.deepEqual(meds.map((m) => m.name), ['Lisinopril', 'Metformin']);
  assert.ok(meds.every((m) => String(m.dose).trim().length > 0));

  const allMissing = structuredClone(snapshot);
  allMissing.meds.items = [
    {name: 'A', dose: null, route: null, frequency: null, status: null},
    {name: 'B', dose: '  ', route: null, frequency: null, status: null},
  ];
  assert.deepEqual(read(allMissing), []);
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

test('unrecognised table headers surface as unreadable, not empty', () => {
  // Headers outside the vocabulary (not Drug/Allergen — those ARE recognised).
  // Pharmaceutical / Sensitivity / Clinical Issue / Obs+Qty skip every data row.
  const html = `<!doctype html><html><body>
    <header class="patient-banner" data-pid="ZZTEST-55109" role="banner">
      <span data-patient-name="1" class="patient-name">Quinn Headercase</span>
      <span>DOB 08/08/1988</span>
      <span data-patient-pid="1">PID ZZTEST-55109</span>
    </header>
    <main>
      <section class="card" aria-label="Medications">
        <h2>Medications</h2>
        <table>
          <thead><tr><th>Pharmaceutical</th><th>Strength</th></tr></thead>
          <tbody><tr><td>Invented Statin</td><td>10 mg</td></tr></tbody>
        </table>
      </section>
      <section class="card" aria-label="Allergies">
        <h2>Allergies</h2>
        <table>
          <thead><tr><th>Sensitivity</th><th>Notes</th></tr></thead>
          <tbody><tr><td>Invented Pollen</td><td>mild</td></tr></tbody>
        </table>
      </section>
      <section class="card" aria-label="Medical Problems">
        <h2>Medical Problems</h2>
        <table>
          <thead><tr><th>Clinical Issue</th><th>State</th></tr></thead>
          <tbody><tr><td>Invented Hypertension</td><td>Active</td></tr></tbody>
        </table>
      </section>
      <section class="card" aria-label="Clinical Notes">
        <h2>Clinical Notes</h2>
        <div data-note-body="1">Synthetic note only.</div>
      </section>
      <section class="card" aria-label="Vitals">
        <h2>Vitals</h2>
        <table>
          <thead><tr><th>Obs</th><th>Qty</th></tr></thead>
          <tbody><tr><td>BP</td><td>120/80</td></tr></tbody>
        </table>
      </section>
    </main>
  </body></html>`;
  const doc = parseHtml(html);
  const result = readChart(doc);
  assert.equal(result.ok, true);
  for (const key of ['meds', 'allergies', 'problems', 'vitals']) {
    assert.equal(result.snapshot[key].state, 'unreadable', `${key} must be unreadable`);
    assert.equal(result.snapshot[key].reason, UNREADABLE_REASON.UNRECOGNISED_HEADERS);
    assert.deepEqual(result.snapshot[key].items, []);
  }
  // Recognised vocabulary headers (Drug / Allergen) still parse as found.
  const recognised = parseHtml(`<!doctype html><html><body>
    <header class="patient-banner" data-pid="ZZTEST-55110" role="banner">
      <span data-patient-name="1" class="patient-name">Riley Vocab</span>
      <span>DOB 09/09/1989</span>
      <span data-patient-pid="1">PID ZZTEST-55110</span>
    </header>
    <main>
      <section class="card" aria-label="Medications">
        <h2>Medications</h2>
        <table>
          <thead><tr><th>Drug</th><th>Dose</th></tr></thead>
          <tbody><tr><td>Invented Statin</td><td>10 mg</td></tr></tbody>
        </table>
      </section>
      <section class="card" aria-label="Allergies">
        <h2>Allergies</h2>
        <table>
          <thead><tr><th>Allergen</th><th>Reaction</th></tr></thead>
          <tbody><tr><td>Invented Pollen</td><td>sneeze</td></tr></tbody>
        </table>
      </section>
      <section class="card" aria-label="Medical Problems"><h2>Medical Problems</h2><p>No known problems</p></section>
      <section class="card" aria-label="Clinical Notes"><h2>Clinical Notes</h2><div data-note-body="1">Note.</div></section>
      <section class="card" aria-label="Vitals"><h2>Vitals</h2><p>No vitals</p></section>
    </main>
  </body></html>`);
  const ok = readChart(recognised);
  assert.equal(ok.snapshot.meds.state, 'found');
  assert.equal(ok.snapshot.meds.items[0].name, 'Invented Statin');
  assert.equal(ok.snapshot.allergies.state, 'found');
  assert.equal(ok.snapshot.allergies.items[0].substance, 'Invented Pollen');
});

test('patient guard: long PID, MRN-before-PID, odd captures, missing vs incomplete', () => {
  const longPid = '12345678901234567890';
  assert.equal(canonicalizePid(longPid), longPid);
  assert.notEqual(canonicalizePid(longPid), String(Number(longPid)));

  // Keep label+value in one text node so the mock's textContent has word boundaries.
  const longBanner = createElement('div', {class: 'patient-banner'}, [
    createElement('span', {'data-patient-name': '1', class: 'patient-name'}, ['Long Pidpatient']),
    createElement('span', {}, [` DOB 01/01/2001 PID ${longPid} `]),
  ]);
  const longDoc = mountDocument(createElement('body', {}, [longBanner]));
  const longRead = readPatientBanner(longDoc);
  assert.equal(longRead.pid, longPid);
  assert.equal(longRead.refused, false);
  assert.equal(computePatientGuardToken(longDoc).ok, true);

  // MRN before PID → prefer PID ("2" is refused).
  const mrnFirst = createElement('div', {class: 'patient-banner'}, [
    createElement('span', {'data-patient-name': '1', class: 'patient-name'}, ['Mrn First']),
    createElement('span', {}, [' DOB 02/02/2002 MRN: 12345 PID: 2 ']),
  ]);
  const mrnDoc = mountDocument(createElement('body', {}, [mrnFirst]));
  const mrnRead = readPatientBanner(mrnDoc);
  assert.equal(mrnRead.pid, '2');
  assert.equal(mrnRead.refused, true);
  assert.equal(mrnRead.reason, 'refused-pid');

  for (const [label, text] of [
    ['hash', 'PID: #2'],
    ['dash', 'PID: 2-'],
    ['glued', 'PID: 2DOB'],
  ]) {
    const el = createElement('div', {class: 'patient-banner'}, [
      createElement('span', {'data-patient-name': '1', class: 'patient-name'}, [`Odd ${label}`]),
      createElement('span', {}, [` DOB 03/03/2003 ${text} `]),
    ]);
    const doc = mountDocument(createElement('body', {}, [el]));
    const read = readPatientBanner(doc);
    assert.equal(read.pid, '2', `${label} must extract locked pid 2`);
    assert.equal(read.refused, true, `${label} must refuse`);
  }

  // No banner element at all → banner-missing (distinct from incomplete).
  const emptyDoc = mountDocument(createElement('body', {}, [
    createElement('main', {}, [createElement('p', {}, ['No banner here'])]),
  ]));
  assert.deepEqual(computePatientGuardToken(emptyDoc), {ok: false, reason: 'banner-missing'});
  assert.equal(readPatientBanner(emptyDoc).reason, 'banner-not-found');

  // Banner present but incomplete still uses banner-incomplete.
  const incomplete = createElement('div', {class: 'patient-banner', 'data-pid': 'ZZTEST-80002'}, []);
  const incompleteDoc = mountDocument(createElement('body', {}, [incomplete]));
  assert.deepEqual(computePatientGuardToken(incompleteDoc), {ok: false, reason: 'banner-incomplete'});

  // Direct canonicalizePid strips leading # (and optional whitespace).
  assert.equal(canonicalizePid('#2'), '2');
  assert.equal(canonicalizePid('# 2'), '2');
  assert.equal(canonicalizePid('#2DOB'), '2');

  // pidEl text "#2DOB" without a PID: label still refuses locked pid 2.
  const hashEl = createElement('div', {class: 'patient-banner'}, [
    createElement('span', {'data-patient-name': '1', class: 'patient-name'}, ['Hash Pidpatient']),
    createElement('span', {}, [' DOB 04/04/2004 ']),
    createElement('span', {'data-patient-pid': '1', class: 'patient-pid'}, ['#2DOB']),
  ]);
  const hashDoc = mountDocument(createElement('body', {}, [hashEl]));
  const hashRead = readPatientBanner(hashDoc);
  assert.equal(hashRead.pid, '2');
  assert.equal(hashRead.refused, true);
  assert.equal(hashRead.reason, 'refused-pid');
});

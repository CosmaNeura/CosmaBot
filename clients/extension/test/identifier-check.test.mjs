/** Chart-field identifier check (gate E0 finding B). Invented people and numbers only. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  REFUSAL_KINDS,
  fold,
  identifierRefusal,
  refusalReason,
  subjectMatcher,
  translatePythonRegex,
  unquote,
} from '../src/chart/identifiers.mjs';
import {RULES, SOURCE_BLOB} from '../src/chart/identifier-rules.generated.mjs';

const TABLE = JSON.parse(readFileSync(new URL('./fixtures/identifier-parity-cases.json', import.meta.url)));
const NOBODY = {names: ['Zebulon Thackwray'], datesOfBirth: ['1903-10-29']};
const nobody = subjectMatcher(NOBODY);
const check = (text, matcher = nobody) => identifierRefusal(text, matcher);

test('the fixture was graded by the same frontier guard the rules were exported from', () => {
  assert.equal(TABLE.source.frontier_guard_blob, SOURCE_BLOB);
  assert.ok(TABLE.cases.length > 10000);
});

test('every row of the Python-graded table gets the same answer in JavaScript', () => {
  const matchers = Object.fromEntries(
    Object.entries(TABLE.subjects).map(([name, subject]) => [name, subjectMatcher(subject)]),
  );
  const wrong = [];
  for (const row of TABLE.cases) {
    const got = identifierRefusal(row.text, matchers[row.subject]);
    if (got !== row.kind) wrong.push(`${row.subject}: ${row.text} => ${got}, Python ${row.kind}`);
  }
  assert.deepEqual(wrong.slice(0, 20), []);
  // Both sides of the table are present, so a check that refuses everything or nothing fails above.
  assert.ok(TABLE.cases.some((row) => row.kind === null));
  assert.ok(TABLE.cases.some((row) => row.kind !== null));
});

/** Split a Python source at its top-level `|`, as `_any` joined the alternatives. */
function alternatives(source) {
  const parts = [];
  let depth = 0;
  let inClass = false;
  let start = 0;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (char === '\\') {
      i += 1;
    } else if (inClass) {
      if (char === ']') inClass = false;
    } else if (char === '[') {
      inClass = true;
      if (source[i + 1] === '^') i += 1;
      if (source[i + 1] === ']') i += 1;
    } else if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
    } else if (char === '|' && depth === 0) {
      parts.push(source.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(source.slice(start));
  return parts;
}

test('every alternative of every shape rule refuses at least one row of the table', () => {
  const texts = TABLE.cases.filter((row) => row.kind !== null).map((row) => fold(row.text));
  const unused = [];
  for (const shape of RULES.shapes) {
    for (const part of alternatives(shape.source)) {
      const pattern = new RegExp(translatePythonRegex(part), `u${shape.ignoreCase ? 'i' : ''}`);
      if (!texts.some((text) => pattern.test(text))) unused.push(`${shape.kind}: ${part.slice(0, 80)}`);
    }
  }
  assert.deepEqual(unused, []);
});

test('the translation uses no inline modifiers, compiles with the u flag, and widens caseless parts', () => {
  for (const rule of [...RULES.shapes, RULES.countResult, RULES.digitGroups, RULES.labelledGroupsThenNumber,
    RULES.ownsNextDigits, RULES.amountNext]) {
    const source = translatePythonRegex(rule.source);
    assert.ok(!source.includes('(?i'), rule.source.slice(0, 60));
    assert.doesNotThrow(() => new RegExp(source, 'u'));
  }
  assert.equal(translatePythonRegex('(?i:ab[a-z0-9]μ)[A-Z]'), '(?:[aA][bB][a-zA-Z0-9][μΜ])[A-Z]');
  assert.equal(translatePythonRegex('(?i:(?<!brand ))x'), '(?:(?<![bB][rR][aA][nN][dD] ))x');
  // The capturing group the record-number rule reads stays group 1.
  const labelled = new RegExp(`${translatePythonRegex(RULES.labelledGroupsThenNumber.source)}|`, 'u');
  assert.equal(labelled.exec('').length - 1, 1);
});

test('the translator refuses syntax it does not know, on both sides', () => {
  for (const bad of ['\\x41', '(?#note)', 'a)', '(a', '[a', '[[a]]', '\\', '[\\W]', '(?x)a', '\\N']) {
    assert.throws(() => translatePythonRegex(bad), Error, bad);
  }
  for (const good of ['a\\.b', '(?P<x>a)(?P=x)', '(?>a+)b', '\\bword\\Z', '[^\\W_]', '(?<!\\d)(?=a)(?!b)']) {
    assert.doesNotThrow(() => new RegExp(translatePythonRegex(good), 'u'), good);
  }
  assert.ok(new RegExp(translatePythonRegex('(?>a+)a'), 'u').test('aa') === false);
  assert.ok(new RegExp(translatePythonRegex('(?P<x>ab)-(?P=x)'), 'u').test('ab-ab'));
});

test('rules that cannot be compiled hold everything as an error', () => {
  const broken = {...RULES, shapes: [...RULES.shapes, {kind: 'phone', source: '\\x41', ignoreCase: false}]};
  const matcher = subjectMatcher(NOBODY, broken);
  assert.deepEqual(matcher, {ok: false, kind: 'error'});
  assert.equal(identifierRefusal('Lisinopril 10 mg', matcher), 'error');
  assert.equal(subjectMatcher(NOBODY, RULES).ok, true);
});

test('the subject must name the patient and give a readable date of birth', () => {
  for (const subject of [
    null, undefined, 'Zebulon', {}, {names: [], datesOfBirth: ['1903-10-29']}, {names: ['  '], datesOfBirth: ['1903-10-29']},
    {names: ['Jr'], datesOfBirth: ['1903-10-29']}, {names: ['A B'], datesOfBirth: ['1903-10-29']},
    {names: ['Zebulon Thackwray'], datesOfBirth: []}, {names: ['Zebulon Thackwray'], datesOfBirth: ['2/3/01']},
    {names: ['Zebulon Thackwray'], datesOfBirth: ['02/30/1975']}, {names: ['Zebulon Thackwray'], datesOfBirth: ['1975']},
    {names: ['Zebulon Thackwray', 'X'], datesOfBirth: ['1903-10-29']},
  ]) {
    const matcher = subjectMatcher(subject);
    assert.deepEqual(matcher, {ok: false, kind: 'subject_unknown'}, JSON.stringify(subject));
    assert.equal(identifierRefusal('Lisinopril 10 mg', matcher), 'subject_unknown');
  }
  for (const dob of ['1903-10-29', '10/29/1903', '10-29-1903', 'October 29 1903', 'Oct 29, 1903', '29 October 1903',
    '29 Oct 1903', '1903-10-29T00:00:00', '02/29/2024']) {
    assert.equal(subjectMatcher({names: ['Zebulon Thackwray'], datesOfBirth: [dob]}).ok, true, dob);
  }
  assert.equal(subjectMatcher({names: ['Zebulon Thackwray'], datesOfBirth: ['02/29/2023']}).ok, false);
  assert.equal(identifierRefusal('Lisinopril 10 mg', undefined), 'subject_unknown');
});

test('known banner values are refused in the cells, as typed or spoken', () => {
  const banner = subjectMatcher({names: ['Morgan Examplepatient'], datesOfBirth: ['07/04/1975'], recordIds: ['ZZTEST-22018']});
  assert.equal(check('per Morgan', banner), 'known_name');
  assert.equal(check('EXAMPLEPATIENT', banner), 'known_name');
  assert.equal(check('ref zztest 22018', banner), 'known_id');
  assert.equal(check('since July 4th', banner), 'known_id');
  assert.equal(check('since July 4th'), null);
  assert.equal(check('per Morgan'), null);
});

test('the E0 probe is held, and a name with no cue is a known limit', () => {
  assert.equal(check('Penicillin per daughter Invented Person 555-0142'), 'phone');
  assert.equal(check('Penicillin per daughter Invented Person'), null);
});

test('clean clinical text passes and each identifier kind is refused', () => {
  for (const text of ['Lisinopril', '10 mg', 'PO', 'twice daily', 'Rash', 'Type 2 diabetes mellitus', 'BP 120/80',
    'SpO2 98%', '1% hydrocortisone', 'WBC 12000', 'ibuprofen 400-600 3 times daily']) {
    assert.equal(check(text), null, text);
  }
  const kinds = {
    'name is Øystein': 'name', 'Name: Łukasz': 'name', 'call 555-014-2233': 'phone', '٥٥٥-٠١٤٢': 'phone',
    '५५५-०१४२': 'phone', '%35%35%35-0142': 'phone', 'q@example.invalid': 'email', '900-12-3456': 'ssn',
    '12 Invented Street': 'address', 'MRN SYN-99102': 'record_id', 'DOB 02/03/1901': 'date',
    'WBC 12000 PLT 15000 call 555-014-2233': 'phone',
  };
  for (const [text, kind] of Object.entries(kinds)) assert.equal(check(text), kind, text);
});

test('letters outside ASCII are word letters, as in Python (graded by the Python guard at 35c5b73c)', () => {
  const graded = {
    'Łat example.com': null, 'ŁDr Quillon': null, 'quillon Łat example dot com': null, 'Łpid 7': null,
    'pidŁ 7': null, 'Øname: Quillon': 'name', 'ŁMRN': 'record_id', 'ssnŁ 900123456': 'record_id', 'ŁDOB': 'date',
    'ŁŁ 555-014-2233Ł': 'phone',
  };
  for (const [text, kind] of Object.entries(graded)) assert.equal(check(text), kind, text);
});

test('anything but text, and a check that cannot run, is refused', () => {
  for (const value of [500, 0, true, {}, [], null, undefined]) assert.equal(check(value), 'unreadable');
  assert.equal(identifierRefusal('Lisinopril', {ok: true}), 'error');
  assert.equal(identifierRefusal('Lisinopril', {ok: true, compiled: {}}), 'error');
});

test('a refusal repeats: the same text is refused every time', () => {
  for (let i = 0; i < 3; i += 1) {
    assert.equal(check('chart 1234-5678'), 'record_id');
    assert.equal(check('sugars 112 123 131 2 units'), 'record_id');
    assert.equal(check('Lisinopril 10 mg'), null);
  }
});

test('fold and unquote match Python on spaces, dashes, digits and bad escapes', () => {
  assert.equal(fold('a\u00a0b\u2013c\u2019d\u200be'), "a b-c'de");
  assert.equal(fold('\uff15\u0665'), '55');
  assert.equal(unquote('98% sat'), '98% sat');
  assert.equal(unquote('%35%35'), '55');
  assert.equal(unquote('%E2%82'), '\ufffd');
  assert.equal(unquote('plain'), 'plain');
});

test('every refusal kind has its own plain reason, built without the cell text', () => {
  const fallback = refusalReason('no-such-kind');
  for (const kind of REFUSAL_KINDS) {
    const reason = refusalReason(kind);
    assert.match(reason, /^Held: .+\.$/);
    if (kind !== 'error') assert.notEqual(reason, fallback, kind);
  }
  assert.equal(new Set([...REFUSAL_KINDS].map(refusalReason)).size, REFUSAL_KINDS.size);
});

test('long unbroken text is checked quickly', () => {
  for (const unit of ['a.', '1 ', 'id-', 'at ', '9', 'born ', '3 feb ', 'chart ', '123-', 'syn-12-', 'feb 3 4', '1-2 ']) {
    const began = Date.now();
    check(unit.repeat(2000));
    assert.ok(Date.now() - began < 5000, unit);
  }
});

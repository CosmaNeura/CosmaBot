import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import {parseHtml, createElement, mountDocument} from './dom-mock.mjs';
import {computePatientGuardToken} from '../src/chart/index.mjs';
import {
  pageShapeHash,
  verifyBefore,
  verifyAfter,
  buildReceipt,
  assertReceiptSafe,
  readFieldValue,
} from '../src/verify/index.mjs';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'charts', 'jane-empty.html');

function loadJaneDoc() {
  return parseHtml(readFileSync(FIXTURE, 'utf8'));
}

function formDoc({value = '', selected = 'New visit', error = false, modal = false, pid = 'ZZTEST-10041'} = {}) {
  const children = [];
  if (modal) {
    children.push(createElement('div', {role: 'dialog', 'aria-modal': 'true'}, ['Modal']));
  }
  if (error) {
    children.push(createElement('div', {role: 'alert', class: 'validation-error'}, ['Required']));
  }
  const banner = createElement('header', {
    role: 'banner',
    'data-pid': pid,
    class: 'patient-banner',
  }, [
    createElement('span', {'data-patient-name': '1', class: 'patient-name'}, ['Jane Testpatient']),
    createElement('span', {}, ['DOB 03/15/1988']),
    createElement('span', {'data-patient-pid': '1', class: 'patient-pid'}, [`PID ${pid}`]),
  ]);
  const input = createElement('input', {
    id: 'note-field', name: 'note-field', type: 'text', value, 'aria-label': 'Free text',
  }, []);
  input.value = value;
  const select = createElement('select', {id: 'visit-type', name: 'visit-type'}, [
    createElement('option', {value: 'New visit', selected: selected === 'New visit'}, ['New visit']),
    createElement('option', {value: 'Follow-up', selected: selected === 'Follow-up'}, ['Follow-up']),
  ]);
  // Mark selected option
  for (const opt of select.children) {
    opt.selected = (opt.value || opt.innerText) === selected;
  }
  const status = createElement('div', {id: 'save-status', 'aria-label': 'status'}, ['idle']);
  const main = createElement('main', {}, [input, select, status, ...children]);
  return mountDocument(createElement('body', {}, [banner, main]));
}

test('before(fill): patient guard, page shape, empty-or-expected field, no modal', () => {
  const doc = formDoc({value: ''});
  const guard = computePatientGuardToken(doc);
  const shape = pageShapeHash(doc);
  const ok = verifyBefore(doc, {
    stepKind: 'fill',
    expectedPageShapeHash: shape,
    expectedPatientGuardToken: guard.token,
    target: {id: 'note-field'},
    expectedValue: '',
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.stopAndHandOver, false);

  const wrongPatient = verifyBefore(doc, {
    stepKind: 'fill',
    expectedPageShapeHash: shape,
    expectedPatientGuardToken: '0'.repeat(32),
    target: {id: 'note-field'},
  });
  assert.equal(wrongPatient.ok, false);
  assert.equal(wrongPatient.stopAndHandOver, true);
  assert.equal(wrongPatient.reason, 'patient-guard-mismatch');

  const badShape = verifyBefore(doc, {
    stepKind: 'fill',
    expectedPageShapeHash: 'f'.repeat(32),
    expectedPatientGuardToken: guard.token,
    target: {id: 'note-field'},
  });
  assert.equal(badShape.reason, 'page-shape-mismatch');

  const unexpected = verifyBefore(formDoc({value: 'stale'}), {
    stepKind: 'fill',
    expectedPageShapeHash: pageShapeHash(formDoc({value: 'stale'})),
    expectedPatientGuardToken: computePatientGuardToken(formDoc({value: 'stale'})).token,
    target: {id: 'note-field'},
    expectedValue: '',
  });
  assert.equal(unexpected.reason, 'target-unexpected-value');

  const modal = formDoc({modal: true});
  const modalFail = verifyBefore(modal, {
    stepKind: 'fill',
    expectedPageShapeHash: pageShapeHash(modal),
    expectedPatientGuardToken: computePatientGuardToken(modal).token,
    target: {id: 'note-field'},
  });
  assert.equal(modalFail.reason, 'modal-or-error-open');
});

test('after(fill/select): exact readback; validation error fails; button unchanged fails', () => {
  const filled = formDoc({value: 'approved draft text'});
  const guard = computePatientGuardToken(filled);
  const shape = pageShapeHash(filled);
  const fillOk = verifyAfter(filled, {
    stepKind: 'fill',
    expectedPageShapeHash: shape,
    expectedPatientGuardToken: guard.token,
    target: {id: 'note-field'},
    approvedValue: 'approved draft text',
  });
  assert.equal(fillOk.ok, true);

  const fillBad = verifyAfter(filled, {
    stepKind: 'fill',
    expectedPageShapeHash: shape,
    expectedPatientGuardToken: guard.token,
    target: {id: 'note-field'},
    approvedValue: 'other',
  });
  assert.equal(fillBad.reason, 'fill-readback-mismatch');
  assert.equal(fillBad.stopAndHandOver, true);

  const selected = formDoc({selected: 'Follow-up'});
  const selectOk = verifyAfter(selected, {
    stepKind: 'select',
    expectedPageShapeHash: pageShapeHash(selected),
    expectedPatientGuardToken: computePatientGuardToken(selected).token,
    target: {id: 'visit-type'},
    selectedOption: 'Follow-up',
  });
  assert.equal(selectOk.ok, true);
  assert.equal(readFieldValue(selected.getElementById('visit-type')), 'Follow-up');

  const withError = formDoc({value: 'x', error: true});
  const err = verifyAfter(withError, {
    stepKind: 'fill',
    expectedPageShapeHash: pageShapeHash(withError),
    expectedPatientGuardToken: computePatientGuardToken(withError).token,
    target: {id: 'note-field'},
    approvedValue: 'x',
  });
  assert.equal(err.reason, 'validation-error');

  const beforeShape = pageShapeHash(formDoc());
  const unchanged = verifyAfter(formDoc(), {
    stepKind: 'button',
    expectedPageShapeHash: beforeShape,
    expectedPatientGuardToken: computePatientGuardToken(formDoc()).token,
    priorPageShapeHash: beforeShape,
  });
  assert.equal(unchanged.reason, 'page-unchanged-after-button');
});

test('retry at most once and only with providerApproved', () => {
  const doc = formDoc({value: ''});
  const guard = computePatientGuardToken(doc);
  // Missing target → fail; without providerApproved, no second attempt.
  const noRetry = verifyBefore(doc, {
    stepKind: 'fill',
    expectedPageShapeHash: pageShapeHash(doc),
    expectedPatientGuardToken: guard.token,
    target: {id: 'missing-field'},
  });
  assert.equal(noRetry.ok, false);
  assert.equal(noRetry.receipts.length, 1);
  assert.equal(noRetry.receipts[0].attempt, 0);

  const withFlag = verifyBefore(doc, {
    stepKind: 'fill',
    expectedPageShapeHash: pageShapeHash(doc),
    expectedPatientGuardToken: guard.token,
    target: {id: 'missing-field'},
    providerApproved: true,
  });
  assert.equal(withFlag.ok, false);
  assert.equal(withFlag.receipts.length, 2);
  assert.equal(withFlag.receipts[1].attempt, 1);
});

test('receipts hold step kind, hashes, pass/fail reason only — never page text/values/names', () => {
  const doc = loadJaneDoc();
  const guard = computePatientGuardToken(doc);
  const shape = pageShapeHash(doc);
  const result = verifyBefore(doc, {
    stepKind: 'button',
    expectedPageShapeHash: shape,
    expectedPatientGuardToken: guard.token,
    target: {css: 'main'},
  });
  for (const receipt of result.receipts) {
    assertReceiptSafe(receipt);
    const json = JSON.stringify(receipt);
    assert.ok(!json.includes('Jane'));
    assert.ok(!json.includes('Testpatient'));
    assert.ok(!json.includes('No known allergies'));
    assert.ok(!Object.prototype.hasOwnProperty.call(receipt, 'value'));
    assert.ok(!Object.prototype.hasOwnProperty.call(receipt, 'text'));
  }
  const receipt = buildReceipt({
    stepKind: 'fill',
    phase: 'before',
    ok: false,
    reason: 'target-missing',
    pageShapeHash: shape,
    patientGuardHash: guard.token,
  });
  assertReceiptSafe(receipt);
});

test('before(select): option must be in the field list', () => {
  const doc = formDoc();
  const fail = verifyBefore(doc, {
    stepKind: 'select',
    expectedPageShapeHash: pageShapeHash(doc),
    expectedPatientGuardToken: computePatientGuardToken(doc).token,
    target: {id: 'visit-type'},
    selectedOption: 'Emergency',
  });
  assert.equal(fail.reason, 'option-not-in-list');
});

test('select value≠label: before and after agree on value or visible label', () => {
  const banner = createElement('header', {
    role: 'banner',
    'data-pid': 'ZZTEST-10041',
    class: 'patient-banner',
  }, [
    createElement('span', {'data-patient-name': '1', class: 'patient-name'}, ['Jane Testpatient']),
    createElement('span', {}, ['DOB 03/15/1988']),
    createElement('span', {'data-patient-pid': '1', class: 'patient-pid'}, ['PID ZZTEST-10041']),
  ]);
  const select = createElement('select', {id: 'visit-code', name: 'visit-code'}, [
    createElement('option', {value: 'new_visit'}, ['New visit']),
    createElement('option', {value: 'follow_up', selected: true}, ['Follow-up']),
  ]);
  for (const opt of select.children) {
    opt.selected = opt.value === 'follow_up';
  }
  const doc = mountDocument(createElement('body', {}, [banner, createElement('main', {}, [select])]));
  const guard = computePatientGuardToken(doc);
  const shape = pageShapeHash(doc);

  for (const selectedOption of ['follow_up', 'Follow-up']) {
    const before = verifyBefore(doc, {
      stepKind: 'select',
      expectedPageShapeHash: shape,
      expectedPatientGuardToken: guard.token,
      target: {id: 'visit-code'},
      selectedOption,
    });
    assert.equal(before.ok, true, `before should accept ${selectedOption}`);

    const after = verifyAfter(doc, {
      stepKind: 'select',
      expectedPageShapeHash: shape,
      expectedPatientGuardToken: guard.token,
      target: {id: 'visit-code'},
      selectedOption,
    });
    assert.equal(after.ok, true, `after should accept ${selectedOption}`);
    assert.notEqual(after.reason, 'select-readback-mismatch');
  }
});

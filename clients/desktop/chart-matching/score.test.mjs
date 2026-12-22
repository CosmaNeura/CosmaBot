import assert from 'node:assert/strict';
import {test} from 'node:test';
import {contradictionScore, evaluateBundledVisits, medicationScore} from './score.mjs';

const med = (name, dose = '10 mg') => ({name, dose, status: 'active'});

test('strict and paired X1 scores count duplicates, misses and extras at most once', () => {
  const first = med('Belvador');
  const second = med('Caldemer');
  const wrong = med('Ferovin');
  const visit = {expected: [first, second], medications: [first], pendingStarts: [second]};
  const chartOff = {expected: [second], medications: [], pendingStarts: [second]};
  assert.equal(medicationScore([visit]).rate, 0.5);
  assert.equal(medicationScore([visit], true).rate, 1);
  assert.equal(medicationScore([chartOff]).rate, 0);
  assert.equal(medicationScore([chartOff], true).rate, 1);
  assert.equal(medicationScore([{...visit, pendingStarts: [wrong]}], true).rate, 0.5);
  assert.equal(medicationScore([{...visit, pendingStarts: [first]}], true).rate, 0.5);
  assert.equal(medicationScore([{...visit, pendingStarts: [second, wrong]}], true).rate, 2 / 3);
  assert.equal(medicationScore([{...chartOff, pendingStarts: [second, wrong]}], true).rate, 0.5);
  assert.equal(medicationScore([{...chartOff, pendingStarts: [wrong]}], true).rate, 0);
  assert.equal(medicationScore([]).rate, null);
});

test('X3 uses one match per seeded conflict and counts false-flagged clean visits', () => {
  const first = {kind: 'dose-mismatch', section: 'meds', index: 0, turn: 'a'};
  const second = {...first, index: 1};
  const score = contradictionScore([
    {expected: [first, second], actual: [first, first]},
    {expected: [], actual: [first, second]},
    {expected: [], actual: []},
  ]);
  assert.deepEqual(score.recall, {hits: 1, total: 2, rate: 0.5});
  assert.equal(score.extraFlags, 3);
  assert.equal(score.misses, 1);
  assert.deepEqual(score.cleanVisitFalseFlagRate, {hits: 1, total: 2, rate: 0.5});
  assert.equal(contradictionScore([]).recall.rate, null);
});

test('bundled invented benchmark reports X1–X3 counts and refuses external corpus inputs', async () => {
  const report = await evaluateBundledVisits();
  assert.match(report.evidence, /No model or E1\/E2 evidence/);
  assert.deepEqual(report.x1.strictWith, {hits: 8, total: 9, rate: 8 / 9});
  assert.deepEqual(report.x1.pairedWithout, {hits: 1, total: 9, rate: 1 / 9});
  assert.equal(report.x1.lift, 1 - 1 / 9);
  assert.equal(report.x1.noChangeRetention.rate, 1);
  assert.equal(report.x2.withChart.counts.correctProposal, 2);
  assert.equal(report.x2.withChart.counts.silentSubstitutions, 0);
  assert.equal(report.x2.withChart.patientMedicationError.total, 6);
  assert.equal(report.x2.withChart.patientMedicationError.rate, 0);
  assert.equal(report.x2.withoutChart.counts.ambiguous, 1);
  assert.deepEqual(report.x3.recall, {hits: 5, total: 6, rate: 5 / 6});
  assert.equal(report.x3.fixtureThresholdsMet, false);
  await assert.rejects(evaluateBundledVisits(['/local/other-corpus.json']), /Only the bundled/);
});

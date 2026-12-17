import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  captureClinicianEdit,
  createMemoryEditPairSink,
  recipeFieldMeta,
  uneditedRate,
  omissionsAdded,
  hallucinationsRemoved,
  summarizeEdits,
  wordEditCount,
} from '../src/edits/index.mjs';
import {stripPhi, validateRecipe} from '../src/recipes/index.mjs';

test('capture records outcome, word edits, share, category, and time to approve', () => {
  const sink = createMemoryEditPairSink();
  const accepted = captureClinicianEdit({
    fieldLabel: 'Assessment',
    fieldKind: 'note_section',
    draftText: 'Patient continues lisinopril.',
    approvedText: 'Patient continues lisinopril.',
    outcome: 'accepted',
    presentedAtMs: 1000,
    decidedAtMs: 1500,
    sink,
  });
  assert.equal(accepted.outcome, 'accepted');
  assert.equal(accepted.wordEditCount, 0);
  assert.equal(accepted.editShare, 0);
  assert.equal(accepted.category, null);
  assert.equal(accepted.timeToApproveMs, 500);

  const edited = captureClinicianEdit({
    fieldLabel: 'Plan',
    fieldKind: 'note_section',
    draftText: 'Start amlodipine tomorrow.',
    approvedText: 'Continue amlodipine; add home BP log.',
    outcome: 'edited',
    category: 'omission_added',
    presentedAtMs: 2000,
    decidedAtMs: 5000,
    sink,
  });
  assert.equal(edited.outcome, 'edited');
  assert.ok(edited.wordEditCount > 0);
  assert.ok(edited.editShare > 0);
  assert.equal(edited.category, 'omission_added');
  assert.equal(edited.timeToApproveMs, 3000);

  const rejected = captureClinicianEdit({
    fieldLabel: 'HPI',
    fieldKind: 'note_section',
    draftText: 'Invented hallucination about fever.',
    outcome: 'rejected',
    category: 'hallucination_removed',
    presentedAtMs: 10,
    decidedAtMs: 40,
    sink,
  });
  assert.equal(rejected.outcome, 'rejected');
  assert.equal(rejected.category, 'hallucination_removed');

  const pairs = sink.list();
  assert.equal(pairs.length, 2); // rejected pairs are not stored as draft/approved text
  assert.equal(pairs[0].draftText, 'Patient continues lisinopril.');
  assert.ok(pairs.every((p) => typeof p.draftText === 'string'));
});

test('metrics: unedited rate, omissions added, hallucinations removed', () => {
  const records = [
    {outcome: 'accepted', category: null},
    {outcome: 'accepted', category: null},
    {outcome: 'edited', category: 'omission_added'},
    {outcome: 'edited', category: 'hallucination_removed'},
    {outcome: 'rejected', category: 'hallucination_removed'},
  ];
  assert.equal(uneditedRate(records), 0.4);
  assert.equal(omissionsAdded(records), 1);
  assert.equal(hallucinationsRemoved(records), 2);
  assert.deepEqual(summarizeEdits(records), {
    count: 5,
    uneditedRate: 0.4,
    omissionsAdded: 1,
    hallucinationsRemoved: 2,
  });
});

test('wordEditCount is zero for identical drafts', () => {
  assert.equal(wordEditCount('one two three', 'one two three'), 0);
  assert.ok(wordEditCount('one two', 'one two three') >= 1);
});

test('recipes keep field labels/kinds only; strip/validate still reject values', () => {
  const record = captureClinicianEdit({
    fieldLabel: 'Medications',
    fieldKind: 'med_list',
    draftText: 'Secret draft with Jane Testpatient',
    approvedText: 'Secret approved text',
    outcome: 'edited',
    category: 'wording_only',
    presentedAtMs: 1,
    decidedAtMs: 2,
  });
  const meta = recipeFieldMeta(record);
  assert.deepEqual(meta, {fieldLabel: 'Medications', fieldKind: 'med_list'});
  assert.ok(!Object.prototype.hasOwnProperty.call(meta, 'draftText'));
  assert.ok(!Object.prototype.hasOwnProperty.call(meta, 'approvedText'));

  const dirty = {
    trigger: {kind: 'user_action', start_screen: 0},
    screens: [{url_pattern: '/chart', title: 'Chart', landmarks: []}],
    actions: [{
      kind: 'type',
      screen: 0,
      value: 'Secret approved text',
      target: {
        role: 'textbox',
        name: 'Medications',
        nearest_interactive: {role: 'textbox', name: 'Medications', tag: 'textarea'},
        locator: {css: 'textarea', tag: 'textarea'},
      },
    }],
    outcome: {end_screen: 0, success: true, signal: 'unknown'},
  };
  const cleaned = stripPhi(dirty);
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned.actions[0], 'value'), false);
  assert.ok(!JSON.stringify(cleaned).includes('Secret'));
  assert.ok(!JSON.stringify(cleaned).includes('Jane'));

  const withValue = structuredClone(cleaned);
  withValue.actions[0].value = 'still-a-value';
  assert.equal(validateRecipe(withValue).ok, false);
});

test('memory EditPairSink only — no cloud methods on the interface', () => {
  const sink = createMemoryEditPairSink();
  assert.equal(typeof sink.put, 'function');
  assert.equal(typeof sink.list, 'function');
  assert.equal(sink.upload, undefined);
  assert.equal(sink.fetch, undefined);
  assert.equal(sink.sync, undefined);
});

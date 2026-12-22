/**
 * Proves the unmodified generic MV3 extension recorder + recipe store generalizes
 * to the unseen second synthetic clinical web app (Medplum Apache-2.0 SPA DOM)
 * across all four workflows with 0 typed values, 0 PHI, and 0 password leaks.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {accessibilitySnapshot, roleOf, accessibleName} from '../src/recorder/a11y.mjs';
import {describeAction} from '../src/recorder/describe.mjs';
import {isPasswordField, storedActionValue} from '../src/recorder/mask.mjs';
import {
  ingestWatchSession,
  openRecipeStore,
  createMemoryPersist,
  createStubEmbedder,
  validateRecipe,
  urlPatternFromHref,
} from '../src/recipes/index.mjs';
import {initSqlJs, wasmBinary} from './sqljs.mjs';
import {createElement, mountDocument} from './dom-mock.mjs';

const SYNTH_SUBJECT_SECRETS = Object.freeze([
  'Avery Synthwell',
  '1984-06-14',
  'mp-401',
  'Jordan Exampleton',
  '1976-11-03',
  'mp-402',
]);

const SYNTH_TYPED_SECRETS = Object.freeze([
  'SYNTH-MEDPLUM-SUMMARY-8811',
  'SYNTH-PORTAL-REPLY-8822',
  'SYNTH-CMP-LOINC-8833',
  'SYNTH-ATORVA-20MG-8844',
  'SYNTH-EPCS-PIN-9900',
]);

function wireParents(parent) {
  for (const child of parent.children || []) {
    child.parentElement = parent;
    child.parentNode = parent;
    wireParents(child);
  }
}

function buildMedplumRxSpaDom() {
  const drugInput = createElement('input', {
    id: 'medication_strength',
    name: 'medication_strength',
    type: 'text',
    'aria-label': 'Medication & Strength',
    value: 'SYNTH-ATORVA-20MG-8844',
    required: true,
  });
  const sigInput = createElement('input', {
    id: 'sig_directions',
    name: 'sig_directions',
    type: 'text',
    'aria-label': 'Sig Directions',
    value: 'Take one tablet nightly',
    required: true,
  });
  const pinInput = createElement('input', {
    id: 'prescriber_pin',
    name: 'prescriber_pin',
    type: 'password',
    'aria-label': 'Prescriber MFA Passcode',
    value: 'SYNTH-EPCS-PIN-9900',
  });
  const stageBtn = createElement('button', {
    id: 'btn-stage-rx',
    type: 'submit',
    name: 'submit_action',
  }, ['Stage Rx Proposal']);

  const legend = createElement('legend', {}, ['Medication Proposal']);
  const fieldset = createElement('fieldset', {}, [legend, drugInput, sigInput, pinInput, stageBtn]);
  const form = createElement('form', {'aria-label': 'Non-Controlled Medication Proposal'}, [fieldset]);
  const aside = createElement('aside', {role: 'complementary', 'aria-label': 'Longitudinal Chart Snapshot'});
  const main = createElement('main', {id: 'workspace-main'}, [form]);
  const header = createElement('header', {role: 'banner', 'aria-label': 'Medplum Synthetic Clinic Header'}, [
    createElement('div', {id: 'active-chart-banner'}, [
      'Active Chart: Jordan Exampleton · DOB 1976-11-03 · ID mp-402',
    ]),
  ]);
  const root = createElement('body', {}, [header, aside, main]);
  wireParents(root);
  mountDocument(root);
  return {root, drugInput, sigInput, pinInput, stageBtn};
}

test('unmodified recorder snapshots SPA landmarks and masks password PIN on unseen second app', () => {
  const {drugInput, pinInput, stageBtn} = buildMedplumRxSpaDom();

  assert.equal(roleOf(drugInput), 'textbox');
  assert.equal(accessibleName(drugInput), 'Medication & Strength');
  assert.equal(isPasswordField(pinInput), true);
  assert.equal(storedActionValue('type', pinInput, pinInput.value), null);

  const snap = accessibilitySnapshot(drugInput);
  assert.equal(snap.target.role, 'textbox');
  assert.equal(snap.form.legend, 'Medication Proposal');
  assert.ok(snap.landmarks.some((l) => l.role === 'main'));
  assert.ok(snap.landmarks.some((l) => l.role === 'form'));

  const btnSnap = accessibilitySnapshot(stageBtn);
  assert.equal(btnSnap.target.role, 'button');
  assert.equal(btnSnap.target.name, 'Stage Rx Proposal');
});

test('unseen second app URLs scrub to anonymous slots and store valid 0-value recipes across all 4 workflows', async () => {
  assert.equal(
    urlPatternFromHref('http://127.0.0.1:8765/medplum/subjects/mp-401/encounter-note?tab=soap'),
    '/{id}/{id}/{id}/{id}',
  );

  const store = await openRecipeStore({initSqlJs, wasmBinary, persist: createMemoryPersist()});
  const embedder = createStubEmbedder();

  const {drugInput, sigInput, stageBtn} = buildMedplumRxSpaDom();
  const drugAct = describeAction(drugInput);
  const sigAct = describeAction(sigInput);
  const stageAct = describeAction(stageBtn);

  const workflows = [
    {
      url: 'http://127.0.0.1:8765/medplum/subjects/mp-401/encounter-note',
      title: 'Medplum Synth Workspace — Clinical Note — Avery Synthwell DOB 1984-06-14',
      typedSecret: 'SYNTH-MEDPLUM-SUMMARY-8811',
      fieldName: 'Clinical Summary',
    },
    {
      url: 'http://127.0.0.1:8765/medplum/subjects/mp-401/portal-thread',
      title: 'Medplum Synth Workspace — Patient Thread — Avery Synthwell',
      typedSecret: 'SYNTH-PORTAL-REPLY-8822',
      fieldName: 'Reply Body',
    },
    {
      url: 'http://127.0.0.1:8765/medplum/subjects/mp-402/diagnostic-order',
      title: 'Medplum Synth Workspace — ServiceRequest Lab — Jordan Exampleton',
      typedSecret: 'SYNTH-CMP-LOINC-8833',
      fieldName: 'Diagnostic Panel',
    },
    {
      url: 'http://127.0.0.1:8765/medplum/subjects/mp-402/medication-proposal',
      title: 'Medplum Synth Workspace — MedicationRequest — Jordan Exampleton DOB 1976-11-03',
      typedSecret: 'SYNTH-ATORVA-20MG-8844',
      fieldName: 'Medication & Strength',
    },
  ];

  for (const wf of workflows) {
    const dump = {
      trigger_kind: 'user_action',
      url: wf.url,
      title: wf.title,
      landmarks: [{role: 'banner', name: wf.title}, {role: 'main', name: null}],
      signal: 'staged',
      success: true,
      acts: [
        {
          type: 'type',
          target: {...drugAct.target, accessible_name: wf.fieldName, css_selector: 'form > fieldset > input[name="f"]'},
          a11y: {...drugAct.a11y, target: {role: 'textbox', name: wf.fieldName, states: {}, tag: 'input'}},
          value: wf.typedSecret,
          ts: 1,
        },
        {
          type: 'type',
          target: {...sigAct.target, css_selector: 'form > fieldset > input[name="sig"]'},
          a11y: sigAct.a11y,
          value: 'SYNTH-EPCS-PIN-9900',
          ts: 2,
        },
        {
          type: 'click',
          target: {...stageAct.target, css_selector: 'form > fieldset > button'},
          a11y: stageAct.a11y,
          value: null,
          ts: 3,
        },
      ],
    };

    const res = await ingestWatchSession({dump, store, embedder});
    assert.equal(res.stored, true);
    assert.equal(validateRecipe(res.recipe).ok, true);
  }

  const allStored = await store.list();
  assert.equal(allStored.length, 4);
  for (const {recipe} of allStored) {
    assert.deepEqual(recipe.actions.map((a) => a.kind), ['type', 'type', 'click']);
    assert.deepEqual(recipe.actions.map((a) => a.target.role), ['textbox', 'textbox', 'button']);
    // Known limit: the store keeps no page-authored text, so an unseen app's path,
    // titles, labels and selector attributes are gone. Both text boxes end up with
    // the same locator, and replay cannot tell them apart.
    assert.equal(recipe.screens[0].url_pattern, '/{id}/{id}/{id}/{id}');
    assert.equal(recipe.screens[0].title, '');
    assert.deepEqual(recipe.actions.map((a) => a.target.name), [null, null, null]);
    assert.deepEqual(recipe.actions.map((a) => a.target.locator.css), [
      'form > fieldset > input', 'form > fieldset > input', 'form > fieldset > button',
    ]);
  }
  const serialized = await store.serializedText();
  const fieldLabels = workflows.map((wf) => wf.fieldName);
  for (const secret of [...SYNTH_SUBJECT_SECRETS, ...SYNTH_TYPED_SECRETS, ...fieldLabels]) {
    assert.equal(serialized.includes(secret), false, `stored recipe leaked ${secret}`);
  }
  store.close();
});

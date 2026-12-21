import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  validateRecipe,
  loadRecipeSchema,
  stripPhi,
  stripPageText,
  sanitizeCssLocator,
  PLACEHOLDERS,
  isAllowlistedLabel,
  isAllowlistedWord,
  allowlistWordVocab,
  SURNAME_RISK_WORDS,
  recipeFromSession,
  urlPatternFromHref,
  scrubUrlPattern,
  createStubEmbedder,
  openRecipeStore,
  createMemoryPersist,
  ingestWatchSession,
  ingestRecipe,
} from '../src/recipes/index.mjs';
import {initSqlJs, wasmBinary} from './sqljs.mjs';
import {
  buildTypingSession,
  TYPED_SECRETS,
  PAGE_PHI_SECRETS,
  SECRET_DIGIT_RUNS,
} from './fixtures/openemr-watch-session.mjs';

function assertNoSecretsInText(text, label) {
  for (const secret of TYPED_SECRETS) {
    assert.ok(!text.includes(secret), `${label} must not contain typed secret ${secret}`);
  }
  for (const secret of PAGE_PHI_SECRETS) {
    assert.ok(!text.includes(secret), `${label} must not contain page PHI ${secret}`);
  }
  for (const digits of SECRET_DIGIT_RUNS) {
    assert.ok(!text.includes(digits), `${label} must not contain digits ${digits}`);
  }
}

test('schema is the four-part structure with additionalProperties false everywhere', () => {
  const schema = loadRecipeSchema();
  assert.deepEqual(Object.keys(schema.properties).sort(), ['actions', 'outcome', 'screens', 'trigger']);
  assert.equal(schema.additionalProperties, false);
  const stack = [schema];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (node.type === 'object' || node.properties) {
      assert.equal(node.additionalProperties, false, JSON.stringify(node).slice(0, 160));
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') stack.push(value);
    }
  }
});

test('schema rejects an extra value field on actions and at the root', () => {
  const good = {
    trigger: {kind: 'user_action', start_screen: 0},
    screens: [{url_pattern: '/openemr-watch.html', title: 'Invented OpenEMR watch fixture', landmarks: []}],
    actions: [{
      kind: 'type',
      screen: 0,
      target: {
        role: 'textbox',
        name: 'Name',
        nearest_interactive: {role: 'textbox', name: 'Name', tag: 'input'},
        locator: {css: 'input[name="q"]', tag: 'input'},
      },
    }],
    outcome: {end_screen: 0, success: true, signal: 'unknown'},
  };
  assert.equal(validateRecipe(good).ok, true);

  const withActionValue = structuredClone(good);
  withActionValue.actions[0].value = 'ZZTEST-VALUE-1234';
  const actionReject = validateRecipe(withActionValue);
  assert.equal(actionReject.ok, false);
  assert.match(actionReject.path, /value/);

  const withRootValue = structuredClone(good);
  withRootValue.value = 'nope';
  assert.equal(validateRecipe(withRootValue).ok, false);

  const withTargetValue = structuredClone(good);
  withTargetValue.actions[0].target.value = 'secret';
  assert.equal(validateRecipe(withTargetValue).ok, false);
});

test('url patterns drop ids and query values', () => {
  assert.equal(
    urlPatternFromHref('http://127.0.0.1:8765/openemr/interface/patient_file/998877/summary?tab=chart&x=1'),
    '/openemr/interface/patient_file/{id}/summary',
  );
  assert.equal(urlPatternFromHref('/patient/abcd1234ef/chart'), '/patient/{id}/chart');
  assert.equal(scrubUrlPattern('/find?name=Smith#x'), '/find');
  assert.equal(scrubUrlPattern('/chart;jsessionid=ABC123/view'), '/chart/view');
  assert.ok(!scrubUrlPattern('/chart;jsessionid=ABC123/view').includes('jsessionid'));
  assert.ok(!scrubUrlPattern('/chart;jsessionid=ABC123/view').includes('ABC123'));
  assert.equal(validateRecipe({
    trigger: {kind: 'user_action', start_screen: 0},
    screens: [{url_pattern: '/find?name=Smith', title: 'Save', landmarks: []}],
    actions: [],
    outcome: {end_screen: 0, success: true, signal: 'unknown'},
  }).ok, false);
});

test('strip drops typed and input/select values entirely and never hashes them', () => {
  const dirty = {
    trigger: {kind: 'user_action', start_screen: 0},
    screens: [{url_pattern: '/', title: 'Save', landmarks: []}],
    actions: [{
      kind: 'type',
      screen: 0,
      value: 'ZZTEST-VALUE-1234',
      typed_value: 'Jane Testpatient DOB 01/02/1990',
      input_value: 'x',
      select_value: 'Follow-up',
      target: {
        role: 'textbox',
        name: 'Name',
        value: 'still-here',
        nearest_interactive: {role: 'textbox', name: 'Name', tag: 'input'},
        locator: {css: 'input', tag: 'input'},
      },
    }],
    outcome: {end_screen: 0, success: true, signal: 'unknown'},
  };
  const cleaned = stripPhi(dirty);
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned.actions[0], 'value'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned.actions[0], 'typed_value'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned.actions[0], 'input_value'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned.actions[0], 'select_value'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned.actions[0].target, 'value'), false);
  const json = JSON.stringify(cleaned);
  assert.ok(!json.includes('ZZTEST'));
  assert.ok(!json.includes('Jane'));
  assert.ok(!json.includes('still-here'));
  assert.ok(!json.includes('sha'));
  assert.ok(!json.includes('hash'));
  assert.equal(cleaned.actions[0].kind, 'type');
});

test('strip replaces each patient-looking page-text class with fixed placeholders', () => {
  assert.equal(stripPageText('Save'), 'Save');
  assert.equal(stripPageText('Allergies'), 'Allergies');
  assert.equal(stripPageText('Patient Summary'), 'Patient Summary');
  assert.equal(stripPageText('Notes'), 'Notes');
  assert.equal(stripPageText('Free text'), 'Free text');
  assert.equal(stripPageText('Visit type'), 'Visit type');
  assert.ok(isAllowlistedLabel('Patient Summary'));

  assert.equal(stripPageText('Jane Testpatient'), PLACEHOLDERS.name);
  assert.equal(stripPageText('Smith, John'), PLACEHOLDERS.text);
  assert.equal(stripPageText('SMITH, JOHN'), PLACEHOLDERS.text);
  assert.equal(stripPageText('john smith'), PLACEHOLDERS.text);
  // Non-allowlisted words collapse; "chart" stays from the UI label vocab.
  assert.equal(stripPageText('Open chart for Smith, John'), `${PLACEHOLDERS.text} chart ${PLACEHOLDERS.text}`);
  assert.equal(stripPageText('Patient: Jane'), `Patient: ${PLACEHOLDERS.text}`);
  // Punctuation-glued names: final letter/digit-run guard fails the whole string.
  assert.equal(stripPageText('Patient:Smith'), PLACEHOLDERS.text);
  assert.equal(stripPageText('(smith)'), PLACEHOLDERS.text);
  assert.equal(stripPageText('[Smith]'), PLACEHOLDERS.text);
  assert.equal(stripPageText('"Smith"'), PLACEHOLDERS.text);
  assert.equal(stripPageText('@jsmith'), PLACEHOLDERS.text);
  assert.equal(stripPageText('Smith,John'), PLACEHOLDERS.text);
  assert.equal(stripPageText('03/05/80'), PLACEHOLDERS.text);
  assert.match(stripPageText('Seen 01/02/1990'), new RegExp(PLACEHOLDERS.date.replace(/[[\]]/g, '\\$&')));
  assert.match(stripPageText('DOB 01/02/1990'), new RegExp(PLACEHOLDERS.date.replace(/[[\]]/g, '\\$&')));
  assert.match(stripPageText('MRN 998877'), new RegExp(PLACEHOLDERS.mrn.replace(/[[\]]/g, '\\$&')));
  assert.match(stripPageText('Account Number 445566'), new RegExp(PLACEHOLDERS.mrn.replace(/[[\]]/g, '\\$&')));
  assert.match(stripPageText('Call 555-014-2299'), new RegExp(PLACEHOLDERS.phone.replace(/[[\]]/g, '\\$&')));
  assert.match(stripPageText('jane.testpatient@example.test'), new RegExp(PLACEHOLDERS.email.replace(/[[\]]/g, '\\$&')));
  assert.match(stripPageText('12 Invented St'), new RegExp(PLACEHOLDERS.address.replace(/[[\]]/g, '\\$&')));
  assert.match(stripPageText('code 12345'), new RegExp(PLACEHOLDERS.digits.replace(/[[\]]/g, '\\$&')));
  assert.equal(stripPageText('Visit 12'), `Visit ${PLACEHOLDERS.text}`);
  // NFKC: circled / full-width letters normalize before deny (CB-05 carry-forward).
  assert.equal(stripPageText('Ｓｍｉｔｈ'), PLACEHOLDERS.text);
  assert.equal(stripPageText('Ⓢmith'), PLACEHOLDERS.text);
  // #462 recipe privacy: digit-free name/type/role attrs are stripped; tags only remain.
  assert.equal(sanitizeCssLocator('form > fieldset > input[name="q"]'), 'form > fieldset > input');
  assert.equal(sanitizeCssLocator('button#search-btn'), 'button');
  // Disallowed attrs leave quotes/brackets → null (do not split on ">" inside quotes).
  assert.equal(sanitizeCssLocator('div[contenteditable="true"]'), null);
  assert.equal(sanitizeCssLocator('a[aria-label="Chart > John Smith"]'), null);
  assert.equal(sanitizeCssLocator('#only-id'), null);
  // Backslash escape must refuse (CB-05 / CB-02 carry-forward).
  assert.equal(sanitizeCssLocator('a#crumb-Patients\\>Doe'), null);
  // Digit-bearing name attrs refuse the whole locator (Fable #453 / CB-02 hygiene).
  assert.equal(sanitizeCssLocator('input[name="pt_998877"]'), null);
  assert.equal(sanitizeCssLocator('input[name="visit-type"]'), 'input');
  // NFKC before CSS sanitize so full-width brackets cannot sneak past the refuse.
  assert.equal(sanitizeCssLocator('div［id="x"］'), null);
});

test('allowlist vocabulary drops surname-risk words such as Page', () => {
  const vocab = allowlistWordVocab();
  for (const word of SURNAME_RISK_WORDS) {
    assert.equal(isAllowlistedWord(word), false, `${word} must not be allowlisted`);
    assert.equal(vocab.has(word), false, `${word} must not be in word vocab`);
  }
  assert.equal(isAllowlistedWord('page'), false);
  assert.equal(stripPageText('Page'), PLACEHOLDERS.text);
  // Digit tokens must never enter the allowlist word vocabulary.
  for (const word of vocab) {
    assert.equal(/\d/.test(word), false, `vocab word ${word} must not contain digits`);
  }
});

test('recipeFromSession never copies typed values into the draft', () => {
  const draft = recipeFromSession(buildTypingSession());
  const json = JSON.stringify(draft);
  for (const secret of TYPED_SECRETS) {
    assert.ok(!json.includes(secret), `draft must not copy typed secret ${secret}`);
  }
  assert.ok(draft.actions.some(step => step.kind === 'type'));
  assert.ok(draft.actions.every(step => !('value' in step)));
  assert.match(draft.screens[0].url_pattern, /\{id\}/);
  assert.ok(!draft.screens[0].url_pattern.includes('?'));
});

test('ingest drops recipes that fail schema validation after strip — nothing is stored', async () => {
  const store = await openRecipeStore({initSqlJs, wasmBinary, persist: createMemoryPersist()});
  let saves = 0;
  const gated = {
    async save(recipe, embedding) {
      saves += 1;
      return store.save(recipe, embedding);
    },
  };

  const broken = {
    trigger: {kind: 'nope', start_screen: 0},
    screens: [{url_pattern: '/', title: 'Save', landmarks: []}],
    actions: [{
      kind: 'type',
      screen: 0,
      value: 'ZZTEST-VALUE-1234',
      target: {
        role: 'textbox',
        name: 'Name',
        nearest_interactive: {role: 'textbox', name: 'Name', tag: 'input'},
        locator: {css: 'input', tag: 'input'},
      },
    }],
    outcome: {end_screen: 0, success: true, signal: 'unknown'},
  };

  const dropped = await ingestRecipe({recipe: broken, store: gated, embedder: createStubEmbedder()});
  assert.equal(dropped.stored, false);
  assert.equal(dropped.reason, 'schema');
  assert.equal(saves, 0);
  assert.equal((await store.list()).length, 0);
  assert.equal(Object.prototype.hasOwnProperty.call(dropped.recipe.actions[0], 'value'), false);

  await assert.rejects(
    () => store.save({
      trigger: {kind: 'nope', start_screen: 0},
      screens: [{url_pattern: '/', title: 'Save', landmarks: []}],
      actions: [],
      outcome: {end_screen: 0, success: true, signal: 'unknown'},
    }, null),
  );
  assert.equal((await store.list()).length, 0);
  store.close();
});

test('stub embedder is deterministic and store keeps a nullable embedding column', async () => {
  const embedder = createStubEmbedder(8);
  const recipe = recipeFromSession({
    url: 'http://127.0.0.1:8765/openemr-watch.html',
    title: 'Invented OpenEMR watch fixture',
    acts: [{
      type: 'click',
      target: {
        tag: 'button', aria_role: 'button', accessible_name: 'Search',
        css_selector: 'button#search-btn', element_text: 'Search',
      },
      a11y: {target: {role: 'button', name: 'Search', tag: 'button'}, landmarks: [], form: {}},
    }],
  });
  const stripped = stripPhi(recipe);
  const a = embedder.embed(stripped);
  const b = embedder.embed(stripped);
  assert.deepEqual(a, b);
  assert.equal(a.length, 8);
  assert.equal(stripped.actions[0].target.locator.css, 'button');

  const store = await openRecipeStore({initSqlJs, wasmBinary, persist: createMemoryPersist()});
  await store.save(stripped, null);
  await store.save(stripped, a);
  const rows = await store.list();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].embedding, null);
  assert.deepEqual(rows[1].embedding, a);
  store.close();
});

test('G1: recorder-to-recipe-to-store path stores 0 typed values from synthetic OpenEMR sessions', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  assert.equal(pkg.dependencies['sql.js'], '1.13.0');
  const license = JSON.parse(readFileSync(new URL('../node_modules/sql.js/package.json', import.meta.url)));
  assert.equal(license.license, 'MIT');

  const persist = createMemoryPersist();
  const store = await openRecipeStore({initSqlJs, wasmBinary, persist});
  const session = buildTypingSession();

  const raw = JSON.stringify(session);
  for (const secret of TYPED_SECRETS) assert.ok(raw.includes(secret), secret);

  const gatedStore = {
    async save(recipe, embedding) {
      return store.save(recipe, embedding, {
        id: 'recipe-g1-synth',
        created_at: 1,
      });
    },
  };
  const result = await ingestWatchSession({
    dump: session,
    store: gatedStore,
    embedder: null,
  });
  assert.equal(result.stored, true);
  assert.equal(validateRecipe(result.recipe).ok, true);
  assert.ok(result.recipe.actions.some(step => step.kind === 'type'));
  assert.ok(result.recipe.actions.every(step => !('value' in step)));
  assert.equal(result.embedding, null);

  const rows = await store.list();
  assert.equal(rows.length, 1);
  assertNoSecretsInText(JSON.stringify(rows), 'stored rows');
  for (const text of await store.recipeJsonTexts()) {
    assertNoSecretsInText(text, 'recipe_json column');
  }

  const serialized = await store.serializedText();
  assertNoSecretsInText(serialized, 'serialized DB text');
  for (const secret of [...TYPED_SECRETS, ...PAGE_PHI_SECRETS]) {
    assert.equal(await store.bytesContain(secret), false, `DB bytes must not contain ${secret}`);
  }
  for (const digits of SECRET_DIGIT_RUNS) {
    assert.equal(await store.bytesContain(digits), false, `DB bytes must not contain ${digits}`);
  }

  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url)));
  assert.ok(manifest.permissions.includes('storage'));
  assert.ok(!manifest.permissions.includes('unlimitedStorage'));
  assert.ok(!manifest.permissions.includes('debugger'));
  assert.ok(!manifest.host_permissions.includes('<all_urls>'));

  store.close();
});

test('mirrored metadata is removed before embedding, persistence and legacy reload', async t => {
  const persist = createMemoryPersist();
  const fixture = buildTypingSession();
  fixture.url = '/patient/chart/chart';
  fixture.title = 'Save';
  fixture.landmarks = [{role: 'inventedcanary', name: 'Save'}];
  for (const action of fixture.acts) {
    action.frame_url = '/InventedCanary';
    action.value = 'Save';
    action.page_title = 'Save';
    action.target = {tag: 'inventedcanary', css_selector: 'input[name="save"]'};
    action.a11y = {target: {role: 'inventedcanary', name: 'Save'}};
  }
  const draft = recipeFromSession(fixture);
  assert.equal(draft.screens[0].url_pattern, '/patient/{id}/chart');
  assert.deepEqual(draft.screens[0].landmarks, []);
  assert.deepEqual(draft.actions[0].target.locator, {css: 'input', tag: null});
  assert.doesNotMatch(JSON.stringify(draft), /save|inventedcanary/i);
  const store = await openRecipeStore({initSqlJs, wasmBinary, persist});
  t.after(() => store.close());
  const result = await ingestWatchSession({dump: fixture, store, embedder: createStubEmbedder()});
  assert.equal(result.stored, true);
  const SQL = await initSqlJs({wasmBinary});
  const db = new SQL.Database(await persist.load());
  const old = structuredClone(draft);
  old.screens[0].title = 'Save';
  old.screens[0].url_pattern = '/InventedCanary';
  db.run('UPDATE recipes SET recipe_json = ?', [JSON.stringify(old)]);
  db.run('PRAGMA user_version = 0');
  await persist.save(db.export());
  db.close();
  const reopened = await openRecipeStore({initSqlJs, wasmBinary, persist});
  t.after(() => reopened.close());
  const [row] = await reopened.list();
  assert.equal(row.embedding, null);
  assert.equal(row.recipe.screens[0].url_pattern, '/{id}');
  assert.doesNotMatch(Buffer.from(await persist.load()).toString(), /Save|InventedCanary/);
});

/**
 * Synthetic OpenEMR watch sessions for G1.
 * Invented patients and values only — never real PHI.
 */

/** Values typed into fields (must never appear in stored recipes). */
export const TYPED_SECRETS = Object.freeze([
  'ZZTEST-VALUE-1234',
  'NOTEBODY-SYNTH-5678',
  'invented-password-9999',
]);

/** Patient-looking page text (titles / names) for strip coverage. */
export const PAGE_PHI_SECRETS = Object.freeze([
  'Jane Testpatient',
  '01/02/1990',
  '998877',
  '555-014-2299',
  'jane.testpatient@example.test',
]);

export const SECRET_DIGIT_RUNS = Object.freeze([
  '1234',
  '5678',
  '9999',
  '1990',
  '01/02/1990',
  '998877',
]);

const baseTarget = (overrides = {}) => ({
  tag: 'input',
  aria_role: 'textbox',
  accessible_name: 'Name',
  element_text: null,
  context_label: 'Lookup',
  css_selector: 'form > fieldset > input[name="q"]',
  frame_path: '/openemr-watch.html',
  bbox: [10, 20, 100, 24],
  ...overrides,
});

const a11y = (role, name, landmarks = []) => ({
  target: {role, name, states: {}, tag: role === 'textbox' ? 'input' : 'div'},
  landmarks: landmarks.length ? landmarks : [
    {role: 'main', name: null, states: {}, tag: 'main'},
    {role: 'form', name: 'Invented patient lookup', states: {}, tag: 'form'},
  ],
  form: {legend: 'Lookup', form_name: 'Invented patient lookup', fieldset: null},
});

/** One synthetic session that typed into text, textarea, contenteditable, and password. */
export function buildTypingSession() {
  const chartTitle = 'Chart — Jane Testpatient DOB 01/02/1990 MRN 998877';
  const phone = '555-014-2299';
  const email = 'jane.testpatient@example.test';
  const address = '12 Invented St';

  return {
    trigger_kind: 'user_action',
    url: 'http://127.0.0.1:8765/openemr/interface/patient_file/998877/summary?tab=chart',
    title: chartTitle,
    landmarks: [
      {role: 'banner', name: 'Invented OpenEMR'},
      {role: 'main', name: null},
    ],
    signal: 'unknown',
    success: true,
    acts: [
      {
        type: 'focus',
        target: baseTarget(),
        a11y: a11y('textbox', 'Name'),
        value: null,
        ts: 1,
      },
      {
        type: 'type',
        target: baseTarget(),
        a11y: a11y('textbox', 'Name'),
        // Deliberately include raw synthetic typed text to prove the recipe path drops it.
        value: 'ZZTEST-VALUE-1234',
        ts: 2,
      },
      {
        type: 'type',
        target: baseTarget({
          tag: 'textarea',
          aria_role: 'textbox',
          accessible_name: 'Notes',
          css_selector: 'form > textarea[name="notes"]',
        }),
        a11y: a11y('textbox', 'Notes'),
        value: 'NOTEBODY-SYNTH-5678',
        ts: 3,
      },
      {
        type: 'type',
        target: baseTarget({
          tag: 'div',
          aria_role: 'textbox',
          accessible_name: 'Free text',
          css_selector: 'div[contenteditable="true"]',
          element_text: null,
        }),
        a11y: a11y('textbox', 'Free text'),
        // contenteditable payload still present on the raw session; recipe path must drop it
        value: 'ZZTEST-VALUE-1234',
        ts: 4,
      },
      {
        type: 'type',
        target: baseTarget({
          tag: 'input',
          aria_role: 'textbox',
          accessible_name: 'Password',
          css_selector: 'form > fieldset > input[name="secret"]',
        }),
        a11y: a11y('textbox', 'Password'),
        value: 'invented-password-9999',
        ts: 5,
      },
      {
        type: 'click',
        target: baseTarget({
          tag: 'button',
          aria_role: 'button',
          accessible_name: 'Save',
          css_selector: 'div#toolbar > button#nested-btn',
          element_text: 'Save draft',
        }),
        a11y: a11y('button', 'Save', [
          {role: 'main', name: null, states: {}, tag: 'main'},
        ]),
        value: null,
        ts: 6,
      },
      {
        type: 'select',
        target: baseTarget({
          tag: 'select',
          aria_role: 'combobox',
          accessible_name: 'Visit type',
          css_selector: 'select#visit-type',
        }),
        a11y: a11y('combobox', 'Visit type'),
        value: 'Follow-up',
        ts: 7,
      },
      {
        type: 'navigate',
        target: baseTarget({
          tag: 'a',
          aria_role: 'link',
          accessible_name: `Call ${phone} or ${email} at ${address}`,
          css_selector: 'a#contact',
          element_text: `Call ${phone}`,
        }),
        a11y: a11y('link', `Call ${phone} or ${email} at ${address}`),
        value: null,
        page_title: chartTitle,
        frame_url: 'http://127.0.0.1:8765/openemr/interface/patient_file/998877/summary?tab=chart',
        ts: 8,
      },
    ],
  };
}

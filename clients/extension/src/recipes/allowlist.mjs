/**
 * Static UI labels that survive PHI strip.
 * Exact match after whitespace collapse; case-insensitive.
 * Word vocabulary is every alphanumeric token in these labels.
 */
export const STATIC_LABEL_ALLOWLIST = Object.freeze([
  'Save',
  'Save draft',
  'Cancel',
  'Search',
  'Submit',
  'Close',
  'Back',
  'Next',
  'Previous',
  'Help',
  'Allergies',
  'Patient Summary',
  'Medications',
  'Problems',
  'Vitals',
  'Chart',
  'Messages',
  'Schedule',
  'Lookup',
  'Name',
  'Password',
  'New visit',
  'Follow-up',
  'Notes',
  'Free text',
  'Visit type',
  'Agree to synthetic recording demo',
  'Invented OpenEMR',
  'Invented clinic nav',
  'Invented patient lookup',
  'Synthetic OpenEMR page for CosmaBot watch-mode recording. No PHI.',
  'Invented OpenEMR watch fixture',
]);

const NORMALIZED = new Set(
  STATIC_LABEL_ALLOWLIST.map(label => label.replace(/\s+/g, ' ').trim().toLowerCase()),
);

const WORD_VOCAB = new Set();
for (const label of STATIC_LABEL_ALLOWLIST) {
  for (const word of String(label).toLowerCase().match(/[a-z0-9]+/g) || []) {
    WORD_VOCAB.add(word);
  }
}

export function isAllowlistedLabel(text) {
  if (text == null) return false;
  const normalized = String(text).replace(/\s+/g, ' ').trim().toLowerCase();
  if (!normalized) return false;
  return NORMALIZED.has(normalized);
}

/** Case-insensitive membership in the allowlist word vocabulary. */
export function isAllowlistedWord(word) {
  if (word == null) return false;
  const normalized = String(word).toLowerCase();
  return WORD_VOCAB.has(normalized);
}

export function allowlistWordVocab() {
  return new Set(WORD_VOCAB);
}

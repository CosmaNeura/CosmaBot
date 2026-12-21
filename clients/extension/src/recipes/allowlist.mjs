/**
 * Static UI labels that survive PHI strip.
 * Exact match after whitespace collapse; case-insensitive.
 * Word vocabulary is every alphanumeric token in these labels.
 *
 * Audit (CB-05 / CB-02 review): keep chrome/field labels only. Dropped the
 * long fixture prose strings that pulled common surname tokens into the word
 * vocabulary (notably "page" from "…page for CosmaBot…"). Do not add given
 * names or surnames as labels.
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
  'Medical Problems',
  'Problems',
  'Vitals',
  'Vital Signs',
  'Chart',
  'Messages',
  'Schedule',
  'Lookup',
  'Name',
  'Password',
  'New visit',
  'Follow-up',
  'Notes',
  'Clinical Notes',
  'Free text',
  'Visit type',
  'Agree to synthetic recording demo',
  'Invented OpenEMR',
  'Invented clinic nav',
  'Invented patient lookup',
  'Invented OpenEMR watch fixture',
  'Dose',
  'Route',
  'Frequency',
  'Status',
  'Substance',
  'Reaction',
  'Active',
  'Inactive',
]);

/** Surnames / given names that must never enter the word vocabulary. */
export const SURNAME_RISK_WORDS = Object.freeze([
  'page',
  'chase',
  'hunter',
  'morgan',
  'reed',
  'lane',
  'king',
  'rose',
]);

const NORMALIZED = new Set(
  STATIC_LABEL_ALLOWLIST.map(label => label.replace(/\s+/g, ' ').trim().toLowerCase()),
);

const WORD_VOCAB = new Set();
for (const label of STATIC_LABEL_ALLOWLIST) {
  // Letter-only tokens — digit-bearing tokens never enter the allowlist vocab.
  for (const word of String(label).toLowerCase().match(/[a-z]+/g) || []) {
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

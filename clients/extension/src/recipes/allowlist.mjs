/**
 * Static UI labels that survive PHI strip.
 * Exact match after whitespace collapse; case-insensitive.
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

export function isAllowlistedLabel(text) {
  if (text == null) return false;
  const normalized = String(text).replace(/\s+/g, ' ').trim().toLowerCase();
  if (!normalized) return false;
  return NORMALIZED.has(normalized);
}

/** Generic section label vocabulary. Not EHR-specific CSS ids or paths. */

export const SECTION_LABELS = Object.freeze({
  meds: Object.freeze([
    'medications',
    'medication list',
    'current medications',
    'active medications',
    'meds',
  ]),
  allergies: Object.freeze([
    'allergies',
    'allergy',
    'drug allergies',
    'allergy list',
    'known allergies',
  ]),
  problems: Object.freeze([
    'medical problems',
    'problems',
    'problem list',
    'active problems',
    'problems list',
  ]),
  lastNote: Object.freeze([
    'clinical notes',
    'notes',
    'last note',
    'progress notes',
    'encounter notes',
    'visit notes',
  ]),
  vitals: Object.freeze([
    'vitals',
    'vital signs',
    'recent vitals',
    'latest vitals',
  ]),
});

export const EMPTY_PHRASES = Object.freeze({
  meds: Object.freeze([
    'no medications',
    'no known medications',
    'none recorded',
    'no active medications',
    'medication list is empty',
  ]),
  allergies: Object.freeze([
    'no known allergies',
    'nka',
    'nkda',
    'no allergies',
    'none recorded',
    'no known drug allergies',
  ]),
  problems: Object.freeze([
    'no known problems',
    'no problems',
    'none recorded',
    'no active problems',
  ]),
  lastNote: Object.freeze([
    'no notes',
    'none recorded',
    'no clinical notes',
  ]),
  vitals: Object.freeze([
    'no vitals',
    'none recorded',
    'no vital signs',
  ]),
});

export const MED_HEADERS = Object.freeze(['medication', 'medications', 'drug', 'name', 'medicine']);
export const DOSE_HEADERS = Object.freeze(['dose', 'strength', 'dosage']);
export const ROUTE_HEADERS = Object.freeze(['route']);
export const FREQ_HEADERS = Object.freeze(['frequency', 'freq', 'sig']);
export const STATUS_HEADERS = Object.freeze(['status', 'state']);
export const SUBSTANCE_HEADERS = Object.freeze(['substance', 'allergen', 'allergy', 'drug']);
export const REACTION_HEADERS = Object.freeze(['reaction', 'response']);
export const PROBLEM_HEADERS = Object.freeze(['problem', 'problems', 'diagnosis', 'name', 'condition']);
export const VITAL_KIND_HEADERS = Object.freeze(['vital', 'kind', 'type', 'measure', 'measurement']);
export const VITAL_VALUE_HEADERS = Object.freeze(['value', 'reading', 'result']);
export const VITAL_UNIT_HEADERS = Object.freeze(['unit', 'units']);
export const VITAL_DATE_HEADERS = Object.freeze(['date', 'taken', 'recorded', 'time']);

export function normalizeLabel(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function labelMatches(text, vocabulary) {
  const normalized = normalizeLabel(text);
  if (!normalized) return false;
  return vocabulary.some(label => normalized === label || normalized.startsWith(`${label} `));
}

export function textLooksEmpty(text, vocabulary) {
  const normalized = normalizeLabel(text);
  if (!normalized) return true;
  return vocabulary.some(phrase => normalized === phrase || normalized.includes(phrase));
}

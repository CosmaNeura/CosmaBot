/** Edit category labels for clinician-edit capture (v8 §9.3). */

export const EDIT_OUTCOMES = Object.freeze(['accepted', 'edited', 'rejected']);

export const EDIT_CATEGORIES = Object.freeze([
  'omission_added',
  'hallucination_removed',
  'drug_term_fixed',
  'wording_only',
]);

export function isEditOutcome(value) {
  return EDIT_OUTCOMES.includes(value);
}

export function isEditCategory(value) {
  return EDIT_CATEGORIES.includes(value);
}

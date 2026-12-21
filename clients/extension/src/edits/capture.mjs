/** Record what the clinician did with each draft item (v8 §9.3). */

import {sha256Hex} from '../chart/sha256.mjs';
import {EDIT_CATEGORIES, isEditCategory, isEditOutcome} from './categories.mjs';
import {editShare, wordEditCount} from './diff.mjs';

/**
 * @param {{
 *   fieldLabel: string,
 *   fieldKind: string,
 *   draftText: string,
 *   approvedText?: string|null,
 *   outcome: 'accepted'|'edited'|'rejected',
 *   category?: string|null,
 *   presentedAtMs: number,
 *   decidedAtMs: number,
 *   sink?: import('./sink.mjs').EditPairSink|null,
 * }} input
 */
export function captureClinicianEdit(input) {
  if (!isEditOutcome(input.outcome)) {
    throw new Error(`invalid edit outcome: ${input.outcome}`);
  }
  const category = input.category == null ? inferCategory(input) : input.category;
  if (category != null && !isEditCategory(category)) {
    throw new Error(`invalid edit category: ${category}`);
  }

  const draftText = String(input.draftText || '');
  const approvedText = input.outcome === 'rejected'
    ? ''
    : String(input.approvedText ?? draftText);
  // Diff/category metrics use raw strings locally, then discard them.
  const edits = input.outcome === 'accepted' ? 0 : wordEditCount(draftText, approvedText);
  const share = input.outcome === 'accepted' ? 0 : editShare(draftText, approvedText);
  const timeToApproveMs = Math.max(0, Number(input.decidedAtMs) - Number(input.presentedAtMs));
  const draftHash = sha256Hex(draftText);
  const approvedHash = sha256Hex(approvedText);

  const record = Object.freeze({
    fieldLabel: String(input.fieldLabel),
    fieldKind: String(input.fieldKind),
    outcome: input.outcome,
    wordEditCount: edits,
    editShare: share,
    category: input.outcome === 'accepted' ? null : category,
    timeToApproveMs,
  });

  if (input.sink && input.outcome !== 'rejected') {
    // Never pass raw draft/approved text to any sink — hashes only.
    input.sink.put({
      fieldLabel: record.fieldLabel,
      fieldKind: record.fieldKind,
      draftHash,
      approvedHash,
      outcome: record.outcome,
      category: record.category,
    });
  }

  return record;
}

/** Infer edit category from draft vs approved word sets (exported for tests). */
export function inferCategory(input) {
  if (input.outcome === 'accepted') return null;
  if (input.outcome === 'rejected') return 'hallucination_removed';
  const draft = String(input.draftText || '');
  const approved = String(input.approvedText || '');
  const draftWords = new Set(draft.toLowerCase().match(/[\p{L}\p{N}']+/gu) || []);
  const approvedWords = new Set(approved.toLowerCase().match(/[\p{L}\p{N}']+/gu) || []);
  let added = 0;
  let removed = 0;
  for (const w of approvedWords) if (!draftWords.has(w)) added += 1;
  for (const w of draftWords) if (!approvedWords.has(w)) removed += 1;
  if (added > 0 && added >= removed) return 'omission_added';
  if (removed > 0 && removed > added) return 'hallucination_removed';
  return 'wording_only';
}

export function recipeFieldMeta(record) {
  // Recipes keep field labels and kinds only — never draft/approved values.
  return Object.freeze({
    fieldLabel: record.fieldLabel,
    fieldKind: record.fieldKind,
  });
}

export {EDIT_CATEGORIES};

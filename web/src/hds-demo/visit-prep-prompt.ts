import type {HdsModelContext} from './context-snapshot';

/** Dist-exclusion marker — must never appear in production/beta/enrollment bundles. */
export const VISIT_PREP_PROMPT_MARKER = 'visit-prep-prompt' as const;

/**
 * Fixed visit-prep prompt for synthetic body-weight trend summary.
 * Supports 1 or 5–8 synthetic readings. Cites numeric values only.
 * Explicit synthetic-demo label. No clinical diagnosis request.
 */
export function buildVisitPrepPrompt(context: HdsModelContext): string {
  void VISIT_PREP_PROMPT_MARKER;
  const lines = context.readings.map(
    (row, index) => `  ${index + 1}. t=${row.t} kg=${row.kg}`,
  );
  return [
    'SYNTHETIC DEMO DATA ONLY — not a real patient. Do not diagnose.',
    `Template: ${VISIT_PREP_PROMPT_MARKER}`,
    'Task: summarize the synthetic body-weight trend for visit prep.',
    'Cite the numeric kg values. Do not invent clinical diagnoses or treatment advice.',
    `Stream: ${context.stream} (${context.unit}). Count: ${context.count}.`,
    'Readings:',
    ...lines,
    'Reply with a short trend summary citing the numbers above.',
  ].join('\n');
}

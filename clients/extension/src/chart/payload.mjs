/**
 * Chart-field boundary (decision 22 A / v8 §9.5).
 * Pure builders only — no network, no DOM, no storage.
 */

const ALLOWED_PAYLOAD_KEYS = Object.freeze(['meds', 'allergies', 'problems', 'vitals']);

/**
 * Build the only structured payload that may ever leave the laptop:
 * meds with doses, allergies, problems, and only the vitals the note quotes.
 *
 * Never includes last-note text, page text, DOM, screenshots, or banner fields.
 *
 * @param {import('./types.mjs').ChartSnapshot} snapshot
 * @param {{quotedVitalKinds?: string[]}} [options]
 */
export function buildChartFieldPayload(snapshot, options = {}) {
  const quoted = new Set(
    (options.quotedVitalKinds || []).map((k) => String(k).toLowerCase()),
  );

  // Decision 22 A: only meds with a non-empty dose may leave the laptop.
  const meds = snapshot?.meds?.state === 'found'
    ? (snapshot.meds.items || [])
      .filter((m) => hasNonEmptyDose(m?.dose))
      .map((m) => ({
        name: m.name,
        dose: String(m.dose).trim(),
        route: m.route,
        frequency: m.frequency,
        status: m.status,
      }))
    : [];

  const allergies = snapshot?.allergies?.state === 'found'
    ? (snapshot.allergies.items || []).map((a) => ({
      substance: a.substance,
      reaction: a.reaction,
    }))
    : [];

  const problems = snapshot?.problems?.state === 'found'
    ? (snapshot.problems.items || []).map((p) => ({
      name: p.name,
      status: p.status,
    }))
    : [];

  const vitalsSource = snapshot?.vitals?.state === 'found' ? (snapshot.vitals.items || []) : [];
  const vitals = quoted.size === 0
    ? []
    : vitalsSource
      .filter((v) => quoted.has(String(v.kind).toLowerCase()))
      .map((v) => ({
        kind: v.kind,
        value: v.value,
        unit: v.unit,
        date: v.date,
      }));

  return Object.freeze({
    meds: Object.freeze(meds),
    allergies: Object.freeze(allergies),
    problems: Object.freeze(problems),
    vitals: Object.freeze(vitals),
  });
}

/**
 * Side-panel preview of the outbound chart-field payload (still no last note).
 */
export function previewChartFieldPayload(snapshot, options = {}) {
  const payload = buildChartFieldPayload(snapshot, options);
  return {
    title: 'Chart fields that may leave this laptop',
    sections: [
      {key: 'meds', label: 'Medications', count: payload.meds.length, items: payload.meds},
      {key: 'allergies', label: 'Allergies', count: payload.allergies.length, items: payload.allergies},
      {key: 'problems', label: 'Problems', count: payload.problems.length, items: payload.problems},
      {key: 'vitals', label: 'Quoted vitals', count: payload.vitals.length, items: payload.vitals},
    ],
    omitted: Object.freeze([
      'lastNote',
      'pageText',
      'dom',
      'screenshots',
      'patientBanner',
    ]),
  };
}

/**
 * Audit record for a payload preview / (future) send decision.
 * Holds counts and hashes only — never note text or banner fields.
 */
export function buildChartFieldAuditRecord(snapshot, options = {}) {
  const payload = buildChartFieldPayload(snapshot, options);
  return Object.freeze({
    kind: 'chart-field-boundary',
    keys: ALLOWED_PAYLOAD_KEYS.slice(),
    counts: Object.freeze({
      meds: payload.meds.length,
      allergies: payload.allergies.length,
      problems: payload.problems.length,
      vitals: payload.vitals.length,
    }),
    omitted: Object.freeze([
      'lastNote',
      'pageText',
      'dom',
      'screenshots',
      'patientBanner',
    ]),
    hasLastNote: false,
  });
}

export function allowedPayloadKeys() {
  return ALLOWED_PAYLOAD_KEYS.slice();
}

function hasNonEmptyDose(dose) {
  if (dose == null) return false;
  return String(dose).trim().length > 0;
}

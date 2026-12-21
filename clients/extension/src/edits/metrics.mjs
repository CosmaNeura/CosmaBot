/** Aggregate clinician-edit metrics. */

export function uneditedRate(records) {
  const list = records || [];
  if (!list.length) return 0;
  const accepted = list.filter((r) => r.outcome === 'accepted').length;
  return accepted / list.length;
}

export function omissionsAdded(records) {
  return (records || []).filter((r) => r.category === 'omission_added').length;
}

export function hallucinationsRemoved(records) {
  return (records || []).filter((r) => r.category === 'hallucination_removed').length;
}

export function summarizeEdits(records) {
  return Object.freeze({
    count: (records || []).length,
    uneditedRate: uneditedRate(records),
    omissionsAdded: omissionsAdded(records),
    hallucinationsRemoved: hallucinationsRemoved(records),
  });
}

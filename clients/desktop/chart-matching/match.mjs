import {copyChart, copyTurns, isText} from './inputs.mjs';
import {matchDrug, normalizeName} from './drug-names.mjs';

const activeStatuses = new Set(['active', 'current', 'taking']);
const inactiveStatuses = new Set(['inactive', 'stopped', 'discontinued', 'completed', 'resolved']);
const negativeAllergies = new Set(['nkda', 'nka', 'no known allergies', 'no known drug allergies', 'none']);

const term = "([\\p{L}\\p{N}][\\p{L}\\p{N} .+'/-]{0,79}?)";
const dose = '(\\d{1,7}(?:\\.\\d{1,6})? ?[a-zµμ]{1,8})';
const statement = (pattern) => new RegExp('^' + pattern + '\\.$', 'iu');
const patientStatements = [
  ['taking', statement('I take ' + term + '(?: at ' + dose + ')?')],
  ['denies-med', statement('I (?:never take|do not take) ' + term)],
  ['denies-allergy', statement('I (?:am not allergic to|have no allergy to) ' + term)],
  ['denies-all-allergies', statement('I have no (?:known )?allergies')],
  ['denies-problem', statement('I do not have ' + term)],
  ['vital', statement('My ' + term + ' on (\\d{4}-\\d{2}-\\d{2}) was (\\d+(?:\\.\\d+)?(?:/\\d+)?) ([a-z%]+)')],
];
const clinicianStatements = [
  ['dose-change', statement('Change ' + term + ' to ' + dose)],
  ['stop', statement('Stop ' + term)],
  ['continue', statement('(?:Continue(?: taking)?|Keep taking) ' + term)],
  ['start', statement('Start ' + term + ' at ' + dose)],
];
const medicationKinds = new Set(['taking', 'denies-med', 'dose-change', 'stop', 'start', 'continue']);
const changes = new Set(['dose-change', 'stop', 'start']);
// Prevent a condition, historical qualification, or compound statement being parsed as a drug name.
const correction = /^(?:actually|correction|scratch that|I meant)\b/i;
const qualifiedName = /\b(?:if|unless|when|after|before|might|and|or|because|previously|yesterday)\b/i;

function assertions(turns) {
  return turns.map((turn) => {
    const text = turn.text.trim();
    if (turn.speaker !== 'unknown' && /^No medicine changes\.$/i.test(text)) {
      return {kind: 'no-changes', turn};
    }
    const patterns = turn.speaker === 'patient' ? patientStatements
      : turn.speaker === 'clinician' ? clinicianStatements : [];
    for (const [kind, pattern] of patterns) {
      const parsed = text.match(pattern);
      if (parsed && !qualifiedName.test(parsed[1] ?? '')) {
        return {kind, fields: parsed.slice(1), turn};
      }
    }
    return {kind: 'unsupported', turn};
  });
}

function normalizeDose(value) {
  if (value === null) return null;
  // Compare simple literal doses only. Compatibility normalization can turn 10² into 102.
  const parsed = value.trim().match(/^(\d{1,7}(?:\.\d{1,6})?) ?([a-zµμ]{1,8})$/i);
  if (!parsed) return null;
  const unit = parsed[2].toLowerCase().replace(/^[µμ]g$/, 'mcg');
  return Number(parsed[1]) + unit;
}

function chartSource(chart, section, index) {
  return {source: 'chart', section, index, listUpdatedAt: chart[section].listUpdatedAt,
    row: {...chart[section].items[index]}};
}

function flag(chart, section, index, turn, kind) {
  return {kind, chart: chartSource(chart, section, index), visit: turn};
}

function statusIn(status, allowed) {
  return status !== null && allowed.has(normalizeName(status));
}

function otherFlags(chart, assertion) {
  const {kind, fields, turn} = assertion;
  if (kind === 'denies-allergy' || kind === 'denies-all-allergies') {
    return chart.allergies.items.flatMap((row, index) => {
      const substance = normalizeName(row.substance);
      return substance && !negativeAllergies.has(substance) &&
        (kind === 'denies-all-allergies' || substance === normalizeName(fields[0]))
        ? [flag(chart, 'allergies', index, turn, 'allergy-denial')] : [];
    });
  }
  if (kind === 'denies-problem') {
    return chart.problems.items.flatMap((row, index) =>
      statusIn(row.status, activeStatuses) && normalizeName(row.name) === normalizeName(fields[0])
        ? [flag(chart, 'problems', index, turn, 'problem-denial')] : []);
  }
  if (kind === 'vital') {
    const [name, date, value, unit] = fields;
    return chart.vitals.items.flatMap((row, index) =>
      normalizeName(row.kind) === normalizeName(name) && row.date === date &&
      row.unit?.trim().toLowerCase() === unit.toLowerCase() &&
      /^\d+(?:\.\d+)?(?:\/\d+)?$/.test(row.value.trim()) &&
      row.value.includes('/') === value.includes('/') &&
      row.value.trim().split('/').map(Number).join('/') !== value.split('/').map(Number).join('/')
        ? [flag(chart, 'vitals', index, turn, 'vital-mismatch')] : []);
  }
  return [];
}

function confirmableChange(assertion, target, holdChanges, relatedChanges) {
  const {kind, fields} = assertion;
  return (kind === 'dose-change' || kind === 'stop') && !holdChanges &&
    relatedChanges === 1 && statusIn(target.status, activeStatuses) &&
    (kind === 'stop' || normalizeDose(fields[1]) !== null);
}

function assemble(chart, turns, catalog) {
  const parsed = assertions(turns);
  const medications = chart.meds.items.map((row) => ({...row, discussion: 'not-discussed'}));
  const noChanges = parsed.filter(({kind}) => kind === 'no-changes').map(({turn}) => turn);
  const medAssertions = parsed.filter(({kind}) => medicationKinds.has(kind)).map((assertion) => ({
    ...assertion,
    match: matchDrug(assertion.fields[0], chart.meds.items, catalog),
  }));
  const hasCorrection = parsed.some(({kind, turn}) =>
    kind === 'unsupported' && correction.test(turn.text.trim()));
  const unresolvedContinuation = medAssertions.some(({kind, match}) =>
    kind === 'continue' && match.kind !== 'chart-exact');
  const unsupportedStaffText = parsed.filter(({kind, turn}) =>
    kind === 'unsupported' && turn.speaker !== 'patient').map(({turn}) => ' ' + normalizeName(turn.text) + ' ');
  const changeCounts = new Map();
  for (const {kind, match} of medAssertions) {
    if (changes.has(kind) || kind === 'continue') {
      for (const {index} of match.rows) changeCounts.set(index, (changeCounts.get(index) ?? 0) + 1);
    }
  }
  const conflicts = parsed.flatMap((assertion) => otherFlags(chart, assertion));
  const review = parsed.filter(({kind}) => kind === 'unsupported').map(({turn}) => ({
    reason: 'unsupported-statement', visit: turn,
  }));
  const pendingStarts = [];
  const mentions = medAssertions.map((assertion) => {
    const {kind, fields: [heard, heardDose = null], turn, match} = assertion;
    const chartEvidence = match.rows.map(({index}) => chartSource(chart, 'meds', index));
    const exact = match.kind === 'chart-exact';
    const index = match.rows[0]?.index;
    for (const {index: rowIndex} of match.rows) {
      const row = medications[rowIndex];
      if (exact || row.discussion === 'not-discussed') row.discussion = exact ? 'discussed' : 'unresolved';
    }

    if (exact) {
      const row = chart.meds.items[index];
      if (kind === 'denies-med' && !statusIn(row.status, inactiveStatuses)) {
        const item = flag(chart, 'meds', index, turn, 'medication-denial');
        (statusIn(row.status, activeStatuses) ? conflicts : review).push(item);
      }
      if (kind === 'taking' && statusIn(row.status, inactiveStatuses)) {
        conflicts.push(flag(chart, 'meds', index, turn, 'medication-status-mismatch'));
      }
      if (heardDose !== null && row.dose !== null && heardDose !== row.dose) {
        const chartDose = normalizeDose(row.dose);
        const visitDose = normalizeDose(heardDose);
        if (chartDose === null || visitDose === null) {
          review.push(flag(chart, 'meds', index, turn, 'dose-uncomparable'));
        } else if (chartDose !== visitDose) {
          const item = flag(chart, 'meds', index, turn, 'dose-mismatch');
          (kind === 'taking' ? conflicts : review).push(item);
        }
      }
    } else if (kind !== 'continue' && (match.rows.length || match.kind !== 'catalog-exact')) {
      review.push({reason: 'unresolved-drug', chart: chartEvidence, visit: turn});
    }

    if (kind === 'continue' && (!exact || changeCounts.get(index) > 1 ||
        !statusIn(chart.meds.items[index].status, activeStatuses))) {
      review.push({reason: 'pending-continuation', chart: chartEvidence, visit: turn});
    }
    if (changes.has(kind)) {
      const names = [heard, ...match.rows.map(({name}) => name)].map((name) => ' ' + normalizeName(name) + ' ');
      const targetNeedsReview = unsupportedStaffText.some((text) => names.some((name) => text.includes(name)));
      const holdChanges = noChanges.length > 0 || hasCorrection || unresolvedContinuation || targetNeedsReview;
      if (exact && confirmableChange(assertion, chart.meds.items[index], holdChanges,
        changeCounts.get(index))) {
        const row = medications[index];
        medications[index] = {...row, ...(kind === 'stop' ? {status: 'stopped'} : {dose: heardDose}),
          change: {kind, chart: chartEvidence[0], visit: turn}};
      } else {
        review.push({reason: 'pending-change', chart: chartEvidence, visit: turn});
        if (kind === 'start' && !holdChanges && !match.rows.length && match.kind === 'catalog-exact') {
          pendingStarts.push({name: match.catalogNames[0], dose: heardDose, status: 'active', visit: turn});
        }
      }
    }

    return {heard, heardDose, visit: turn, kind: match.kind, chart: chartEvidence,
      catalog: match.catalogNames, requiresReview: !exact};
  });
  const chartState = chart.meds.state;
  const explicitChanges = medAssertions.some(({kind}) => changes.has(kind));
  const noChange = noChanges.length ? {
    state: explicitChanges || hasCorrection ? 'conflicting-statements'
      : chartState === 'found' ? 'unchanged-from-chart' : 'chart-list-unconfirmed',
    asOf: chartState === 'found' && !explicitChanges && !hasCorrection ? chart.meds.listUpdatedAt : null,
    visit: noChanges,
  } : null;
  const sectionStates = Object.fromEntries(Object.entries(chart).map(([section, value]) => [section, value.state]));
  return {chartState, sectionStates, asOf: chart.meds.listUpdatedAt, medications, noChange, mentions,
    pendingStarts, conflicts, review};
}

function catalogNames(catalog) {
  if (!Array.isArray(catalog) || !Array.from(catalog).every(isText)) {
    throw new TypeError('Invalid drug catalog');
  }
  return [...new Map(catalog.map((name) => [normalizeName(name), name])).values()];
}

async function addProposalEvidence(mentions, propose, requireCurrent) {
  for (const mention of mentions) {
    if (!['chart-fuzzy', 'chart-related', 'catalog-fuzzy'].includes(mention.kind)) continue;
    requireCurrent();
    const candidate = mention.chart[0]?.row.name ?? mention.catalog[0];
    try {
      const result = await propose({heard: mention.heard, candidates: [candidate]});
      if (result === candidate) mention.providerAgreement = candidate;
    } catch {
      // The deterministic result is still available when the optional provider fails.
    }
    requireCurrent();
  }
}

/**
 * Owns the bound chart copy. Call capture only from the trusted local chart reader.
 * The host must supply current context and discard results for stale visit/generation.
 */
export function createChartMatcher({catalog = [], propose} = {}) {
  const names = catalogNames(catalog);
  if (propose !== undefined && typeof propose !== 'function') throw new TypeError('Invalid proposal port');
  let generation = 0;
  let captured;

  function invalidate() {
    generation += 1;
    captured = undefined;
  }

  function capture({snapshot, visitId, patientGuardToken} = {}) {
    invalidate();
    if (!isText(visitId) || !isText(patientGuardToken)) throw new TypeError('Missing chart binding');
    captured = {chart: copyChart(snapshot), visitId, patientGuardToken};
    return generation;
  }

  async function reconcile(context, bundle) {
    if (!captured || context?.visitId !== captured.visitId ||
        context?.patientGuardToken !== captured.patientGuardToken) {
      invalidate();
      throw new Error('Chart binding unavailable or changed');
    }

    const boundGeneration = generation;
    const visitId = captured.visitId;
    const result = assemble(captured.chart, copyTurns(bundle, visitId), names);
    function requireCurrent() {
      if (boundGeneration !== generation) throw new Error('Chart binding changed during reconciliation');
    }
    if (propose) await addProposalEvidence(result.mentions, propose, requireCurrent);
    requireCurrent();
    return {...result, visitId, generation: boundGeneration};
  }

  return {capture, reconcile, invalidate};
}

import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createChartMatcher} from './match.mjs';
import {normalizeName} from './drug-names.mjs';

const fixture = new URL('../../../fixtures/synthetic/chart_matching/visits.json', import.meta.url);
const metric = (hits, total) => ({hits, total, rate: total === 0 ? null : hits / total});
const medicationKey = ({name, dose, status}) => JSON.stringify([name, dose, status]);
const conflictKey = ({kind, section, index, turn}) => JSON.stringify([kind, section, index, turn]);

function hitsFor(expected, actual, key) {
  const counts = new Map();
  for (const item of expected) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  let hits = 0;
  for (const item of actual) {
    const id = key(item);
    const count = counts.get(id) ?? 0;
    if (count > 0) {
      hits += 1;
      counts.set(id, count - 1);
    }
  }
  return hits;
}

export function medicationScore(visits, includePending = false) {
  let hits = 0;
  let total = 0;
  for (const {expected, medications, pendingStarts} of visits) {
    const actual = includePending ? medications.concat(pendingStarts) : medications;
    hits += hitsFor(expected, actual, medicationKey);
    total += Math.max(expected.length, actual.length);
  }
  return metric(hits, total);
}

function scoreTerms(visits) {
  const counts = {exact: 0, correctProposal: 0, wrongExact: 0, wrongProposal: 0,
    ambiguous: 0, abstained: 0, silentSubstitutions: 0};
  const pairs = [];
  for (const {expected, mentions} of visits) {
    for (const {turn, term, heard, chartNames, patientMedication} of expected) {
      const mention = mentions.find(({visit}) => visit.id === turn);
      let hypothesis = '';
      let exact = false;
      if (!mention || mention.kind === 'unmatched') counts.abstained += 1;
      else if (mention.kind === 'ambiguous') counts.ambiguous += 1;
      else {
        exact = mention.kind.endsWith('-exact');
        hypothesis = mention.chart[0]?.row.name ?? mention.catalog[0] ?? '';
        const correct = [term, ...chartNames].some((name) => normalizeName(name) === normalizeName(hypothesis));
        if (hypothesis !== heard && (mention.heard !== heard || (!exact && !mention.requiresReview))) {
          counts.silentSubstitutions += 1;
        }
        counts[exact ? (correct ? 'exact' : 'wrongExact') : (correct ? 'correctProposal' : 'wrongProposal')] += 1;
      }
      pairs.push({reference: term, hypothesis, exact, patientMedication,
        correct: Boolean(hypothesis) && [term, ...chartNames].some(
          (name) => normalizeName(name) === normalizeName(hypothesis)),
      });
    }
  }
  const patient = pairs.filter(({patientMedication}) => patientMedication);
  return {
    counts, pairs,
    error: metric(pairs.filter(({correct}) => !correct).length, pairs.length),
    patientMedicationError: metric(patient.filter(({correct}) => !correct).length, patient.length),
    patientMedicationExact: metric(patient.filter(({correct, exact}) => correct && exact).length, patient.length),
  };
}

export function contradictionScore(visits) {
  let hits = 0;
  let seeded = 0;
  let extras = 0;
  let clean = 0;
  let flaggedClean = 0;
  for (const {expected, actual} of visits) {
    const matched = hitsFor(expected, actual, conflictKey);
    hits += matched;
    seeded += expected.length;
    extras += actual.length - matched;
    if (expected.length === 0) {
      clean += 1;
      flaggedClean += Number(actual.length > 0);
    }
  }
  return {recall: metric(hits, seeded), misses: seeded - hits, extraFlags: extras,
    cleanVisitFalseFlagRate: metric(flaggedClean, clean)};
}

const difference = (withChart, withoutChart) => withChart === null || withoutChart === null
  ? null : withChart - withoutChart;

async function evaluateArm(corpus, withChart) {
  return Promise.all(corpus.visits.map(async (visit) => {
    const matcher = createChartMatcher({catalog: corpus.catalog});
    const context = {visitId: visit.id, patientGuardToken: 'synthetic:' + visit.id};
    matcher.capture({...context, snapshot: withChart ? visit.chart : Object.fromEntries(
      Object.keys(visit.chart).map((section) => [section, {state: 'not-found'}]),
    )});
    return matcher.reconcile(context, {visitId: visit.id, turns: visit.turns});
  }));
}

export async function evaluateBundledVisits(args = []) {
  if (args.length) throw new Error('Only the bundled invented chart-matching corpus is supported');
  const corpus = JSON.parse(await readFile(fixture, 'utf8'));
  const armed = await evaluateArm(corpus, true);
  const baseline = await evaluateArm(corpus, false);
  const medVisits = (results) => results.map((result, index) => ({
    expected: corpus.visits[index].truth.medications, ...result,
  }));
  const termVisits = (results) => results.map((result, index) => ({
    expected: corpus.visits[index].truth.terms, mentions: result.mentions,
  }));
  const strictWith = medicationScore(medVisits(armed));
  const strictWithout = medicationScore(medVisits(baseline));
  const pairedWith = medicationScore(medVisits(armed), true);
  const pairedWithout = medicationScore(medVisits(baseline), true);
  const termWith = scoreTerms(termVisits(armed));
  const termWithout = scoreTerms(termVisits(baseline));
  const withError = termWith.patientMedicationError.rate;
  const withoutError = termWithout.patientMedicationError.rate;
  const relativeErrorReduction = withError === null || !withoutError ? null : 1 - withError / withoutError;
  const retentionVisits = corpus.visits.flatMap(({truth}, index) => truth.unchanged ? [{
    expected: truth.medications,
    medications: armed[index].noChange?.state === 'unchanged-from-chart' ? armed[index].medications : [],
  }] : []);
  const retention = medicationScore(retentionVisits);
  const x3 = contradictionScore(armed.map(({conflicts}, index) => ({
    expected: corpus.visits[index].truth.conflicts,
    actual: conflicts.map(({kind, chart, visit}) => ({
      kind, section: chart.section, index: chart.index, turn: visit.id,
    })),
  })));
  const lift = difference(pairedWith.rate, pairedWithout.rate);
  return {
    evidence: 'Bundled invented fixtures and deterministic checks only. No model or E1/E2 evidence.',
    x1: {strictWith, strictWithout, strictBaselineNote: 'Zero by construction when the denominator is nonzero',
      pairedWith, pairedWithout, lift, noChangeRetention: retention,
      fixtureThresholdsMet: pairedWith.rate >= 0.95 && lift !== null && lift >= 0.15 && retention.rate === 1},
    x2: {withChart: termWith, withoutChart: termWithout, relativeErrorReduction,
      fixtureThresholdsMet: withError !== null && withError <= 0.08 &&
        relativeErrorReduction !== null && relativeErrorReduction >= 1 / 3 &&
        termWith.counts.silentSubstitutions === 0},
    x3: {...x3, fixtureThresholdsMet: x3.recall.rate !== null && x3.recall.rate >= 0.90 &&
      x3.cleanVisitFalseFlagRate.rate !== null && x3.cleanVisitFalseFlagRate.rate <= 0.10},
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = await evaluateBundledVisits(process.argv.slice(2));
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

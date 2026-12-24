/**
 * Chart-field boundary (decision 22 A / v8 §9.5, gate E0 finding B).
 * Pure: no network, no DOM, no storage, no chrome.* call. There is no sender yet.
 *
 * The only way to outgoing bytes is review → approve → release:
 * 1. `prepareChartFieldReview` builds the fixed field list from a chart read, checks every cell for
 *    identifiers (identifiers.mjs) and holds any item with a hit, with a reason the panel shows.
 *    The subject must give the chart read's patient-guard token. The kept items and the held counts
 *    are written as canonical bytes, and hashed.
 * 2. `approveChartFieldReview` takes what the panel showed, rebuilds its bytes and refuses any difference.
 * 3. `releaseApprovedChartPayload` reads the chart again and releases only when the same patient, the same
 *    subject and byte-identical content give the approved hash. An approval is used once, released or not.
 *
 * Reviews and approvals are known by identity in module-private WeakMaps, so a copied or hand-made
 * object is refused. They do not cross realms: an approval made in one page cannot be released in
 * another (side panel → service worker messaging refuses it).
 */

import {sha256Hex} from './sha256.mjs';
import {identifierRefusal, refusalReason, subjectMatcher} from './identifiers.mjs';
import {patientGuardTokenFor} from './patient-guard.mjs';

const SECTIONS = Object.freeze(['meds', 'allergies', 'problems', 'vitals']);
const FIELDS = Object.freeze({
  meds: Object.freeze(['name', 'dose', 'route', 'frequency', 'status']),
  allergies: Object.freeze(['substance', 'reaction']),
  problems: Object.freeze(['name', 'status']),
  vitals: Object.freeze(['kind', 'value', 'unit', 'date']),
});
const LABELS = Object.freeze({
  meds: 'Medications', allergies: 'Allergies', problems: 'Problems', vitals: 'Quoted vitals',
});
const DOCUMENT_KEYS = Object.freeze([...SECTIONS, 'held']);
const OMITTED = Object.freeze(['lastNote', 'pageText', 'dom', 'screenshots', 'patientBanner']);
/** Longer cells are held unread: the check's cost grows with length, and no chart field needs this much. */
export const MAX_CELL_LENGTH = 2000;

const reviews = new WeakMap();
const approvals = new WeakMap();
const usedApprovals = new WeakSet();

/**
 * The fixed field list from a snapshot, before any check: meds with a dose, allergies, problems, and
 * only the vitals the note quotes. Never last-note text, page text, DOM, screenshots or banner fields.
 * Module-private: its output has not been checked and must never leave on its own.
 */
function candidateFields(snapshot, quotedVitalKinds) {
  const quoted = new Set((quotedVitalKinds || []).map((kind) => String(kind).toLowerCase()));
  // Each entry keeps its row in the chart, so a held item points at the row the clinician sees.
  const items = (section) => (snapshot?.[section]?.state === 'found' ? (snapshot[section].items || []) : [])
    .map((item, row) => ({item, row}));
  const keep = (section, list) => list.map(({item, row}) => ({row, fields: pick(section, item)}));
  const pick = (section, item) => Object.fromEntries(
    // null stays null (Python skips None too); any other non-string is kept as it is and held unreadable.
    FIELDS[section].map((field) => [field, item?.[field] == null ? null : item[field]]),
  );
  return {
    // Decision 22 A: only meds with a non-empty dose may leave the laptop.
    meds: keep('meds', items('meds').filter(({item}) => hasNonEmptyDose(item?.dose)))
      .map(({row, fields}) => ({row, fields: {
        ...fields, dose: typeof fields.dose === 'string' ? fields.dose.trim() : fields.dose,
      }})),
    allergies: keep('allergies', items('allergies')),
    problems: keep('problems', items('problems')),
    vitals: quoted.size === 0 ? [] : keep('vitals', items('vitals')
      .filter(({item}) => quoted.has(String(item?.kind).toLowerCase()))),
  };
}

function hasNonEmptyDose(dose) {
  return dose != null && String(dose).trim().length > 0;
}

function sameKeys(object, keys) {
  if (!object || typeof object !== 'object' || Array.isArray(object)) return false;
  if (Object.getPrototypeOf(object) !== Object.prototype && Object.getPrototypeOf(object) !== null) return false;
  const own = Object.keys(object);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(object, key));
}

/**
 * The one serialisation of a chart-field document: sections in fixed order, fields in fixed order,
 * string or null values, then the held counts. Throws on anything else (an extra or missing key,
 * another value type), so no unchecked shape can be hashed or approved.
 * @param {{meds: object[], allergies: object[], problems: object[], vitals: object[],
 *   held: {meds: number, allergies: number, problems: number, vitals: number}}} document
 * @returns {string}
 */
export function canonicalChartFieldBytes(document) {
  if (!sameKeys(document, DOCUMENT_KEYS)) throw new Error('document keys');
  const out = {};
  for (const section of SECTIONS) {
    const list = document[section];
    if (!Array.isArray(list)) throw new Error(`${section} is not a list`);
    out[section] = list.map((item) => {
      if (!sameKeys(item, FIELDS[section])) throw new Error(`${section} item keys`);
      const ordered = {};
      for (const field of FIELDS[section]) {
        const value = item[field];
        if (value !== null && typeof value !== 'string') throw new Error(`${section}.${field} type`);
        ordered[field] = value;
      }
      return ordered;
    });
  }
  if (!sameKeys(document.held, SECTIONS)) throw new Error('held keys');
  out.held = {};
  for (const section of SECTIONS) {
    const count = document.held[section];
    if (!Number.isSafeInteger(count) || count < 0) throw new Error(`held.${section}`);
    out.held[section] = count;
  }
  return JSON.stringify(out);
}

/**
 * True only for bytes that are exactly the canonical form of a valid document: no duplicate key,
 * no reordering, no extra field or section, no whitespace, nothing but strings and nulls in cells.
 * @param {unknown} bytes
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function validateChartFieldBytes(bytes) {
  if (typeof bytes !== 'string') return {ok: false, reason: 'not-text'};
  let parsed;
  try {
    parsed = JSON.parse(bytes);
  } catch {
    return {ok: false, reason: 'not-json'};
  }
  let canonical;
  try {
    canonical = canonicalChartFieldBytes(parsed);
  } catch {
    return {ok: false, reason: 'shape'};
  }
  return canonical === bytes ? {ok: true} : {ok: false, reason: 'not-canonical'};
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function subjectToken(subject) {
  const first = (name) => (Array.isArray(subject?.[name]) && typeof subject[name][0] === 'string' ? subject[name][0] : '');
  return patientGuardTokenFor({name: first('names'), dob: first('datesOfBirth'), pid: first('recordIds')});
}

function subjectFingerprint(subject) {
  const field = (name) => (Array.isArray(subject?.[name]) ? subject[name].map(String) : []);
  const keys = ['names', 'datesOfBirth', 'mrns', 'phones', 'emails', 'addresses', 'recordIds', 'facilityNames'];
  return sha256Hex(JSON.stringify(keys.map(field)));
}

/** Check one candidate item. Returns the first held cell, or null. Never reads past the fixed fields. */
function heldCell(section, item, matcher) {
  for (const field of FIELDS[section]) {
    const value = item[field];
    if (value == null) continue;
    // A non-string value (a number, an object) is refused unreadable by identifierRefusal.
    const kind = value.length > MAX_CELL_LENGTH ? 'unreadable' : identifierRefusal(value, matcher);
    if (kind) return {field, kind};
  }
  return null;
}

/**
 * Build the review the panel shows. Nothing in it carries the subject, the banner or a held cell's text.
 * @param {{ok: boolean, snapshot?: object, patientGuardToken?: string|null}} chartRead from readChart
 * @param {{quotedVitalKinds?: string[], subject?: import('./identifiers.mjs').Subject|null}} [options]
 * @returns {{ok: true, review: object} | {ok: false, reason: string}}
 */
export function prepareChartFieldReview(chartRead, options = {}) {
  if (!chartRead || chartRead.ok !== true || !chartRead.snapshot
    || typeof chartRead.patientGuardToken !== 'string' || !chartRead.patientGuardToken) {
    return {ok: false, reason: 'chart-unread'};
  }
  const matcher = subjectMatcher(options.subject);
  if (!matcher.ok) return {ok: false, reason: matcher.kind};
  // The subject must be the patient on screen: its banner values give the chart read's guard token.
  if (subjectToken(options.subject) !== chartRead.patientGuardToken) return {ok: false, reason: 'subject-mismatch'};
  const candidates = candidateFields(chartRead.snapshot, options.quotedVitalKinds);
  const document = {held: {}};
  const held = [];
  for (const section of SECTIONS) {
    document[section] = [];
    for (const {row, fields} of candidates[section]) {
      const hit = heldCell(section, fields, matcher);
      if (hit) held.push({section, index: row, field: hit.field, kind: hit.kind, reason: refusalReason(hit.kind)});
      else document[section].push(fields);
    }
    document.held[section] = held.filter((entry) => entry.section === section).length;
  }
  const bytes = canonicalChartFieldBytes(document);
  const review = deepFreeze({
    bytes,
    payloadHash: sha256Hex(bytes),
    sections: JSON.parse(bytes),
    held,
    omitted: OMITTED.slice(),
  });
  reviews.set(review, {
    patientGuardToken: chartRead.patientGuardToken,
    subjectFingerprint: subjectFingerprint(options.subject),
  });
  return {ok: true, review};
}

/**
 * Side-panel view of a review: what may leave, and each held item with its reason.
 * With no usable chart read or subject it lists nothing.
 */
export function previewChartFieldPayload(chartRead, options = {}) {
  const title = 'Chart fields that may leave this laptop';
  const prepared = prepareChartFieldReview(chartRead, options);
  if (!prepared.ok) return {ok: false, reason: prepared.reason, title, sections: [], omitted: OMITTED.slice()};
  const {review} = prepared;
  return {
    ok: true,
    review,
    title,
    payloadHash: review.payloadHash,
    sections: SECTIONS.map((key) => ({
      key,
      label: LABELS[key],
      count: review.sections[key].length,
      items: review.sections[key],
      held: review.held.filter((entry) => entry.section === key),
    })),
    omitted: OMITTED.slice(),
  };
}

/**
 * Record the clinician's approval of exactly what the panel showed. `shownSections` is the document the
 * panel rendered (a review's `sections`); its canonical bytes must equal the review's.
 * @returns {{ok: true, approval: object} | {ok: false, reason: string}}
 */
export function approveChartFieldReview(review, {shownSections} = {}) {
  const state = reviews.get(review);
  if (!state) return {ok: false, reason: 'review-unknown'};
  let shownBytes;
  try {
    shownBytes = canonicalChartFieldBytes(shownSections);
  } catch {
    return {ok: false, reason: 'shown-mismatch'};
  }
  if (shownBytes !== review.bytes) return {ok: false, reason: 'shown-mismatch'};
  const approval = Object.freeze({});
  approvals.set(approval, {...state, payloadHash: sha256Hex(shownBytes)});
  return {ok: true, approval};
}

/**
 * The only function that yields outgoing chart-field bytes. Reads the chart again (the caller passes a
 * fresh readChart result and banner subject) and releases only what was approved, once.
 * @returns {{ok: true, bytes: string, payloadHash: string} | {ok: false, reason: string}}
 */
export function releaseApprovedChartPayload(approval, {chartRead, quotedVitalKinds, subject} = {}) {
  if (approval && typeof approval === 'object' && usedApprovals.has(approval)) {
    return {ok: false, reason: 'approval-used'};
  }
  const state = approvals.get(approval);
  if (!state) return {ok: false, reason: 'approval-missing'};
  usedApprovals.add(approval);
  if (chartRead?.patientGuardToken !== state.patientGuardToken) return {ok: false, reason: 'patient-changed'};
  if (subjectFingerprint(subject) !== state.subjectFingerprint) return {ok: false, reason: 'subject-changed'};
  const prepared = prepareChartFieldReview(chartRead, {quotedVitalKinds, subject});
  if (!prepared.ok) return {ok: false, reason: prepared.reason};
  if (prepared.review.payloadHash !== state.payloadHash) return {ok: false, reason: 'stale'};
  return {ok: true, bytes: prepared.review.bytes, payloadHash: state.payloadHash};
}

/**
 * Audit record for a review: hash, counts and held kinds only. Never cell text, subject or banner fields.
 * @returns {object|null} null when the review is not one this module made
 */
export function buildChartFieldAuditRecord(review) {
  if (!reviews.has(review)) return null;
  const heldByKind = {};
  for (const entry of review.held) heldByKind[entry.kind] = (heldByKind[entry.kind] || 0) + 1;
  return deepFreeze({
    kind: 'chart-field-boundary',
    keys: SECTIONS.slice(),
    payloadHash: review.payloadHash,
    counts: Object.fromEntries(SECTIONS.map((section) => [section, review.sections[section].length])),
    held: {...review.sections.held},
    heldByKind,
    omitted: OMITTED.slice(),
    hasLastNote: false,
  });
}

export function allowedPayloadKeys() {
  return SECTIONS.slice();
}

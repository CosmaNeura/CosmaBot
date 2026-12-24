/** Patient-guard token: opaque hash of banner name/DOB/pid. Never stores raw values. */

import {REFUSED_PIDS} from './types.mjs';
import {normalizeLabel} from './vocabulary.mjs';
import {sha256Short} from './sha256.mjs';

const PID_PREFERRED_RE = /\b(?:PID|Patient ID)\b\s*[:#]?\s*#?\s*([A-Z0-9][A-Z0-9-]*)/i;
const MRN_RE = /\bMRN\b\s*[:#]?\s*#?\s*([A-Z0-9][A-Z0-9-]*)/i;

/**
 * Canonicalise a captured pid string.
 * All-digit pids strip leading zeros via replace (never Number()) so 15+ digit
 * ids keep full precision and never become scientific notation.
 * Odd captures like "2-", "2DOB" collapse to a leading digit run when present.
 * @param {string|null|undefined} raw
 * @returns {string|null}
 */
export function canonicalizePid(raw) {
  if (raw == null) return null;
  let pid = String(raw).trim();
  if (!pid) return null;
  // Leading # (optional whitespace) so "#2" / "#2DOB" still refuse locked pids.
  pid = pid.replace(/^#\s*/, '');
  if (!pid) return null;
  // "2DOB" / "10x" → leading digits so locked pids still refuse.
  if (/^\d+[A-Za-z]/.test(pid)) {
    pid = pid.match(/^\d+/)[0];
  }
  pid = pid.replace(/-+$/g, '');
  if (!pid) return null;
  if (/^\d+$/.test(pid)) {
    pid = pid.replace(/^0+(?=\d)/, '');
  }
  return pid || null;
}

/**
 * Read banner fields for the guard only. Returns raw fields for hashing;
 * callers must not log, store, or send them.
 *
 * Numeric PID canonicalisation: all-digit captures strip leading zeros with
 * `pid.replace(/^0+(?=\d)/, '')` (not `Number`) so long digit strings stay exact.
 * When banner text has both MRN and PID/Patient ID without a dedicated pid
 * element, PID / Patient ID wins over MRN.
 *
 * @param {Document | {querySelector: Function, querySelectorAll: Function}} doc
 */
export function readPatientBanner(doc) {
  const banner = findBanner(doc);
  if (!banner) {
    return {name: null, dob: null, pid: null, refused: false, reason: 'banner-not-found'};
  }
  const text = bannerText(banner);
  const name = extractName(banner, text);
  const dob = extractDob(text);
  let pid = extractPid(banner, text);
  pid = canonicalizePid(pid);
  if (pid != null && REFUSED_PIDS.has(String(pid))) {
    return {name, dob, pid, refused: true, reason: 'refused-pid'};
  }
  return {name, dob, pid, refused: false, reason: null};
}

/**
 * Opaque patient-guard token. Never includes plaintext name/DOB/pid.
 * Fail closed unless pid is present AND at least one of name or DOB is present.
 * Distinguishes banner-missing (no banner) from banner-incomplete (banner present
 * but missing required fields). Refused PIDs are checked first in readPatientBanner.
 * @returns {{ok: true, token: string} | {ok: false, reason: string}}
 */
export function computePatientGuardToken(doc) {
  const banner = readPatientBanner(doc);
  if (banner.refused) {
    return {ok: false, reason: banner.reason || 'refused-pid'};
  }
  if (banner.reason === 'banner-not-found') {
    return {ok: false, reason: 'banner-missing'};
  }
  if (!banner.pid || (!banner.name && !banner.dob)) {
    return {ok: false, reason: 'banner-incomplete'};
  }
  return {ok: true, token: patientGuardTokenFor(banner)};
}

/**
 * The patient-guard token for banner values. The one place its material is built, so the chart read
 * and the chart-field subject can be compared.
 * @param {{name?: string|null, dob?: string|null, pid?: string|null}} values
 */
export function patientGuardTokenFor({name, dob, pid}) {
  const material = [
    normalizeLabel(name || ''),
    normalizeLabel(dob || ''),
    String(pid || ''),
  ].join('|');
  return sha256Short(material, 32);
}

function findBanner(doc) {
  // Prefer explicit chart/patient banner markers over generic page chrome.
  const specific = doc.querySelector?.('[data-chart-banner], .patient-banner, #patient_banner');
  if (specific) return specific;
  const byRole = doc.querySelector?.('[role="banner"]');
  if (byRole) return byRole;
  const header = doc.querySelector?.('header');
  return header || null;
}

function bannerText(el) {
  return String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
}

function extractName(banner, text) {
  const named = banner.querySelector?.('[data-patient-name], .patient-name, #patient_name');
  if (named) {
    const value = String(named.innerText || named.textContent || '').replace(/\s+/g, ' ').trim();
    if (value) return value;
  }
  const nameMatch = text.match(/^([^|•\n]+?)(?:\s+DOB|\s+PID|\s+MRN|\s+Patient ID|\s+\()/i);
  if (nameMatch) return nameMatch[1].replace(/^Patient:\s*/i, '').trim();
  return null;
}

function extractDob(text) {
  const m = text.match(/\bDOB\s*[:#]?\s*([0-9]{1,2}[\/\-][0-9]{1,2}[\/\-][0-9]{2,4})/i);
  return m ? m[1] : null;
}

function extractPid(banner, text) {
  const attr = banner.getAttribute?.('data-pid')
    || banner.querySelector?.('[data-pid]')?.getAttribute?.('data-pid');
  if (attr != null && String(attr).trim()) return String(attr).trim();
  const pidEl = banner.querySelector?.('[data-patient-pid], .patient-pid, #patient_pid');
  if (pidEl) {
    const value = String(pidEl.innerText || pidEl.textContent || '').replace(/\s+/g, ' ').trim();
    const preferred = value.match(PID_PREFERRED_RE);
    if (preferred) return preferred[1];
    const mrn = value.match(MRN_RE);
    if (mrn) return mrn[1];
    // Allow long all-digit pids (15+); do not cap at 6 digits.
    const digits = value.match(/\b([A-Z]{2,}[0-9-]+|[0-9]{1,32})\b/);
    if (digits) return digits[1];
    if (value) return value;
  }
  // Prefer PID / Patient ID over MRN when both appear in free banner text.
  const preferred = text.match(PID_PREFERRED_RE);
  if (preferred) return preferred[1];
  const mrn = text.match(MRN_RE);
  return mrn ? mrn[1] : null;
}

/**
 * The known values the chart-field identifier check looks for, from a banner read. Held in memory for
 * one check; never store, log or send it. A refused banner gives null (nothing can be checked).
 * @param {ReturnType<typeof readPatientBanner>} banner
 * @returns {import('./identifiers.mjs').Subject | null}
 */
export function chartSubjectFromBanner(banner) {
  if (!banner || banner.refused) return null;
  const one = (value) => (typeof value === 'string' && value.trim() ? [value] : []);
  return {names: one(banner.name), datesOfBirth: one(banner.dob), recordIds: one(banner.pid)};
}

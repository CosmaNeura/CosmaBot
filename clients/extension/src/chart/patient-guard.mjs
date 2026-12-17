/** Patient-guard token: opaque hash of banner name/DOB/pid. Never stores raw values. */

import {REFUSED_PIDS} from './types.mjs';
import {normalizeLabel} from './vocabulary.mjs';
import {sha256Short} from './sha256.mjs';

const PID_LABEL_RE = /\b(?:PID|MRN|Patient ID)\b\s*[:#]?\s*([A-Z0-9][A-Z0-9-]*)/i;

/**
 * Read banner fields for the guard only. Returns raw fields for hashing;
 * callers must not log, store, or send them.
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
  // Canonicalise all-digit pids so "02" / "PID 02" refuse as locked pid "2".
  if (pid != null && /^\d+$/.test(String(pid).trim())) {
    pid = String(Number(pid));
  }
  if (pid != null && REFUSED_PIDS.has(String(pid))) {
    return {name, dob, pid, refused: true, reason: 'refused-pid'};
  }
  return {name, dob, pid, refused: false, reason: null};
}

/**
 * Opaque patient-guard token. Never includes plaintext name/DOB/pid.
 * Fail closed unless pid is present AND at least one of name or DOB is present.
 * @returns {{ok: true, token: string} | {ok: false, reason: string}}
 */
export function computePatientGuardToken(doc) {
  const banner = readPatientBanner(doc);
  if (banner.refused) {
    return {ok: false, reason: banner.reason || 'refused-pid'};
  }
  if (!banner.pid || (!banner.name && !banner.dob)) {
    return {ok: false, reason: 'banner-incomplete'};
  }
  const material = [
    normalizeLabel(banner.name || ''),
    normalizeLabel(banner.dob || ''),
    String(banner.pid || ''),
  ].join('|');
  const token = sha256Short(material, 32);
  return {ok: true, token};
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
  const nameMatch = text.match(/^([^|•\n]+?)(?:\s+DOB|\s+PID|\s+MRN|\s+\()/i);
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
    const labelled = value.match(PID_LABEL_RE);
    if (labelled) return labelled[1];
    const digits = value.match(/\b([A-Z]{2,}[0-9-]+|[0-9]{1,6})\b/);
    if (digits) return digits[1];
    if (value) return value;
  }
  const m = text.match(PID_LABEL_RE);
  return m ? m[1] : null;
}

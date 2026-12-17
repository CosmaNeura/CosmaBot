/** Patient-guard token: opaque hash of banner name/DOB/pid. Never stores raw values. */

import {REFUSED_PIDS} from './types.mjs';
import {normalizeLabel} from './vocabulary.mjs';
import {sha256Short} from './sha256.mjs';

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
  const pid = extractPid(banner, text);
  if (pid != null && REFUSED_PIDS.has(String(pid))) {
    return {name, dob, pid, refused: true, reason: 'refused-pid'};
  }
  return {name, dob, pid, refused: false, reason: null};
}

/**
 * Opaque patient-guard token. Never includes plaintext name/DOB/pid.
 * @returns {{ok: true, token: string} | {ok: false, reason: string}}
 */
export function computePatientGuardToken(doc) {
  const banner = readPatientBanner(doc);
  if (banner.refused) {
    return {ok: false, reason: banner.reason || 'refused-pid'};
  }
  if (!banner.name && !banner.dob && !banner.pid) {
    return {ok: false, reason: banner.reason || 'banner-incomplete'};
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
  const byRole = doc.querySelector?.('[role="banner"]');
  if (byRole) return byRole;
  const header = doc.querySelector?.('header');
  if (header) return header;
  const patient = doc.querySelector?.('[data-chart-banner], .patient-banner, #patient_banner');
  return patient || null;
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
    const digits = value.match(/\b(?:PID|MRN|ID)\s*[:#]?\s*([A-Z0-9-]+)/i) || value.match(/\b([A-Z]{2,}[0-9-]+|[0-9]{1,6})\b/);
    if (digits) return digits[1];
    if (value) return value;
  }
  const m = text.match(/\b(?:PID|MRN|ID)\s*[:#]?\s*([A-Z0-9-]+)/i);
  return m ? m[1] : null;
}

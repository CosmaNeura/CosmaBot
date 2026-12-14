/** On-device PHI strip for recipes. Runs before schema validation and storage. */

import {isAllowlistedLabel} from './allowlist.mjs';

export const PLACEHOLDERS = Object.freeze({
  name: '[NAME]',
  date: '[DATE]',
  mrn: '[MRN]',
  phone: '[PHONE]',
  email: '[EMAIL]',
  address: '[ADDRESS]',
  digits: '[DIGITS]',
});

const VALUE_KEYS = new Set([
  'value',
  'typed',
  'typed_value',
  'input_value',
  'select_value',
  'selected_value',
  'text',
  'content',
  'innerText',
  'innerHTML',
  'password',
]);

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE_RE = /(?<!\w)(?:\+?1[-.\s]?)?(?:\(?\d{3}\)?[-.\s]?)\d{3}[-.\s]?\d{4}(?!\w)/g;
const DATE_RE = /\b(?:(?:0?[1-9]|1[0-2])[\/\-](?:0?[1-9]|[12]\d|3[01])[\/\-](?:19|20)\d{2}|(?:19|20)\d{2}[\/\-](?:0?[1-9]|1[0-2])[\/\-](?:0?[1-9]|[12]\d|3[01])|(?:DOB|Date of Birth)\s*[:#]?\s*(?:0?[1-9]|1[0-2])[\/\-](?:0?[1-9]|[12]\d|3[01])[\/\-](?:19|20)\d{2})\b/gi;
const MRN_RE = /\b(?:MRN|Medical Record(?: Number)?|Account(?: Number)?|Acct\.?)\s*[:#]?\s*[A-Z0-9-]{3,}\b/gi;
const ADDRESS_RE = /\b\d{1,5}\s+[A-Z][A-Za-z0-9.'\-]*(?:\s+[A-Z][A-Za-z0-9.'\-]*){0,4}\s+(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Ln|Lane|Dr|Drive|Ct|Court|Way|Pkwy|Parkway)\.?\b/gi;
const DIGITS_RE = /\d{4,}/g;
const NAME_LIKE_RE = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,3})\b/g;

function dropValueFields(node) {
  if (Array.isArray(node)) {
    return node.map(dropValueFields);
  }
  if (node && typeof node === 'object') {
    const out = {};
    for (const [key, value] of Object.entries(node)) {
      if (VALUE_KEYS.has(key)) continue;
      out[key] = dropValueFields(value);
    }
    return out;
  }
  return node;
}

/** Replace patient-looking spans in page text. Allowlisted UI labels pass through. */
export function stripPageText(text) {
  if (text == null) return text;
  const original = String(text);
  if (!original.length) return original;
  if (isAllowlistedLabel(original)) return original.replace(/\s+/g, ' ').trim();

  let out = original;
  out = out.replace(EMAIL_RE, PLACEHOLDERS.email);
  out = out.replace(PHONE_RE, PLACEHOLDERS.phone);
  out = out.replace(DATE_RE, PLACEHOLDERS.date);
  out = out.replace(MRN_RE, PLACEHOLDERS.mrn);
  out = out.replace(ADDRESS_RE, PLACEHOLDERS.address);
  out = out.replace(DIGITS_RE, PLACEHOLDERS.digits);
  out = out.replace(NAME_LIKE_RE, (match) => (
    isAllowlistedLabel(match) ? match : PLACEHOLDERS.name
  ));

  return out.replace(/\s+/g, ' ').trim();
}

const TEXT_KEYS = new Set([
  'title',
  'name',
  'accessible_name',
  'element_text',
  'context_label',
  'legend',
  'form_name',
  'label',
  'heading',
  'link_text',
]);

function stripTextFields(node) {
  if (Array.isArray(node)) {
    return node.map(stripTextFields);
  }
  if (node && typeof node === 'object') {
    const out = {};
    for (const [key, value] of Object.entries(node)) {
      if (TEXT_KEYS.has(key) && (typeof value === 'string' || value === null)) {
        out[key] = value == null ? null : stripPageText(value);
      } else {
        out[key] = stripTextFields(value);
      }
    }
    return out;
  }
  return node;
}

/**
 * Drop typed/input/select values entirely, then redact patient-looking page text.
 * Does not hash values. Returns a new object.
 */
export function stripPhi(recipe) {
  const withoutValues = dropValueFields(recipe);
  return stripTextFields(withoutValues);
}

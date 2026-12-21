/** On-device PHI strip for recipes. Runs before schema validation and storage. */

import {isAllowlistedLabel, isAllowlistedWord} from './allowlist.mjs';
import {scrubUrlPattern} from './url-pattern.mjs';

export const PLACEHOLDERS = Object.freeze({
  name: '[NAME]',
  date: '[DATE]',
  mrn: '[MRN]',
  phone: '[PHONE]',
  email: '[EMAIL]',
  address: '[ADDRESS]',
  digits: '[DIGITS]',
  text: '[TEXT]',
});

const PLACEHOLDER_VALUES = new Set(Object.values(PLACEHOLDERS));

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

const ROLES = new Set('banner button checkbox combobox dialog form grid gridcell heading link list listbox listitem main menu menuitem navigation option radio region row search searchbox spinbutton switch tab table tablist tabpanel textbox toolbar'.split(' '));
const TAGS = new Set('a article aside body button div fieldset footer form h1 h2 h3 header html img input label legend li main nav ol option p section select span table tbody td textarea th thead tr ul'.split(' '));
const META_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;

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

function defaultDenyWords(text) {
  const tokens = [];
  // Placeholders; letters; digit/date-like runs (e.g. 03/05/80); whitespace; other symbols.
  const re = /(\[[A-Z]+\])|(\p{L}[\p{L}\p{M}0-9'’-]*)|([0-9][0-9./-]*)|(\s+)|([^\s]+)/gu;
  let match;
  while ((match = re.exec(text)) !== null) {
    if (match[1]) {
      tokens.push({kind: PLACEHOLDER_VALUES.has(match[1]) ? 'keep' : 'deny', value: match[1]});
    } else if (match[2]) {
      const word = match[2];
      const keep = PLACEHOLDER_VALUES.has(word) || isAllowlistedWord(word);
      tokens.push({kind: keep ? 'keep' : 'deny', value: word});
    } else if (match[3]) {
      tokens.push({kind: 'deny', value: match[3]});
    } else if (match[4]) {
      tokens.push({kind: 'sep', value: match[4]});
    } else {
      // Punctuation / symbols between words — keep as sep so deny-runs can collapse across them.
      tokens.push({kind: 'sep', value: match[5]});
    }
  }

  const out = [];
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token.kind === 'deny') {
      out.push(PLACEHOLDERS.text);
      i += 1;
      while (i < tokens.length) {
        if (tokens[i].kind === 'deny') {
          i += 1;
          continue;
        }
        if (tokens[i].kind === 'sep') {
          let j = i;
          while (j < tokens.length && tokens[j].kind === 'sep') j += 1;
          if (j < tokens.length && tokens[j].kind === 'deny') {
            i = j;
            continue;
          }
          break;
        }
        break;
      }
      continue;
    }
    out.push(token.value);
    i += 1;
  }
  return out.join('').replace(/\s+/g, ' ').trim();
}

const PLACEHOLDER_STRIP_RE = /\[(?:NAME|DATE|MRN|PHONE|EMAIL|ADDRESS|DIGITS|TEXT)\]/g;

/** After redaction: any leftover letter/digit run outside the allowlist fails the whole string. */
function finalWordRunGuard(text) {
  const remainder = String(text).replace(PLACEHOLDER_STRIP_RE, ' ');
  const runs = remainder.match(/[\p{L}\p{N}]+/gu) || [];
  for (const run of runs) {
    if (!isAllowlistedWord(run)) return PLACEHOLDERS.text;
  }
  return text;
}

/** Replace patient-looking spans in page text. Default-deny at word level. */
export function stripPageText(text) {
  if (text == null) return null;
  // NFKC first so circled / full-width letters normalize into detectable runs.
  const original = String(text).normalize('NFKC');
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
  out = defaultDenyWords(out);
  return finalWordRunGuard(out);
}

/** Keep structural HTML tags only. Attribute values and page-chosen indices
 * can contain captured text. A quoted combinator must never create a segment.
 * Also refuse backslash escapes (CB-05 / CB-02 carry-forward).
 * Digit-bearing `[name="..."]` values are refused (not kept, not stripped-to-tag).
 * NFKC-normalise first so compatibility/symbol letters cannot hide brackets. */
export function sanitizeCssLocator(css) {
  if (typeof css !== 'string') return null;
  const normalized = css.normalize('NFKC');
  // name= values with digits can encode MRN/pid fragments — refuse the locator.
  if (/\[[\s]*name\s*=\s*["'][^"']*\d[^"']*["']/i.test(normalized)) return null;
  // Strip only digit-free name/type/role attrs; tags remain.
  const bare = normalized.replace(/\[(?:name|type|role)=["'][a-z_-]+["']\]/gi, '');
  if (/["'\[\]\\]/.test(bare)) return null;
  const tags = bare.split(/\s*>\s*/).map(segment => {
    const tag = segment.trim().match(/^([a-z][a-z0-9-]*)(?:[#.:]|$)/i)?.[1];
    return sanitizeTag(tag);
  });
  if (tags.some(tag => !tag)) return null;
  const locator = tags.join(' > ');
  return locator.length <= 200 ? locator : null;
}

export function sanitizeRole(role) {
  const value = typeof role === 'string' && role.toLowerCase();
  return ROLES.has(value) ? value : null;
}

export function sanitizeTag(tag) {
  const value = typeof tag === 'string' && tag.toLowerCase();
  return TAGS.has(value) ? value : null;
}

export function isValidMetaId(id) {
  return typeof id === 'string' && META_ID_RE.test(id);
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
        // The recorder has no trusted source for page-authored labels.
        out[key] = key === 'title' ? '' : null;
      } else {
        out[key] = stripTextFields(value);
      }
    }
    return out;
  }
  return node;
}

function sanitizeStructure(node, keyHint = null) {
  if (Array.isArray(node)) {
    const items = node.map(item => sanitizeStructure(item, keyHint));
    if (keyHint === 'landmarks') return items.filter(item => item?.role);
    return items;
  }
  if (node && typeof node === 'object') {
    const out = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === 'url_pattern' && typeof value === 'string') {
        out[key] = scrubUrlPattern(value);
        continue;
      }
      if (key === 'css' && (typeof value === 'string' || value === null)) {
        out[key] = sanitizeCssLocator(value);
        continue;
      }
      if (key === 'role' && (typeof value === 'string' || value === null)) {
        out[key] = sanitizeRole(value);
        continue;
      }
      if (key === 'tag' && (typeof value === 'string' || value === null)) {
        out[key] = sanitizeTag(value);
        continue;
      }
      out[key] = sanitizeStructure(value, key);
    }
    return out;
  }
  return node;
}

/**
 * Drop typed/input/select values entirely, redact page text, sanitize locators/roles/tags
 * and re-scrub url_pattern. Does not hash values. Returns a new object.
 */
export function stripPhi(recipe) {
  const withoutValues = dropValueFields(recipe);
  const textStripped = stripTextFields(withoutValues);
  return sanitizeStructure(textStripped);
}

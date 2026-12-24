/**
 * Identifier check for chart-field text (gate E0 finding B). Pure: no network, no DOM, no storage.
 *
 * The rules are the frontier guard's (src/cosmas_os/application/model_team/frontier_guard.py), exported
 * word for word into identifier-rules.generated.mjs. This file only translates Python regex syntax to
 * JavaScript and ports the guard's few lines of procedure, so both sides refuse the same text.
 *
 * `identifierRefusal` names the kind of identifier found, or null. It never strips, and never returns or
 * logs the matched text. When unsure it refuses, so some clean text is held. The guard's known limits
 * apply here too (see its docstring): a third person's name with no cue and not on the banner, a
 * record number under 5 digits with no label, unusual phone groupings, and the rest listed there.
 */

import {RULES} from './identifier-rules.generated.mjs';

export const REFUSAL_KINDS = Object.freeze(new Set(RULES.refusalKinds));

// Python's \w is Unicode; JavaScript's is ASCII. These keep the guard's meaning.
const WORD = '\\p{L}\\p{N}_';
const WORD_BOUNDARY = `(?:(?<=[${WORD}])(?![${WORD}])|(?<![${WORD}])(?=[${WORD}]))`;
const CLASS_FORMS = new Map([
  ['[^\\W\\d_]', '[\\p{L}\\p{Nl}\\p{No}]'],
  ['[^\\W_]', '[\\p{L}\\p{N}]'],
  ['[\\W_]', '[^\\p{L}\\p{N}]'],
]);

function otherCase(char) {
  const lower = char.toLowerCase();
  const upper = char.toUpperCase();
  return char === lower ? upper : lower;
}

function isCased(char) {
  return char.toLowerCase() !== char.toUpperCase() && [...char.toUpperCase()].length === 1
    && [...char.toLowerCase()].length === 1;
}

/**
 * Python `re` source → JavaScript source for the `u` flag. Python's `(?i:…)` becomes explicit case
 * classes, because the extension's Chrome target predates regex modifiers. Throws on anything it does not
 * know, so a rule it cannot read stops the check (every cell is then held) instead of matching less.
 */
export function translatePythonRegex(source) {
  let out = '';
  let inClass = false;
  let atomic = 0;
  const groups = [];
  const caseless = () => groups.some((group) => group.caseless);
  for (let i = 0; i < source.length;) {
    if (!inClass) {
      const form = [...CLASS_FORMS.keys()].find((key) => source.startsWith(key, i));
      if (form) {
        out += CLASS_FORMS.get(form);
        i += form.length;
        continue;
      }
    }
    const char = source[i];
    if (char === '\\') {
      const next = source[i + 1];
      if (next === undefined) throw new Error('trailing backslash');
      if (next === 'w') out += inClass ? WORD : `[${WORD}]`;
      else if (next === 'W') {
        if (inClass) throw new Error('\\W inside a class');
        out += `[^${WORD}]`;
      } else if (next === 'b') {
        if (inClass) throw new Error('\\b inside a class');
        out += WORD_BOUNDARY;
      } else if (next === 'Z') {
        if (inClass) throw new Error('\\Z inside a class');
        out += '$';
      } else if ('dsDS.\\()[]{}+*?|^$/-'.includes(next)) {
        out += char + next;
      } else {
        throw new Error(`escape \\${next}`);
      }
      i += 2;
      continue;
    }
    if (inClass) {
      if (char === ']') {
        inClass = false;
        out += char;
        i += 1;
        continue;
      }
      if (char === '[') throw new Error('nested class');
      if (caseless() && isCased(char)) {
        const end = source[i + 2];
        if (source[i + 1] === '-' && end !== undefined && end !== ']' && isCased(end)) {
          out += `${char}-${end}${otherCase(char)}-${otherCase(end)}`;
          i += 3;
        } else {
          out += char + otherCase(char);
          i += 1;
        }
        continue;
      }
      out += char;
      i += 1;
      continue;
    }
    if (char === '[') {
      inClass = true;
      out += char;
      i += 1;
      if (source[i] === '^') {
        out += '^';
        i += 1;
      }
      if (source[i] === ']') throw new Error('leading ] in class');
      continue;
    }
    if (char === '(') {
      if (source.startsWith('(?P<', i)) {
        out += '(?<';
        groups.push({close: ')'});
        i += 4;
      } else if (source.startsWith('(?P=', i)) {
        const close = source.indexOf(')', i);
        out += `\\k<${source.slice(i + 4, close)}>`;
        i = close + 1;
      } else if (source.startsWith('(?>', i)) {
        // Atomic group: a lookahead cannot give back what it matched, and the backreference takes it whole.
        atomic += 1;
        const name = `atomic${atomic}`;
        out += `(?=(?<${name}>`;
        groups.push({close: `))\\k<${name}>`});
        i += 3;
      } else if (source.startsWith('(?i:', i)) {
        out += '(?:';
        groups.push({close: ')', caseless: true});
        i += 4;
      } else if (/^\(\?(?:[:=!]|<[=!])/.test(source.slice(i, i + 4))) {
        const head = source.slice(i).match(/^\(\?(?:[:=!]|<[=!])/)[0];
        out += head;
        groups.push({close: ')'});
        i += head.length;
      } else if (source[i + 1] === '?') {
        throw new Error(`group ${source.slice(i, i + 4)}`);
      } else {
        out += '(';
        groups.push({close: ')'});
        i += 1;
      }
      continue;
    }
    if (char === ')') {
      if (!groups.length) throw new Error('unbalanced )');
      out += groups.pop().close;
      i += 1;
      continue;
    }
    if (caseless() && isCased(char)) {
      out += `[${char}${otherCase(char)}]`;
      i += 1;
      continue;
    }
    out += char;
    i += 1;
  }
  if (inClass || groups.length) throw new Error('unclosed group or class');
  return out;
}

function compileAll(rules) {
  const compile = (rule, extraFlags = '') => new RegExp(
    translatePythonRegex(rule.source), `u${rule.ignoreCase ? 'i' : ''}${extraFlags}`,
  );
  const year = new RegExp(`^(?:${translatePythonRegex(rules.year)})$`, 'u');
  return {
    shapes: rules.shapes.map((rule) => ({kind: rule.kind, pattern: compile(rule)})),
    countResult: compile(rules.countResult, 'g'),
    digitGroups: compile(rules.digitGroups, 'g'),
    labelledGroupsThenNumber: compile(rules.labelledGroupsThenNumber, 'g'),
    ownsNextDigits: compile(rules.ownsNextDigits),
    amountNext: compile(rules.amountNext, 'y'),
    year,
    gap: translatePythonRegex(rules.gap),
    start: translatePythonRegex(rules.start),
    end: translatePythonRegex(rules.end),
    nameStart: translatePythonRegex(rules.nameStart),
    nameEnd: translatePythonRegex(rules.nameEnd),
    notNameParts: new Set(rules.notNameParts),
    ordinals: rules.ordinals,
  };
}

const compiledRules = new WeakMap();

/** The rules compiled once per rules object; null when any rule cannot be translated or compiled. */
function compiledFor(rules) {
  if (!compiledRules.has(rules)) {
    let compiled = null;
    try {
      compiled = compileAll(rules);
    } catch {
      compiled = null;
    }
    compiledRules.set(rules, compiled);
  }
  return compiledRules.get(rules);
}

/** Python's casefold, for the letters a name can hold. */
function casefold(text) {
  return text.toLowerCase().replace(/ß/g, 'ss').replace(/ς/g, 'σ');
}

/** Python's str.isspace() set. */
const SPACE = /[\s\x1c-\x1f\x85]/u;

/**
 * The guard's `_fold`: compatibility forms, accents, invisible characters, dashes, quotes and spaces
 * to plain ones. Digits of any script also become ASCII, because Python's \d reads them.
 */
export function fold(text) {
  let out = '';
  for (let char of String(text).normalize('NFKD')) {
    if (/\p{Cf}/u.test(char) || /\p{M}/u.test(char)) continue;
    if (/\p{Pd}/u.test(char) || char === '\u2212') char = '-';
    else if (char === '\u2018' || char === '\u2019' || char === '\u02bc') char = "'";
    else if (SPACE.test(char)) char = ' ';
    else if (/\p{Nd}/u.test(char) && !/[0-9]/.test(char)) char = String(decimalValue(char));
    out += char;
  }
  return out;
}

function decimalValue(char) {
  // Every Unicode decimal digit block is ten consecutive code points starting at zero.
  const code = char.codePointAt(0);
  for (let zero = code; zero > code - 10; zero -= 1) {
    if (!/\p{Nd}/u.test(String.fromCodePoint(zero - 1))) return code - zero;
  }
  return 0;
}

/** Python's urllib.parse.unquote: %XX runs decoded as UTF-8, bad bytes replaced. */
export function unquote(text) {
  if (!text.includes('%')) return text;
  const decoder = new TextDecoder('utf-8');
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    const bytes = new Uint8Array(run.length / 3);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = parseInt(run.slice(i * 3 + 1, i * 3 + 3), 16);
    return decoder.decode(bytes);
  });
}

function isYear(c, group) {
  return c.year.test(group);
}

function isOdd(c, group) {
  return !'05'.includes(group[group.length - 1]) && !isYear(c, group);
}

function countDigits(text) {
  return (text.match(/\d/g) || []).length;
}

/** The guard's `_grouped_record_number`, line for line. */
function groupedRecordNumber(c, text) {
  const labelled = new RegExp(c.labelledGroupsThenNumber.source, c.labelledGroupsThenNumber.flags);
  for (const match of text.matchAll(labelled)) {
    if (countDigits(match[1]) >= 6) return true;
  }
  const groupsRe = new RegExp(c.digitGroups.source, c.digitGroups.flags);
  for (const run of text.matchAll(groupsRe)) {
    const start = run.index;
    const end = start + run[0].length;
    const chains = run[0].split(' ').map((chain) => chain.split('-'));
    if (chains[0].length === 1 && chains[0][0].length <= 2
      && c.ownsNextDigits.test(text.slice(Math.max(0, start - 12), start))) {
      chains.shift();
    }
    c.amountNext.lastIndex = end;
    const beforeAmount = c.amountNext.test(text);
    if (beforeAmount) chains.pop();
    if (chains.length > 1 && chains[0].every((group) => isYear(c, group))) {
      const rest = chains.slice(1).flat();
      if (rest[0].length <= 3 && (rest.length === 1 || !rest.some((group) => isOdd(c, group)))) chains.shift();
    }
    const groups = chains.flat();
    if (groups.every((group) => isYear(c, group))) continue;
    let recordLike;
    if (beforeAmount) {
      const odd = groups.filter((group) => isOdd(c, group));
      recordLike = odd.some((group) => group.length >= 4) || (groups.length >= 3 && odd.length > 0);
    } else {
      recordLike = groups.some((group) => group.length >= 3)
        || chains.some((chain) => chain.length >= 4 && chain.some((group) => isOdd(c, group)));
    }
    if (recordLike && groups.reduce((sum, group) => sum + group.length, 0) >= 7) return true;
  }
  return false;
}

function namePatterns(c, name) {
  const folded = casefold(fold(name));
  const parts = (folded.match(/[\p{L}\p{Nl}\p{No}]{2,}/gu) || []).filter((part) => !c.notNameParts.has(part));
  if (!parts.length) return [];
  const patterns = parts.map((part) => `${part}(?:e?s)?|${[...part].join('[^\\p{L}\\p{N}]+')}`);
  const pieces = folded.match(/[\p{L}\p{N}]+/gu) || [];
  for (const run of [pieces, parts]) {
    for (let first = 0; first < run.length; first += 1) {
      for (let last = first + 2; last <= run.length; last += 1) {
        if (run.slice(first, last).some((piece) => parts.includes(piece))) {
          patterns.push(`${run.slice(first, last).join(c.gap)}(?:e?s)?`);
        }
      }
    }
  }
  return patterns;
}

function idPatterns(c, value) {
  const characters = [...casefold(fold(value))].filter((char) => /[\p{L}\p{N}]/u.test(char));
  if (characters.length < 4) return [];
  const patterns = [characters.map(escapeChar).join(c.gap)];
  for (const run of characters.join('').match(/\d{5,}/g) || []) patterns.push([...run].join(c.gap));
  return patterns;
}

function escapeChar(char) {
  return /[\p{L}\p{N}]/u.test(char) ? char : `\\${char}`;
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september',
  'october', 'november', 'december'];

/** Python's datetime.strptime for the guard's seven forms. Returns {year, month, day} or null. */
function parseBirthDate(said) {
  const month = (word, full) => {
    const lower = word.toLowerCase();
    const index = MONTHS.findIndex((name) => (full ? name === lower : name.slice(0, 3) === lower));
    return index < 0 ? null : index + 1;
  };
  const forms = [
    [/^(\d{4})-(\d{1,2})-(\d{1,2})$/, (m) => [m[1], m[2], m[3]]],
    [/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/, (m) => [m[3], m[1], m[2]]],
    [/^(\d{1,2})-(\d{1,2})-(\d{4})$/, (m) => [m[3], m[1], m[2]]],
    [/^([A-Za-z]+)\s+(\d{1,2})\s+(\d{4})$/, (m) => [m[3], month(m[1], true), m[2]]],
    [/^([A-Za-z]+)\s+(\d{1,2})\s+(\d{4})$/, (m) => [m[3], month(m[1], false), m[2]]],
    [/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/, (m) => [m[3], month(m[2], true), m[1]]],
    [/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/, (m) => [m[3], month(m[2], false), m[1]]],
  ];
  for (const [shape, pick] of forms) {
    const match = said.match(shape);
    if (!match) continue;
    const [year, monthNumber, day] = pick(match).map((part) => (part == null ? NaN : Number(part)));
    if (![year, monthNumber, day].every(Number.isInteger) || year < 1) continue;
    const date = new Date(Date.UTC(2000, 0, 1));
    date.setUTCFullYear(year, monthNumber - 1, day);
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== monthNumber - 1 || date.getUTCDate() !== day) continue;
    return {year, month: monthNumber, day};
  }
  return null;
}

function birthdayPatterns(c, value) {
  const said = value.replace(/(?<=\d)T\d[\s\S]*/u, '').replaceAll(',', ' ').split(/\s+/).filter(Boolean).join(' ');
  const born = parseBirthDate(said);
  if (!born) return [];
  const day = `(?:0?${born.day}(?:st|nd|rd|th)?|${c.ordinals[born.day - 1].replace(' ', '[ -]')})`;
  const full = MONTHS[born.month - 1];
  const month = `${full.slice(0, 3)}(?:${full.slice(3)})?\\.?`;
  return [`${month}[ ,-]*(?:the )?${day}`, `${day}[ -]*(?:of )?${month}`];
}

function whole(patterns, start, end) {
  return patterns.length ? new RegExp(`${start}(?:${patterns.join('|')})${end}`, 'u') : null;
}

function strings(list) {
  return Array.isArray(list) ? list.filter((value) => typeof value === 'string') : [];
}

/**
 * Known values for this visit. Only `names` and `datesOfBirth` are required, as in the guard's
 * VisitDenyList; the chart passes the banner's name, date of birth and patient id.
 * Held in memory for the one check; never stored, logged or returned.
 * @typedef {{names?: string[], datesOfBirth?: string[], mrns?: string[], phones?: string[],
 *   emails?: string[], addresses?: string[], recordIds?: string[], facilityNames?: string[]}} Subject
 */

/**
 * Build the per-visit matcher once. Returns {ok: false, kind} when the subject cannot be used.
 * @param {Subject|null|undefined} subject
 * @param {object} [rules] the exported frontier-guard rules (tests pass broken ones to prove the fail-closed path)
 */
export function subjectMatcher(subject, rules = RULES) {
  const c = compiledFor(rules);
  if (!c) return {ok: false, kind: 'error'};
  if (!subject || typeof subject !== 'object') return {ok: false, kind: 'subject_unknown'};
  const names = strings(subject.names).filter((name) => name.trim()).map((name) => namePatterns(c, name));
  if (!names.length || !names.every((patterns) => patterns.length)) return {ok: false, kind: 'subject_unknown'};
  const birthdays = strings(subject.datesOfBirth).filter((value) => value.trim())
    .map((value) => birthdayPatterns(c, value));
  if (!birthdays.length || !birthdays.every((patterns) => patterns.length)) {
    return {ok: false, kind: 'subject_unknown'};
  }
  const values = [
    ...strings(subject.datesOfBirth), ...strings(subject.mrns), ...strings(subject.phones),
    ...strings(subject.emails), ...strings(subject.addresses), ...strings(subject.recordIds),
    ...strings(subject.facilityNames),
  ];
  return {
    ok: true,
    compiled: c,
    knownName: whole(names.flat(), c.nameStart, c.nameEnd),
    knownId: whole([...values.flatMap((value) => idPatterns(c, value)), ...birthdays.flat()], c.start, c.end),
  };
}

/**
 * The kind of identifier in one piece of text, or null when it may go.
 * @param {string} text
 * @param {ReturnType<typeof subjectMatcher>} matcher from subjectMatcher
 * @returns {string|null}
 */
export function identifierRefusal(text, matcher) {
  if (!matcher || matcher.ok !== true) return matcher?.kind || 'subject_unknown';
  if (typeof text !== 'string') return 'unreadable';
  const c = matcher.compiled;
  try {
    const forms = [fold(text)];
    const decoded = fold(unquote(text));
    if (decoded !== forms[0]) forms.push(decoded);
    for (const form of forms) {
      const plain = casefold(form);
      if (matcher.knownName && matcher.knownName.test(plain)) return 'known_name';
      if (matcher.knownId && matcher.knownId.test(plain)) return 'known_id';
      const countRe = new RegExp(c.countResult.source, c.countResult.flags);
      const unexplained = form.replace(countRe, ' ');
      for (const {kind, pattern} of c.shapes) {
        if (pattern.test(unexplained)) return kind;
      }
      if (groupedRecordNumber(c, unexplained)) return 'record_id';
    }
    return null;
  } catch {
    return 'error';
  }
}

const REASONS = Object.freeze({
  subject_unknown: 'the patient banner could not be read, so nothing can be checked',
  unreadable: 'this cell could not be read',
  error: 'the check could not run',
  known_name: "it contains the patient's name",
  known_id: "it contains the patient's date of birth or record number",
  name: 'it looks like a name',
  date: 'it looks like a date or a birthday',
  record_id: 'it looks like a record or account number',
  phone: 'it looks like a phone number',
  email: 'it looks like an email address',
  ssn: 'it looks like a social security number',
  address: 'it looks like an address',
});

/** Plain words for the panel. Built from the kind only, never from the cell's text. */
export function refusalReason(kind) {
  return `Held: ${REASONS[kind] || REASONS.error}.`;
}

/** Read-only chart snapshot from DOM / accessibility signals. */

import {computePatientGuardToken} from './patient-guard.mjs';
import {
  findSectionRoots,
  sectionLooksEmpty,
  readListUpdatedAt,
  tableRows,
  rowIsHeader,
  rowCells,
  headerIndexMap,
  cellByHeaders,
} from './sections.mjs';
import {
  MED_HEADERS,
  DOSE_HEADERS,
  ROUTE_HEADERS,
  FREQ_HEADERS,
  STATUS_HEADERS,
  SUBSTANCE_HEADERS,
  REACTION_HEADERS,
  PROBLEM_HEADERS,
  VITAL_KIND_HEADERS,
  VITAL_VALUE_HEADERS,
  VITAL_UNIT_HEADERS,
  VITAL_DATE_HEADERS,
  normalizeLabel,
} from './vocabulary.mjs';

/**
 * Read the open chart into a typed ChartSnapshot.
 * Banner fields are used only to compute patientGuardToken — never stored
 * on the snapshot.
 *
 * @param {Document} doc
 * @param {{sectionPins?: import('./types.mjs').ChartSectionPins}} [options]
 * @returns {{
 *   ok: true,
 *   snapshot: import('./types.mjs').ChartSnapshot,
 *   patientGuardToken: string,
 * } | {
 *   ok: false,
 *   reason: string,
 *   snapshot: null,
 *   patientGuardToken: null,
 * }}
 */
export function readChart(doc, options = {}) {
  const guard = computePatientGuardToken(doc);
  if (!guard.ok) {
    return {ok: false, reason: guard.reason, snapshot: null, patientGuardToken: null};
  }

  const pins = options.sectionPins || {};
  const snapshot = {
    meds: readMeds(doc, pins.meds || null),
    allergies: readAllergies(doc, pins.allergies || null),
    problems: readProblems(doc, pins.problems || null),
    lastNote: readLastNote(doc, pins.lastNote || null),
    vitals: readVitals(doc, pins.vitals || null),
  };

  return {ok: true, snapshot, patientGuardToken: guard.token};
}

function baseSection(doc, key, pin) {
  const located = findSectionRoots(doc, key, pin);
  if (located.state === 'not-found') return {state: 'not-found'};
  if (located.state === 'ambiguous') return {state: 'ambiguous'};
  const root = located.roots[0];
  if (sectionLooksEmpty(root, key)) {
    return {state: 'empty', root, listUpdatedAt: readListUpdatedAt(root)};
  }
  return {state: 'found', root, listUpdatedAt: readListUpdatedAt(root)};
}

function readMeds(doc, pin) {
  const base = baseSection(doc, 'meds', pin);
  if (base.state !== 'found') {
    return base.state === 'empty'
      ? {state: 'empty', items: [], listUpdatedAt: base.listUpdatedAt ?? null}
      : {state: base.state};
  }
  const items = parseMedTable(base.root);
  if (items.length === 0) {
    return {state: 'empty', items: [], listUpdatedAt: base.listUpdatedAt ?? null};
  }
  return {state: 'found', items, listUpdatedAt: base.listUpdatedAt ?? null};
}

function readAllergies(doc, pin) {
  const base = baseSection(doc, 'allergies', pin);
  if (base.state !== 'found') {
    return base.state === 'empty'
      ? {state: 'empty', items: [], listUpdatedAt: base.listUpdatedAt ?? null}
      : {state: base.state};
  }
  const items = parseAllergyTable(base.root);
  if (items.length === 0) {
    return {state: 'empty', items: [], listUpdatedAt: base.listUpdatedAt ?? null};
  }
  return {state: 'found', items, listUpdatedAt: base.listUpdatedAt ?? null};
}

function readProblems(doc, pin) {
  const base = baseSection(doc, 'problems', pin);
  if (base.state !== 'found') {
    return base.state === 'empty'
      ? {state: 'empty', items: [], listUpdatedAt: base.listUpdatedAt ?? null}
      : {state: base.state};
  }
  const items = parseProblemTable(base.root);
  if (items.length === 0) {
    return {state: 'empty', items: [], listUpdatedAt: base.listUpdatedAt ?? null};
  }
  return {state: 'found', items, listUpdatedAt: base.listUpdatedAt ?? null};
}

function readLastNote(doc, pin) {
  const base = baseSection(doc, 'lastNote', pin);
  if (base.state !== 'found') {
    return base.state === 'empty'
      ? {state: 'empty', note: null}
      : {state: base.state};
  }
  const note = parseLastNote(base.root);
  if (!note || !note.text) {
    return {state: 'empty', note: null};
  }
  return {state: 'found', note};
}

function readVitals(doc, pin) {
  const base = baseSection(doc, 'vitals', pin);
  if (base.state !== 'found') {
    return base.state === 'empty'
      ? {state: 'empty', items: [], listUpdatedAt: base.listUpdatedAt ?? null}
      : {state: base.state};
  }
  const items = parseVitalsTable(base.root);
  if (items.length === 0) {
    return {state: 'empty', items: [], listUpdatedAt: base.listUpdatedAt ?? null};
  }
  return {state: 'found', items, listUpdatedAt: base.listUpdatedAt ?? null};
}

function parseMedTable(root) {
  const table = root.querySelector?.('table');
  if (!table) return parseMedList(root);
  const rows = tableRows(table);
  const headerRow = rows.find(rowIsHeader) || null;
  const headerMap = headerIndexMap(headerRow);
  const items = [];
  for (const row of rows) {
    if (rowIsHeader(row)) continue;
    const cells = rowCells(row);
    if (!cells.length) continue;
    const name = cellFromHeadersOrPositional(cells, headerMap, MED_HEADERS, 0);
    if (!name) continue;
    items.push({
      name,
      dose: cellFromHeadersOrPositional(cells, headerMap, DOSE_HEADERS, 1),
      route: cellFromHeadersOrPositional(cells, headerMap, ROUTE_HEADERS, 2),
      frequency: cellFromHeadersOrPositional(cells, headerMap, FREQ_HEADERS, 3),
      status: cellFromHeadersOrPositional(cells, headerMap, STATUS_HEADERS, 4),
    });
  }
  return items;
}

function parseMedList(root) {
  const items = [];
  for (const li of root.querySelectorAll?.('li') || []) {
    const text = cellText(li);
    if (!text) continue;
    items.push({name: text, dose: null, route: null, frequency: null, status: null});
  }
  return items;
}

function parseAllergyTable(root) {
  const table = root.querySelector?.('table');
  if (!table) {
    return [...(root.querySelectorAll?.('li') || [])]
      .map((li) => ({substance: cellText(li), reaction: null}))
      .filter((item) => item.substance);
  }
  const rows = tableRows(table);
  const headerRow = rows.find(rowIsHeader) || null;
  const headerMap = headerIndexMap(headerRow);
  const items = [];
  for (const row of rows) {
    if (rowIsHeader(row)) continue;
    const cells = rowCells(row);
    if (!cells.length) continue;
    const substance = cellFromHeadersOrPositional(cells, headerMap, SUBSTANCE_HEADERS, 0);
    if (!substance) continue;
    items.push({
      substance,
      reaction: cellFromHeadersOrPositional(cells, headerMap, REACTION_HEADERS, 1),
    });
  }
  return items;
}

function parseProblemTable(root) {
  const table = root.querySelector?.('table');
  if (!table) {
    return [...(root.querySelectorAll?.('li') || [])]
      .map((li) => ({name: cellText(li), status: null}))
      .filter((item) => item.name);
  }
  const rows = tableRows(table);
  const headerRow = rows.find(rowIsHeader) || null;
  const headerMap = headerIndexMap(headerRow);
  const items = [];
  for (const row of rows) {
    if (rowIsHeader(row)) continue;
    const cells = rowCells(row);
    if (!cells.length) continue;
    const name = cellFromHeadersOrPositional(cells, headerMap, PROBLEM_HEADERS, 0);
    if (!name) continue;
    items.push({
      name,
      status: cellFromHeadersOrPositional(cells, headerMap, STATUS_HEADERS, 1),
    });
  }
  return items;
}

function firstMatch(root, selectors) {
  for (const selector of selectors) {
    const el = root.querySelector?.(selector);
    if (el) return el;
  }
  return null;
}

function parseLastNote(root) {
  // Prefer the note body over the wrapping card so the date chip is not glued on.
  const noteEl = firstMatch(root, [
    '[data-note-body]',
    '.note-body',
    'article',
    'pre',
    '.card-body p',
    '.card-body div',
    'p',
  ]);
  const dateEl = firstMatch(root, ['[data-note-date]', '.note-date', 'time']);
  let text = '';
  if (noteEl) {
    text = cellText(noteEl);
  } else {
    // Strip the heading line from the section text.
    const raw = String(root.innerText || root.textContent || '').trim();
    const lines = raw.split(/\n+/).map((l) => l.trim()).filter(Boolean);
    text = lines.slice(1).join('\n').trim();
  }
  if (!text || normalizeLabel(text) === 'notes' || normalizeLabel(text) === 'clinical notes') {
    return null;
  }
  let date = null;
  if (dateEl) {
    date = dateEl.getAttribute?.('datetime') || cellText(dateEl) || null;
  }
  if (!date) {
    const m = text.match(/\b([0-9]{1,2}[\/\-][0-9]{1,2}[\/\-][0-9]{2,4}|\d{4}-\d{2}-\d{2})\b/);
    date = m ? m[1] : null;
  }
  return {text, date};
}

function parseVitalsTable(root) {
  const table = root.querySelector?.('table');
  if (!table) return [];
  const rows = tableRows(table);
  const headerRow = rows.find(rowIsHeader) || null;
  const headerMap = headerIndexMap(headerRow);
  const items = [];
  for (const row of rows) {
    if (rowIsHeader(row)) continue;
    const cells = rowCells(row);
    if (!cells.length) continue;
    const kind = cellFromHeadersOrPositional(cells, headerMap, VITAL_KIND_HEADERS, 0);
    const value = cellFromHeadersOrPositional(cells, headerMap, VITAL_VALUE_HEADERS, 1);
    if (!kind || !value) continue;
    items.push({
      kind,
      value,
      unit: cellFromHeadersOrPositional(cells, headerMap, VITAL_UNIT_HEADERS, 2),
      date: cellFromHeadersOrPositional(cells, headerMap, VITAL_DATE_HEADERS, 3),
    });
  }
  return items;
}

/**
 * Prefer header-matched cells. Positional `cells[n]` is used ONLY when there
 * is no header map — a missing column must stay null, not invent from another cell.
 */
function cellFromHeadersOrPositional(cells, headerMap, candidates, index) {
  if (headerMap.size > 0) {
    return cellByHeaders(cells, headerMap, candidates);
  }
  return cells[index] ? cellText(cells[index]) : null;
}

function cellText(el) {
  return String(el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
}

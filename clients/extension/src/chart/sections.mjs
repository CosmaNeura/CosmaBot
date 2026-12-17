/** Locate chart sections by heading/landmark/table signals (+ optional recipe pins). */

import {roleOf, accessibleName} from '../recorder/a11y.mjs';
import {SECTION_LABELS, EMPTY_PHRASES, normalizeLabel, labelMatches, textLooksEmpty} from './vocabulary.mjs';

/**
 * Find candidate roots for a section key.
 * @param {Document} doc
 * @param {'meds'|'allergies'|'problems'|'lastNote'|'vitals'} key
 * @param {{css?: string|null, heading?: string|null, landmark?: string|null}|null} pin
 * @returns {{state: 'found'|'not-found'|'ambiguous', roots: Element[], emptyHint: boolean}}
 */
export function findSectionRoots(doc, key, pin = null) {
  if (pin?.css) {
    try {
      const pinned = doc.querySelectorAll?.(pin.css) || [];
      const list = [...pinned];
      if (list.length === 1) return {state: 'found', roots: list, emptyHint: false};
      if (list.length > 1) return {state: 'ambiguous', roots: list, emptyHint: false};
    } catch {
      /* invalid pin css — fall through to generic signals */
    }
  }

  const vocabulary = SECTION_LABELS[key] || [];
  const headingPin = pin?.heading ? normalizeLabel(pin.heading) : null;
  const landmarkPin = pin?.landmark ? normalizeLabel(pin.landmark) : null;

  const matches = [];
  const seen = new Set();

  walk(doc.body || doc.documentElement || doc, (el) => {
    if (!el || el.nodeType !== 1) return;
    const signals = collectSignals(el);
    const hit = signals.some((signal) => {
      if (headingPin && signal === headingPin) return true;
      if (landmarkPin && signal === landmarkPin) return true;
      return labelMatches(signal, vocabulary);
    });
    if (!hit) return;
    const root = sectionRootFrom(el);
    if (!root || seen.has(root)) return;
    seen.add(root);
    matches.push(root);
  });

  if (matches.length === 0) return {state: 'not-found', roots: [], emptyHint: false};
  if (matches.length > 1) {
    // Nested heading+card for the same section is one logical root: keep outermost.
    const outermost = collapseNested(matches);
    if (outermost.length === 1) return {state: 'found', roots: outermost, emptyHint: false};
    return {state: 'ambiguous', roots: outermost, emptyHint: false};
  }
  return {state: 'found', roots: matches, emptyHint: false};
}

export function sectionLooksEmpty(root, key) {
  if (!root) return true;
  const phrases = EMPTY_PHRASES[key] || [];

  // Structured content first — a populated table/list/note must not be
  // overridden by an empty-phrase substring elsewhere in the section text.
  const table = root.querySelector?.('table');
  if (table) {
    const bodyRows = tableRows(table).filter((row) => !rowIsHeader(row));
    if (bodyRows.length > 0) return false;
  }

  const listItems = [...(root.querySelectorAll?.('li') || [])].filter((li) => (
    String(li.innerText || li.textContent || '').trim().length > 0
  ));
  if (listItems.length > 0) return false;

  const noteBody = root.querySelector?.('[data-note-body], .note-body');
  if (noteBody) {
    const noteText = String(noteBody.innerText || noteBody.textContent || '').trim();
    // Exact empty-state only; longer clinical text that mentions a phrase stays found.
    if (noteText && !phrases.some((phrase) => normalizeLabel(noteText) === phrase)) {
      return false;
    }
  }

  const paragraphs = [...(root.querySelectorAll?.('p') || [])];
  if (paragraphs.some((p) => textLooksEmpty(p.innerText || p.textContent || '', phrases))) {
    return true;
  }

  if (table) {
    const bodyRows = tableRows(table).filter((row) => !rowIsHeader(row));
    if (bodyRows.length === 0) return true;
  }

  if (noteBody) {
    const noteText = String(noteBody.innerText || noteBody.textContent || '').trim();
    if (!noteText || phrases.some((phrase) => normalizeLabel(noteText) === phrase)) {
      return true;
    }
  }

  const text = String(root.innerText || root.textContent || '');
  if (textLooksEmpty(text, phrases)) return true;
  return false;
}

export function readListUpdatedAt(root) {
  if (!root) return null;
  const attr = root.getAttribute?.('data-updated-at')
    || root.querySelector?.('[data-updated-at]')?.getAttribute?.('data-updated-at');
  if (attr) return String(attr).trim();
  const text = String(root.innerText || root.textContent || '');
  const m = text.match(/\b(?:updated|as of|last updated)\s*[:#]?\s*([0-9]{1,2}[\/\-][0-9]{1,2}[\/\-][0-9]{2,4}|\d{4}-\d{2}-\d{2})/i);
  return m ? m[1] : null;
}

function collectSignals(el) {
  const out = [];
  const role = roleOf(el);
  const name = accessibleName(el);
  if (name) out.push(normalizeLabel(name));
  if (role === 'heading' || /^H[1-6]$/.test(el.tagName || '')) {
    out.push(normalizeLabel(el.innerText || el.textContent || ''));
  }
  if (role === 'region' || role === 'complementary' || el.tagName === 'SECTION' || el.tagName === 'ARTICLE') {
    if (name) out.push(normalizeLabel(name));
    const labelled = el.getAttribute?.('aria-label');
    if (labelled) out.push(normalizeLabel(labelled));
  }
  const headingClass = el.getAttribute?.('class') || '';
  if (/\b(card-header|card-title|section-header|panel-heading|widget-header)\b/i.test(headingClass)) {
    out.push(normalizeLabel(el.innerText || el.textContent || ''));
  }
  if (el.tagName === 'CAPTION' || el.tagName === 'LEGEND') {
    out.push(normalizeLabel(el.innerText || el.textContent || ''));
  }
  return out.filter(Boolean);
}

function isSectionContainer(el) {
  if (!el || el.nodeType !== 1) return false;
  // Exact class tokens only — do not treat card-title / card-header as containers.
  const classes = new Set(String(el.className || el.getAttribute?.('class') || '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean));
  return el.tagName === 'SECTION'
    || el.tagName === 'ARTICLE'
    || el.getAttribute?.('role') === 'region'
    || classes.has('card')
    || classes.has('panel')
    || classes.has('widget')
    || classes.has('section')
    || classes.has('demographics');
}

/**
 * Resolve the logical section root for a matched heading/landmark.
 * If `el` is already a section/container, return it — do not climb to an
 * outer wrapper (nested section inside section/article/panel).
 */
export function sectionRootFrom(el) {
  if (!el) return null;
  if (isSectionContainer(el)) return el;

  let current = el;
  // Prefer the card / section / article wrapper above a heading.
  while (current && current.parentElement) {
    const parent = current.parentElement;
    if (isSectionContainer(parent)) return parent;
    current = parent;
    if (current.tagName === 'MAIN' || current.tagName === 'BODY' || current.tagName === 'HTML') break;
  }
  // Heading's parent, else the element itself.
  if (/^H[1-6]$/.test(el.tagName || '') || roleOf(el) === 'heading') {
    const parent = el.parentElement;
    if (parent) return parent;
  }
  return el;
}

function collapseNested(roots) {
  return roots.filter((root) => !roots.some((other) => other !== root && containsNode(other, root)));
}

function containsNode(ancestor, node) {
  let current = node;
  while (current) {
    if (current === ancestor) return true;
    current = current.parentElement;
  }
  return false;
}

function walk(node, visit) {
  if (!node) return;
  visit(node);
  for (const child of node.children || []) walk(child, visit);
}

export function tableRows(table) {
  const rows = [];
  const walkRows = (el) => {
    if (!el) return;
    if (el.tagName === 'TR') {
      rows.push(el);
      return;
    }
    for (const child of el.children || []) walkRows(child);
  };
  walkRows(table);
  return rows;
}

export function rowIsHeader(row) {
  if (!row) return false;
  if (row.parentElement?.tagName === 'THEAD') return true;
  const cells = [...(row.children || [])];
  return cells.length > 0 && cells.every((c) => c.tagName === 'TH');
}

export function rowCells(row) {
  return [...(row.children || [])].filter((c) => c.tagName === 'TD' || c.tagName === 'TH');
}

export function headerIndexMap(headerRow) {
  const map = new Map();
  if (!headerRow) return map;
  rowCells(headerRow).forEach((cell, idx) => {
    const label = normalizeLabel(cell.innerText || cell.textContent || '');
    if (label) map.set(label, idx);
  });
  return map;
}

export function cellByHeaders(cells, headerMap, candidates) {
  for (const candidate of candidates) {
    for (const [label, idx] of headerMap.entries()) {
      if (label === candidate || label.includes(candidate)) {
        const cell = cells[idx];
        if (cell) return String(cell.innerText || cell.textContent || '').replace(/\s+/g, ' ').trim();
      }
    }
  }
  return null;
}

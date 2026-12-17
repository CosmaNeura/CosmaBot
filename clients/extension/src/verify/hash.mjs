/** Page-shape / receipt hashes. Never hash page text values into receipts as plaintext. */

import {roleOf, accessibleName} from '../recorder/a11y.mjs';
import {sha256Short} from '../chart/sha256.mjs';

/**
 * Structural page-shape fingerprint: tags, roles, names of landmarks/headings/fields.
 * Does not include typed values or free page prose beyond accessible names of chrome.
 */
export function pageShapeHash(doc) {
  const parts = [];
  walk(doc.body || doc.documentElement || doc, (el) => {
    if (!el || el.nodeType !== 1) return;
    const role = roleOf(el);
    const tag = (el.tagName || '').toLowerCase();
    if (!role && !['input', 'select', 'textarea', 'button', 'form', 'main', 'header', 'nav', 'section'].includes(tag)) {
      return;
    }
    const name = accessibleName(el) || '';
    parts.push([tag, role || '', name.replace(/\s+/g, ' ').trim().toLowerCase()].join(':'));
  });
  return sha256short(parts.join('|'));
}

export function sha256short(text) {
  return sha256Short(text, 32);
}

function walk(node, visit) {
  if (!node) return;
  visit(node);
  for (const child of node.children || []) walk(child, visit);
}

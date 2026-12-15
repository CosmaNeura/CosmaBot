import {accessibleName, accessibilitySnapshot, roleOf} from './a11y.mjs';

export function frameOffset(win) {
  let x = 0, y = 0, w = win;
  try {
    while (w !== w.top) {
      const frame = w.frameElement;
      if (!frame) break;
      const r = frame.getBoundingClientRect();
      const cs = w.parent.getComputedStyle(frame);
      x += r.left + parseFloat(cs.borderLeftWidth || 0) + parseFloat(cs.paddingLeft || 0);
      y += r.top + parseFloat(cs.borderTopWidth || 0) + parseFloat(cs.paddingTop || 0);
      w = w.parent;
    }
  } catch { /* cross-origin frame: keep what we have */ }
  return {x, y};
}

export function contextLabel(el) {
  const fs = el.closest?.('fieldset');
  if (!fs) return null;
  const legend = fs.querySelector?.('legend');
  return legend ? (legend.innerText || '').trim() || null : null;
}

export function cssPath(el) {
  const parts = [];
  let e = el;
  while (e && e.nodeType === 1 && e.tagName !== 'HTML') {
    let s = e.tagName.toLowerCase();
    const id = e.getAttribute('id');
    if (id && !/\d{4,}/.test(id)) {
      try { s += '#' + CSS.escape(id); } catch { s += '#' + id.replace(/[^a-zA-Z0-9_-]/g, ''); }
      parts.unshift(s);
      break;
    }
    if (e.getAttribute('name')) {
      s += `[name="${e.getAttribute('name')}"]`;
    } else if (e.parentNode?.children) {
      const sib = [...e.parentNode.children].filter(c => c.tagName === e.tagName);
      if (sib.length > 1) s += `:nth-of-type(${sib.indexOf(e) + 1})`;
    }
    parts.unshift(s);
    e = e.parentElement;
  }
  return parts.join(' > ');
}

/** Never read .value; inputs, textareas, selects and contenteditable return null. */
export function elementText(el) {
  if (!el || el.nodeType !== 1) return null;
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return null;
  if (el.isContentEditable) return null;
  return ((el.innerText || '') + '').trim().slice(0, 200) || null;
}

export function describeTarget(el, win = globalThis) {
  const off = frameOffset(win);
  const r = el.getBoundingClientRect?.() || {left: 0, top: 0, width: 0, height: 0};
  return {
    tag: el.tagName.toLowerCase(),
    aria_role: roleOf(el),
    accessible_name: accessibleName(el),
    element_text: elementText(el),
    context_label: contextLabel(el),
    css_selector: cssPath(el),
    frame_path: win.location?.pathname || null,
    bbox: [
      Math.round(r.left + off.x), Math.round(r.top + off.y),
      Math.round(r.width), Math.round(r.height),
    ],
  };
}

export function describeAction(el, win = globalThis) {
  return {
    target: describeTarget(el, win),
    a11y: accessibilitySnapshot(el),
  };
}

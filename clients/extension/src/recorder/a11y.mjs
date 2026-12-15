/** Per-step accessibility snapshot, computed in the content script. */

const IMPLICIT = {
  A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox',
  H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading',
  LI: 'listitem', OPTION: 'option', IMG: 'img', NAV: 'navigation', MAIN: 'main',
  ASIDE: 'complementary', HEADER: 'banner', FOOTER: 'contentinfo', FORM: 'form',
  SECTION: 'region',
};

const INPUT_ROLES = {
  checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button',
  search: 'searchbox', range: 'slider',
};

export function roleOf(el) {
  if (!el || el.nodeType !== 1) return null;
  const explicit = el.getAttribute('role');
  if (explicit) return explicit;
  if (el.tagName === 'INPUT') {
    const type = (el.type || 'text').toLowerCase();
    return INPUT_ROLES[type] || 'textbox';
  }
  return IMPLICIT[el.tagName] || null;
}

function clean(text) {
  return (text || '').replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ').trim() || null;
}

export function accessibleName(el) {
  if (!el || el.nodeType !== 1) return null;
  if (el.getAttribute('aria-label')) return clean(el.getAttribute('aria-label'));
  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy && el.ownerDocument) {
    const joined = labelledBy.split(/\s+/).map(id => {
      try { return el.ownerDocument.getElementById(id)?.innerText || ''; }
      catch { return ''; }
    }).join(' ');
    return clean(joined);
  }
  if (el.id && el.ownerDocument) {
    try {
      const label = el.ownerDocument.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (label) return clean(label.innerText);
    } catch { /* ignore */ }
  }
  const wrap = el.closest?.('label');
  if (wrap) return clean(wrap.innerText);
  const role = roleOf(el);
  if (['button', 'link', 'listitem', 'option', 'heading', 'tab', 'menuitem'].includes(role)
      || el.tagName === 'BUTTON') {
    return clean(el.innerText || el.value || el.title);
  }
  return clean(el.title || el.placeholder || el.getAttribute('alt'));
}

export function elementStates(el) {
  if (!el || el.nodeType !== 1) return {};
  const states = {};
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') states.disabled = true;
  if (el.checked === true || el.getAttribute('aria-checked') === 'true') states.checked = true;
  if (el.getAttribute('aria-pressed') === 'true') states.pressed = true;
  if (el.getAttribute('aria-expanded') != null) states.expanded = el.getAttribute('aria-expanded') === 'true';
  if (el.getAttribute('aria-selected') === 'true' || el.selected === true) states.selected = true;
  if (el.required || el.getAttribute('aria-required') === 'true') states.required = true;
  if (el.readOnly || el.getAttribute('aria-readonly') === 'true') states.readonly = true;
  if (typeof el.matches === 'function') {
    try { if (el.matches(':focus')) states.focused = true; } catch { /* ignore */ }
  }
  return states;
}

function describeNode(el) {
  return {
    role: roleOf(el),
    name: accessibleName(el),
    states: elementStates(el),
    tag: el.tagName?.toLowerCase() || null,
  };
}

const LANDMARK_ROLES = new Set([
  'banner', 'navigation', 'main', 'complementary', 'contentinfo', 'form', 'search', 'region',
]);

function nearbyLandmarks(el) {
  const found = [];
  let current = el;
  while (current && current.nodeType === 1 && current.tagName !== 'HTML') {
    const role = roleOf(current);
    if (role && LANDMARK_ROLES.has(role)) found.push(describeNode(current));
    current = current.parentElement;
  }
  return found;
}

function formContext(el) {
  const fieldset = el.closest?.('fieldset');
  const form = el.closest?.('form');
  const legend = fieldset?.querySelector?.('legend');
  return {
    legend: legend ? clean(legend.innerText) : null,
    form_name: form ? clean(form.getAttribute('name') || form.getAttribute('aria-label') || form.id) : null,
    fieldset: fieldset ? describeNode(fieldset) : null,
  };
}

/** Snapshot of the acted-on element plus nearby landmarks and form context. */
export function accessibilitySnapshot(el) {
  if (!el || el.nodeType !== 1) {
    return {target: null, landmarks: [], form: {legend: null, form_name: null, fieldset: null}};
  }
  return {
    target: describeNode(el),
    landmarks: nearbyLandmarks(el),
    form: formContext(el),
  };
}

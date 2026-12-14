/** Minimal DOM tree for unit tests (no browser, no PHI). */

export function createElement(tag, attrs = {}, children = []) {
  const node = {
    tagName: String(tag).toUpperCase(),
    nodeType: 1,
    attributes: {...attrs},
    children: [],
    parentElement: null,
    parentNode: null,
    ownerDocument: null,
    isContentEditable: attrs.contentEditable === true || attrs.contentEditable === 'true',
    disabled: attrs.disabled === true || attrs.disabled === '',
    checked: attrs.checked === true,
    selected: attrs.selected === true,
    required: attrs.required === true,
    readOnly: attrs.readOnly === true,
    value: attrs.value ?? '',
    type: attrs.type,
    title: attrs.title,
    placeholder: attrs.placeholder,
    id: attrs.id,
    onclick: typeof attrs.onclick === 'function' ? attrs.onclick : null,
    innerText: '',
    textContent: '',
    getAttribute(name) {
      if (!(name in this.attributes)) return null;
      const value = this.attributes[name];
      return value === true || value === '' ? '' : String(value);
    },
    hasAttribute(name) { return name in this.attributes; },
    setAttribute(name, value) { this.attributes[name] = value; },
    closest(selector) {
      let current = this;
      while (current) {
        if (matches(current, selector)) return current;
        current = current.parentElement;
      }
      return null;
    },
    matches(selector) { return matches(this, selector); },
    querySelector(selector) {
      const all = [];
      walk(this, n => { if (matches(n, selector)) all.push(n); });
      return all[0] || null;
    },
    querySelectorAll(selector) {
      const all = [];
      walk(this, n => { if (n !== this && matches(n, selector)) all.push(n); });
      return all;
    },
    getBoundingClientRect() { return {left: 0, top: 0, width: 10, height: 10}; },
  };

  for (const key of [
    'href', 'role', 'aria-label', 'aria-labelledby', 'aria-expanded', 'aria-selected',
    'aria-pressed', 'aria-checked', 'aria-disabled', 'aria-required', 'aria-readonly',
    'name', 'alt', 'for', 'id', 'type', 'value', 'title', 'placeholder',
  ]) {
    if (attrs[key] != null) node.attributes[key] = attrs[key];
  }

  for (const child of children) {
    if (typeof child === 'string') {
      node.innerText += child;
      node.textContent += child;
      continue;
    }
    child.parentElement = node;
    child.parentNode = node;
    node.children.push(child);
    node.innerText += child.innerText || '';
    node.textContent += child.textContent || child.innerText || '';
  }
  return node;
}

function walk(node, visit) {
  visit(node);
  for (const child of node.children || []) walk(child, visit);
}

function matches(node, selector) {
  if (!node || node.nodeType !== 1) return false;
  if (selector.startsWith('#')) return node.id === selector.slice(1) || node.getAttribute('id') === selector.slice(1);
  if (selector.startsWith('[role=')) {
    const role = selector.slice(6, -1).replace(/"/g, '');
    return node.getAttribute('role') === role;
  }
  if (selector.includes('[')) {
    const m = selector.match(/^([a-z0-9]*)\[([^\]]+)\]$/i);
    if (m) {
      const tag = m[1];
      const attr = m[2];
      if (tag && node.tagName !== tag.toUpperCase()) return false;
      if (attr.includes('=')) {
        const [name, raw] = attr.split('=');
        return node.getAttribute(name) === raw.replace(/^["']|["']$/g, '');
      }
      return node.hasAttribute(attr);
    }
  }
  return node.tagName === selector.toUpperCase();
}

export function mountDocument(root) {
  const elements = new Map();
  const doc = {
    documentElement: root,
    body: root.tagName === 'BODY' ? root : root,
    getElementById(id) { return elements.get(id) || null; },
    querySelector(selector) { return root.querySelector(selector); },
    querySelectorAll(selector) { return root.querySelectorAll(selector); },
  };
  walk(root, n => {
    if (n.id) elements.set(n.id, n);
    n.ownerDocument = doc;
  });
  return doc;
}

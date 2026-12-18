/** Minimal DOM tree for unit tests (no browser, no PHI). */

const VOID = new Set([
  'AREA', 'BASE', 'BR', 'COL', 'EMBED', 'HR', 'IMG', 'INPUT', 'LINK', 'META', 'PARAM', 'SOURCE', 'TRACK', 'WBR',
]);

const BLOCK = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DIV', 'DL', 'FIELDSET', 'FIGCAPTION', 'FIGURE',
  'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV',
  'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
]);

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
    className: attrs.class || attrs.className || '',
    selectedIndex: 0,
    onclick: typeof attrs.onclick === 'function' ? attrs.onclick : null,
    innerText: '',
    textContent: '',
    getAttribute(name) {
      if (!(name in this.attributes)) return null;
      const value = this.attributes[name];
      return value === true || value === '' ? '' : String(value);
    },
    hasAttribute(name) { return name in this.attributes; },
    setAttribute(name, value) {
      this.attributes[name] = value;
      if (name === 'id') this.id = value;
      if (name === 'class') this.className = value;
      if (name === 'value') this.value = value;
      if (name === 'type') this.type = value;
      // Keep .hidden / .disabled in sync without recursive setters.
      if (name === 'hidden') this._hiddenFlag = true;
      if (name === 'disabled') this.disabled = true;
    },
    removeAttribute(name) {
      delete this.attributes[name];
      if (name === 'hidden') this._hiddenFlag = false;
      if (name === 'disabled') this.disabled = false;
      if (name === 'id') this.id = undefined;
    },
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
      const all = this.querySelectorAll(selector);
      return all[0] || null;
    },
    querySelectorAll(selector) {
      const parts = String(selector).split(',').map((s) => s.trim()).filter(Boolean);
      const all = [];
      const seen = new Set();
      walk(this, (n) => {
        if (n === this) return;
        if (parts.some((part) => matches(n, part)) && !seen.has(n)) {
          seen.add(n);
          all.push(n);
        }
      });
      return all;
    },
    getBoundingClientRect() { return {left: 0, top: 0, width: 10, height: 10}; },
  };

  for (const key of [
    'href', 'role', 'aria-label', 'aria-labelledby', 'aria-expanded', 'aria-selected',
    'aria-pressed', 'aria-checked', 'aria-disabled', 'aria-required', 'aria-readonly',
    'aria-modal', 'name', 'alt', 'for', 'id', 'type', 'value', 'title', 'placeholder',
    'class', 'className', 'data-pid', 'data-patient-name', 'data-patient-pid',
    'data-updated-at', 'data-note-body', 'data-note-date', 'data-chart-banner',
    'data-validation-error', 'datetime', 'open', 'hidden',
  ]) {
    if (attrs[key] != null) node.attributes[key === 'className' ? 'class' : key] = attrs[key];
  }
  if (attrs.class || attrs.className) {
    node.className = attrs.class || attrs.className;
    node.attributes.class = node.className;
  }
  if (attrs.hidden != null && attrs.hidden !== false) node._hiddenFlag = true;
  if (attrs.disabled != null && attrs.disabled !== false) node.disabled = true;

  Object.defineProperty(node, 'hidden', {
    configurable: true,
    enumerable: true,
    get() { return Boolean(this._hiddenFlag) || this.hasAttribute('hidden'); },
    set(value) {
      this._hiddenFlag = Boolean(value);
      if (value) this.attributes.hidden = '';
      else delete this.attributes.hidden;
    },
  });

  for (const child of children) {
    appendChild(node, child);
  }
  refreshText(node);
  return node;
}

function appendChild(node, child) {
  if (typeof child === 'string') {
    node.children.push({nodeType: 3, textContent: child, parentElement: node, parentNode: node});
    return;
  }
  child.parentElement = node;
  child.parentNode = node;
  node.children.push(child);
}

function refreshText(node) {
  let text = '';
  let rich = '';
  for (const child of node.children || []) {
    if (child.nodeType === 3) {
      text += child.textContent || '';
      rich += child.textContent || '';
      continue;
    }
    refreshText(child);
    const piece = child.innerText || '';
    text += piece;
    if (BLOCK.has(child.tagName) && rich && !rich.endsWith('\n')) rich += '\n';
    rich += piece;
    if (BLOCK.has(child.tagName)) rich += '\n';
  }
  node.textContent = text;
  node.innerText = rich.replace(/\n+/g, '\n').trim();
}

function walk(node, visit) {
  visit(node);
  for (const child of node.children || []) {
    if (child.nodeType === 1) walk(child, visit);
  }
}

function matches(node, selector) {
  if (!node || node.nodeType !== 1) return false;
  const sel = String(selector).trim();
  if (!sel) return false;

  // Simple descendant: "table tr" — last compound must match node; an ancestor matches the prefix.
  if (/\s+/.test(sel) && !sel.includes('[')) {
    const parts = sel.split(/\s+/);
    if (!matches(node, parts[parts.length - 1])) return false;
    let current = node.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      let found = false;
      while (current) {
        if (matches(current, parts[i])) { found = true; break; }
        current = current.parentElement;
      }
      if (!found) return false;
      current = current.parentElement;
    }
    return true;
  }

  return matchesCompound(node, sel);
}

function matchesCompound(node, selector) {
  let rest = selector;

  const attrRe = /\[([^\]]+)\]/g;
  const attrs = [];
  rest = rest.replace(attrRe, (_, body) => {
    attrs.push(body);
    return '';
  });

  let tag = null;
  const tagMatch = rest.match(/^([a-z][a-z0-9-]*)/i);
  if (tagMatch) {
    tag = tagMatch[1].toUpperCase();
    rest = rest.slice(tagMatch[1].length);
  }

  const ids = [];
  const classes = [];
  const tokenRe = /([#.])([a-zA-Z0-9_-]+)/g;
  let token;
  while ((token = tokenRe.exec(rest)) !== null) {
    if (token[1] === '#') ids.push(token[2]);
    else classes.push(token[2]);
  }
  if (tag && node.tagName !== tag) return false;
  for (const id of ids) {
    if ((node.id || node.getAttribute('id')) !== id) return false;
  }
  const className = node.className || node.getAttribute('class') || '';
  const classSet = new Set(String(className).split(/\s+/).filter(Boolean));
  for (const cls of classes) {
    if (!classSet.has(cls)) return false;
  }
  for (const attr of attrs) {
    if (!matchesAttr(node, attr)) return false;
  }
  // Bare ".class" / "#id" / "[attr]" with no tag is fine.
  if (!tag && ids.length === 0 && classes.length === 0 && attrs.length === 0) {
    return node.tagName === selector.toUpperCase();
  }
  return true;
}

function matchesAttr(node, body) {
  if (body.includes('=')) {
    const eq = body.indexOf('=');
    const name = body.slice(0, eq).trim();
    let raw = body.slice(eq + 1).trim();
    raw = raw.replace(/^["']|["']$/g, '');
    return node.getAttribute(name) === raw;
  }
  return node.hasAttribute(body.trim());
}

/**
 * Lightweight document mock for closed-shadow banner unit tests.
 * Supports createElement, attachShadow, replaceChildren, style textContent,
 * aria-label, and trusted click listeners — no browser, no PHI.
 */
export function createInteractiveDocument() {
  const byId = new Map();

  function refreshIds(node) {
    if (!node || node.nodeType !== 1) return;
    if (node.id) byId.set(node.id, node);
    for (const child of node.children || []) refreshIds(child);
  }

  function unlink(node) {
    if (!node) return;
    if (node.id && byId.get(node.id) === node) byId.delete(node.id);
    const parent = node.parentNode;
    if (parent?.children) {
      const idx = parent.children.indexOf(node);
      if (idx >= 0) parent.children.splice(idx, 1);
    }
    node.parentNode = null;
    node.parentElement = null;
  }

  function link(parent, child) {
    if (typeof child === 'string') {
      parent.children.push({nodeType: 3, textContent: child, parentNode: parent, parentElement: parent});
      return;
    }
    unlink(child);
    child.parentNode = parent;
    child.parentElement = parent;
    parent.children.push(child);
    refreshIds(child);
  }

  function createNode(tag) {
    const listeners = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      nodeType: 1,
      attributes: {},
      children: [],
      parentElement: null,
      parentNode: null,
      ownerDocument: null,
      style: {},
      id: '',
      type: '',
      _shadow: null,
      _className: '',
      _text: undefined,
      get textContent() {
        if (this._text != null && this.children.length === 0) return this._text;
        let out = '';
        for (const child of this.children) {
          out += child.nodeType === 3 ? (child.textContent || '') : (child.textContent || '');
        }
        return out || this._text || '';
      },
      set textContent(value) {
        this.children = [];
        this._text = value == null ? '' : String(value);
      },
      getAttribute(name) {
        if (!(name in this.attributes)) return null;
        const value = this.attributes[name];
        return value === true || value === '' ? '' : String(value);
      },
      hasAttribute(name) { return name in this.attributes; },
      setAttribute(name, value) {
        this.attributes[name] = value;
        if (name === 'id') {
          if (this.id && byId.get(this.id) === this) byId.delete(this.id);
          this.id = value == null ? '' : String(value);
          if (this.id) byId.set(this.id, this);
        }
        if (name === 'class') this.className = value == null ? '' : String(value);
        if (name === 'type') this.type = value == null ? '' : String(value);
      },
      append(...nodes) {
        for (const child of nodes) link(this, child);
      },
      appendChild(child) {
        link(this, child);
        return child;
      },
      replaceChildren(...nodes) {
        for (const child of this.children.slice()) unlink(child);
        this.children = [];
        this._text = undefined;
        for (const child of nodes) link(this, child);
      },
      remove() { unlink(this); },
      addEventListener(type, handler, options) {
        const list = listeners.get(type) || [];
        list.push({handler, capture: options === true || options?.capture === true});
        listeners.set(type, list);
      },
      dispatchEvent(event) {
        const list = listeners.get(event.type) || [];
        for (const {handler} of list) handler(event);
        return !event.defaultPrevented;
      },
      attachShadow({mode}) {
        const shadow = {
          mode,
          host: node,
          children: [],
          append(...nodes) {
            for (const child of nodes) link(this, child);
          },
          appendChild(child) {
            link(this, child);
            return child;
          },
          replaceChildren(...nodes) {
            for (const child of this.children.slice()) unlink(child);
            this.children = [];
            for (const child of nodes) link(this, child);
          },
          querySelector(selector) {
            return this.querySelectorAll(selector)[0] || null;
          },
          querySelectorAll(selector) {
            const parts = String(selector).split(',').map((s) => s.trim()).filter(Boolean);
            const all = [];
            const walkShadow = (current) => {
              for (const child of current.children || []) {
                if (child.nodeType !== 1) continue;
                if (parts.some((part) => matches(child, part))) all.push(child);
                walkShadow(child);
              }
            };
            walkShadow(this);
            return all;
          },
        };
        this._shadow = shadow;
        return shadow;
      },
      querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
      },
      querySelectorAll(selector) {
        const parts = String(selector).split(',').map((s) => s.trim()).filter(Boolean);
        const all = [];
        const walkNode = (current) => {
          for (const child of current.children || []) {
            if (child.nodeType !== 1) continue;
            if (parts.some((part) => matches(child, part))) all.push(child);
            walkNode(child);
          }
        };
        walkNode(this);
        return all;
      },
    };

    Object.defineProperty(node, 'className', {
      get() { return this._className || ''; },
      set(value) {
        this._className = value == null ? '' : String(value);
        this.attributes.class = this._className;
      },
      configurable: true,
      enumerable: true,
    });

    return node;
  }

  const body = createNode('body');
  const html = createNode('html');
  html.appendChild(body);

  const doc = {
    documentElement: html,
    body,
    createElement(tag) {
      const node = createNode(tag);
      node.ownerDocument = doc;
      return node;
    },
    getElementById(id) { return byId.get(id) || null; },
  };
  body.ownerDocument = doc;
  html.ownerDocument = doc;
  return doc;
}

/** Read closed-shadow children for tests (WeakMap not accessible). */
export function shadowOf(host) {
  return host?._shadow || null;
}

export function mountDocument(root) {
  const elements = new Map();
  let body = root;
  if (root.tagName === 'HTML') {
    body = root.children.find((c) => c.tagName === 'BODY') || root;
  }
  const doc = {
    documentElement: root.tagName === 'HTML' ? root : root,
    body,
    getElementById(id) { return elements.get(id) || null; },
    querySelector(selector) {
      if (root.matches?.(selector)) return root;
      return root.querySelector(selector);
    },
    querySelectorAll(selector) {
      const all = [];
      if (root.matches?.(selector)) all.push(root);
      all.push(...root.querySelectorAll(selector));
      return all;
    },
  };
  walk(root, (n) => {
    if (n.id) elements.set(n.id, n);
    n.ownerDocument = doc;
  });
  return doc;
}

/**
 * Parse a static HTML fixture into the DOM mock.
 * Supports the OpenEMR-like card/table markup used by chart-reader tests.
 */
export function parseHtml(html) {
  const source = String(html).replace(/<!doctype[^>]*>/i, '').trim();
  const root = parseFragment(source);
  let docRoot = root;
  if (root.tagName !== 'HTML') {
    const htmlEl = createElement('html', {}, []);
    const body = createElement('body', {}, []);
    // Re-parent: parseFragment may return a single top node or a synthetic fragment.
    if (root.tagName === '#FRAGMENT') {
      for (const child of root.children.slice()) {
        child.parentElement = body;
        child.parentNode = body;
        body.children.push(child);
      }
    } else {
      root.parentElement = body;
      root.parentNode = body;
      body.children.push(root);
    }
    refreshText(body);
    body.parentElement = htmlEl;
    body.parentNode = htmlEl;
    htmlEl.children.push(body);
    refreshText(htmlEl);
    docRoot = htmlEl;
  }
  return mountDocument(docRoot);
}

function parseFragment(html) {
  const fragment = createElement('#fragment', {}, []);
  fragment.tagName = '#FRAGMENT';
  const stack = [fragment];
  let i = 0;
  const s = html;

  while (i < s.length) {
    if (s[i] === '<') {
      if (s.startsWith('<!--', i)) {
        const end = s.indexOf('-->', i + 4);
        i = end === -1 ? s.length : end + 3;
        continue;
      }
      const close = s.indexOf('>', i + 1);
      if (close === -1) break;
      const raw = s.slice(i + 1, close).trim();
      i = close + 1;
      if (raw.startsWith('/')) {
        const tag = raw.slice(1).trim().toLowerCase();
        while (stack.length > 1) {
          const top = stack.pop();
          refreshText(top);
          if (top.tagName === tag.toUpperCase()) break;
        }
        continue;
      }
      const selfClosing = raw.endsWith('/');
      const cleaned = selfClosing ? raw.slice(0, -1).trim() : raw;
      const parsed = parseOpenTag(cleaned);
      const el = createElement(parsed.tag, parsed.attrs, []);
      const parent = stack[stack.length - 1];
      el.parentElement = parent;
      el.parentNode = parent;
      parent.children.push(el);
      if (!selfClosing && !VOID.has(el.tagName)) stack.push(el);
      else refreshText(el);
      continue;
    }
    const next = s.indexOf('<', i);
    const text = s.slice(i, next === -1 ? s.length : next);
    i = next === -1 ? s.length : next;
    if (text) {
      const parent = stack[stack.length - 1];
      appendChild(parent, decodeEntities(text));
    }
  }
  while (stack.length > 1) refreshText(stack.pop());
  refreshText(fragment);
  if (fragment.children.length === 1 && fragment.children[0].nodeType === 1) {
    return fragment.children[0];
  }
  return fragment;
}

function parseOpenTag(raw) {
  const m = raw.match(/^([a-zA-Z][a-zA-Z0-9-]*)\s*(.*)$/);
  if (!m) return {tag: 'div', attrs: {}};
  const tag = m[1];
  const attrs = {};
  const attrRe = /([:@a-zA-Z_data][a-zA-Z0-9:_-]*)\s*(=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  const rest = m[2] || '';
  while ((match = attrRe.exec(rest)) !== null) {
    const name = match[1];
    const value = match[3] ?? match[4] ?? match[5] ?? '';
    attrs[name] = value;
  }
  return {tag, attrs};
}

function decodeEntities(text) {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

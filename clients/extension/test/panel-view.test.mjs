import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseHtml} from './dom-mock.mjs';
import {
  EMPTY_RECIPES,
  ERROR_STATES,
  bindTabs,
  focusSignIn,
  labels,
  renderRecipes,
  renderResult,
  selectTab,
} from '../src/panel-view.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BANNED = /\b(sync|upload|cloud|apply|fill)\b/i;

// The one exemption from BANNED: the word 'fill', only inside the approval section
// of panel.html and only in CSS rules whose every selector starts with that section.
const EXEMPT_SECTION_ID = 'fill-approval';
const EXEMPT_WORD = /\bfill\b/gi;
const VIEW_LITERAL_SKIP = /actionType|data-action|read-fixture|go_to_sign_in/;
const PANEL_LITERAL_SKIP = /actionType|read-fixture|go_to_sign_in|sign-in|sign-out|recipes-status/;

/** Banned-word problems in panel.html and panel.css; [] when clean. */
function scanPanelCopy(html, css) {
  const problems = [];
  // Comments could hide or fake section boundaries; neither file may carry one that does.
  if (/<!--/.test(html)) problems.push('html: comments are not allowed');
  if ([...css.matchAll(/\/\*[\s\S]*?\*\//g)].some((comment) => /[{}]/.test(comment[0]))) {
    problems.push('css: comments may not contain braces');
  }
  const idCount = (html.match(/\bid\s*=\s*["']?fill-approval\b/gi) ?? []).length;
  const opens = [...html.matchAll(/<section\b[^>]*\bid="fill-approval"[^>]*>/gi)];
  if (idCount !== 1 || opens.length !== 1) {
    problems.push('html: the approval section must appear exactly once');
    if (BANNED.test(html)) problems.push('html: banned word');
    return problems;
  }
  const start = opens[0].index;
  const close = /<\/section\s*>/gi;
  close.lastIndex = start;
  const closeMatch = close.exec(html);
  const section = closeMatch ? html.slice(start, closeMatch.index + closeMatch[0].length) : '';
  if (!section || /<section\b/i.test(section.slice(opens[0][0].length))) {
    problems.push('html: the approval section must be one closed, unnested section');
    return problems;
  }
  // Blank quoted values first, so the word hidden inside an attribute value never counts.
  const openTag = opens[0][0].replace(/"[^"]*"|'[^']*'/g, '""');
  if (!/\shidden(?=[\s>=/])/i.test(openTag)) {
    problems.push('html: the approval section must be hidden by default');
  }
  if (BANNED.test(section.replace(EXEMPT_WORD, ''))) {
    problems.push('html: banned word other than fill inside the approval section');
  }
  if (BANNED.test(html.slice(0, start) + ' ' + html.slice(start + section.length))) {
    problems.push('html: banned word outside the approval section');
  }

  let rest = '';
  let last = 0;
  for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = rule[1].trim().split(',').map((selector) => selector.trim());
    // Own rules style the section or its descendants only: no sibling combinators, no comments.
    const own = selectors.every((selector) =>
      new RegExp(`^#${EXEMPT_SECTION_ID}(?![\\w-])`).test(selector) && !/[~+]|\/\*|\*\//.test(selector));
    if (!own) continue;
    const ruleText = rule[0];
    if (selectors.some((selector) => /^#fill-approval(?![\w-])[^\s]*$/.test(selector))
        && /(^|[\s;{])(display|visibility)\s*:/i.test(rule[2])) {
      problems.push('css: the approval section rule may not change display or visibility');
    }
    if (BANNED.test(ruleText.replace(EXEMPT_WORD, ''))) {
      problems.push(`css: banned word other than fill in ${rule[1].trim()}`);
    }
    rest += css.slice(last, rule.index);
    last = rule.index + ruleText.length;
  }
  rest += css.slice(last);
  if (BANNED.test(rest)) problems.push('css: banned word outside the approval section rules');
  return problems;
}

/** #467's literal scan, unchanged: every quoted string not matching skip must avoid BANNED. */
function scanStringLiterals(source, skip) {
  const problems = [];
  for (const match of source.matchAll(/['`]([^'`]{0,120})['`]/g)) {
    const sample = match[1];
    if (skip.test(sample)) continue;
    if (BANNED.test(sample)) problems.push(sample);
  }
  return problems;
}

function fakePanelDoc({
  status = '',
  prep = 'keep-prep',
  recipeText = 'keep-recipes',
  recipeHidden = false,
  emptyHidden = true,
  emptyText = EMPTY_RECIPES,
} = {}) {
  const nodes = {
    status: {textContent: status},
    prep: {textContent: prep},
    copy: {disabled: false},
    'recipe-list': {
      textContent: recipeText,
      hidden: recipeHidden,
      children: [],
      ownerDocument: null,
      attributes: {},
      setAttribute(name, value) { this.attributes[name] = value; },
      removeAttribute(name) { delete this.attributes[name]; },
      replaceChildren(...items) {
        this.children = items;
        this.textContent = items.map((n) => n.textContent || '').join('\n');
      },
      appendChild(child) {
        this.children.push(child);
        this.textContent = this.children.map((n) => n.textContent || '').join('\n');
        return child;
      },
    },
    'recipe-empty': {textContent: emptyText, hidden: emptyHidden, attributes: {},
      setAttribute(name, value) { this.attributes[name] = value; },
      removeAttribute(name) { delete this.attributes[name]; }},
    'pill-account': {textContent: '', attributes: {}, setAttribute(name, value) { this.attributes[name] = value; }},
    'pill-box': {textContent: '', attributes: {}, setAttribute(name, value) { this.attributes[name] = value; }},
    'error-card': {hidden: true, attributes: {}, setAttribute(name, value) { this.attributes[name] = value; },
      removeAttribute(name) { delete this.attributes[name]; }},
    'error-card-title': {textContent: ''},
    'error-card-cause': {textContent: ''},
    'error-card-action': {
      textContent: '',
      hidden: true,
      attributes: {},
      setAttribute(name, value) { this.attributes[name] = value; },
      removeAttribute(name) { delete this.attributes[name]; },
      getAttribute(name) { return name in this.attributes ? String(this.attributes[name]) : null; },
    },
    signin: {hidden: false, attributes: {}, setAttribute(name, value) { this.attributes[name] = value; },
      removeAttribute(name) { delete this.attributes[name]; }},
    identifier: {focusCalls: 0, focus() { this.focusCalls += 1; }},
  };

  const doc = {
    querySelector(selector) {
      const id = String(selector).replace(/^#/, '');
      return nodes[id] || null;
    },
    createElement(tag) {
      return {tagName: String(tag).toUpperCase(), textContent: '', children: []};
    },
    _nodes: nodes,
  };
  nodes['recipe-list'].ownerDocument = doc;
  return doc;
}

function loadPanelDocument() {
  const html = readFileSync(join(ROOT, 'panel.html'), 'utf8');
  const doc = parseHtml(html);
  // Ensure interactive helpers exist on parsed nodes for tab tests.
  const nodes = doc.querySelectorAll('button, [role="tab"], [role="tabpanel"], input, form, section, ul, p, pre, details, summary, span, header, main, h1, h2, label');
  // Also include the document root walk for any missed ids.
  const extras = [
    doc.querySelector('#identifier'),
    doc.querySelector('#tab-today'),
    doc.querySelector('#tab-recipes'),
    doc.querySelector('#tab-verify'),
    doc.querySelector('#tab-panel-today'),
    doc.querySelector('#tab-panel-recipes'),
    doc.querySelector('#tab-panel-verify'),
  ].filter(Boolean);
  for (const el of [...nodes, ...extras]) {
    if (!el.addEventListener) {
      const listeners = new Map();
      el.addEventListener = (type, handler) => {
        const list = listeners.get(type) || [];
        list.push(handler);
        listeners.set(type, list);
      };
      el.removeEventListener = (type, handler) => {
        const list = listeners.get(type) || [];
        listeners.set(type, list.filter((h) => h !== handler));
      };
      el.dispatchEvent = (event) => {
        event.currentTarget = el;
        for (const handler of listeners.get(event.type) || []) handler(event);
        return true;
      };
    }
    if (!el.focus) el.focus = () => { el._focused = true; };
  }
  return doc;
}

test('loading state shows Working…, clears prep, disables copy, hides error card', () => {
  const doc = fakePanelDoc({
    status: 'Connected to your local synthetic Box.',
    prep: 'Invented stub prep',
  });
  doc._nodes.copy.disabled = false;
  doc._nodes['error-card'].hidden = false;

  renderResult(doc, {state: 'loading'});

  assert.equal(doc._nodes.status.textContent, 'Working…');
  assert.notEqual(doc._nodes.status.textContent, 'Sign in to CosmaBot first.');
  assert.equal(doc._nodes.prep.textContent, '');
  assert.equal(doc._nodes.copy.disabled, true);
  assert.equal(doc._nodes['error-card'].hidden, true);
  assert.equal(doc._nodes['pill-account'].textContent, '… Account: checking');
  assert.equal(doc._nodes['pill-box'].textContent, '… Box: checking');
  assert.equal(doc._nodes.signin.hidden, true);
});

test('status header pills update for connected, sign_in_required, and box_unavailable', () => {
  const doc = fakePanelDoc();

  renderResult(doc, {state: 'connected', result: {stub_prep: 'Invented stub prep'}});
  assert.equal(doc._nodes['pill-account'].textContent, '✓ Account: signed in');
  assert.equal(doc._nodes['pill-box'].textContent, '✓ Box: local');
  assert.equal(doc._nodes.signin.hidden, true);
  assert.equal(doc._nodes['error-card'].hidden, true);

  renderResult(doc, {state: 'sign_in_required'});
  assert.equal(doc._nodes['pill-account'].textContent, '○ Account: signed out');
  assert.equal(doc._nodes['pill-box'].textContent, '✓ Box: local');
  assert.equal(doc._nodes.signin.hidden, false);

  renderResult(doc, {state: 'box_unavailable'});
  assert.equal(doc._nodes['pill-account'].textContent, '? Account: not confirmed');
  assert.equal(doc._nodes['pill-box'].textContent, '✕ Box: unavailable');
  assert.equal(doc._nodes.signin.hidden, true);
});

test('missing or unknown state normalises to request_refused; box_unavailable hides sign-in', () => {
  const doc = fakePanelDoc();
  const refused = ERROR_STATES.request_refused;

  for (const response of [{}, {state: undefined}, {state: 'totally_unknown'}]) {
    renderResult(doc, response);
    assert.equal(doc._nodes.status.textContent, labels.request_refused);
    assert.equal(doc._nodes['error-card'].hidden, false);
    assert.equal(doc._nodes['error-card-title'].textContent, refused.title);
    assert.equal(doc._nodes['error-card-cause'].textContent, refused.cause);
    assert.equal(doc._nodes['error-card-action'].textContent, refused.actionLabel);
    assert.equal(doc._nodes['error-card-action'].getAttribute('data-action-type'), refused.actionType);
    assert.equal(doc._nodes['pill-account'].textContent, '? Account: not confirmed');
    assert.equal(doc._nodes['pill-box'].textContent, '✓ Box: local');
    assert.equal(doc._nodes.signin.hidden, true);
  }

  renderResult(doc, {state: 'box_unavailable'});
  assert.equal(doc._nodes.signin.hidden, true);
  assert.equal(doc._nodes['pill-account'].textContent, '? Account: not confirmed');
  assert.equal(doc._nodes['error-card'].hidden, false);
});

test('actionable error cards render for every error state and stay hidden on connected/loading', () => {
  const doc = fakePanelDoc();

  for (const [state, meta] of Object.entries(ERROR_STATES)) {
    renderResult(doc, {state});
    assert.equal(doc._nodes['error-card'].hidden, false, state);
    assert.equal(doc._nodes['error-card-title'].textContent, meta.title, state);
    assert.equal(doc._nodes['error-card-cause'].textContent, meta.cause, state);
    assert.equal(doc._nodes['error-card-action'].textContent, meta.actionLabel, state);
    assert.equal(doc._nodes['error-card-action'].getAttribute('data-action-type'), meta.actionType, state);
    assert.equal(doc._nodes.status.textContent, labels[state] ?? labels.request_refused, state);
  }

  renderResult(doc, {state: 'connected', result: {stub_prep: 'Invented stub prep'}});
  assert.equal(doc._nodes['error-card'].hidden, true);
  renderResult(doc, {state: 'loading'});
  assert.equal(doc._nodes['error-card'].hidden, true);
});

test('renderRecipes updates recipe-list without clobbering status, prep, copy, or error card', () => {
  const doc = fakePanelDoc({
    status: 'Connected to your local synthetic Box.',
    prep: 'Invented stub prep',
    recipeText: '',
    recipeHidden: true,
  });
  doc._nodes.copy.disabled = false;
  doc._nodes['error-card'].hidden = false;
  doc._nodes['error-card-title'].textContent = 'Keep me';

  renderRecipes(doc, {
    state: 'ok',
    recipeCount: 1,
    recipes: [{id: 'recipe-synth-1', created_at: 42, recipe: {secret: 'no'}, patient: 'NO'}],
  });

  assert.equal(doc._nodes.status.textContent, 'Connected to your local synthetic Box.');
  assert.equal(doc._nodes.prep.textContent, 'Invented stub prep');
  assert.equal(doc._nodes.copy.disabled, false);
  assert.equal(doc._nodes['error-card'].hidden, false);
  assert.equal(doc._nodes['error-card-title'].textContent, 'Keep me');
  assert.equal(doc._nodes['recipe-list'].hidden, false);
  assert.equal(doc._nodes['recipe-empty'].hidden, true);
  assert.equal(doc._nodes['recipe-list'].textContent, 'recipe-synth-1\t42');
  assert.doesNotMatch(doc._nodes['recipe-list'].textContent, /secret|NO|patient/i);
});

test('renderResult for connect does not wipe an existing recipe-list', () => {
  const doc = fakePanelDoc({
    status: 'Opening…',
    prep: '',
    recipeText: 'recipe-synth-1\t42',
    recipeHidden: false,
    emptyHidden: true,
  });

  renderResult(doc, {
    state: 'connected',
    result: {stub_prep: 'Invented stub prep'},
  });

  assert.equal(doc._nodes.status.textContent, 'Connected to your local synthetic Box.');
  assert.equal(doc._nodes.prep.textContent, 'Invented stub prep');
  assert.equal(doc._nodes.copy.disabled, false);
  assert.equal(doc._nodes['recipe-list'].textContent, 'recipe-synth-1\t42');
  assert.equal(doc._nodes['recipe-list'].hidden, false);
});

test('concurrent connect then recipes-status leaves both surfaces intact', () => {
  const doc = fakePanelDoc({status: '', prep: '', recipeText: '', recipeHidden: true});

  renderResult(doc, {state: 'connected', result: {stub_prep: 'Invented stub prep'}});
  renderRecipes(doc, {
    state: 'ok',
    recipeCount: 2,
    recipes: [
      {id: 'recipe-a', created_at: 1},
      {id: 'recipe-b', created_at: 2},
    ],
  });
  assert.equal(doc._nodes.status.textContent, 'Connected to your local synthetic Box.');
  assert.equal(doc._nodes.prep.textContent, 'Invented stub prep');
  assert.equal(doc._nodes['recipe-list'].textContent, 'recipe-a\t1\nrecipe-b\t2');

  const doc2 = fakePanelDoc({status: '', prep: '', recipeText: '', recipeHidden: true});
  renderRecipes(doc2, {
    state: 'ok',
    recipeCount: 1,
    recipes: [{id: 'recipe-z', created_at: 9}],
  });
  renderResult(doc2, {state: 'connected', result: {stub_prep: 'Later prep'}});
  assert.equal(doc2._nodes.status.textContent, 'Connected to your local synthetic Box.');
  assert.equal(doc2._nodes.prep.textContent, 'Later prep');
  assert.equal(doc2._nodes['recipe-list'].textContent, 'recipe-z\t9');
  assert.equal(doc2._nodes['recipe-list'].hidden, false);
});

test('empty recipes renders the empty state; populated recipes show metadata only', () => {
  const doc = fakePanelDoc({recipeText: 'stale', recipeHidden: false, emptyHidden: true});

  renderRecipes(doc, {state: 'ok', recipeCount: 0, recipes: []});
  assert.equal(doc._nodes['recipe-empty'].hidden, false);
  assert.equal(doc._nodes['recipe-empty'].textContent, EMPTY_RECIPES);
  assert.equal(doc._nodes['recipe-list'].hidden, true);

  renderRecipes(doc, {
    state: 'ok',
    recipeCount: 1,
    recipes: [{id: 'recipe-synth-2', created_at: 99, steps: [{typed: 'NOPE'}]}],
  });
  assert.equal(doc._nodes['recipe-empty'].hidden, true);
  assert.equal(doc._nodes['recipe-list'].hidden, false);
  assert.equal(doc._nodes['recipe-list'].textContent, 'recipe-synth-2\t99');
  assert.doesNotMatch(doc._nodes['recipe-list'].textContent, /NOPE|steps|typed/);
});

test('tab switching and keyboard navigation update aria-selected and panel visibility', () => {
  const doc = loadPanelDocument();
  bindTabs(doc);

  const today = doc.querySelector('#tab-today');
  const recipes = doc.querySelector('#tab-recipes');
  const verify = doc.querySelector('#tab-verify');
  const todayPanel = doc.querySelector('#tab-panel-today');
  const recipesPanel = doc.querySelector('#tab-panel-recipes');
  const verifyPanel = doc.querySelector('#tab-panel-verify');

  assert.equal(today.getAttribute('aria-selected'), 'true');
  assert.equal(todayPanel.hidden, false);
  assert.equal(recipesPanel.hidden, true);

  selectTab(doc, 'recipes');
  assert.equal(recipes.getAttribute('aria-selected'), 'true');
  assert.equal(today.getAttribute('aria-selected'), 'false');
  assert.equal(recipes.getAttribute('tabindex'), '0');
  assert.equal(today.getAttribute('tabindex'), '-1');
  assert.equal(recipesPanel.hidden, false);
  assert.equal(todayPanel.hidden, true);

  recipes.dispatchEvent({type: 'keydown', key: 'ArrowRight', preventDefault() {}});
  assert.equal(verify.getAttribute('aria-selected'), 'true');
  assert.equal(verifyPanel.hidden, false);

  verify.dispatchEvent({type: 'keydown', key: 'ArrowLeft', preventDefault() {}});
  assert.equal(recipes.getAttribute('aria-selected'), 'true');

  recipes.dispatchEvent({type: 'keydown', key: 'Home', preventDefault() {}});
  assert.equal(today.getAttribute('aria-selected'), 'true');

  today.dispatchEvent({type: 'keydown', key: 'End', preventDefault() {}});
  assert.equal(verify.getAttribute('aria-selected'), 'true');
});

test('Go to sign in switches to Today and focuses the identifier field', () => {
  const doc = loadPanelDocument();
  selectTab(doc, 'verify');
  const field = focusSignIn(doc);
  assert.equal(doc.querySelector('#tab-today').getAttribute('aria-selected'), 'true');
  assert.equal(doc.querySelector('#tab-panel-today').hidden, false);
  assert.equal(field?._focused, true);
});

test('panel HTML and view copy contain no banned words and no inline script', () => {
  const html = readFileSync(join(ROOT, 'panel.html'), 'utf8');
  const css = readFileSync(join(ROOT, 'panel.css'), 'utf8');
  const view = readFileSync(join(ROOT, 'src/panel-view.mjs'), 'utf8');
  const panel = readFileSync(join(ROOT, 'src/panel.mjs'), 'utf8');

  assert.doesNotMatch(html, /<script(?![^>]*src=)/i);
  assert.doesNotMatch(html, /\son\w+\s*=/i);

  // 'fill' is allowed only inside the hidden #fill-approval section and its own
  // CSS rules (owner, 2026-12-21, msg ffbedcd66b). Everything else as #467 wrote it.
  assert.deepEqual(scanPanelCopy(html, css), []);
  assert.doesNotMatch(
    JSON.stringify(labels) + JSON.stringify(ERROR_STATES) + EMPTY_RECIPES,
    BANNED,
    'panel-view labels/errors',
  );

  // Source may mention action type ids; user-facing string literals must stay clean.
  assert.deepEqual(scanStringLiterals(view, VIEW_LITERAL_SKIP), []);
  assert.deepEqual(scanStringLiterals(panel, PANEL_LITERAL_SKIP), []);

  assert.match(html, /role="tablist"/);
  assert.match(html, /id="pill-account"/);
  assert.match(html, /id="error-card"/);
  assert.match(html, /id="dev-tools"/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /outline:\s*3px solid #0b57d0/);
  assert.match(css, /min-height:\s*44px/);
  assert.doesNotMatch(css, /#status\s*\{[^}]*min-height:\s*3em/);
});

const GUARD_HTML = [
  '<main><h1>CosmaBot</h1>',
  '<section id="fill-approval" aria-label="Synthetic fill" hidden>',
  '<h2>Review fill</h2><button data-fill="approve" hidden>Approve fill</button>',
  '</section></main>',
].join('\n');
const GUARD_CSS = 'main { padding: 1px; }\n#fill-approval { margin: 0; }\n#fill-approval .fill-actions { gap: 1px; }\n';

test('copy guard accepts fill only inside the hidden approval section and its rules', () => {
  assert.deepEqual(scanPanelCopy(GUARD_HTML, GUARD_CSS), []);
});

test('copy guard refuses fill anywhere outside the approval section or its rules', () => {
  const outside = GUARD_HTML.replace('<h1>CosmaBot</h1>', '<h1>CosmaBot fill</h1>');
  assert.deepEqual(scanPanelCopy(outside, GUARD_CSS), ['html: banned word outside the approval section']);
  const after = GUARD_HTML.replace('</section></main>', '</section><p>Fill</p></main>');
  assert.deepEqual(scanPanelCopy(after, GUARD_CSS), ['html: banned word outside the approval section']);
  for (const css of [
    GUARD_CSS + '.fill-actions { gap: 1px; }\n',
    GUARD_CSS + 'main, #fill-approval { gap: 1px; }\n',
    GUARD_CSS + '#fill-approval-extra { gap: 1px; }\n',
    GUARD_CSS + '/* fill */\n',
    GUARD_CSS + 'main { content: "fill"; }\n',
    GUARD_CSS + '@media (min-width: 1px) { .fill-source { gap: 1px; } }\n',
  ]) {
    assert.deepEqual(scanPanelCopy(GUARD_HTML, css), ['css: banned word outside the approval section rules'], css);
  }
});

test('copy guard refuses the other four words even inside the approval section', () => {
  for (const word of ['sync', 'upload', 'cloud', 'apply', 'Apply']) {
    const html = GUARD_HTML.replace('<h2>Review fill</h2>', `<h2>Review fill</h2><p>${word}</p>`);
    assert.deepEqual(scanPanelCopy(html, GUARD_CSS),
      ['html: banned word other than fill inside the approval section'], word);
    const css = GUARD_CSS.replace('margin: 0;', `margin: 0; /* ${word} */`);
    assert.deepEqual(scanPanelCopy(GUARD_HTML, css),
      ['css: banned word other than fill in #fill-approval'], word);
  }
});

test('copy guard refuses an approval section that is not hidden by default', () => {
  for (const open of [
    '<section id="fill-approval" aria-label="Synthetic fill">',
    '<section id="fill-approval" aria-label="Synthetic fill" data-hidden>',
  ]) {
    const html = GUARD_HTML.replace('<section id="fill-approval" aria-label="Synthetic fill" hidden>', open);
    assert.deepEqual(scanPanelCopy(html, GUARD_CSS), ['html: the approval section must be hidden by default'], open);
  }
  const html = GUARD_HTML.replace('Synthetic fill" hidden>', 'Synthetic fill" hidden="">');
  assert.deepEqual(scanPanelCopy(html, GUARD_CSS), []);
});

test('copy guard refuses a widened exemption: a second section or another file', () => {
  const second = GUARD_HTML.replace('</main>',
    '<section id="fill-approval" hidden><p>fill</p></section></main>');
  assert.ok(scanPanelCopy(second, GUARD_CSS).includes('html: the approval section must appear exactly once'));
  const lookalike = GUARD_HTML.replace('</main>', '<section id="fill-approval-2" hidden><p>fill</p></section></main>');
  assert.ok(scanPanelCopy(lookalike, GUARD_CSS).includes('html: the approval section must appear exactly once'));
  const other = GUARD_HTML.replace('</main>', '<section id="other" hidden><p>fill</p></section></main>');
  assert.deepEqual(scanPanelCopy(other, GUARD_CSS), ['html: banned word outside the approval section']);
  const nested = GUARD_HTML.replace('<h2>', '<section id="inner"><p>x</p></section><h2>');
  assert.deepEqual(scanPanelCopy(nested, GUARD_CSS), ['html: the approval section must be one closed, unnested section']);
  const missing = GUARD_HTML.replace('id="fill-approval"', 'id="approval"');
  assert.ok(scanPanelCopy(missing, GUARD_CSS).length > 0);
  // panel-view and panel.mjs strings get no exemption at all.
  for (const skip of [VIEW_LITERAL_SKIP, PANEL_LITERAL_SKIP]) {
    assert.deepEqual(scanStringLiterals("const a = 'Approve fill';", skip), ['Approve fill']);
    assert.deepEqual(scanStringLiterals('const a = `fill-approval`;', skip), ['fill-approval']);
    assert.deepEqual(scanStringLiterals("const a = 'Apply';", skip), ['Apply']);
  }
});

test('copy guard closes the review gaps: spoofed hidden, odd closing tags, comments, siblings, joins', () => {
  const titled = GUARD_HTML.replace('aria-label="Synthetic fill" hidden>', 'title="not hidden yet">');
  assert.deepEqual(scanPanelCopy(titled, GUARD_CSS), ['html: the approval section must be hidden by default']);
  const upper = GUARD_HTML.replace(' hidden>', ' HIDDEN>');
  assert.deepEqual(scanPanelCopy(upper, GUARD_CSS), []);
  for (const close of ['</SECTION>', '</section >']) {
    const html = [
      '<section id="today">',
      '<section id="fill-approval" hidden><h2>Review fill</h2>' + close,
      '<p>Fill now</p></section>',
    ].join('\n');
    assert.deepEqual(scanPanelCopy(html, GUARD_CSS), ['html: banned word outside the approval section'], close);
  }
  const commented = '<!-- <section id="fill-approval" hidden> --><p>Fill</p></section>';
  assert.ok(scanPanelCopy(commented, GUARD_CSS).includes('html: comments are not allowed'));
  assert.ok(scanPanelCopy(GUARD_HTML.replace('<main>', '<main><!-- note -->'), GUARD_CSS)
    .includes('html: comments are not allowed'));
  const braceComment = GUARD_CSS + '/* }#fill-approval */ .fill-x { color: red; }\n';
  assert.ok(scanPanelCopy(GUARD_HTML, braceComment).includes('css: comments may not contain braces'));
  assert.ok(scanPanelCopy(GUARD_HTML, braceComment).includes('css: banned word outside the approval section rules'));
  for (const sibling of ['#fill-approval ~ p::after', '#fill-approval + p::after']) {
    const css = GUARD_CSS + `${sibling} { content: "Fill"; }\n`;
    assert.deepEqual(scanPanelCopy(GUARD_HTML, css), ['css: banned word outside the approval section rules'], sibling);
  }
  for (const decl of ['display: block !important;', 'visibility: visible;']) {
    const css = GUARD_CSS + `#fill-approval { ${decl} }\n`;
    assert.deepEqual(scanPanelCopy(GUARD_HTML, css),
      ['css: the approval section rule may not change display or visibility'], decl);
  }
  assert.deepEqual(scanPanelCopy(GUARD_HTML, GUARD_CSS + '#fill-approval .fill-actions { display: flex; }\n'), []);
  const joined = GUARD_HTML.replace('<section', 'Fill<section').replace('</section>', '</section>ed');
  assert.deepEqual(scanPanelCopy(joined, GUARD_CSS), ['html: banned word outside the approval section']);
});

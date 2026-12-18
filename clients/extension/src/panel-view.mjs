/** Panel view helpers for the CosmaBot side panel. Synthetic copy only. */

const labels = {
  loading: 'Working…',
  connected: 'Connected to your local synthetic Box.',
  sign_in_required: 'Sign in to CosmaBot first.',
  sign_in_unavailable: 'Sign-in unavailable. Check the local development Clerk configuration.',
  sign_in_step_required: 'This sign-in needs another step. This password-only proof cannot complete it.',
  screen_not_recognised: 'Screen not recognised. Open the local invented schedule and try again.',
  request_refused: 'Request refused.',
  box_unavailable: 'Local Box unavailable. Check the local server and retry.',
  custody_unavailable:
    'Recording requires the local Mac capture host and an unlocked Keychain. Nothing was recorded.',
};

const EMPTY_RECIPES =
  'No recipes yet. Start watching a synthetic screen to make one. Recipes list steps only, never patient details.';

const SIGN_IN_STATES = new Set([
  'sign_in_required',
  'sign_in_step_required',
  'sign_in_unavailable',
]);

/** Actionable error / state cards. Never trusts response HTML. */
export const ERROR_STATES = Object.freeze({
  box_unavailable: Object.freeze({
    title: 'Local Box not reachable',
    cause: 'Start the local server, then retry.',
    actionLabel: 'Retry',
    actionType: 'connect',
  }),
  sign_in_required: Object.freeze({
    title: 'Sign in to continue',
    cause: 'Sign in with your local development account to connect to the local Box.',
    actionLabel: 'Go to sign in',
    actionType: 'go_to_sign_in',
  }),
  screen_not_recognised: Object.freeze({
    title: 'Screen not recognised',
    cause: 'Open the invented schedule page, then try again.',
    actionLabel: 'Try again',
    actionType: 'read-fixture',
  }),
  sign_in_step_required: Object.freeze({
    title: 'Extra sign-in step needed',
    cause: 'This password-only proof cannot complete extra sign-in steps.',
    actionLabel: 'Retry',
    actionType: 'connect',
  }),
  sign_in_unavailable: Object.freeze({
    title: 'Sign-in unavailable',
    cause: 'Check the local development Clerk configuration.',
    actionLabel: 'Retry',
    actionType: 'connect',
  }),
  request_refused: Object.freeze({
    title: 'Request refused',
    cause: 'This request could not be completed in the current state.',
    actionLabel: 'Check local Box',
    actionType: 'connect',
  }),
  custody_unavailable: Object.freeze({
    title: 'Mac capture host unavailable',
    cause: 'Recording requires the local Mac capture host and an unlocked Keychain. Nothing was recorded.',
    actionLabel: 'Check again',
    actionType: 'connect',
  }),
});

const WATCH_LABELS = Object.freeze({
  recording: {text: '● Recording', tone: 'recording'},
  paused: {text: '❚❚ Paused', tone: 'paused'},
  not_watching: {text: '○ Not watching', tone: 'idle'},
});

const TAB_ORDER = Object.freeze(['today', 'recipes', 'verify']);

function setHidden(el, hidden) {
  if (!el) return;
  el.hidden = Boolean(hidden);
  if (typeof el.setAttribute === 'function') {
    if (hidden) el.setAttribute('hidden', '');
    else if (typeof el.removeAttribute === 'function') el.removeAttribute('hidden');
    else if (el.attributes && 'hidden' in el.attributes) delete el.attributes.hidden;
  }
}

function setPill(el, text, tone) {
  if (!el) return;
  el.textContent = text;
  if (typeof el.setAttribute === 'function') el.setAttribute('data-tone', tone);
  else el.dataset = {...(el.dataset || {}), tone};
}

function accountPillFor(state) {
  if (state === 'loading') return {text: '… Account: checking', tone: 'checking'};
  if (state === 'connected') return {text: '✓ Account: signed in', tone: 'ok'};
  if (SIGN_IN_STATES.has(state)) return {text: '○ Account: signed out', tone: 'idle'};
  if (state === 'box_unavailable') return {text: '○ Account: signed out', tone: 'idle'};
  return {text: '✓ Account: signed in', tone: 'ok'};
}

function boxPillFor(state) {
  if (state === 'loading') return {text: '… Box: checking', tone: 'checking'};
  if (state === 'box_unavailable') return {text: '✕ Box: unavailable', tone: 'bad'};
  if (state === 'connected' || SIGN_IN_STATES.has(state) || state === 'screen_not_recognised'
    || state === 'request_refused' || state === 'custody_unavailable') {
    return {text: '✓ Box: local', tone: 'ok'};
  }
  return {text: '… Box: checking', tone: 'checking'};
}

function watchPillFor(watchState) {
  const key = String(watchState || 'not_watching').toLowerCase();
  if (key === 'recording' || key === 'record') return WATCH_LABELS.recording;
  if (key === 'paused' || key === 'pause') return WATCH_LABELS.paused;
  return WATCH_LABELS.not_watching;
}

function updateStatusPills(document, response) {
  const state = response?.state;
  const account = accountPillFor(state);
  const box = boxPillFor(state);
  const watch = watchPillFor(response?.watchState);
  setPill(document.querySelector('#pill-account'), account.text, account.tone);
  setPill(document.querySelector('#pill-box'), box.text, box.tone);
  setPill(document.querySelector('#pill-watch'), watch.text, watch.tone);
}

function updateSignInVisibility(document, state) {
  const form = document.querySelector('#signin');
  if (!form) return;
  // Hide during loading/connected so signed-in requests never flash a login form.
  if (state === 'connected' || state === 'loading') setHidden(form, true);
  else if (SIGN_IN_STATES.has(state) || state === 'box_unavailable') setHidden(form, false);
  else setHidden(form, true);
}

function renderErrorCard(document, state) {
  const card = document.querySelector('#error-card');
  const title = document.querySelector('#error-card-title');
  const cause = document.querySelector('#error-card-cause');
  const action = document.querySelector('#error-card-action');
  if (!card || !title || !cause || !action) return;

  if (state === 'connected' || state === 'loading' || !ERROR_STATES[state]) {
    setHidden(card, true);
    title.textContent = '';
    cause.textContent = '';
    action.textContent = '';
    if (typeof action.removeAttribute === 'function') action.removeAttribute('data-action-type');
    else if (action.attributes) delete action.attributes['data-action-type'];
    setHidden(action, true);
    return;
  }

  const meta = ERROR_STATES[state];
  title.textContent = meta.title;
  cause.textContent = meta.cause;
  setHidden(card, false);

  if (meta.actionLabel && meta.actionType) {
    action.textContent = meta.actionLabel;
    if (typeof action.setAttribute === 'function') action.setAttribute('data-action-type', meta.actionType);
    else action.attributes = {...(action.attributes || {}), 'data-action-type': meta.actionType};
    setHidden(action, false);
  } else {
    action.textContent = '';
    setHidden(action, true);
  }
}

/**
 * Auth / Box responses only. Never clears or rewrites #recipe-list — that is
 * owned exclusively by renderRecipes so connect and recipes-status can race.
 */
export function renderResult(document, response) {
  const state = response?.state;
  const statusText = labels[state] ?? labels.request_refused;
  const statusEl = document.querySelector('#status');
  if (statusEl) statusEl.textContent = statusText;

  const prep = state === 'connected' && typeof response.result?.stub_prep === 'string'
    ? response.result.stub_prep
    : '';
  const prepEl = document.querySelector('#prep');
  if (prepEl) prepEl.textContent = prep;
  const copyEl = document.querySelector('#copy');
  if (copyEl) copyEl.disabled = !prep;

  updateStatusPills(document, response);
  updateSignInVisibility(document, state);
  renderErrorCard(document, state);
}

/**
 * Recipe-store metadata only. Updates #recipe-list without touching
 * #status / #prep / #copy / #error-card, so it cannot clobber a concurrent connect render.
 */
export function renderRecipes(document, response) {
  const recipesEl = document.querySelector('#recipe-list');
  if (!recipesEl) return;
  const emptyEl = document.querySelector('#recipe-empty');

  if (response?.state === 'ok' && Array.isArray(response.recipes)) {
    // Clear prior rows safely (no innerHTML).
    if (typeof recipesEl.replaceChildren === 'function') recipesEl.replaceChildren();
    else recipesEl.textContent = '';

    if (response.recipes.length === 0) {
      setHidden(recipesEl, true);
      if (emptyEl) {
        emptyEl.textContent = EMPTY_RECIPES;
        setHidden(emptyEl, false);
      } else {
        recipesEl.textContent = EMPTY_RECIPES;
        setHidden(recipesEl, false);
      }
      return;
    }

    setHidden(recipesEl, false);
    if (emptyEl) setHidden(emptyEl, true);

    const doc = recipesEl.ownerDocument || document;
    for (const row of response.recipes) {
      const id = row?.id == null ? '' : String(row.id);
      const created = row?.created_at == null ? '' : String(row.created_at);
      // Metadata only — never recipe JSON, typed values, or patient identifiers.
      if (typeof doc.createElement === 'function') {
        const li = doc.createElement('li');
        li.textContent = `${id}\t${created}`;
        if (typeof recipesEl.appendChild === 'function') recipesEl.appendChild(li);
        else if (typeof recipesEl.append === 'function') recipesEl.append(li);
        else recipesEl.textContent = `${recipesEl.textContent ? `${recipesEl.textContent}\n` : ''}${id}\t${created}`;
      } else {
        recipesEl.textContent = `${recipesEl.textContent ? `${recipesEl.textContent}\n` : ''}${id}\t${created}`;
      }
    }
  }
}

export function selectTab(document, name) {
  const target = TAB_ORDER.includes(name) ? name : 'today';
  for (const id of TAB_ORDER) {
    const tab = document.querySelector(`#tab-${id}`);
    const panel = document.querySelector(`#tab-panel-${id}`);
    const selected = id === target;
    if (tab) {
      if (typeof tab.setAttribute === 'function') {
        tab.setAttribute('aria-selected', selected ? 'true' : 'false');
        tab.setAttribute('tabindex', selected ? '0' : '-1');
      } else {
        tab['aria-selected'] = selected ? 'true' : 'false';
        tab.tabIndex = selected ? 0 : -1;
      }
    }
    if (panel) setHidden(panel, !selected);
  }
  return target;
}

export function bindTabs(document, {onSelect} = {}) {
  const tabs = TAB_ORDER.map((id) => document.querySelector(`#tab-${id}`)).filter(Boolean);
  if (tabs.length === 0) return () => {};

  const activate = (name, {focus = false} = {}) => {
    const selected = selectTab(document, name);
    if (focus) {
      const tab = document.querySelector(`#tab-${selected}`);
      tab?.focus?.();
    }
    onSelect?.(selected);
  };

  const onClick = (event) => {
    const button = event.currentTarget;
    const id = String(button?.id || '').replace(/^tab-/, '');
    if (TAB_ORDER.includes(id)) activate(id);
  };

  const onKeyDown = (event) => {
    const key = event.key;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
    event.preventDefault?.();
    const currentId = String(event.currentTarget?.id || '').replace(/^tab-/, '');
    let index = TAB_ORDER.indexOf(currentId);
    if (index < 0) index = 0;
    if (key === 'ArrowRight') index = (index + 1) % TAB_ORDER.length;
    if (key === 'ArrowLeft') index = (index - 1 + TAB_ORDER.length) % TAB_ORDER.length;
    if (key === 'Home') index = 0;
    if (key === 'End') index = TAB_ORDER.length - 1;
    activate(TAB_ORDER[index], {focus: true});
  };

  for (const tab of tabs) {
    tab.addEventListener?.('click', onClick);
    tab.addEventListener?.('keydown', onKeyDown);
  }

  selectTab(document, 'today');
  return () => {
    for (const tab of tabs) {
      tab.removeEventListener?.('click', onClick);
      tab.removeEventListener?.('keydown', onKeyDown);
    }
  };
}

export function focusSignIn(document) {
  selectTab(document, 'today');
  const field = document.querySelector('#identifier');
  field?.focus?.();
  return field;
}

export {labels, EMPTY_RECIPES, TAB_ORDER};

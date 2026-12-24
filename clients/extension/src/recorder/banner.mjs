import {STATES} from './session.mjs';

const HOST_ID = 'cosmabot-watch-recorder-banner';
const shadows = new WeakMap();

const INDICATOR = Object.freeze({
  [STATES.RECORDING]: Object.freeze({
    symbol: '●',
    label: 'Recording',
    color: '#991b1b',
    background: '#fee2e2',
  }),
  [STATES.PAUSED]: Object.freeze({
    symbol: '❚❚',
    label: 'Paused',
    color: '#78350f',
    background: '#fef3c7',
  }),
  [STATES.NEEDS_CONSENT]: Object.freeze({
    symbol: '○',
    label: 'Not watching',
    color: '#334155',
    background: '#e2e8f0',
  }),
});

const BANNER_STYLE = `
:host { all: initial; }
button {
  all: unset;
  display: inline-block;
  box-sizing: border-box;
  margin-top: 8px;
  margin-right: 8px;
  padding: 6px 10px;
  min-height: 44px;
  cursor: pointer;
  background: #173743;
  color: #f7fbfa;
  border-radius: 4px;
  font: 600 13px/1.2 system-ui, sans-serif;
}
button:focus {
  outline: 3px solid #0b57d0;
  outline-offset: 2px;
}
button:focus-visible {
  outline: 3px solid #0b57d0;
  outline-offset: 2px;
}
.indicator-dot {
  display: inline-block;
}
@media (prefers-reduced-motion: reduce) {
  .indicator-dot,
  button {
    animation: none !important;
    transition: none !important;
  }
}
`.trim();

const CONSENT_SHARED = [
  'Nothing is recorded until you accept.',
  'Captured: step kinds and field labels from this synthetic page session.',
  'Not captured: typed values, patient names, or screenshots.',
];

const CONSENT_STORAGE = Object.freeze({
  'mac-host': 'Stored on this Mac only.',
  memory: 'Kept in memory only on this device.',
});

const CONSENT_STORAGE_DEFAULT = 'Stays on this device.';

const KILLED =
  'Recording stopped by the kill switch. Nothing is captured. To record again, stop this session and accept again.';

const CUSTODY_UNAVAILABLE =
  'Recording requires the local Mac capture host and an unlocked Keychain. Nothing was recorded.';

function consentSummaryFor(storage) {
  const last = CONSENT_STORAGE[storage] || CONSENT_STORAGE_DEFAULT;
  return [...CONSENT_SHARED, last].join(' ');
}

const BUTTON_LABELS = Object.freeze({
  accept: {text: 'Accept recording', aria: 'Accept recording'},
  pause: {text: 'Pause', aria: 'Pause recording'},
  resume: {text: 'Resume', aria: 'Resume recording'},
  stop: {text: 'Stop and discard', aria: 'Stop and discard recording'},
});

function ensureHost(doc) {
  // Replace any pre-existing element with this id; never reuse a page-provided node.
  const existing = doc.getElementById(HOST_ID);
  if (existing) existing.remove();

  const host = doc.createElement('div');
  host.id = HOST_ID;
  host.setAttribute('class', 'rr-block');
  Object.assign(host.style, {
    all: 'initial',
    position: 'fixed',
    zIndex: '2147483646',
    top: '12px',
    right: '12px',
    left: 'auto',
    maxWidth: '340px',
  });

  const shadow = host.attachShadow({mode: 'closed'});
  shadows.set(host, shadow);

  const root = doc.documentElement || doc.body;
  root.appendChild(host);
  return {host, shadow};
}

function button(doc, id) {
  const meta = BUTTON_LABELS[id];
  const el = doc.createElement('button');
  el.type = 'button';
  el.textContent = meta.text;
  el.setAttribute('data-cosmabot-watch', id);
  el.setAttribute('aria-label', meta.aria);
  return el;
}

function trustedClick(handler) {
  return event => {
    if (!event.isTrusted) return;
    event.preventDefault();
    event.stopPropagation();
    handler?.();
  };
}

function injectBannerStyle(doc, shadow) {
  const style = doc.createElement('style');
  style.textContent = BANNER_STYLE;
  shadow.append(style);
}

function indicatorBadge(doc, state) {
  const meta = INDICATOR[state] || INDICATOR[STATES.NEEDS_CONSENT];
  const badge = doc.createElement('span');
  badge.setAttribute('data-cosmabot-watch', 'indicator');
  Object.assign(badge.style, {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    margin: '0 0 8px',
    padding: '4px 10px',
    borderRadius: '999px',
    font: '600 13px/1.2 system-ui, sans-serif',
    color: meta.color,
    background: meta.background,
  });

  const symbol = doc.createElement('span');
  symbol.className = 'indicator-dot';
  symbol.setAttribute('aria-hidden', 'true');
  symbol.textContent = meta.symbol;
  Object.assign(symbol.style, {
    display: 'inline-block',
    color: meta.color,
  });

  const label = doc.createElement('span');
  label.textContent = meta.label;

  badge.append(symbol, label);
  return {badge, text: `${meta.symbol} ${meta.label}`};
}

/**
 * Render the consent / pause banner in a closed shadow root.
 * Watch only — no fill or programmatic page actions.
 */
export function mountWatchBanner(doc, {
  state, custodyUnavailable, storage, killed = false, onAccept, onPause, onResume, onStop,
}) {
  const {host, shadow} = ensureHost(doc);
  shadow.replaceChildren();
  injectBannerStyle(doc, shadow);

  const shell = doc.createElement('div');
  Object.assign(shell.style, {
    fontFamily: 'system-ui, sans-serif',
    fontSize: '14px',
    lineHeight: '1.4',
    color: '#102a33',
    background: '#f7fbfa',
    border: '1px solid #7a9aa6',
    borderRadius: '8px',
    boxShadow: '0 8px 24px rgba(16, 42, 51, 0.18)',
    padding: '12px 14px',
    boxSizing: 'border-box',
  });

  const {badge, text: indicatorText} = indicatorBadge(doc, state);

  const status = doc.createElement('p');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'assertive');
  status.setAttribute('data-cosmabot-watch', 'status');
  Object.assign(status.style, {margin: '0', font: '14px/1.4 system-ui, sans-serif'});

  const actions = doc.createElement('div');

  function setStatus(text) { status.textContent = text; }

  if (state === STATES.NEEDS_CONSENT) {
    if (custodyUnavailable) setStatus(CUSTODY_UNAVAILABLE);
    else setStatus(consentSummaryFor(storage));

    const accept = button(doc, 'accept');
    accept.addEventListener('click', trustedClick(onAccept), true);
    actions.append(accept);
  } else if (state === STATES.RECORDING) {
    setStatus('Watch mode: recording. Pause stops all capture.');
    const pause = button(doc, 'pause');
    pause.addEventListener('click', trustedClick(onPause), true);
    actions.append(pause);
  } else if (state === STATES.PAUSED && killed === true) {
    // The kill switch latched this session: no Resume, only Stop.
    setStatus(KILLED);
  } else if (state === STATES.PAUSED) {
    setStatus('Watch mode: paused. No DOM or actions are captured.');
    const resume = button(doc, 'resume');
    resume.addEventListener('click', trustedClick(onResume), true);
    actions.append(resume);
  }

  if (state !== STATES.NEEDS_CONSENT) {
    const stop = button(doc, 'stop');
    stop.addEventListener('click', trustedClick(onStop), true);
    actions.append(stop);
  }

  shell.append(badge, status, actions);
  shadow.append(shell);
  return {
    destroy() { host.remove(); shadows.delete(host); },
    statusText() { return status.textContent; },
    indicatorText() { return indicatorText; },
    host,
  };
}

export function bannerHostId() {
  return HOST_ID;
}

export function bannerStyleText() {
  return BANNER_STYLE;
}

export function consentSummaryText(storage) {
  return consentSummaryFor(storage);
}


export function killedText() {
  return KILLED;
}

export function custodyUnavailableText() {
  return CUSTODY_UNAVAILABLE;
}

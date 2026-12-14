import {STATES} from './session.mjs';

const HOST_ID = 'cosmabot-watch-recorder-banner';

function ensureHost(doc) {
  let host = doc.getElementById(HOST_ID);
  if (host) return host;
  host = doc.createElement('div');
  host.id = HOST_ID;
  host.setAttribute('data-cosmabot-watch', 'banner');
  // Keep the banner out of the recorded page tree consumers care about.
  host.setAttribute('class', 'rr-block');
  Object.assign(host.style, {
    all: 'initial',
    position: 'fixed',
    zIndex: '2147483646',
    top: '12px',
    right: '12px',
    left: 'auto',
    fontFamily: 'system-ui, sans-serif',
    fontSize: '14px',
    lineHeight: '1.4',
    color: '#102a33',
    background: '#f7fbfa',
    border: '1px solid #7a9aa6',
    borderRadius: '8px',
    boxShadow: '0 8px 24px rgba(16, 42, 51, 0.18)',
    padding: '12px 14px',
    maxWidth: '340px',
    boxSizing: 'border-box',
  });
  const root = doc.documentElement || doc.body;
  root.appendChild(host);
  return host;
}

function button(doc, label, id) {
  const el = doc.createElement('button');
  el.type = 'button';
  el.textContent = label;
  el.setAttribute('data-cosmabot-watch', id);
  Object.assign(el.style, {
    all: 'unset',
    display: 'inline-block',
    marginTop: '8px',
    marginRight: '8px',
    padding: '6px 10px',
    cursor: 'pointer',
    background: '#173743',
    color: '#f7fbfa',
    borderRadius: '4px',
    font: '600 13px/1.2 system-ui, sans-serif',
  });
  return el;
}

/**
 * Render the consent / pause banner. Watch only — no fill or programmatic page actions.
 * @returns {{destroy: Function, statusText: Function}}
 */
export function mountWatchBanner(doc, {state, onAccept, onPause, onResume}) {
  const host = ensureHost(doc);
  host.replaceChildren();

  const status = doc.createElement('p');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.setAttribute('data-cosmabot-watch', 'status');
  Object.assign(status.style, {margin: '0', font: '14px/1.4 system-ui, sans-serif'});

  const actions = doc.createElement('div');

  function setStatus(text) { status.textContent = text; }

  if (state === STATES.NEEDS_CONSENT) {
    setStatus('CosmaBot watch mode wants to record this synthetic page session (DOM events, actions, screenshots). Nothing is recorded until you accept.');
    const accept = button(doc, 'Accept recording', 'accept');
    accept.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      onAccept?.();
    }, true);
    actions.append(accept);
  } else if (state === STATES.RECORDING) {
    setStatus('Watch mode: recording. Pause stops all capture.');
    const pause = button(doc, 'Pause', 'pause');
    pause.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      onPause?.();
    }, true);
    actions.append(pause);
  } else if (state === STATES.PAUSED) {
    setStatus('Watch mode: paused. No DOM, actions, or screenshots are captured.');
    const resume = button(doc, 'Resume', 'resume');
    resume.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      onResume?.();
    }, true);
    actions.append(resume);
  }

  host.append(status, actions);
  return {
    destroy() { host.remove(); },
    statusText() { return status.textContent; },
    host,
  };
}

export function bannerHostId() {
  return HOST_ID;
}

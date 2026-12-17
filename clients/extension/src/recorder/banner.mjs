import {STATES} from './session.mjs';

const HOST_ID = 'cosmabot-watch-recorder-banner';
const shadows = new WeakMap();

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

function trustedClick(handler) {
  return event => {
    if (!event.isTrusted) return;
    event.preventDefault();
    event.stopPropagation();
    handler?.();
  };
}

/**
 * Render the consent / pause banner in a closed shadow root.
 * Watch only — no fill or programmatic page actions.
 */
export function mountWatchBanner(doc, {state, custodyUnavailable, onAccept, onPause, onResume, onStop}) {
  const {host, shadow} = ensureHost(doc);
  shadow.replaceChildren();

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

  const status = doc.createElement('p');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.setAttribute('data-cosmabot-watch', 'status');
  Object.assign(status.style, {margin: '0', font: '14px/1.4 system-ui, sans-serif'});

  const actions = doc.createElement('div');

  function setStatus(text) { status.textContent = text; }

  if (state === STATES.NEEDS_CONSENT) {
    if (custodyUnavailable) setStatus('Recording requires the local Mac capture host and an unlocked Keychain.');
    else setStatus('CosmaBot watch mode wants to record this synthetic page session (DOM events and actions). Nothing is recorded until you accept.');
    const accept = button(doc, 'Accept recording', 'accept');
    accept.addEventListener('click', trustedClick(onAccept), true);
    actions.append(accept);
  } else if (state === STATES.RECORDING) {
    setStatus('Watch mode: recording. Pause stops all capture.');
    const pause = button(doc, 'Pause', 'pause');
    pause.addEventListener('click', trustedClick(onPause), true);
    actions.append(pause);
  } else if (state === STATES.PAUSED) {
    setStatus('Watch mode: paused. No DOM or actions are captured.');
    const resume = button(doc, 'Resume', 'resume');
    resume.addEventListener('click', trustedClick(onResume), true);
    actions.append(resume);
  }

  if (state !== STATES.NEEDS_CONSENT) {
    const stop = button(doc, 'Stop and discard', 'stop');
    stop.addEventListener('click', trustedClick(onStop), true);
    actions.append(stop);
  }

  shell.append(status, actions);
  shadow.append(shell);
  return {
    destroy() { host.remove(); shadows.delete(host); },
    statusText() { return status.textContent; },
    host,
  };
}

export function bannerHostId() {
  return HOST_ID;
}

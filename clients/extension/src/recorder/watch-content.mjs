import {mountWatchBanner} from './banner.mjs';
import {createCaptureController} from './capture.mjs';
import {isWatchOrigin} from './constants.mjs';
import {createSession, STATES} from './session.mjs';

export {isWatchOrigin};

function detectTop(win) {
  try { return win.top === win; }
  catch { return true; }
}

/**
 * Boot watch-mode recorder in a content-script frame.
 * Consent banner (top frame only) gates all capture.
 */
export function bootWatchContent({
  window: win = globalThis,
  runtime = globalThis.chrome?.runtime,
  isTop = detectTop(win),
  record,
} = {}) {
  if (!isWatchOrigin(win.location?.origin || '')) return null;
  if (!runtime?.sendMessage) return null;

  const session = createSession(STATES.NEEDS_CONSENT);
  let banner = null;
  let custodyUnavailable = false;
  let killed = false;
  let storage;

  const send = (message, onReply) => {
    try {
      runtime.sendMessage({...message, watch: true}, response => {
        try { onReply?.(response); } catch { /* ignore */ }
      });
    } catch { /* extension context gone */ }
  };

  function takeReplyMeta(response) {
    if (!response) return;
    custodyUnavailable = response.custodyUnavailable === true;
    if (response.storage === 'mac-host' || response.storage === 'memory') {
      storage = response.storage;
    }
  }

  const capture = createCaptureController({
    window: win,
    session,
    send: message => send(message, response => {
      if (response?.ignored && response.state !== session.state) applyState(response.state, response.killed);
    }),
    isTop,
    record,
  });

  function renderBanner() {
    if (!isTop) return;
    banner?.destroy?.();
    const doc = win.document;
    if (!doc?.documentElement) return;
    const control = action => send({t: 'watch-control', action}, response => {
      takeReplyMeta(response);
      if (response?.state) applyState(response.state, response.killed);
    });
    banner = mountWatchBanner(doc, {
      state: session.state, custodyUnavailable, storage, killed,
      onAccept() { control('accept'); },
      onStop() { control('stop'); },
      onPause() { control('pause'); },
      onResume() { control('resume'); },
    });
  }

  function applyState(next, isKilled = false) {
    if (!next) return;
    killed = isKilled === true;
    session.sync(next);
    capture.sync();
    renderBanner();
  }

  function onMessage(message, _sender, reply) {
    if (!message || message.watch !== true) return;
    if (message.t === 'watch-state' && message.state) {
      applyState(message.state, message.killed);
      reply?.({ok: true});
    }
  }

  runtime.onMessage?.addListener?.(onMessage);

  function ready() {
    renderBanner();
    capture.sync();
    try {
      runtime.sendMessage({watch: true, t: 'watch-hello'}, response => {
        takeReplyMeta(response);
        if (response?.state) applyState(response.state, response.killed);
        else renderBanner();
      });
    } catch { /* ignore */ }
  }

  if (win.document.readyState === 'loading') {
    win.document.addEventListener('DOMContentLoaded', ready, {once: true});
  } else {
    ready();
  }

  return {
    session,
    applyState,
    stop() {
      capture.stop();
      banner?.destroy?.();
      runtime.onMessage?.removeListener?.(onMessage);
    },
  };
}

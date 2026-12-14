import {mountWatchBanner} from './banner.mjs';
import {createCaptureController} from './capture.mjs';
import {WATCH_HOSTS, WATCH_STORAGE_KEY} from './constants.mjs';
import {createSession, STATES} from './session.mjs';

export function isWatchHost(hostname) {
  return WATCH_HOSTS.includes(hostname);
}

/**
 * Boot watch-mode recorder in a content-script frame.
 * Consent banner (top frame only) gates all capture.
 */
function detectTop(win) {
  try { return win.top === win; }
  catch { return true; }
}

export function bootWatchContent({
  window: win = globalThis,
  runtime = globalThis.chrome?.runtime,
  storage = globalThis.chrome?.storage?.session,
  isTop = detectTop(win),
} = {}) {
  if (!isWatchHost(win.location?.hostname || '')) return null;
  if (!runtime?.sendMessage) return null;

  const session = createSession(STATES.NEEDS_CONSENT);
  let banner = null;

  const send = (message, onReply) => {
    try {
      runtime.sendMessage({...message, watch: true}, response => {
        try { onReply?.(response); } catch { /* ignore */ }
      });
    } catch { /* extension context gone */ }
  };

  const capture = createCaptureController({
    window: win,
    session,
    send: message => send(message),
    isTop,
  });

  function renderBanner() {
    if (!isTop) return;
    banner?.destroy?.();
    const doc = win.document;
    if (!doc?.documentElement) return;
    const control = action => send({t: 'watch-control', action}, response => {
      if (response?.state) applyState(response.state);
    });
    banner = mountWatchBanner(doc, {
      state: session.state,
      onAccept() { control('accept'); },
      onPause() { control('pause'); },
      onResume() { control('resume'); },
    });
  }

  function applyState(next) {
    if (!next) return;
    session.sync(next);
    capture.sync();
    renderBanner();
  }

  function onMessage(message, _sender, reply) {
    if (!message || message.watch !== true) return;
    if (message.t === 'watch-state' && message.state) {
      applyState(message.state);
      reply?.({ok: true});
    }
  }

  function onStorageChanged(changes, area) {
    if (area !== 'session') return;
    const change = changes?.[WATCH_STORAGE_KEY];
    if (change && change.newValue) applyState(change.newValue);
  }

  runtime.onMessage?.addListener?.(onMessage);
  try { storage?.onChanged?.addListener?.(onStorageChanged); } catch { /* ignore */ }

  function ready() {
    renderBanner();
    capture.sync();
    try {
      runtime.sendMessage({watch: true, t: 'watch-hello'}, response => {
        if (response?.state) applyState(response.state);
      });
    } catch { /* ignore */ }
    try {
      storage?.get?.(WATCH_STORAGE_KEY, result => {
        if (result?.[WATCH_STORAGE_KEY]) applyState(result[WATCH_STORAGE_KEY]);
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
      try { storage?.onChanged?.removeListener?.(onStorageChanged); } catch { /* ignore */ }
    },
  };
}

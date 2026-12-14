import {WATCH_STORAGE_KEY} from './constants.mjs';
import {createSession, STATES} from './session.mjs';

/**
 * Service-worker watch-mode collector.
 * Screenshots and buffer appends happen only while capturing after consent.
 */
export function createWatchWorker({
  tabs = globalThis.chrome?.tabs,
  storage = globalThis.chrome?.storage?.session,
  now = () => Date.now(),
  settleMs = 700,
  minShotGapMs = 550,
} = {}) {
  const session = createSession(STATES.NEEDS_CONSENT);
  const store = {rr: [], acts: [], shots: []};
  let timer = null;
  let lastShot = 0;

  async function persist(state) {
    try { await storage?.set?.({[WATCH_STORAGE_KEY]: state}); }
    catch { /* storage unavailable in unit tests without chrome */ }
  }

  async function shot(reason) {
    if (!session.capturing) return;
    const wait = Math.max(0, minShotGapMs - (now() - lastShot));
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    if (!session.capturing) return;
    try {
      const url = await tabs.captureVisibleTab(null, {format: 'jpeg', quality: 70});
      lastShot = now();
      store.shots.push({ts: lastShot, reason, dataUrl: url});
    } catch (error) {
      store.shots.push({ts: now(), reason, error: String(error)});
    }
  }

  function scheduleShot(reason) {
    if (!session.capturing) return;
    clearTimeout(timer);
    timer = setTimeout(() => { void shot(reason); }, settleMs);
  }

  function broadcastTabs(state) {
    if (!tabs?.query) return;
    void tabs.query({}).then(list => {
      for (const tab of list) {
        if (!tab?.id) continue;
        try { tabs.sendMessage(tab.id, {watch: true, t: 'watch-state', state}); }
        catch { /* tab has no content script */ }
      }
    }).catch(() => {});
  }

  function control(action) {
    if (action === 'accept') session.acceptConsent();
    else if (action === 'pause') {
      session.pause();
      clearTimeout(timer);
      timer = null;
    } else if (action === 'resume') session.resume();
    void persist(session.state);
    broadcastTabs(session.state);
    return session.snapshot();
  }

  function ingest(message) {
    if (!message || message.watch !== true) return null;
    if (message.t === 'watch-hello' || message.t === 'watch-state-request') {
      return session.snapshot();
    }
    if (message.t === 'watch-control') {
      return control(message.action);
    }
    if (!session.capturing) return {state: session.state, ignored: true};
    if (message.t === 'rr' && Array.isArray(message.events)) {
      for (const event of message.events) store.rr.push(event);
      if (message.events.some(event => event.type === 3)) scheduleShot('settle');
      return {ok: true};
    }
    if (message.t === 'act' && message.a) {
      store.acts.push(message.a);
      scheduleShot('after_action');
      return {ok: true};
    }
    return null;
  }

  function dump() {
    const out = {
      state: session.state,
      rr: store.rr.slice(),
      acts: store.acts.slice(),
      shots: store.shots.slice(),
    };
    store.rr = [];
    store.acts = [];
    store.shots = [];
    return out;
  }

  // Restore consent/pause across service-worker restarts within the browser session.
  try {
    storage?.get?.(WATCH_STORAGE_KEY, result => {
      const saved = result?.[WATCH_STORAGE_KEY];
      if (saved) session.sync(saved);
    });
  } catch { /* ignore */ }

  return {
    session,
    ingest,
    control,
    dump,
    shotNow: () => shot('manual'),
    get buffers() { return store; },
  };
}

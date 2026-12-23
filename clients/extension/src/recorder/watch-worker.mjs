import {isWatchOrigin, originFromUrl} from './constants.mjs';
import {createSession, STATES} from './session.mjs';

export const WATCH_WINDOW_MS = 15 * 60 * 1000;

function bucketKey(tabId, origin) {
  return `${tabId}\0${origin}`;
}

/**
 * Service-worker watch-mode collector.
 * Sessions and buffers are keyed by tabId + origin; new keys start at needs_consent.
 * DOM/action appends happen only while capturing after consent. No screenshots.
 *
 * Explicit stop finishes the session: optional finishSession(dump) may strip and
 * persist a local recipe before buffers are discarded. Expiry/nav/tab-close still
 * discard without persisting (abandon paths).
 */
export function createWatchWorker({
  extensionId,
  tabs = globalThis.chrome?.tabs,
  now = Date.now,
  openRawSession,
  requiresRawSession = () => Boolean(openRawSession),
  finishSession = null,
} = {}) {
  const buckets = new Map();
  /** In-flight stop promises keyed by tabId+origin — survives discard so duplicate stop joins. */
  const stoppingByKey = new Map();

  function storageMode() {
    return requiresRawSession() ? 'mac-host' : 'memory';
  }

  function withStorage(result) {
    if (result == null || typeof result !== 'object') return result;
    return {...result, storage: storageMode()};
  }

  function allowSender(sender) {
    if (!extensionId || sender?.id !== extensionId) return null;
    if (!sender?.tab?.id) return null;
    const origin = originFromUrl(sender.url) || originFromUrl(sender.tab.url);
    if (!isWatchOrigin(origin)) return null;
    return {tabId: sender.tab.id, origin};
  }

  function bucketFor(tabId, origin) {
    const key = bucketKey(tabId, origin);
    let bucket = liveBucket(tabId, origin);
    if (!bucket) {
      bucket = {
        tabId,
        origin,
        expiresAt: Infinity,
        timer: null,
        session: createSession(STATES.NEEDS_CONSENT),
        rr: [],
        acts: [],
      };
      buckets.set(key, bucket);
    }
    return bucket;
  }

  function discard(bucket) {
    bucket.raw?.close();
    clearTimeout(bucket.timer);
    bucket.rr.length = 0;
    bucket.acts.length = 0;
    buckets.delete(bucketKey(bucket.tabId, bucket.origin));
  }

  function expire(bucket) {
    discard(bucket);
    broadcast(bucket.tabId, STATES.NEEDS_CONSENT);
  }

  function liveBucket(tabId, origin) {
    const bucket = buckets.get(bucketKey(tabId, origin));
    if (bucket && now() >= bucket.expiresAt) {
      expire(bucket);
      return undefined;
    }
    return bucket;
  }

  function forgetTab(tabId) {
    let found = false;
    for (const bucket of buckets.values()) {
      if (bucket.tabId === tabId) {
        discard(bucket);
        found = true;
      }
    }
    return found;
  }

  tabs?.onRemoved?.addListener(forgetTab);
  tabs?.onReplaced?.addListener((_added, removed) => forgetTab(removed));
  tabs?.onUpdated?.addListener((tabId, change) => {
    if ((change.status === 'loading' || change.url) && forgetTab(tabId)) {
      broadcast(tabId, STATES.NEEDS_CONSENT);
    }
  });

  function broadcast(tabId, state, killed = false) {
    if (!tabs?.sendMessage || tabId == null) return;
    const message = {watch: true, t: 'watch-state', state, ...(killed ? {killed: true} : {})};
    try { tabs.sendMessage(tabId, message)?.catch(() => {}); }
    catch { /* tab has no content script */ }
  }

  /** Session snapshot plus the kill mark, so the banner hides Resume. */
  function snapshotOf(bucket) {
    const snapshot = bucket.session.snapshot();
    return bucket.killed ? {...snapshot, killed: true} : snapshot;
  }

  /**
   * The panel's kill switch (E0 Finding C). Synchronous: every recording
   * session in every tab leaves capturing before this returns, so a capture
   * message handled after the kill is ignored, not stored or forwarded.
   * Captured data stays exactly where a pause leaves it (memory buffer or Mac
   * host session, same expiry, same Stop). A killed session never resumes;
   * recording again takes Stop and a fresh consent, as on a first start.
   * A consent still waiting for the Mac host is dropped (nothing was captured).
   */
  function kill() {
    for (const bucket of [...buckets.values()]) {
      if (bucket.stopping || bucket.killed) continue;
      const {state} = bucket.session;
      if (state === STATES.RECORDING || state === STATES.PAUSED) {
        bucket.session.pause();
        bucket.killed = true;
        broadcast(bucket.tabId, STATES.PAUSED, true);
      } else if (bucket.opening) {
        bucket.killed = true;
        expire(bucket);
      }
    }
  }

  /**
   * Stop leaves capturing immediately (before any await) so concurrent act/rr
   * are ignored. Duplicate stop joins the in-flight promise (even after the
   * bucket is discarded). Buffers are drained into a local dump and the bucket
   * is discarded before finishSession awaits, so the same session cannot
   * double-persist.
   */
  function stopAndMaybePersist(bucket, tabId) {
    const key = bucketKey(bucket.tabId, bucket.origin);
    if (stoppingByKey.has(key)) return stoppingByKey.get(key);
    if (bucket.stopping) return bucket.stopping;

    const priorState = bucket.session.state;
    // Leave recording/paused before the first await.
    bucket.session.sync(STATES.NEEDS_CONSENT);
    broadcast(tabId, STATES.NEEDS_CONSENT);

    const stopping = (async () => {
      let dump = {state: priorState, rr: [], acts: []};
      try {
        if (bucket.raw) {
          const data = await bucket.raw.drain();
          dump = {state: priorState, rr: data.rr || [], acts: data.acts || []};
        } else {
          dump = {
            state: priorState,
            rr: bucket.rr.slice(),
            acts: bucket.acts.slice(),
          };
        }
      } catch {
        dump = {state: priorState, rr: [], acts: []};
      }

      // Drop the live session before persisting so a second stop cannot re-drain.
      discard(bucket);

      let recipe = null;
      if (typeof finishSession === 'function' && (dump.acts.length > 0 || dump.rr.length > 0)) {
        try {
          recipe = await finishSession(dump);
        } catch {
          recipe = {stored: false, reason: 'persist-failed'};
        }
      }
      return {
        state: STATES.NEEDS_CONSENT,
        capturing: false,
        ...(recipe ? {recipe} : {}),
      };
    })().finally(() => {
      if (stoppingByKey.get(key) === stopping) stoppingByKey.delete(key);
    });

    stoppingByKey.set(key, stopping);
    bucket.stopping = stopping;
    return stopping;
  }

  function control(bucket, action, tabId) {
    if (action === 'accept' && bucket.session.state === STATES.NEEDS_CONSENT) {
      if (bucket.opening) return bucket.opening;
      bucket.expiresAt = now() + WATCH_WINDOW_MS;
      bucket.timer = setTimeout(() => expire(bucket), WATCH_WINDOW_MS);
      bucket.timer.unref?.();
      if (requiresRawSession()) {
        const lost = () => {
          if (buckets.get(bucketKey(tabId, bucket.origin)) === bucket) expire(bucket);
        };
        bucket.opening = Promise.resolve().then(async () => {
          if (liveBucket(tabId, bucket.origin) !== bucket) throw new Error('Consent ended');
          bucket.raw = openRawSession(bucket.expiresAt, lost);
          await bucket.raw.ready;
          if (liveBucket(tabId, bucket.origin) !== bucket) throw new Error('Consent ended');
          bucket.session.acceptConsent();
          broadcast(tabId, bucket.session.state);
          return bucket.session.snapshot();
        }).catch(() => {
          lost();
          if (bucket.killed) return {state: STATES.NEEDS_CONSENT, capturing: false};
          return {state: STATES.NEEDS_CONSENT, custodyUnavailable: true};
        });
        return bucket.opening;
      }
      bucket.session.acceptConsent();
    }
    else if (action === 'stop') {
      return stopAndMaybePersist(bucket, tabId);
    }
    else if (action === 'pause') bucket.session.pause();
    else if (action === 'resume' && !bucket.killed) bucket.session.resume();
    broadcast(tabId, bucket.session.state, bucket.killed);
    return snapshotOf(bucket);
  }

  function ingest(message, sender) {
    if (!message || message.watch !== true) return null;
    const allowed = allowSender(sender);
    if (!allowed) return withStorage({state: 'request_refused'});
    const {tabId, origin} = allowed;
    const bucket = bucketFor(tabId, origin);

    let result;
    if (message.t === 'watch-hello' || message.t === 'watch-state-request') {
      result = snapshotOf(bucket);
    } else if (message.t === 'watch-control') {
      if (sender.frameId !== 0) result = {state: 'request_refused'};
      else result = control(bucket, message.action, tabId);
    } else if (!bucket.session.capturing) {
      result = {state: bucket.session.state, ignored: true, ...(bucket.killed ? {killed: true} : {})};
    } else if (message.t === 'rr' && Array.isArray(message.events)) {
      if (bucket.raw) {
        result = bucket.raw.append('rr', message.events).then(() => ({ok: true}));
      } else {
        for (const event of message.events) bucket.rr.push(event);
        result = {ok: true};
      }
    } else if (message.t === 'act' && message.a) {
      if (bucket.raw) {
        result = bucket.raw.append('act', message.a).then(() => ({ok: true}));
      } else {
        bucket.acts.push(message.a);
        result = {ok: true};
      }
    } else {
      result = null;
    }

    if (result && typeof result.then === 'function') return result.then(withStorage);
    return withStorage(result);
  }

  function dump(tabId, origin) {
    const bucket = liveBucket(tabId, origin);
    if (!bucket) return {state: STATES.NEEDS_CONSENT, rr: [], acts: []};
    if (bucket.raw) {
      return bucket.raw.drain().then(data => {
        if (liveBucket(tabId, origin) !== bucket) return {state: STATES.NEEDS_CONSENT, rr: [], acts: []};
        return {state: bucket.session.state, rr: data.rr, acts: data.acts};
      });
    }
    const out = {
      state: bucket.session.state,
      rr: bucket.rr.slice(),
      acts: bucket.acts.slice(),
    };
    bucket.rr = [];
    bucket.acts = [];
    return out;
  }

  return {
    ingest,
    kill,
    dump,
    bucketFor,
    get buckets() { return buckets; },
  };
}

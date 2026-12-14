import {isWatchOrigin, originFromUrl} from './constants.mjs';
import {createSession, STATES} from './session.mjs';

function bucketKey(tabId, origin) {
  return `${tabId}\0${origin}`;
}

/**
 * Service-worker watch-mode collector.
 * Sessions and buffers are keyed by tabId + origin; new keys start at needs_consent.
 * DOM/action appends happen only while capturing after consent. No screenshots.
 */
export function createWatchWorker({
  extensionId,
  tabs = globalThis.chrome?.tabs,
} = {}) {
  const buckets = new Map();

  function allowSender(sender) {
    if (!extensionId || sender?.id !== extensionId) return null;
    if (!sender?.tab?.id) return null;
    const origin = originFromUrl(sender.url) || originFromUrl(sender.tab.url);
    if (!isWatchOrigin(origin)) return null;
    return {tabId: sender.tab.id, origin};
  }

  function bucketFor(tabId, origin) {
    const key = bucketKey(tabId, origin);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        session: createSession(STATES.NEEDS_CONSENT),
        rr: [],
        acts: [],
      };
      buckets.set(key, bucket);
    }
    return bucket;
  }

  function broadcast(tabId, state) {
    if (!tabs?.sendMessage || tabId == null) return;
    try { tabs.sendMessage(tabId, {watch: true, t: 'watch-state', state}); }
    catch { /* tab has no content script */ }
  }

  function control(bucket, action, tabId) {
    if (action === 'accept') bucket.session.acceptConsent();
    else if (action === 'pause') bucket.session.pause();
    else if (action === 'resume') bucket.session.resume();
    broadcast(tabId, bucket.session.state);
    return bucket.session.snapshot();
  }

  function ingest(message, sender) {
    if (!message || message.watch !== true) return null;
    const allowed = allowSender(sender);
    if (!allowed) return {state: 'request_refused'};
    const {tabId, origin} = allowed;
    const bucket = bucketFor(tabId, origin);

    if (message.t === 'watch-hello' || message.t === 'watch-state-request') {
      return bucket.session.snapshot();
    }
    if (message.t === 'watch-control') {
      if (sender.frameId !== 0) return {state: 'request_refused'};
      return control(bucket, message.action, tabId);
    }
    if (!bucket.session.capturing) return {state: bucket.session.state, ignored: true};
    if (message.t === 'rr' && Array.isArray(message.events)) {
      for (const event of message.events) bucket.rr.push(event);
      return {ok: true};
    }
    if (message.t === 'act' && message.a) {
      bucket.acts.push(message.a);
      return {ok: true};
    }
    return null;
  }

  function dump(tabId, origin) {
    const bucket = buckets.get(bucketKey(tabId, origin));
    if (!bucket) return {state: STATES.NEEDS_CONSENT, rr: [], acts: []};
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
    dump,
    bucketFor,
    get buckets() { return buckets; },
  };
}

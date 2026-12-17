import {FIXTURE_PATH} from '../executor/fill.mjs';

const path = '/workspace/synthetic-fill';

export function createFillWorker({extensionOrigin, extensionId, allowedPanel, tabs, storage, api}) {
  const fixtureURL = extensionOrigin + FIXTURE_PATH;
  let fixture = null;
  let tabId;
  let draft = null;
  let generation = 0;
  let nextId = 0;
  let busy = false;
  let stopped = false;
  let state = 'available';
  const pending = new Map();

  function connect(port) {
    const sender = port.sender;
    if (port.name !== 'synthetic-fill-fixture' || sender?.id !== extensionId || sender.url !== fixtureURL ||
        sender.frameId !== 0 || sender.tab?.id == null || sender.tab.id !== tabId || fixture) return;
    fixture = port;
    port.onMessage.addListener(({id, result}) => pending.get(id)?.(result));
    port.onDisconnect.addListener(() => {
      if (fixture !== port) return;
      fixture = null;
      if (state !== 'killed') state = busy ? 'unknown' : 'available';
      draft = null;
      generation++;
      for (const finish of pending.values()) finish(null);
    });
  }

  function rpc(port, command) {
    const id = ++nextId;
    return new Promise(resolve => {
      const finish = result => {
        clearTimeout(timer);
        pending.delete(id);
        resolve(result);
      };
      const timer = setTimeout(() => finish(null), 3500);
      pending.set(id, finish);
      try { port.postMessage({id, ...command}); } catch { finish(null); }
    });
  }

  async function request(message, sender) {
    if (!allowedPanel(sender)) return {state: 'refused'};
    const {action} = message;
    if (action === 'kill') {
      stopped = true;
      generation++;
      draft = null;
      state = 'killed';
      try {
        fixture?.postMessage({command: 'kill'});
      } finally {
        await storage.set({syntheticFillKilled: true});
      }
      return {state};
    }
    const saved = await storage.get('syntheticFillKilled');
    if (stopped || saved.syntheticFillKilled) return {state: 'killed'};
    if (action === 'pause' || action === 'takeover') {
      generation++;
      draft = null;
      state = action === 'pause' ? 'paused' : 'manual';
      fixture?.postMessage({command: 'pause'});
      return {state};
    }
    if (action === 'probe') {
      if (!await api(path)) return {state: 'disabled'};
      return {state, draft};
    }
    if (busy) return {state: 'refused'};
    busy = true;
    const epoch = generation;
    try {
      if (action === 'open') {
        if (!await api(path) || generation !== epoch) return {state: 'disabled'};
        if (!fixture) {
          const tab = await tabs.create({url: 'about:blank', active: true});
          if (generation !== epoch || stopped) return {state};
          tabId = tab.id;
          await tabs.update(tabId, {url: fixtureURL});
          state = 'fixture_open';
          return {state};
        }
        const observation = await rpc(fixture, {command: 'observe'});
        if (!observation || generation !== epoch) return {state: 'refused'};
        const result = await api(path, {action: 'propose', observation});
        if (generation !== epoch) return {state};
        draft = result?.draft ?? null;
        if (draft) draft.scriptDigest = observation.script_digest;
        state = result?.state ?? 'refused';
        return {state, draft};
      }

      if (!draft || draft.revisionId !== message.revisionId || draft.payloadHash !== message.payloadHash ||
          !['approve', 'save', 'reject', 'retry'].includes(action)) return {state: 'refused'};
      const selectedDraft = draft;
      const binding = {revision_id: draft.revisionId, payload_hash: draft.payloadHash};
      if (action === 'save' || action === 'reject') {
        const result = await api(path, action === 'save' ?
          {action: 'edit', ...binding, values: message.values} : {action, ...binding});
        if (generation !== epoch) return {state};
        draft = result?.draft ?? null;
        state = result?.state ?? 'refused';
        return {state, draft};
      }
      const port = fixture;
      if (!port) return {state: 'refused'};
      const observation = await rpc(port, {command: 'observe', draft: selectedDraft});
      if (!observation || generation !== epoch) return {state: 'refused'};
      const result = await api(path, {action, ...binding, observation});
      const grant = result?.grant;
      if (!grant) return {state: 'refused'};
      const performed = generation === epoch ?
        await rpc(port, {command: 'run', grant, revisionId: selectedDraft.revisionId, payloadHash: selectedDraft.payloadHash}) :
        'failed';
      const status = ['failed', 'succeeded'].includes(performed) ? performed : 'unknown';
      const receipt = await api(path, {action: 'receipt', ...binding, operation_id: grant.operation_id,
        attempt: grant.attempt, request_hash: grant.request_hash, status});
      if (generation !== epoch) return {state};
      state = receipt?.state ?? 'unknown';
      if (state !== 'failed') draft = null;
      return {state, draft};
    } finally {
      busy = false;
    }
  }

  return {connect, request};
}

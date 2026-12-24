import {FIXTURE_PATH} from '../executor/fill.mjs';

const path = '/workspace/synthetic-fill';
const pendingKey = 'syntheticFillPending';

/**
 * onKill runs synchronously inside the panel's kill, before any await, so the
 * same click also stops watch-mode capture (E0 Finding C).
 */
export function createFillWorker({extensionOrigin, extensionId, allowedPanel, tabs, storage, api, rpcTimeout = 3500,
  onKill = null}) {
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
      const timer = setTimeout(() => finish(null), rpcTimeout);
      pending.set(id, finish);
      try { port.postMessage({id, ...command}); } catch { finish(null); }
    });
  }

  async function recover(binding) {
    const result = await api(path, {action: 'reconcile', ...binding});
    if (['succeeded', 'failed', 'unknown', 'pending'].includes(result?.state)) {
      await storage.remove(pendingKey);
      return result.state;
    }
    return null;
  }

  async function expire(grant, binding) {
    await new Promise(resolve => setTimeout(resolve, Math.max(0, grant.deadline_ms - Date.now() + 1)));
    return recover(binding);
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
        try {
          onKill?.();
        } finally {
          fixture?.postMessage({command: 'kill'});
        }
      } finally {
        await storage.set({syntheticFillKilled: true});
      }
      return {state};
    }
    const saved = await storage.get(['syntheticFillKilled', pendingKey]);
    if (stopped || saved.syntheticFillKilled) {
      if (action === 'probe' && !busy && saved[pendingKey]) await recover(saved[pendingKey]);
      return {state: 'killed'};
    }
    if (action === 'pause' || action === 'takeover') {
      generation++;
      draft = null;
      state = action === 'pause' ? 'paused' : 'manual';
      fixture?.postMessage({command: 'pause'});
      return {state};
    }
    if (action === 'probe') {
      if (!await api(path)) return {state: 'disabled'};
      if (!busy && saved[pendingKey]) {
        const recovered = await recover(saved[pendingKey]);
        if (recovered && recovered !== 'pending') state = recovered;
      }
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
      if (!port || (saved[pendingKey] && !await recover(saved[pendingKey]))) return {state: 'refused'};
      const observation = await rpc(port, {command: 'observe', draft: selectedDraft});
      if (!observation || generation !== epoch) return {state: 'refused'};
      await storage.set({[pendingKey]: binding});
      if (generation !== epoch) {
        await storage.remove(pendingKey);
        return {state};
      }
      const result = await api(path, {action, ...binding, observation});
      const grant = result?.grant;
      if (!grant) {
        // A refused or lost response cannot authorize browser work. Keep the
        // binding when the server cannot confirm the operation is settled.
        await recover(binding);
        return {state: 'refused'};
      }
      const performed = generation === epoch ?
        await rpc(port, {command: 'run', grant, revisionId: selectedDraft.revisionId, payloadHash: selectedDraft.payloadHash}) :
        'failed';
      let outcome;
      if (performed === null) {
        // The fixture may still be executing or may receive the grant late.
        // Stop it and let the grant expire before settling the ledger.
        try { port.postMessage({command: 'pause'}); } catch { /* Disconnected fixture. */ }
        outcome = await expire(grant, binding);
      } else {
        const status = ['failed', 'succeeded'].includes(performed) ? performed : 'unknown';
        const receipt = await api(path, {action: 'receipt', ...binding, operation_id: grant.operation_id,
          attempt: grant.attempt, request_hash: grant.request_hash, status});
        if (receipt?.state) {
          await storage.remove(pendingKey);
          outcome = receipt.state;
        } else {
          outcome = await expire(grant, binding);
        }
      }
      if (generation !== epoch) return {state};
      state = outcome ?? 'unknown';
      if (state !== 'failed') draft = null;
      return {state, draft};
    } finally {
      busy = false;
    }
  }

  /** Read-only: Kill, Pause or Take over is in force (the G1 spine relay stays stopped). */
  function halted() {
    return stopped || state === 'killed' || state === 'paused' || state === 'manual';
  }

  return {connect, request, halted};
}

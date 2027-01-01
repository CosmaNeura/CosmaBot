import {FIXTURE_PATH, FIXTURE_FIELDS} from '../executor/fill.mjs';
import {ProposeFillAnswer, SYNTHETIC_FILL_DRAFT} from '../recipes/propose-fill.mjs';

const path = '/workspace/synthetic-fill';
const pendingKey = 'syntheticFillPending';
const LAPTOP_PATH = 'laptop';

/** First Stop in a pairing session is practice; later Stops are scored until Kill. */
export const PRACTICE_CONSUMED_KEY = 'syntheticFillPracticeConsumed';

/**
 * Build run_start / run_complete meta from session storage.
 * @param {Record<string, unknown>} [saved]
 */
export function laptopRunMetaFromSession(saved = {}) {
  return {scored: saved?.[PRACTICE_CONSUMED_KEY] === true};
}

/**
 * Take the meta for this Stop and advance practice → scored for the next one.
 * Only call when a recipe was actually stored.
 * @param {{get(keys: string|string[]): Promise<object>, set(values: object): Promise<void>}} storage
 */
export async function takeLaptopRunMeta(storage) {
  const saved = await storage.get([PRACTICE_CONSUMED_KEY]);
  const meta = laptopRunMetaFromSession(saved);
  if (meta.scored !== true) {
    await storage.set({[PRACTICE_CONSUMED_KEY]: true});
  }
  return meta;
}

/** Kill / new session: the next Stop is practice again. */
export async function clearLaptopPracticeMark(storage) {
  try {
    await storage.remove?.(PRACTICE_CONSUMED_KEY);
  } catch {
    /* storage clear must not block kill */
  }
}

/**
 * After persistWatchDump: pass runMeta into afterPersist.
 * Consumes the practice mark only when result.stored is true. A storage failure
 * falls back to scored:false without skipping the proposal/ticket request.
 * @param {{stored?: boolean}} result
 * @param {object} store
 * @param {{
 *   desktopPairing: boolean,
 *   storage: {get(keys: string|string[]): Promise<object>, set(values: object): Promise<void>},
 *   afterPersist: (result: object, store: object, runMeta?: object) => unknown,
 *   takeMeta?: typeof takeLaptopRunMeta,
 * }} options
 */
export async function scheduleLaptopAfterPersist(result, store, {
  desktopPairing,
  storage,
  afterPersist,
  takeMeta = takeLaptopRunMeta,
}) {
  let runMeta = {scored: false};
  if (desktopPairing === true && result?.stored === true) {
    try {
      runMeta = await takeMeta(storage);
    } catch {
      runMeta = {scored: false};
    }
  }
  return afterPersist(result, store, runMeta);
}

/** Bounded wait for laptop fill run and read-back (Mac form replies can exceed 3.5s). */
export const LAPTOP_FILL_RPC_TIMEOUT_MS = 12_000;

/**
 * Fill RPC stage log. Request id, step, elapsed only — never field values or PHI.
 */
export class FillRpcLog {
  static write(event, fields = {}, sink = FillRpcLog.defaultSink) {
    const line = Object.freeze({
      scope: 'laptop-fill-rpc',
      event,
      t: Date.now(),
      ...fields,
    });
    try {
      sink(line);
    } catch {
      /* logging must never break the fill path */
    }
    return line;
  }

  static defaultSink(line) {
    console.info(JSON.stringify(line));
  }
}

/**
 * onKill runs synchronously inside the panel's kill, before any await, so the
 * same click also stops watch-mode capture (E0 Finding C).
 *
 * laptopPath: when true (desktop pairing build), the Stop→propose_fill path
 * owns approval and fill locally. It never calls /workspace/synthetic-fill.
 *
 * fillRpcTimeout: longer bounded wait used only for the laptop fill run and
 * post-fill read-back. Observe requests keep rpcTimeout (3.5s default).
 */
export function createFillWorker({extensionOrigin, extensionId, allowedPanel, tabs, storage, api, rpcTimeout = 3500,
  fillRpcTimeout = LAPTOP_FILL_RPC_TIMEOUT_MS, onKill = null, laptopPath = false, log,
  windows = null} = {}) {
  const fixtureURL = extensionOrigin + FIXTURE_PATH;
  let fixture = null;
  let tabId;
  let draft = null;
  let generation = 0;
  let nextId = 0;
  let fillSeq = 0;
  let busy = false;
  let stopped = false;
  let state = 'available';
  let localRevision = 0;
  const pending = new Map();
  /** Settled laptop draft revisions: a repeated Approve for the same revision is refused. */
  const consumedRevisions = new Set();
  const sink = typeof log === 'function' ? log : FillRpcLog.defaultSink;

  function connect(port) {
    const sender = port.sender;
    if (port.name !== 'synthetic-fill-fixture' || sender?.id !== extensionId || sender.url !== fixtureURL ||
        sender.frameId !== 0 || sender.tab?.id == null || sender.tab.id !== tabId || fixture) return;
    fixture = port;
    port.onMessage.addListener((message) => {
      // Form-side state logs are laptop/pairing-on only — pairing-off stays a no-op.
      if (laptopPath && message && message.id == null && typeof message.event === 'string') {
        FillRpcLog.write(message.event, {
          busy: message.busy === true,
          stopped: message.stopped === true,
          ...(typeof message.reason === 'string' ? {reason: message.reason} : {}),
          ...(typeof message.outcome === 'string' ? {outcome: message.outcome} : {}),
        }, sink);
        return;
      }
      const {id, result} = message ?? {};
      pending.get(id)?.(result);
    });
    port.onDisconnect.addListener(() => {
      if (fixture !== port) return;
      fixture = null;
      if (state !== 'killed') state = busy ? 'unknown' : 'available';
      draft = null;
      generation++;
      for (const finish of pending.values()) finish(null);
    });
  }

  /** Laptop path only: reset form in-progress after a fill RPC timeout. */
  function abandonFormFill(port, reason, step) {
    if (laptopPath !== true) return;
    try {
      port?.postMessage({command: 'reset'});
    } catch {
      /* disconnected fixture */
    }
    FillRpcLog.write('fill_form_reset', {reason, step}, sink);
  }

  function rpc(port, command, timeoutMs = rpcTimeout, step = null) {
    const id = ++nextId;
    const started = Date.now();
    if (step) {
      FillRpcLog.write('fill_rpc_request', {
        requestId: id,
        step,
        timeoutMs,
      }, sink);
    }
    return new Promise(resolve => {
      let timedOut = false;
      const finish = result => {
        clearTimeout(timer);
        pending.delete(id);
        if (step) {
          const elapsedMs = Date.now() - started;
          FillRpcLog.write(timedOut ? 'fill_rpc_timeout' : 'fill_rpc_done', {
            requestId: id,
            step,
            elapsedMs,
          }, sink);
        }
        resolve(result);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        finish(null);
      }, timeoutMs);
      pending.set(id, finish);
      try { port.postMessage({id, ...command}); } catch { finish(null); }
    });
  }

  function reply(extra = {}) {
    return laptopPath ? {state, draft, path: LAPTOP_PATH, ...extra} : {state, draft, ...extra};
  }

  function refuse(reason, extra = {}) {
    // fill_refused console lines are laptop/pairing-on only.
    if (laptopPath === true) {
      FillRpcLog.write('fill_refused', {reason, busy, stopped}, sink);
    }
    return laptopPath
      ? {state: 'refused', path: LAPTOP_PATH, ...extra}
      : {state: 'refused', ...extra};
  }

  function buildLaptopDraft(values, before = {}) {
    localRevision += 1;
    return {
      revisionId: `laptop-rev-${localRevision}`,
      payloadHash: `laptop-hash-${localRevision}`,
      path: LAPTOP_PATH,
      fields: Object.entries(FIXTURE_FIELDS).map(([slot, meta]) => ({
        slot,
        target: meta.target,
        verb: meta.verb,
        before: typeof before[slot] === 'string' ? before[slot] : '',
        after: values[slot],
        source: 'Laptop model',
      })),
    };
  }

  /**
   * Spine calls this after model.propose_fill settles. Pairing-off builds never
   * enable laptopPath, so live users keep the server path only.
   * Pause / Take over / Kill / stopped hold until Open: never overwrite those states.
   */
  async function acceptLaptopProposal(outcome) {
    if (laptopPath !== true) return;
    if (stopped || state === 'killed' || state === 'paused' || state === 'manual') {
      draft = null;
      return;
    }
    if (outcome?.state === 'ok' && outcome.values) {
      draft = buildLaptopDraft(outcome.values);
      state = 'ready';
      return;
    }
    draft = null;
    state = 'no_proposal';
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

  /** Laptop path only: focus the invented-form tab so a background tab can reply in time. */
  async function activateFixtureTab() {
    if (laptopPath !== true || tabId == null || typeof tabs?.update !== 'function') return;
    try {
      await tabs.update(tabId, {active: true});
      if (typeof tabs.get === 'function' && windows && typeof windows.update === 'function') {
        const tab = await tabs.get(tabId);
        if (tab?.windowId != null) await windows.update(tab.windowId, {focused: true});
      }
      // No tabId in the log (L2) — activation event only.
      FillRpcLog.write('fill_tab_activated', {}, sink);
    } catch {
      /* activation is best-effort; fill still proceeds */
    }
  }

  async function openLaptopFixture(epoch) {
    if (!fixture) {
      const tab = await tabs.create({url: 'about:blank', active: true});
      if (generation !== epoch || stopped) return reply();
      tabId = tab.id;
      await tabs.update(tabId, {url: fixtureURL});
      // A held valid proposal must show Approve again once the form is opened.
      state = draft?.fields?.length ? 'ready' : 'fixture_open';
      return reply();
    }
    if (draft?.fields?.length) {
      state = 'ready';
      return reply();
    }
    state = 'fixture_open';
    return reply();
  }

  async function approveLaptop(epoch, selectedDraft) {
    const port = fixture;
    if (!port) return refuse('no_fixture');
    // L1: a matched/mismatch revision cannot be Approved again.
    if (consumedRevisions.has(selectedDraft.revisionId)) {
      return refuse('consumed');
    }
    const observation = await rpc(port, {command: 'observe'});
    if (!observation || generation !== epoch) return reply();
    const fields = selectedDraft.fields.map((field) => ({
      ...field,
      before: typeof observation.before?.[field.slot] === 'string' ? observation.before[field.slot] : '',
    }));
    for (const field of fields) {
      if (!ProposeFillAnswer.allowsEdit(field.slot, field.after)) {
        draft = null;
        state = 'no_proposal';
        return reply();
      }
    }
    const localDraft = {...selectedDraft, fields};
    const checked = await rpc(port, {command: 'observe', draft: localDraft});
    if (!checked || generation !== epoch) {
      return refuse('observe_mismatch');
    }
    const grant = {
      operation_id: `laptop-op-${localRevision}-${epoch}-${++fillSeq}`,
      attempt: 1,
      request_hash: selectedDraft.payloadHash,
      deadline_ms: Date.now() + 30_000,
      intent: {
        document: observation.document,
        encounter: observation.encounter,
        button: null,
        fields,
        script_digest: null,
      },
    };
    await activateFixtureTab();
    const performed = generation === epoch
      ? await rpc(port, {
        command: 'run',
        grant,
        revisionId: selectedDraft.revisionId,
        payloadHash: selectedDraft.payloadHash,
      }, fillRpcTimeout, 'fill_run')
      : 'failed';
    if (generation !== epoch) return reply();
    if (performed !== 'succeeded') {
      // Timed out or abandoned: reset form busy/stopped so the next Approve can fill.
      if (performed === null) {
        abandonFormFill(port, 'fill_rpc_timeout', 'fill_run');
      }
      state = performed === 'failed' ? 'failed' : 'unknown';
      return reply();
    }
    // Read-back uses the same longer bound so a slow form after a successful
    // fill is not mistaken for "Fill interrupted". Observe before run stays
    // on rpcTimeout (3.5s); only this post-fill read-back uses fillRpcTimeout.
    const afterObs = await rpc(port, {command: 'observe'}, fillRpcTimeout, 'fill_readback');
    if (!afterObs || generation !== epoch) {
      if (afterObs === null) {
        abandonFormFill(port, 'fill_rpc_timeout', 'fill_readback');
      }
      state = 'unknown';
      return reply();
    }
    const readback = fields.map((field) => ({
      slot: field.slot,
      target: field.target,
      verb: field.verb,
      before: field.before,
      after: typeof afterObs.before?.[field.slot] === 'string' ? afterObs.before[field.slot] : '',
      source: 'Laptop model',
    }));
    const match = readback.every((field, index) => field.after === fields[index].after);
    draft = {...selectedDraft, fields: readback};
    state = match ? 'matched' : 'mismatch';
    consumedRevisions.add(selectedDraft.revisionId);
    return reply();
  }

  async function editLaptop(message, selectedDraft) {
    const values = message.values;
    if (!Array.isArray(values) || values.length !== selectedDraft.fields.length) {
      draft = null;
      state = 'refused';
      FillRpcLog.write('fill_refused', {reason: 'edit_length', busy, stopped}, sink);
      return reply();
    }
    const next = {};
    for (const [index, field] of selectedDraft.fields.entries()) {
      const value = values[index];
      if (!ProposeFillAnswer.allowsEdit(field.slot, value)) {
        draft = null;
        state = 'refused';
        FillRpcLog.write('fill_refused', {reason: 'edit_not_allowed', busy, stopped}, sink);
        return reply();
      }
      next[field.slot] = value;
    }
    // Refuse unknown keys by requiring both slots and no extras via FIXTURE_FIELDS.
    if (!Object.hasOwn(next, 'slot_subject') || !Object.hasOwn(next, 'slot_category')) {
      draft = null;
      state = 'refused';
      FillRpcLog.write('fill_refused', {reason: 'edit_slots', busy, stopped}, sink);
      return reply();
    }
    if (!SYNTHETIC_FILL_DRAFT.slot_subject.includes(next.slot_subject) ||
        !SYNTHETIC_FILL_DRAFT.slot_category.includes(next.slot_category)) {
      draft = null;
      state = 'refused';
      FillRpcLog.write('fill_refused', {reason: 'edit_value', busy, stopped}, sink);
      return reply();
    }
    draft = buildLaptopDraft(next, Object.fromEntries(
      selectedDraft.fields.map((field) => [field.slot, field.before]),
    ));
    state = 'ready';
    return reply();
  }

  async function request(message, sender) {
    if (!allowedPanel(sender)) return refuse('bad_sender');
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
        // Practice mark is laptop/pairing-on only.
        if (laptopPath === true) await clearLaptopPracticeMark(storage);
      }
      return reply();
    }
    const saved = await storage.get(['syntheticFillKilled', pendingKey]);
    if (stopped || saved.syntheticFillKilled) {
      if (!laptopPath && action === 'probe' && !busy && saved[pendingKey]) await recover(saved[pendingKey]);
      state = 'killed';
      return reply();
    }
    if (action === 'pause' || action === 'takeover') {
      generation++;
      draft = null;
      state = action === 'pause' ? 'paused' : 'manual';
      fixture?.postMessage({command: 'pause'});
      return reply();
    }
    if (action === 'probe') {
      if (laptopPath) return reply();
      if (!await api(path)) return {state: 'disabled'};
      if (!busy && saved[pendingKey]) {
        const recovered = await recover(saved[pendingKey]);
        if (recovered && recovered !== 'pending') state = recovered;
      }
      return {state, draft};
    }
    if (busy) return refuse('worker_busy');
    busy = true;
    const epoch = generation;
    try {
      if (action === 'open') {
        if (laptopPath) return await openLaptopFixture(epoch);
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
        if (!observation || generation !== epoch) return refuse('observe_failed');
        const result = await api(path, {action: 'propose', observation});
        if (generation !== epoch) return {state};
        draft = result?.draft ?? null;
        if (draft) draft.scriptDigest = observation.script_digest;
        state = result?.state ?? 'refused';
        return {state, draft};
      }

      if (laptopPath) {
        if (!draft || draft.revisionId !== message.revisionId || draft.payloadHash !== message.payloadHash ||
            !['approve', 'save', 'reject'].includes(action)) {
          return refuse('needs_fresh_approval');
        }
        const selectedDraft = draft;
        if (action === 'reject') {
          draft = null;
          state = 'rejected';
          return reply();
        }
        if (action === 'save') return await editLaptop(message, selectedDraft);
        return await approveLaptop(epoch, selectedDraft);
      }

      if (!draft || draft.revisionId !== message.revisionId || draft.payloadHash !== message.payloadHash ||
          !['approve', 'save', 'reject', 'retry'].includes(action)) return refuse('needs_fresh_approval');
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
      if (!port || (saved[pendingKey] && !await recover(saved[pendingKey]))) return refuse('no_fixture');
      const observation = await rpc(port, {command: 'observe', draft: selectedDraft});
      if (!observation || generation !== epoch) return refuse('observe_failed');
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
        return refuse('no_grant');
      }
      // Pairing-off: no tab focus and no form reset (strict no-op vs main).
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

  return {connect, request, halted, acceptLaptopProposal};
}

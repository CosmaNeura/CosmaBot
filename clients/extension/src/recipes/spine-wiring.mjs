/**
 * Service-worker wiring for the G1 spine: stored recipe -> runtime host relay,
 * and the fill Kill / Pause / Take over / sign-out stop for it.
 * Pure (chrome objects are injected) so it is tested with the real fill worker.
 *
 * "Pause" is the approval panel's fill Pause. A recorder pause cannot apply: a
 * recipe exists only after Stop.
 */
import {createRuntimeHostRelay} from './host-relay.mjs';

const KILLED_KEY = 'syntheticFillKilled';
const HALTING_ACTIONS = Object.freeze(['kill', 'pause', 'takeover']);

/**
 * @param {{
 *   enabled: boolean,
 *   runtime: {connectNative(name: string): any},
 *   fill: {halted(): boolean},
 *   storage: {get(keys: string|string[]): Promise<object>},
 *   timeoutMs?: number,
 * }} options
 */
export function createSpineWiring({enabled, runtime, fill, storage, timeoutMs}) {
  // Counts halting fill messages still being handled, so a send that starts
  // before the fill worker records "paused" still sees the halt.
  let haltsPending = 0;
  let last = {state: enabled === true ? 'idle' : 'disabled'};

  async function isHalted() {
    if (haltsPending > 0 || fill.halted()) return true;
    const saved = await storage.get(KILLED_KEY);
    return saved?.[KILLED_KEY] === true;
  }

  const relay = createRuntimeHostRelay({runtime, enabled: enabled === true, isHalted, timeoutMs});

  /**
   * After persistWatchDump. Never changes `result`; with the flag off it does nothing.
   * @returns {Promise<object>|null} the send, for tests; the worker does not await it.
   */
  function afterPersist(result, store) {
    if (enabled !== true) return null;
    if (result?.stored !== true || typeof result.id !== 'string') return null;
    const sending = (async () => {
      const rows = await store.list();
      const row = rows.find(candidate => candidate.id === result.id);
      if (!row) return {state: 'refused'};
      return relay.sendRecipe(row.recipe, row.id);
    })().catch(() => ({state: 'host_error'})).then(outcome => {
      last = outcome;
      return outcome;
    });
    return sending;
  }

  /**
   * Run a fill request. Kill, Pause, Take over and sign-out stop the relay first,
   * synchronously, before the fill worker handles them (even before its sender check).
   * @param {{action?: string}} message
   * @param {{signOut?: boolean}} context
   * @param {() => Promise<any>} run
   */
  async function guardFill(message, context, run) {
    const halting = context?.signOut === true || HALTING_ACTIONS.includes(message?.action);
    if (!halting) return run();
    haltsPending++;
    relay.stop();
    try {
      return await run();
    } finally {
      haltsPending--;
    }
  }

  return {
    afterPersist,
    guardFill,
    relay,
    /** Last send outcome (state and ticket id only). */
    status: () => ({...last}),
  };
}

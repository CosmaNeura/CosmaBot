/**
 * Service-worker wiring for the G1 spine: stored recipe -> runtime host relay,
 * and the fill Kill / Pause / Take over / sign-out stop for it.
 * Pure (chrome objects are injected) so it is tested with the real fill worker.
 *
 * "Pause" is the approval panel's fill Pause. A recorder pause cannot apply: a
 * recipe exists only after Stop.
 *
 * CB-PROTO-2 starts model.propose_fill after the recipe is stored, then
 * model.infer only after the proposal settles. The proposal outcome feeds
 * local approval state; the ticket always follows afterward.
 */
import {createRuntimeHostRelay} from './host-relay.mjs';
import {createProposeFillRelay} from './propose-fill.mjs';

const KILLED_KEY = 'syntheticFillKilled';
const HALTING_ACTIONS = Object.freeze(['kill', 'pause', 'takeover']);
const PROPOSAL_KEY = 'syntheticFillLaptopProposal';

/**
 * @param {{
 *   enabled: boolean,
 *   runtime: {connectNative(name: string): any},
 *   fill: {halted(): boolean, acceptLaptopProposal?: (outcome: object) => void | Promise<void>},
 *   storage: {get(keys: string|string[]): Promise<object>, set?: (values: object) => Promise<void>},
 *   timeoutMs?: number,
 * }} options
 */
export function createSpineWiring({enabled, runtime, fill, storage, timeoutMs}) {
  // Counts halting fill messages still being handled, so a send that starts
  // before the fill worker records "paused" still sees the halt.
  let haltsPending = 0;
  let last = {state: enabled === true ? 'idle' : 'disabled'};
  let lastProposal = {state: enabled === true ? 'idle' : 'disabled'};

  async function isHalted() {
    if (haltsPending > 0 || fill.halted()) return true;
    const saved = await storage.get(KILLED_KEY);
    return saved?.[KILLED_KEY] === true;
  }

  const relay = createRuntimeHostRelay({runtime, enabled: enabled === true, isHalted, timeoutMs});
  const proposeRelay = createProposeFillRelay({
    runtime, enabled: enabled === true, isHalted, timeoutMs,
  });

  let proposalRunId = 0;

  async function publishProposal(outcome) {
    // Monotonic run id so identical model answers still fire storage onChanged.
    const published = Object.freeze({...outcome, runId: ++proposalRunId});
    lastProposal = published;
    if (typeof fill.acceptLaptopProposal === 'function') {
      await fill.acceptLaptopProposal(published);
    }
    if (typeof storage.set === 'function') {
      await storage.set({[PROPOSAL_KEY]: published});
    }
  }

  /**
   * After persistWatchDump. Never changes `result`; with the flag off it does nothing.
   * Starts model.propose_fill first, then model.infer. The ticket always follows
   * once the proposal settles (ok, refused, timeout, or error), so a single local
   * model never serves the ticket ahead of the proposal.
   * @returns {Promise<object>|null} the ticket send, for tests; the worker does not await it.
   */
  function afterPersist(result, store) {
    if (enabled !== true) return null;
    if (result?.stored !== true || typeof result.id !== 'string') return null;
    const sending = (async () => {
      const rows = await store.list();
      const row = rows.find(candidate => candidate.id === result.id);
      if (!row) return {state: 'refused'};
      // Proposal first. Kill/Pause still stops open ports. Proposal failures are
      // published locally and never rewrite a recorded ticket outcome.
      let proposalOutcome;
      try {
        proposalOutcome = await proposeRelay.sendProposal(row.recipe, row.id);
      } catch {
        proposalOutcome = {state: 'host_error'};
      }
      try {
        await publishProposal(proposalOutcome);
      } catch {
        /* session publish errors must not block or rewrite the ticket */
      }
      const ticketOutcome = await relay.sendRecipe(row.recipe, row.id);
      last = ticketOutcome;
      return ticketOutcome;
    })().catch(() => ({state: 'host_error'})).then(outcome => {
      last = outcome;
      return outcome;
    });
    return sending;
  }

  /**
   * Run a fill request. Kill, Pause and Take over stop the relay first,
   * synchronously, before the fill worker handles them (even before its sender
   * check, so it errs toward stopping). Sign-out reaches the fill worker as Pause.
   * @param {{action?: string}} message
   * @param {() => Promise<any>} run
   */
  async function guardFill(message, run) {
    const halting = HALTING_ACTIONS.includes(message?.action);
    if (!halting) return run();
    haltsPending++;
    relay.stop();
    proposeRelay.stop();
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
    proposeRelay,
    /** Last ticket send outcome (state and ticket id only). */
    status: () => ({...last}),
    /** Last propose-fill outcome (tests). */
    proposalStatus: () => ({...lastProposal}),
  };
}

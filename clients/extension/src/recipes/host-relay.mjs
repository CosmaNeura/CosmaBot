/**
 * Recipe -> desktop runtime host over native messaging (G1 Finding A).
 * Off unless enabled. Sends only hostRecipeMetadata output, one port per recipe,
 * and returns only a state and the ticket id: the model text stays here.
 */
import {hostRecipeMetadata, isHostRecipeId} from './host-metadata.mjs';

/** Must equal HOST_NAME in clients/desktop/runtime-host/constants.mjs (parity test). */
export const RUNTIME_HOST_NAME = 'com.cosmasos.desktop.runtime_host.loopback';
export const RUNTIME_PROTOCOL_VERSION = 1;
/** Above the host's own 30 s request timeout, so a slow but recorded ack is not reported as an error. */
export const DEFAULT_RELAY_TIMEOUT_MS = 40_000;

function exactKeys(value, keys) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const own = Object.keys(value).sort();
  const want = [...keys].sort();
  return own.length === want.length && own.every((key, i) => key === want[i]);
}

/** The only reply shape that counts as one recipe in, one ticket out. */
export function isTicketedReply(reply, id, ticketId = null) {
  if (!exactKeys(reply, ['version', 'id', 'ok', 'kind', 'result'])) return false;
  if (reply.version !== RUNTIME_PROTOCOL_VERSION || reply.id !== id || reply.ok !== true) return false;
  if (reply.kind !== 'model.infer') return false;
  const {result} = reply;
  if (!exactKeys(result, ['text', 'provider', 'ticket'])) return false;
  if (typeof result.text !== 'string' || typeof result.provider !== 'string') return false;
  if (!exactKeys(result.ticket, ['ticket_id', 'status'])) return false;
  if (result.ticket.status !== 'recorded' || typeof result.ticket.ticket_id !== 'string') return false;
  return ticketId === null || result.ticket.ticket_id === ticketId;
}

/**
 * @param {{
 *   runtime: {connectNative(name: string): any, lastError?: unknown},
 *   enabled: boolean,
 *   isHalted: () => boolean | Promise<boolean>,
 *   timeoutMs?: number,
 * }} options
 */
export function createRuntimeHostRelay({runtime, enabled, isHalted, timeoutMs = DEFAULT_RELAY_TIMEOUT_MS}) {
  let generation = 0;
  /** Open port -> its send's finish. Chrome fires no onDisconnect on the side that disconnects. */
  const open = new Map();

  /** Synchronous: later sends refuse, and every open send ends now as halted. */
  function stop() {
    generation++;
    for (const finish of [...open.values()]) finish({state: 'halted'});
  }

  async function sendRecipe(recipe, recipeId) {
    if (enabled !== true) return {state: 'disabled'};
    const epoch = generation;
    try {
      if (await isHalted()) return {state: 'halted'};
      if (epoch !== generation) return {state: 'halted'};
      if (!isHostRecipeId(recipeId)) return {state: 'refused'};
      const checked = hostRecipeMetadata(recipe);
      if (!checked.ok) return {state: 'refused'};
      const message = {
        version: RUNTIME_PROTOCOL_VERSION,
        id: recipeId,
        kind: 'model.infer',
        payload: {prompt: JSON.stringify(checked.metadata)},
      };
      // No await from the last generation check to postMessage.
      return await new Promise(resolve => {
        let port;
        let timer;
        let settled = false;
        const finish = (outcome) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (port && open.delete(port)) {
            try { port.disconnect(); } catch { /* already gone */ }
          }
          resolve(outcome);
        };
        try {
          port = runtime.connectNative(RUNTIME_HOST_NAME);
        } catch {
          finish({state: 'host_unavailable'});
          return;
        }
        open.set(port, finish);
        port.onDisconnect.addListener(() => {
          void runtime.lastError;
          open.delete(port);
          finish(epoch === generation ? {state: 'host_unavailable'} : {state: 'halted'});
        });
        port.onMessage.addListener(reply => {
          if (epoch !== generation) finish({state: 'halted'});
          else if (isTicketedReply(reply, recipeId)) finish({state: 'ok', ticketId: reply.result.ticket.ticket_id});
          else finish({state: 'host_error'});
        });
        timer = setTimeout(() => finish({state: 'host_error'}), timeoutMs);
        timer.unref?.();
        try { port.postMessage(message); } catch { finish({state: 'host_unavailable'}); }
      });
    } catch {
      return {state: 'host_error'};
    }
  }

  return {
    sendRecipe,
    stop,
    get enabled() { return enabled === true; },
    /** Ports open now (tests). */
    get openPorts() { return open.size; },
  };
}

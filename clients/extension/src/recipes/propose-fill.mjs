/**
 * Laptop-only model.propose_fill relay and strict answer check (CB-PROTO-1).
 * Synthetic draft and invented-form fields only. Does not loosen isTicketedReply.
 */
import {hostRecipeMetadata, isHostRecipeId} from './host-metadata.mjs';
import {
  DEFAULT_RELAY_TIMEOUT_MS,
  RUNTIME_HOST_NAME,
  RUNTIME_PROTOCOL_VERSION,
} from './host-relay.mjs';

export const PROPOSE_FILL_KIND = 'model.propose_fill';

export const SYNTHETIC_FILL_DRAFT = Object.freeze({
  slot_subject: Object.freeze(['Invented follow-up']),
  slot_category: Object.freeze(['review', 'practice']),
});

export const PROPOSE_FILL_FIELDS = Object.freeze(['Subject', 'Category']);

const SLOT_SUBJECT = 'slot_subject';
const SLOT_CATEGORY = 'slot_category';

function exactKeys(value, keys) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const own = Object.keys(value).sort();
  const want = [...keys].sort();
  return own.length === want.length && own.every((key, i) => key === want[i]);
}

/** Strict answer check for the laptop propose-fill path. */
export class ProposeFillAnswer {
  /**
   * @param {unknown} text
   * @returns {{ok: true, values: {slot_subject: string, slot_category: string}} | {ok: false}}
   */
  static parse(text) {
    if (typeof text !== 'string') return {ok: false};
    const trimmed = text.trim();
    if (!trimmed) return {ok: false};
    let parsed;
    try {
      // JSON.parse refuses leading/trailing non-whitespace junk, so a trim plus
      // parse is enough to require one JSON value and nothing else.
      parsed = JSON.parse(trimmed);
    } catch {
      return {ok: false};
    }
    if (!exactKeys(parsed, [SLOT_SUBJECT, SLOT_CATEGORY])) return {ok: false};
    const subject = parsed[SLOT_SUBJECT];
    const category = parsed[SLOT_CATEGORY];
    if (typeof subject !== 'string' || typeof category !== 'string') return {ok: false};
    if (!SYNTHETIC_FILL_DRAFT[SLOT_SUBJECT].includes(subject)) return {ok: false};
    if (!SYNTHETIC_FILL_DRAFT[SLOT_CATEGORY].includes(category)) return {ok: false};
    return {
      ok: true,
      values: Object.freeze({
        [SLOT_SUBJECT]: subject,
        [SLOT_CATEGORY]: category,
      }),
    };
  }

  /** An edited value is accepted only when it remains in that field's draft list. */
  static allowsEdit(slot, value) {
    const allowed = SYNTHETIC_FILL_DRAFT[slot];
    return Array.isArray(allowed) && typeof value === 'string' && allowed.includes(value);
  }
}

/**
 * Host reply shape for model.propose_fill: text and provider only, never a ticket.
 */
export function isProposeFillReply(reply, id) {
  if (!exactKeys(reply, ['version', 'id', 'ok', 'kind', 'result'])) return false;
  if (reply.version !== RUNTIME_PROTOCOL_VERSION || reply.id !== id || reply.ok !== true) return false;
  if (reply.kind !== PROPOSE_FILL_KIND) return false;
  const {result} = reply;
  if (!exactKeys(result, ['text', 'provider'])) return false;
  return typeof result.text === 'string' && typeof result.provider === 'string';
}

/**
 * @param {{
 *   runtime: {connectNative(name: string): any, lastError?: unknown},
 *   enabled: boolean,
 *   isHalted: () => boolean | Promise<boolean>,
 *   timeoutMs?: number,
 * }} options
 */
export function createProposeFillRelay({
  runtime,
  enabled,
  isHalted,
  timeoutMs = DEFAULT_RELAY_TIMEOUT_MS,
}) {
  let generation = 0;
  const open = new Map();

  function stop() {
    generation++;
    for (const finish of [...open.values()]) finish({state: 'halted'});
  }

  /**
   * @param {object} recipe
   * @param {string} recipeId
   * @returns {Promise<{state: string, text?: string, values?: object}>}
   */
  async function sendProposal(recipe, recipeId) {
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
        kind: PROPOSE_FILL_KIND,
        payload: {
          actions: checked.metadata.actions.map((action) => action.kind),
          fields: [...PROPOSE_FILL_FIELDS],
          draft: {
            slot_subject: [...SYNTHETIC_FILL_DRAFT.slot_subject],
            slot_category: [...SYNTHETIC_FILL_DRAFT.slot_category],
          },
        },
      };
      return await new Promise((resolve) => {
        let port;
        let timer;
        let settled = false;
        const finish = (outcome) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (port && open.delete(port)) {
            try {
              port.disconnect();
            } catch {
              /* already gone */
            }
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
          finish({state: 'host_unavailable'});
        });
        port.onMessage.addListener((reply) => {
          if (!isProposeFillReply(reply, recipeId)) {
            finish({state: 'host_error'});
            return;
          }
          const parsed = ProposeFillAnswer.parse(reply.result.text);
          if (!parsed.ok) {
            finish({state: 'no_proposal'});
            return;
          }
          finish({state: 'ok', text: reply.result.text, values: parsed.values});
        });
        timer = setTimeout(() => finish({state: 'host_error'}), timeoutMs);
        timer.unref?.();
        try {
          port.postMessage(message);
        } catch {
          finish({state: 'host_unavailable'});
        }
      });
    } catch {
      return {state: 'host_error'};
    }
  }

  return {
    sendProposal,
    stop,
    get enabled() {
      return enabled === true;
    },
    get openPorts() {
      return open.size;
    },
  };
}

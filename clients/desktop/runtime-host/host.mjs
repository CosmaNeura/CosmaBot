/**
 * CosmaBot native-messaging runtime host.
 * Narrow relay from a paired browser extension to a local model provider.
 * Pairing defaults OFF; only health/handshake reply when off
 * (docs/flight-plans/extension-and-desktop.md §4).
 */
import {hostRecipeMetadata} from '../../extension/src/recipes/host-metadata.mjs';
import {
  PROTOCOL_VERSION,
  HOST_NAME,
  PAIRING_REQUIRED_KINDS,
  PROPOSE_FILL_DRAFT,
  PROPOSE_FILL_FIELDS,
} from './constants.mjs';
import {createPairingState, PairingError} from './pairing.mjs';
import {parseRequest, SchemaError} from './schema.mjs';
import {createBoundedRelay, RelayError} from './relay.mjs';
import {createMemoryWatchdog, WatchdogError} from './watchdog.mjs';
import {assertModelProvider, ProviderError} from './providers/provider.mjs';
import {createStubModelProvider} from './providers/stub.mjs';
import {
  TicketHandoffError, assertTicketOption, handOffTicket, isTicketableRequestId,
} from './ticket-handoff.mjs';

/**
 * @param {{
 *   pairingEnabled?: boolean,
 *   provider?: import('./providers/provider.mjs').ModelProvider,
 *   maxInFlight?: number,
 *   maxMessageBytes?: number,
 *   requestTimeoutMs?: number,
 *   maxRssBytes?: number,
 *   maxSwapGrowthBytes?: number,
 *   readMemory?: () => {rssBytes: number, swapUsedBytes: number},
 *   pollIntervalMs?: number,
 *   ticket?: {transport: import('../ticket-transport/transport.mjs').TicketTransport, ticketId: string},
 * }} [options]
 */
export function createRuntimeHost(options = {}) {
  const pairing = createPairingState({enabled: options.pairingEnabled === true});
  const provider = options.provider ?? createStubModelProvider();
  assertModelProvider(provider);
  const ticket = assertTicketOption(options.ticket);
  // The stub skips the recipe check, so it must never be able to earn a ticket.
  if (ticket && provider.id === 'stub') {
    throw new TicketHandoffError('bad_config', 'ticket hand-off needs a non-stub provider');
  }

  const relay = createBoundedRelay({
    maxInFlight: options.maxInFlight,
    maxMessageBytes: options.maxMessageBytes,
    requestTimeoutMs: options.requestTimeoutMs,
  });

  const watchdog = createMemoryWatchdog({
    maxRssBytes: options.maxRssBytes,
    maxSwapGrowthBytes: options.maxSwapGrowthBytes,
    // The stub runs no model, so it needs no swap reading; every other provider does.
    readMemory: options.readMemory ?? (provider.id === 'stub' ? readStubMemory : undefined),
    pollIntervalMs: options.pollIntervalMs,
  });

  const closed = new AbortController();

  /**
   * Handle one native-messaging JSON body (string or bytes).
   * Always returns a response object — never throws past this boundary.
   */
  async function handleRaw(raw) {
    let request;
    try {
      request = parseRequest(raw, {maxMessageBytes: relay.maxMessageBytes});
    } catch (error) {
      return failureResponse(null, error);
    }

    let binding;
    try {
      pairing.assertAllows(request.kind);
      // Captured with the check, so an unpair in the same tick still revokes this request.
      binding = pairing.bindingSignal();
    } catch (error) {
      return failureResponse(request.id, error);
    }

    try {
      // Health and handshake do no model work, so a busy host still answers them.
      if (!PAIRING_REQUIRED_KINDS.includes(request.kind)) return await dispatch(request);
      return await relay.run((signal) =>
        dispatch(request, AbortSignal.any([signal, binding, closed.signal])),
      );
    } catch (error) {
      return failureResponse(request.id, error);
    }
  }

  async function dispatch(request, signal) {
    if (request.kind === 'health') {
      return {
        version: PROTOCOL_VERSION,
        id: request.id,
        ok: true,
        kind: 'health',
        result: {
          host: HOST_NAME,
          pairingEnabled: pairing.isEnabled(),
          provider: provider.id,
        },
      };
    }
    if (request.kind === 'handshake') {
      return {
        version: PROTOCOL_VERSION,
        id: request.id,
        ok: true,
        kind: 'handshake',
        result: {
          host: HOST_NAME,
          pairingEnabled: pairing.isEnabled(),
          protocolVersion: PROTOCOL_VERSION,
          client: request.payload.client,
        },
      };
    }
    if (request.kind === 'model.infer') {
      if (ticket && !isTicketableRequestId(request.id)) {
        throw new SchemaError('bad_request', 'request id cannot key a ticket');
      }
      // Ticket path: create the ticket directly. The free-form generation that
      // used to run here was unused by hand-off and host-relay, and each call
      // left retained Ollama prompt-cache state on the Mac. Keep the recipe
      // fence, then hand off under the watchdog/abort bound. Reply still
      // carries text (empty string) so isTicketedReply keeps its shape.
      if (ticket) {
        providerPrompt(request.payload.prompt);
        const recorded = await watchdog.run(
          async (jobSignal) => handOffTicket(ticket, request.id, jobSignal),
          {signal},
        );
        return {
          version: PROTOCOL_VERSION,
          id: request.id,
          ok: true,
          kind: 'model.infer',
          result: {text: '', provider: provider.id, ticket: recorded},
        };
      }
      // Non-ticket model.infer: free-form generation unchanged.
      const prompt = providerPrompt(request.payload.prompt);
      const inference = await watchdog.run(
        async (jobSignal) => provider.complete({prompt, signal: jobSignal}),
        {signal},
      );
      if (typeof inference?.text !== 'string') {
        throw new ProviderError('bad_response', 'model provider returned no text');
      }
      return {
        version: PROTOCOL_VERSION,
        id: request.id,
        ok: true,
        kind: 'model.infer',
        result: {text: inference.text, provider: provider.id},
      };
    }
    if (request.kind === 'model.propose_fill') {
      const prompt = ProposeFillPrompt.build(request.payload);
      const format = ProposeFillPrompt.formatSchema(request.payload);
      // Proposal only: temperature 0. Ticket (model.infer) never passes temperature.
      const inference = await watchdog.run(
        async (jobSignal) => provider.complete({
          prompt, format, temperature: 0, signal: jobSignal,
        }),
        {signal},
      );
      if (typeof inference?.text !== 'string') {
        throw new ProviderError('bad_response', 'model provider returned no text');
      }
      // Prototype path: return the model text only. Never hand off a ticket.
      return {
        version: PROTOCOL_VERSION,
        id: request.id,
        ok: true,
        kind: 'model.propose_fill',
        result: {text: inference.text, provider: provider.id},
      };
    }
    throw new SchemaError('bad_type', `unsupported kind ${request.kind}`);
  }

  /**
   * Only closed-enum action kinds from a stored-shape recipe cross into a real
   * model service. The fence is the extension's own hostRecipeMetadata.
   */
  function providerPrompt(prompt) {
    if (provider.id === 'stub') return prompt;
    let recipe;
    try { recipe = JSON.parse(prompt); } catch { /* refused below */ }
    const checked = hostRecipeMetadata(recipe);
    if (!checked.ok) {
      throw new SchemaError('bad_request', 'expected a structured recipe');
    }
    return JSON.stringify({actions: checked.metadata.actions.map(action => action.kind)});
  }

  return {
    pairing,
    provider,
    relay,
    watchdog,
    handleRaw,
    /** Peer is gone: stop running model jobs and refuse new ones. */
    close() {
      closed.abort(new RelayError('closed', 'connection closed'));
    },
    /** Convenience for tests: pass a plain request object. */
    async handle(requestObject) {
      return handleRaw(JSON.stringify(requestObject));
    },
  };
}

/**
 * Builds the model prompt and structured-output schema for model.propose_fill
 * from the schema-checked payload. No free-text prompt is accepted on this kind.
 */
export class ProposeFillPrompt {
  static allowedDraft(payload) {
    return {
      slot_subject: [...(payload?.draft?.slot_subject ?? PROPOSE_FILL_DRAFT.slot_subject)],
      slot_category: [...(payload?.draft?.slot_category ?? PROPOSE_FILL_DRAFT.slot_category)],
    };
  }

  /** JSON Schema for Ollama `format`: one enum per slot from the allowed draft. */
  static formatSchema(payload) {
    const draft = ProposeFillPrompt.allowedDraft(payload);
    return Object.freeze({
      type: 'object',
      properties: Object.freeze({
        slot_subject: Object.freeze({type: 'string', enum: Object.freeze([...draft.slot_subject])}),
        slot_category: Object.freeze({type: 'string', enum: Object.freeze([...draft.slot_category])}),
      }),
      required: Object.freeze(['slot_subject', 'slot_category']),
      additionalProperties: false,
    });
  }

  static build(payload) {
    const draft = ProposeFillPrompt.allowedDraft(payload);
    const body = {
      actions: payload.actions,
      fields: [...PROPOSE_FILL_FIELDS],
      draft,
    };
    return [
      'Assign one allowed draft value to each field.',
      `slot_subject must be one of: ${JSON.stringify(draft.slot_subject)}.`,
      `slot_category must be one of: ${JSON.stringify(draft.slot_category)}.`,
      'Reply with one JSON object only and nothing else.',
      'Keys must be exactly slot_subject and slot_category.',
      'No markdown fence and no leading or trailing words.',
      JSON.stringify(body),
    ].join('\n');
  }
}

function readStubMemory() {
  return {rssBytes: process.memoryUsage.rss(), swapUsedBytes: 0};
}

function failureResponse(id, error) {
  const known =
    error instanceof SchemaError ||
    error instanceof PairingError ||
    error instanceof RelayError ||
    error instanceof WatchdogError ||
    error instanceof ProviderError ||
    error instanceof TicketHandoffError;
  return {
    version: PROTOCOL_VERSION,
    id: id ?? null,
    ok: false,
    error: {
      code: known ? error.code : 'internal',
      // Unexpected errors can quote prompts or local paths; never relay their text.
      message: known ? error.message : 'request failed',
    },
  };
}

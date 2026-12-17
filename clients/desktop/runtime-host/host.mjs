/**
 * CosmaBot native-messaging runtime host.
 * Narrow relay from a paired browser extension to a local model provider.
 * Pairing defaults OFF; only health/handshake reply when off
 * (docs/flight-plans/extension-and-desktop.md §4).
 */
import {PROTOCOL_VERSION, HOST_NAME} from './constants.mjs';
import {createPairingState, PairingError} from './pairing.mjs';
import {parseRequest, SchemaError} from './schema.mjs';
import {createBoundedRelay, RelayError} from './relay.mjs';
import {createMemoryWatchdog, WatchdogError} from './watchdog.mjs';
import {assertModelProvider, ProviderError} from './providers/provider.mjs';
import {createStubModelProvider} from './providers/stub.mjs';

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
 * }} [options]
 */
export function createRuntimeHost(options = {}) {
  const pairing = createPairingState({enabled: options.pairingEnabled === true});
  const provider = options.provider ?? createStubModelProvider();
  assertModelProvider(provider);

  const relay = createBoundedRelay({
    maxInFlight: options.maxInFlight,
    maxMessageBytes: options.maxMessageBytes,
    requestTimeoutMs: options.requestTimeoutMs,
  });

  const watchdog = createMemoryWatchdog({
    maxRssBytes: options.maxRssBytes,
    maxSwapGrowthBytes: options.maxSwapGrowthBytes,
    readMemory: options.readMemory,
    pollIntervalMs: options.pollIntervalMs,
  });

  /**
   * Handle one native-messaging JSON body (string or bytes).
   * Always returns a response object — never throws past this boundary.
   */
  async function handleRaw(raw) {
    let request;
    try {
      relay.assertMessageSize(raw);
      request = parseRequest(raw, {maxMessageBytes: relay.maxMessageBytes});
    } catch (error) {
      return failureResponse(null, error);
    }

    try {
      pairing.assertAllows(request.kind);
    } catch (error) {
      return failureResponse(request.id, error);
    }

    try {
      return await relay.run(() => dispatch(request));
    } catch (error) {
      return failureResponse(request.id, error);
    }
  }

  async function dispatch(request) {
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
      const inference = await watchdog.run(async (signal) =>
        provider.complete({prompt: request.payload.prompt, signal}),
      );
      return {
        version: PROTOCOL_VERSION,
        id: request.id,
        ok: true,
        kind: 'model.infer',
        result: {
          text: inference.text,
          provider: inference.provider,
        },
      };
    }
    throw new SchemaError('bad_type', `unsupported kind ${request.kind}`);
  }

  return {
    pairing,
    provider,
    relay,
    watchdog,
    handleRaw,
    /** Convenience for tests: pass a plain request object. */
    async handle(requestObject) {
      return handleRaw(JSON.stringify(requestObject));
    },
  };
}

function failureResponse(id, error) {
  const code =
    error instanceof SchemaError ||
    error instanceof PairingError ||
    error instanceof RelayError ||
    error instanceof WatchdogError ||
    error instanceof ProviderError
      ? error.code
      : 'internal';
  return {
    version: PROTOCOL_VERSION,
    id: id ?? null,
    ok: false,
    error: {
      code,
      message: typeof error?.message === 'string' ? error.message : 'request failed',
    },
  };
}

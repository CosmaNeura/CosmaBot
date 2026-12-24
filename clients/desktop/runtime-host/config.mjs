/**
 * Runtime host start-up config from the environment (G1 Finding A).
 * Off unless COSMABOT_DESKTOP_EXTENSION_PAIRING_ENABLED is exactly '1'
 * (desktop_extension_pairing_enabled): then the host is exactly today's,
 * unpaired with the stub provider and no ticket client. When on, every
 * required value must be valid, or start-up is refused: no silent fallback
 * to a half-configured host. No setting names a model tag; the adapters keep
 * the 'local-runtime' allow-list.
 */
import {createRuntimeHost} from './host.mjs';
import {createMlxProvider} from './providers/mlx.mjs';
import {createOllamaProvider} from './providers/ollama.mjs';
import {ID_PATTERN as TICKET_ID_PATTERN} from '../ticket-transport/constants.mjs';
import {createTicketTransportClient} from '../ticket-transport/transport.mjs';

export const ENV_PAIRING = 'COSMABOT_DESKTOP_EXTENSION_PAIRING_ENABLED';
export const ENV_PROVIDER = 'COSMABOT_RUNTIME_PROVIDER';
export const ENV_PROVIDER_URL = 'COSMABOT_RUNTIME_BASE_URL';
export const ENV_TICKET_URL = 'COSMABOT_TICKET_BASE_URL';
export const ENV_TICKET_ID = 'COSMABOT_TICKET_ID';

export class HostConfigError extends Error {
  constructor(detail) {
    super(detail);
    this.name = 'HostConfigError';
    this.code = 'bad_config';
  }
}

const PROVIDERS = Object.freeze({ollama: createOllamaProvider, mlx: createMlxProvider});

/**
 * @param {Record<string, string|undefined>} env
 * @param {{readMemory?: Function}} [deps] in-process tests only; entry.mjs passes none
 */
export function createHostFromEnv(env, deps = {}) {
  if (env?.[ENV_PAIRING] !== '1') return createRuntimeHost();

  const providerName = env[ENV_PROVIDER];
  if (!Object.prototype.hasOwnProperty.call(PROVIDERS, providerName)) {
    throw new HostConfigError(`${ENV_PROVIDER} must be ollama or mlx`);
  }
  const ticketUrl = env[ENV_TICKET_URL];
  if (typeof ticketUrl !== 'string' || ticketUrl.length === 0) {
    throw new HostConfigError(`${ENV_TICKET_URL} is required`);
  }
  const ticketId = env[ENV_TICKET_ID];
  if (typeof ticketId !== 'string' || !TICKET_ID_PATTERN.test(ticketId)) {
    throw new HostConfigError(`${ENV_TICKET_ID} is missing or malformed`);
  }
  const providerUrl = env[ENV_PROVIDER_URL];
  if (providerUrl !== undefined && (typeof providerUrl !== 'string' || providerUrl.length === 0)) {
    throw new HostConfigError(`${ENV_PROVIDER_URL} is empty`);
  }

  let provider;
  let transport;
  try {
    provider = PROVIDERS[providerName](providerUrl === undefined ? {} : {baseUrl: providerUrl});
    transport = createTicketTransportClient({baseUrl: ticketUrl, enabled: true});
  } catch {
    // Adapter errors already refuse non-loopback URLs; keep their text out of logs.
    throw new HostConfigError('provider or ticket URL refused (loopback http only)');
  }

  return createRuntimeHost({
    pairingEnabled: true,
    provider,
    ticket: {transport, ticketId},
    ...(deps.readMemory ? {readMemory: deps.readMemory} : {}),
  });
}

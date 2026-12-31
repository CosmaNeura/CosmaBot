/** CosmaBot native-messaging runtime host — shared bounds (off by default; tests inject smaller limits). */

export const PROTOCOL_VERSION = 1;

/** Hard ceiling for a single native-messaging JSON body (bytes of UTF-8). */
export const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024;

/** Concurrent in-flight requests beyond health/handshake. */
export const DEFAULT_MAX_IN_FLIGHT = 2;

/** Per-request wall-clock timeout for model work. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** Default RSS abort threshold; injectable in tests. */
export const DEFAULT_MAX_RSS_BYTES = 12 * 1024 * 1024 * 1024;

/** Default allowed swap growth from job start before abort. */
export const DEFAULT_MAX_SWAP_GROWTH_BYTES = 256 * 1024 * 1024;

/** Default gap between watchdog samples (macOS spawns sysctl for each one). */
export const DEFAULT_POLL_INTERVAL_MS = 500;

export const HOST_NAME = 'com.cosmasos.desktop.runtime_host.loopback';

export const ALLOWED_KINDS = Object.freeze([
  'health',
  'handshake',
  'model.infer',
  'model.propose_fill',
]);

export const PAIRING_REQUIRED_KINDS = Object.freeze([
  'model.infer',
  'model.propose_fill',
]);

/** Exact synthetic draft the host accepts for model.propose_fill. */
export const PROPOSE_FILL_DRAFT = Object.freeze({
  slot_subject: Object.freeze(['Invented follow-up']),
  slot_category: Object.freeze(['review', 'practice']),
});

export const PROPOSE_FILL_FIELDS = Object.freeze(['Subject', 'Category']);

/**
 * Exact model tags the HTTP adapters accept. Only a placeholder until John picks
 * the on-device model; adding a real tag here is that decision, so it needs his yes.
 * A tag is a local name: it cannot prove which weights sit behind it.
 */
export const ALLOWED_MODEL_TAGS = Object.freeze(['local-runtime']);

/** Largest JSON body accepted back from a local model server. */
export const MAX_PROVIDER_RESPONSE_BYTES = 1024 * 1024;

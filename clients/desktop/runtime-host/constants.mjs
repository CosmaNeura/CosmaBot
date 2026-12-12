/** CosmaBot native-messaging runtime host — shared bounds (off by default; tests inject smaller limits). */

export const PROTOCOL_VERSION = 1;

/** Hard ceiling for a single native-messaging JSON body (bytes of UTF-8). */
export const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024;

/** Concurrent in-flight requests beyond health/handshake. */
export const DEFAULT_MAX_IN_FLIGHT = 2;

/** Per-request wall-clock timeout for model work. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** Default RSS abort threshold; injectable in tests. */
export const DEFAULT_MAX_RSS_BYTES = 2 * 1024 * 1024 * 1024;

/** Default allowed swap growth from job start before abort. */
export const DEFAULT_MAX_SWAP_GROWTH_BYTES = 256 * 1024 * 1024;

export const HOST_NAME = 'com.cosmasos.desktop.runtime_host.loopback';

export const ALLOWED_KINDS = Object.freeze(['health', 'handshake', 'model.infer']);

export const PAIRING_REQUIRED_KINDS = Object.freeze(['model.infer']);

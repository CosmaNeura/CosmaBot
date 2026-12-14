/** Full origins (scheme + host + port) allowed for watch-mode. Loopback / test OpenEMR only. */
export const WATCH_ORIGINS = Object.freeze([
  'http://127.0.0.1:8765',
  'http://localhost:8765',
  'http://openemr',
]);

export const WATCH_CONTENT_MATCHES = Object.freeze(
  WATCH_ORIGINS.map(origin => `${origin}/*`),
);

/** Content matches plus the local Box API used by the sign-in proof. */
export const WATCH_HOST_PERMISSIONS = Object.freeze([
  'http://127.0.0.1:8765/*',
  'http://127.0.0.1:8766/*',
  'http://localhost:8765/*',
  'http://openemr/*',
]);

export function isWatchOrigin(origin) {
  return WATCH_ORIGINS.includes(origin);
}

export function originFromUrl(url) {
  if (!url || typeof url !== 'string') return null;
  try { return new URL(url).origin; }
  catch { return null; }
}

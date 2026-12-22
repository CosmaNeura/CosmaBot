/** Build-time fence: the Box API address must stay on this machine.
 *
 * Fixture page text and fill values are posted there, so a hosted address would
 * send them off the Mac. Moving it is a gate E0 re-test, not a configuration change. */

const REFUSED = 'Box API address must be http://127.0.0.1:<port>; changing it needs a gate E0 re-test';

/** Exact text match, so no parser can read another host into it. */
export function assertBoxApi(origin) {
  const port = typeof origin === 'string' ? /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(origin)?.[1] : null;
  if (!port || Number(port) > 65535) throw new Error(REFUSED);
  return origin;
}

/** Check what was built: every compiled `apiOrigin` literal, and the only hosts Chrome lets the worker and panel reach.
 * The connect-src rule is the fence that holds; the literal check catches a mismatch early. */
export function assertBuiltBoxApi({origin, issuer, bundles, manifest}) {
  assertBoxApi(origin);
  for (const [name, code] of Object.entries(bundles)) {
    const compiled = [...code.matchAll(/\bapiOrigin["']?\s*:\s*(["'`])(.*?)\1/g)].map(match => match[2]);
    if (compiled.some(value => value !== origin) || (name === 'worker.js' && !compiled.length)) throw new Error(REFUSED);
  }
  if (!('worker.js' in bundles)) throw new Error(REFUSED);
  const connect = manifest.content_security_policy.extension_pages.split(';')
    .map(directive => directive.trim().split(/\s+/)).filter(([name]) => name === 'connect-src');
  const allowed = [origin, ...(issuer ? [issuer] : [])];
  if (connect.length !== 1 || connect[0].slice(1).join(' ') !== allowed.join(' ')) throw new Error(REFUSED);
}

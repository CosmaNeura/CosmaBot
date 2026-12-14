/** Turn a page URL into a stable pattern with ids and query values removed. */

/** Segment kept only when it is a plain alpha path token (no digits, no ;params). */
const SAFE_SEGMENT = /^[A-Za-z][A-Za-z_.-]*$/;

export function scrubPathSegment(segment) {
  if (!segment) return segment;
  const cut = String(segment).split(';')[0];
  if (!cut) return '{id}';
  if (cut === '{id}') return '{id}';
  if (SAFE_SEGMENT.test(cut)) return cut;
  return '{id}';
}

/** Re-scrub an already-built or raw path/pattern. Query and hash never survive. */
export function scrubUrlPattern(pattern) {
  let raw = pattern == null ? '' : String(pattern);
  // Drop query/hash if a caller passed a full or partial URL through ingestRecipe.
  raw = raw.split('?')[0].split('#')[0];
  let path = raw;
  try {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
      path = new URL(raw).pathname || '/';
    }
  } catch {
    path = raw;
  }
  if (!path) path = '/';
  const parts = path.split('/').map(scrubPathSegment);
  let out = parts.join('/');
  if (!out.startsWith('/')) out = `/${out}`;
  out = out.replace(/\/{2,}/g, '/');
  if (out.length > 200) out = out.slice(0, 200);
  return out || '/';
}

export function urlPatternFromHref(href, fallbackPath = '/') {
  let raw = href == null ? '' : String(href);
  let path = fallbackPath;
  try {
    if (raw) {
      const url = new URL(raw, 'http://127.0.0.1');
      path = url.pathname || '/';
    }
  } catch {
    path = raw.split('?')[0].split('#')[0] || fallbackPath;
  }
  return scrubUrlPattern(path);
}

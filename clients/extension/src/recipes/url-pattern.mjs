/** Turn a page URL into a stable pattern with ids and query values removed. */

// Literal components come from supported routes. Dynamic slots stay anonymous
// even if their value happens to spell a literal used on another route.
const ROUTES = [
  '/openemr-watch.html', '/schedule.html', '/find', '/chart/view',
  '/patient/{id}/chart', '/openemr/interface/patient_file/{id}/summary',
].map(route => route.slice(1).split('/'));

export function scrubPathSegment(segment) {
  return segment ? '{id}' : '';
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
  const parts = path.split('/').filter(Boolean).map(part => part.split(';')[0]);
  const route = ROUTES.find(tokens => tokens.length === parts.length &&
    tokens.every((token, i) => token === '{id}' || token === parts[i]));
  let out = '/' + (route || parts.map(() => '{id}')).join('/');
  if (out.length > 200) out = '/{id}';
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

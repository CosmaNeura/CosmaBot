/** Turn a page URL into a stable pattern with ids and query values removed. */

function scrubPathSegment(segment) {
  if (!segment) return segment;
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i.test(segment)) {
    return '{id}';
  }
  // Pure digit ids (4+), or hex-looking tokens of length 8+.
  if (/^\d{4,}$/.test(segment)) return '{id}';
  if (/^[0-9a-f]{8,}$/i.test(segment)) return '{id}';
  // Mixed tokens that embed a long digit run (patient ids in slugs).
  if (/\d{4,}/.test(segment)) return segment.replace(/\d{4,}/g, '{id}');
  return segment;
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

  // Drop query and hash entirely (values never belong in the pattern).
  const parts = path.split('/').map(scrubPathSegment);
  let pattern = parts.join('/');
  if (!pattern.startsWith('/')) pattern = `/${pattern}`;
  return pattern.replace(/\/{2,}/g, '/') || '/';
}

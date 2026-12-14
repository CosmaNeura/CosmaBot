/** Build a structure-only recipe draft from a watch-mode session dump. */

import {urlPatternFromHref} from './url-pattern.mjs';

const ACTION_KINDS = new Set(['click', 'focus', 'type', 'select', 'navigate']);

function mapKind(rawType) {
  if (rawType === 'type' || rawType === 'select' || rawType === 'click' || rawType === 'focus' || rawType === 'navigate') {
    return rawType;
  }
  return null;
}

function targetFromAction(action) {
  const target = action?.target || {};
  const a11y = action?.a11y?.target || {};
  const nearest = action?.nearest_interactive || {
    role: a11y.role ?? target.aria_role ?? null,
    name: a11y.name ?? target.accessible_name ?? null,
    tag: a11y.tag ?? target.tag ?? null,
  };
  return {
    role: a11y.role ?? target.aria_role ?? null,
    name: a11y.name ?? target.accessible_name ?? null,
    nearest_interactive: {
      role: nearest.role ?? null,
      name: nearest.name ?? null,
      tag: nearest.tag ?? null,
    },
    locator: {
      css: target.css_selector ?? null,
      tag: target.tag ?? null,
    },
  };
}

function landmarksFromAction(action) {
  const list = action?.a11y?.landmarks;
  if (!Array.isArray(list)) return [];
  return list
    .filter(item => item && item.role)
    .map(item => ({
      role: String(item.role),
      name: item.name == null ? null : String(item.name),
    }));
}

function screenKey(urlPattern, title) {
  return `${urlPattern}\0${title || ''}`;
}

/**
 * Convert a watch dump `{acts, screens?, title?, url?}` into a recipe draft.
 * Typed values and other free-text fields on raw actions are ignored.
 */
export function recipeFromSession(dump = {}) {
  const acts = Array.isArray(dump.acts) ? dump.acts : [];
  const screens = [];
  const screenIndex = new Map();

  function ensureScreen({url, title, landmarks}) {
    const pattern = urlPatternFromHref(url, dump.path || '/');
    const safeTitle = title == null ? '' : String(title);
    const key = screenKey(pattern, safeTitle);
    if (screenIndex.has(key)) return screenIndex.get(key);
    const index = screens.length;
    screens.push({
      url_pattern: pattern,
      title: safeTitle,
      landmarks: Array.isArray(landmarks) ? landmarks : [],
    });
    screenIndex.set(key, index);
    return index;
  }

  if (Array.isArray(dump.screens) && dump.screens.length) {
    for (const screen of dump.screens) {
      ensureScreen(screen);
    }
  } else {
    ensureScreen({
      url: dump.url || dump.href || 'http://127.0.0.1:8765/openemr-watch.html',
      title: dump.title || 'Invented OpenEMR watch fixture',
      landmarks: dump.landmarks || [],
    });
  }

  const actions = [];
  for (const act of acts) {
    const kind = mapKind(act?.type);
    if (!kind || !ACTION_KINDS.has(kind)) continue;
    const screen = ensureScreen({
      url: act.frame_url || act.url || dump.url || dump.href,
      title: act.page_title || dump.title || screens[0]?.title || '',
      landmarks: landmarksFromAction(act).length ? landmarksFromAction(act) : screens[0]?.landmarks,
    });
    // Intentionally omit act.value / typed contents.
    actions.push({
      kind,
      screen,
      target: targetFromAction(act),
    });
  }

  if (!screens.length) {
    screens.push({
      url_pattern: '/',
      title: '',
      landmarks: [],
    });
  }

  return {
    trigger: {
      kind: dump.trigger_kind || 'user_action',
      start_screen: 0,
    },
    screens,
    actions,
    outcome: {
      end_screen: screens.length - 1,
      success: dump.success !== false,
      signal: dump.signal || 'unknown',
    },
  };
}

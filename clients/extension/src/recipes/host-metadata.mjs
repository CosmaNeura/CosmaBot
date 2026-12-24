/**
 * The one fence for what a stored recipe may carry to the desktop runtime host.
 * Used by the extension before it sends and by the host before it reads a prompt,
 * so both sides refuse exactly the same recipes (docs/cosmabot/g1-wired-spine.md).
 *
 * Allowed: what the #462 strip stores. Action kinds, roles, bare tag paths and
 * scrubbed URL shapes; every title is '' and every name is null. Never page text,
 * typed values or raw capture.
 */
import {stripPhi} from './strip.mjs';
import {validateRecipe} from './validate.mjs';

/** Host request ids (runtime-host schema.mjs) and ticket ids (ticket-transport constants.mjs) both accept this, with room for the 7-character rt-req:/rt-ack: prefix. */
const RECIPE_ID_PATTERN = /^[A-Za-z0-9_-]{8,120}$/;

function deepEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every(key => Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key]));
}

function hasNoPageText(recipe) {
  for (const screen of recipe.screens) {
    if (screen.title !== '') return false;
    if (screen.landmarks.some(landmark => landmark.name !== undefined && landmark.name !== null)) return false;
  }
  return recipe.actions.every(action =>
    action.target.name === null && action.target.nearest_interactive.name === null);
}

/** Rebuilt from the schema's keys only, never spread from the input. */
function rebuild(recipe) {
  return {
    trigger: {kind: recipe.trigger.kind, start_screen: recipe.trigger.start_screen},
    screens: recipe.screens.map(screen => ({
      url_pattern: screen.url_pattern,
      title: '',
      landmarks: screen.landmarks.map(landmark => (
        Object.prototype.hasOwnProperty.call(landmark, 'name')
          ? {role: landmark.role, name: null}
          : {role: landmark.role})),
    })),
    actions: recipe.actions.map(action => ({
      kind: action.kind,
      screen: action.screen,
      target: {
        role: action.target.role,
        name: null,
        nearest_interactive: {
          role: action.target.nearest_interactive.role,
          name: null,
          tag: action.target.nearest_interactive.tag,
        },
        locator: {css: action.target.locator.css, tag: action.target.locator.tag},
      },
    })),
    outcome: {
      end_screen: recipe.outcome.end_screen,
      success: recipe.outcome.success,
      signal: recipe.outcome.signal,
    },
  };
}

/**
 * @param {unknown} recipe
 * @returns {{ok: true, metadata: object} | {ok: false, reason: string}}
 */
export function hostRecipeMetadata(recipe) {
  if (!validateRecipe(recipe).ok) return {ok: false, reason: 'schema'};
  // The #462 strip must change nothing: every role, tag, css and url_pattern is already bare.
  if (!deepEqual(stripPhi(recipe), recipe)) return {ok: false, reason: 'not_stripped'};
  if (!hasNoPageText(recipe)) return {ok: false, reason: 'page_text'};
  return {ok: true, metadata: rebuild(recipe)};
}

/** A stored recipe id usable as both the host request id and the ticket key suffix. */
export function isHostRecipeId(id) {
  return typeof id === 'string' && RECIPE_ID_PATTERN.test(id);
}

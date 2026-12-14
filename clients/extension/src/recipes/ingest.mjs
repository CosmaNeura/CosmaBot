/**
 * Recorder → recipe → PHI strip → validate → local store.
 * A recipe that fails validation after stripping is dropped, never stored.
 */

import {recipeFromSession} from './from-session.mjs';
import {stripPhi} from './strip.mjs';
import {validateRecipe} from './validate.mjs';

/**
 * Strip, validate, and optionally store one recipe object.
 * @returns {Promise<{stored: true, id?: string, recipe: object, embedding: number[]|null} | {stored: false, reason: 'schema', path: string, message: string, recipe: object}>}
 */
export async function ingestRecipe({recipe, store = null, embedder = null} = {}) {
  const stripped = stripPhi(recipe);
  const check = validateRecipe(stripped);
  if (!check.ok) {
    return {
      stored: false,
      reason: 'schema',
      path: check.path,
      message: check.message,
      recipe: stripped,
    };
  }
  const embedding = embedder ? embedder.embed(stripped) : null;
  if (!store?.save) {
    return {stored: true, recipe: stripped, embedding, id: null};
  }
  const saved = await store.save(stripped, embedding);
  return {
    stored: true,
    id: saved.id,
    recipe: stripped,
    embedding,
  };
}

/**
 * @param {object} options
 * @param {object} options.dump watch session dump (`acts`, optional screens/meta)
 * @param {{save(recipe: object, embedding: number[]|null): Promise<{id: string}>}|null} [options.store]
 * @param {{embed(recipe: object): number[]}|null} [options.embedder]
 */
export async function ingestWatchSession({dump, store = null, embedder = null} = {}) {
  const draft = recipeFromSession(dump);
  return ingestRecipe({recipe: draft, store, embedder});
}

import {isAllowlistedLabel} from '../recipes/allowlist.mjs';

const ROLES = new Set(['textbox', 'button', 'combobox', 'heading', 'form', 'main', 'region', 'navigation']);
const TAGS = new Set(['input', 'textarea', 'button', 'select']);
const MAX_RECIPES = 32;

export function structuralControls(nodes) {
  return nodes.slice(0, 128).flatMap(node => {
    if (!ROLES.has(node?.role)) return [];
    return [{
      role: node.role,
      ...(TAGS.has(node.tag) ? {tag: node.tag} : {}),
      ...(typeof node.name === 'string' && isAllowlistedLabel(node.name)
        ? {label: node.name.replace(/\s+/g, ' ').trim().toLowerCase()} : {}),
    }];
  });
}

function unitVector(vector) {
  if (!Array.isArray(vector) || !vector.length || vector.length > 4096 ||
      !Array.from(vector).every(Number.isFinite)) throw new Error('Invalid recipe vector');
  const norm = Math.hypot(...vector);
  if (!Number.isFinite(norm) || norm === 0) throw new Error('Invalid recipe vector norm');
  return vector.map(value => value / norm);
}

export async function retrieveRecipes({store, embedder, kind, controls, signal}) {
  const rows = await store.list();
  if (!Array.isArray(rows)) throw new Error('Invalid recipe store result');
  if (!rows.length) return [];
  const query = unitVector(await embedder.embed({kind, controls: structuralControls(controls)}, {signal}));
  const candidates = [];
  for (const {recipe} of rows.slice(-MAX_RECIPES)) {
    signal.throwIfAborted();
    const hint = {
      controls: structuralControls(recipe.actions.map(({target}) => ({
        role: target.role, name: target.name, tag: target.locator?.tag,
      }))),
    };
    const vector = unitVector(await embedder.embed(hint, {signal}));
    if (vector.length !== query.length) throw new Error('Incompatible recipe vectors');
    const score = vector.reduce((sum, value, index) => sum + value * query[index], 0);
    candidates.push({score, hint});
  }
  return candidates.sort((a, b) => b.score - a.score).slice(0, 3).map(({hint}) => hint);
}

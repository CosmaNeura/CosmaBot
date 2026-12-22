/**
 * Embedder interface for recipe retrieval.
 * The deterministic stub has no runtime or network dependencies.
 */

/** @typedef {{ embed(recipe: object, options?: {signal?: AbortSignal}): number[] | Promise<number[]> }} Embedder */

/**
 * Deterministic stub: hashes the structure-only recipe JSON into a fixed vector.
 * Not a model. No weights. No network.
 */
export function createStubEmbedder(dimensions = 8) {
  if (!Number.isInteger(dimensions) || dimensions < 1) {
    throw new Error('stub embedder dimensions must be a positive integer');
  }
  return {
    /** @param {object} recipe */
    embed(recipe) {
      const text = JSON.stringify(recipe);
      const vector = new Array(dimensions).fill(0);
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        vector[i % dimensions] = (vector[i % dimensions] + code * (i + 1)) % 10007;
      }
      const norm = Math.sqrt(vector.reduce((sum, n) => sum + n * n, 0)) || 1;
      return vector.map(n => Number((n / norm).toFixed(6)));
    },
  };
}

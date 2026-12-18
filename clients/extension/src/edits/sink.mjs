/**
 * EditPairSink: draft-vs-approved text pairs stay behind this interface.
 * In-memory test sink only in this PR — no cloud sink, no upload, nothing
 * written into recipes.
 */

/**
 * @typedef {{
 *   fieldLabel: string,
 *   fieldKind: string,
 *   draftText: string,
 *   approvedText: string,
 *   outcome: string,
 *   category: string|null,
 * }} EditPair
 */

/** @typedef {{ put(pair: EditPair): void|Promise<void>, list(): EditPair[]|Promise<EditPair[]> }} EditPairSink */

export function createMemoryEditPairSink() {
  /** @type {import('./sink.mjs').EditPair[]} */
  const rows = [];
  return {
    put(pair) {
      rows.push(Object.freeze({...pair}));
    },
    list() {
      return rows.slice();
    },
    clear() {
      rows.length = 0;
    },
  };
}

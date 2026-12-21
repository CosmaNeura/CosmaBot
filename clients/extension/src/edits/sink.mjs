/**
 * EditPairSink: draft-vs-approved pairs stay behind this interface as hashes only.
 * In-memory test sink only in this PR — no cloud sink, no upload, nothing
 * written into recipes. Raw draftText/approvedText must never appear here.
 */

/**
 * @typedef {{
 *   fieldLabel: string,
 *   fieldKind: string,
 *   draftHash: string,
 *   approvedHash: string,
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
      const draftHash = String(pair?.draftHash || '');
      const approvedHash = String(pair?.approvedHash || '');
      // Defense in depth: refuse any payload that still carries raw text keys.
      if (Object.prototype.hasOwnProperty.call(pair || {}, 'draftText')
        || Object.prototype.hasOwnProperty.call(pair || {}, 'approvedText')) {
        throw new Error('EditPairSink refuses raw draftText/approvedText');
      }
      rows.push(Object.freeze({
        fieldLabel: String(pair?.fieldLabel || ''),
        fieldKind: String(pair?.fieldKind || ''),
        draftHash,
        approvedHash,
        outcome: String(pair?.outcome || ''),
        category: pair?.category ?? null,
      }));
    },
    list() {
      return rows.slice();
    },
    clear() {
      rows.length = 0;
    },
  };
}

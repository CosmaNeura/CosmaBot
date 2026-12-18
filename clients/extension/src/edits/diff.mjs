/** Word-level edit distance helpers for draft vs approved text. */

export function tokenizeWords(text) {
  return String(text || '')
    .toLowerCase()
    .match(/[\p{L}\p{N}']+/gu) || [];
}

/** Levenshtein distance over word tokens. */
export function wordEditCount(draft, approved) {
  const a = tokenizeWords(draft);
  const b = tokenizeWords(approved);
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const prev = new Array(n + 1);
  const cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= n; j++) prev[j] = cur[j];
  }
  return prev[n];
}

export function editShare(draft, approved) {
  const a = tokenizeWords(draft);
  const b = tokenizeWords(approved);
  const denom = Math.max(a.length, b.length, 1);
  return wordEditCount(draft, approved) / denom;
}

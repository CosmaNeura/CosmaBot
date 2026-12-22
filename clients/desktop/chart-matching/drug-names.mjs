export function normalizeName(value) {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function editDistanceWithin(left, right, limit) {
  if (Math.abs(left.length - right.length) > limit) return false;
  let previous = Array.from({length: right.length + 1}, (_, index) => index);
  for (let index = 0; index < left.length; index += 1) {
    const next = [index + 1];
    for (let column = 0; column < right.length; column += 1) {
      next.push(Math.min(next[column] + 1, previous[column + 1] + 1,
        previous[column] + Number(left[index] !== right[column])));
    }
    if (Math.min(...next) > limit) return false;
    previous = next;
  }
  return previous.at(-1) <= limit;
}

function phoneticKey(name) {
  return (name[0] + name.slice(1).replace(/[aeiou]/g, '')).replace(/(.)\1+/g, '$1');
}

function similar(left, right) {
  return /^[a-z]{5,40}$/.test(left) && /^[a-z]{5,40}$/.test(right) &&
    (editDistanceWithin(left, right, 1) ||
      (phoneticKey(left) === phoneticKey(right) && editDistanceWithin(left, right, 2)));
}

function matchResult(kind, rows, catalogNames = []) {
  return {kind, rows, catalogNames};
}

export function matchDrug(term, chart, catalog) {
  const heard = normalizeName(term);
  if (!heard) return matchResult('unmatched', []);
  const rows = chart.map((row, index) => ({index, name: row.name, key: normalizeName(row.name)}));
  const exact = rows.filter((row) => row.key === heard);
  if (exact.length) return matchResult(exact.length === 1 ? 'chart-exact' : 'ambiguous', exact);

  const related = rows.filter((row) => row.key.startsWith(heard + ' '));
  if (related.length) {
    return matchResult(related.length === 1 ? 'chart-related' : 'ambiguous', related);
  }

  const exactCatalog = catalog.filter((name) => normalizeName(name) === heard);
  const fuzzy = rows.filter((row) => similar(heard, row.key));
  if (fuzzy.length) {
    return matchResult(fuzzy.length === 1 && !exactCatalog.length ? 'chart-fuzzy' : 'ambiguous',
      fuzzy, exactCatalog);
  }
  if (exactCatalog.length) return matchResult('catalog-exact', [], exactCatalog);

  const fuzzyCatalog = catalog.filter((name) => similar(heard, normalizeName(name)));
  return matchResult(fuzzyCatalog.length > 1 ? 'ambiguous'
    : fuzzyCatalog.length ? 'catalog-fuzzy' : 'unmatched', [], fuzzyCatalog);
}

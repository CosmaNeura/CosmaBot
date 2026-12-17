// CB-05 ChartSnapshot, draft source 30437da8:clients/extension/src/chart/types.mjs.
const rowFields = {
  meds: {name: true, dose: false, route: false, frequency: false, status: false},
  allergies: {substance: true, reaction: false},
  problems: {name: true, status: false},
  vitals: {kind: true, value: true, unit: false, date: false},
};
const noteFields = {text: true, date: false};
const sectionStates = new Set(['found', 'empty', 'not-found', 'ambiguous']);
const speakerRoles = new Set(['patient', 'clinician', 'unknown']);
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export const isText = (value) => typeof value === 'string' && value.trim().length > 0;
const isNullableText = (value) => value === null || isText(value);

function hasShape(record, required, optional = []) {
  return isRecord(record) && required.every((key) => Object.hasOwn(record, key)) &&
    Object.keys(record).every((key) => required.includes(key) || optional.includes(key));
}

function validRow(row, fields) {
  return hasShape(row, Object.keys(fields)) && Object.entries(fields).every(
    ([key, requiredText]) => (requiredText ? isText : isNullableText)(row[key]),
  );
}

function copySection(section, fields) {
  if (!hasShape(section, ['state'], ['items', 'listUpdatedAt']) ||
      !sectionStates.has(section.state) ||
      (Object.hasOwn(section, 'listUpdatedAt') && !isNullableText(section.listUpdatedAt))) {
    throw new TypeError('Invalid chart section');
  }
  const {state, items, listUpdatedAt = null} = section;
  if (state === 'found') {
    if (!Array.isArray(items) || !items.length || !Array.from(items).every((row) => validRow(row, fields))) {
      throw new TypeError('Invalid chart rows');
    }
    return {state, items: items.map((row) => ({...row})), listUpdatedAt};
  }
  if (Object.hasOwn(section, 'items') &&
      (state !== 'empty' || !Array.isArray(items) || items.length !== 0)) {
    throw new TypeError('Invalid chart section rows');
  }
  return {state, items: [], listUpdatedAt};
}

export function copyChart(snapshot) {
  if (!hasShape(snapshot, [...Object.keys(rowFields), 'lastNote'])) {
    throw new TypeError('Invalid chart snapshot');
  }
  const {lastNote} = snapshot;
  if (!hasShape(lastNote, ['state'], ['note']) || !sectionStates.has(lastNote.state) ||
      (lastNote.state === 'found'
        ? !validRow(lastNote.note, noteFields)
        : Object.hasOwn(lastNote, 'note') && (lastNote.state !== 'empty' || lastNote.note !== null))) {
    throw new TypeError('Invalid last note section');
  }
  // The matcher has no use for the last note. It never retains the note body.
  return Object.fromEntries(Object.entries(rowFields).map(
    ([section, fields]) => [section, copySection(snapshot[section], fields)],
  ));
}

export function copyTurns(bundle, visitId) {
  if (!hasShape(bundle, ['visitId', 'turns']) || !isText(visitId) || bundle.visitId !== visitId ||
      !Array.isArray(bundle.turns)) {
    throw new TypeError('Invalid visit turn bundle');
  }
  const ids = new Set();
  return Array.from(bundle.turns, (turn) => {
    if (!hasShape(turn, ['id', 'speaker', 'text']) || !isText(turn.id) ||
        !speakerRoles.has(turn.speaker) || !isText(turn.text) || ids.has(turn.id)) {
      throw new TypeError('Invalid visit turn');
    }
    ids.add(turn.id);
    return {...turn};
  });
}

import test from 'node:test';
import assert from 'node:assert/strict';
import {PROTOCOL_VERSION} from './constants.mjs';
import {parseRequest, SchemaError} from './schema.mjs';

function base(overrides = {}) {
  return JSON.stringify({
    version: PROTOCOL_VERSION,
    id: 'schema-1',
    kind: 'health',
    payload: {},
    ...overrides,
  });
}

test('schema accepts a minimal health request and freezes the result', () => {
  const parsed = parseRequest(base());
  assert.equal(parsed.version, PROTOCOL_VERSION);
  assert.equal(parsed.kind, 'health');
  assert.throws(() => {
    parsed.kind = 'model.infer';
  });
});

test('schema rejects unknown fields (fail closed)', () => {
  const raw = JSON.stringify({
    version: PROTOCOL_VERSION,
    id: 'schema-2',
    kind: 'health',
    payload: {},
    extra: true,
  });
  assert.throws(() => parseRequest(raw), (error) => {
    assert.ok(error instanceof SchemaError);
    assert.equal(error.code, 'unknown_field');
    return true;
  });

  // Nested unknown field on handshake client.
  const nested = JSON.stringify({
    version: PROTOCOL_VERSION,
    id: 'schema-3',
    kind: 'handshake',
    payload: {client: {name: 'ext', version: '1', surprise: 1}},
  });
  assert.throws(() => parseRequest(nested), (error) => {
    assert.equal(error.code, 'unknown_field');
    return true;
  });

  // Mutation kill: if unknown fields were ignored, parse would return ok.
  assert.throws(() => parseRequest(raw));
});

test('schema rejects oversize messages', () => {
  const max = 256;
  const padding = 'x'.repeat(max);
  const raw = JSON.stringify({
    version: PROTOCOL_VERSION,
    id: 'schema-4',
    kind: 'model.infer',
    payload: {prompt: padding},
  });
  assert.ok(Buffer.byteLength(raw, 'utf8') > max);
  assert.throws(() => parseRequest(raw, {maxMessageBytes: max}), (error) => {
    assert.equal(error.code, 'oversize');
    return true;
  });

  // Exactly at the limit still has to be valid JSON of a legal shape; keep a tiny legal body under the ceiling.
  const small = base();
  assert.ok(Buffer.byteLength(small, 'utf8') <= max);
  assert.equal(parseRequest(small, {maxMessageBytes: max}).kind, 'health');
});

test('schema rejects wrong types', () => {
  const cases = [
    JSON.stringify({
      version: PROTOCOL_VERSION,
      id: 99,
      kind: 'health',
      payload: {},
    }),
    JSON.stringify({
      version: PROTOCOL_VERSION,
      id: 'schema-5',
      kind: 'health',
      payload: [],
    }),
    JSON.stringify({
      version: PROTOCOL_VERSION,
      id: 'schema-6',
      kind: 'model.infer',
      payload: {prompt: 12},
    }),
    JSON.stringify({
      version: PROTOCOL_VERSION,
      id: 'schema-7',
      kind: 'handshake',
      payload: {client: {name: 'ext', version: false}},
    }),
    '{not-json',
    '',
  ];
  for (const raw of cases) {
    assert.throws(() => parseRequest(raw), (error) => {
      assert.ok(error instanceof SchemaError);
      assert.equal(error.code, 'bad_type');
      return true;
    });
  }
});

test('schema rejects unsupported protocol versions', () => {
  const raw = base({version: PROTOCOL_VERSION + 1});
  assert.throws(() => parseRequest(raw), (error) => {
    assert.equal(error.code, 'bad_version');
    return true;
  });
  const zero = base({version: 0});
  assert.throws(() => parseRequest(zero), (error) => {
    assert.equal(error.code, 'bad_version');
    return true;
  });
  // Mutation kill: accepting any integer version would make this pass.
  assert.throws(() => parseRequest(base({version: 999})));
});

test('schema bounds strings and shapes on both sides of each limit', () => {
  const infer = (prompt) => base({kind: 'model.infer', payload: {prompt}});
  const client = (name, version) => base({kind: 'handshake', payload: {client: {name, version}}});
  const accepted = [
    base({id: 'i'.repeat(128)}),
    infer('p'.repeat(16_384)),
    client('n'.repeat(64), 'v'.repeat(32)),
  ];
  for (const raw of accepted) assert.ok(parseRequest(raw));
  const refused = [
    base({id: ''}),
    base({id: 'i'.repeat(129)}),
    base({id: 'has space'}),
    base({kind: 'shell.exec'}),
    base({payload: null}),
    infer(''),
    infer('p'.repeat(16_385)),
    client('n'.repeat(65), '1'),
    client('ext', 'v'.repeat(33)),
    client('<b>', '1'),
    client('ext', '1 2'),
    '{"version":1}',
    '[]',
    'null',
  ];
  for (const raw of refused) assert.throws(() => parseRequest(raw), {code: 'bad_type'}, raw.slice(0, 80));
});

function proposeFill(overrides = {}) {
  return base({
    kind: 'model.propose_fill',
    payload: {
      actions: ['click', 'input'],
      fields: ['Subject', 'Category'],
      draft: {
        slot_subject: ['Invented follow-up'],
        slot_category: ['review', 'practice'],
      },
      ...overrides,
    },
  });
}

test('schema accepts the fixed model.propose_fill payload and freezes it', () => {
  const parsed = parseRequest(proposeFill());
  assert.equal(parsed.kind, 'model.propose_fill');
  assert.deepEqual(parsed.payload.fields, ['Subject', 'Category']);
  assert.deepEqual(parsed.payload.draft.slot_subject, ['Invented follow-up']);
  assert.deepEqual(parsed.payload.draft.slot_category, ['review', 'practice']);
  assert.throws(() => {
    parsed.payload.draft.slot_category.push('other');
  });
});

test('schema refuses any other model.propose_fill draft or fields', () => {
  const cases = [
    proposeFill({fields: ['Subject', 'Category', 'Notes']}),
    proposeFill({fields: ['Category', 'Subject']}),
    proposeFill({fields: ['Subject']}),
    proposeFill({
      draft: {
        slot_subject: ['Invented follow-up'],
        slot_category: ['review'],
      },
    }),
    proposeFill({
      draft: {
        slot_subject: ['Invented follow-up'],
        slot_category: ['review', 'practice', 'other'],
      },
    }),
    proposeFill({
      draft: {
        slot_subject: ['Other subject'],
        slot_category: ['review', 'practice'],
      },
    }),
    proposeFill({
      draft: {
        slot_subject: ['Invented follow-up'],
        slot_category: ['review', 'practice'],
        slot_extra: ['x'],
      },
    }),
    proposeFill({actions: []}),
    proposeFill({actions: ['CLICK WITH SPACE']}),
    proposeFill({prompt: 'free text'}),
  ];
  for (const raw of cases) {
    assert.throws(() => parseRequest(raw), (error) => {
      assert.ok(error instanceof SchemaError);
      assert.ok(error.code === 'bad_type' || error.code === 'unknown_field');
      return true;
    }, raw.slice(0, 120));
  }
});

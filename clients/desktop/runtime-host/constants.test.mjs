import test from 'node:test';
import assert from 'node:assert/strict';
import * as constants from './constants.mjs';

test('shipped bounds and allow-lists are pinned', () => {
  assert.deepEqual({...constants}, {
    PROTOCOL_VERSION: 1,
    DEFAULT_MAX_MESSAGE_BYTES: 65_536,
    DEFAULT_MAX_IN_FLIGHT: 2,
    DEFAULT_REQUEST_TIMEOUT_MS: 30_000,
    DEFAULT_MAX_RSS_BYTES: 12_884_901_888,
    DEFAULT_MAX_SWAP_GROWTH_BYTES: 268_435_456,
    DEFAULT_POLL_INTERVAL_MS: 500,
    HOST_NAME: 'com.cosmasos.desktop.runtime_host.loopback',
    ALLOWED_KINDS: ['health', 'handshake', 'model.infer', 'model.propose_fill'],
    PAIRING_REQUIRED_KINDS: ['model.infer', 'model.propose_fill'],
    PROPOSE_FILL_DRAFT: {
      slot_subject: ['Invented follow-up'],
      slot_category: ['review', 'practice'],
    },
    PROPOSE_FILL_FIELDS: ['Subject', 'Category'],
    ALLOWED_MODEL_TAGS: ['local-runtime'],
    MAX_PROVIDER_RESPONSE_BYTES: 1_048_576,
  });
});

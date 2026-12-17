import test from 'node:test';
import assert from 'node:assert/strict';
import {encodeFrame, tryDecodeFrame, FramingError} from './framing.mjs';

test('native-messaging framing round-trips a small JSON message', () => {
  const frame = encodeFrame({version: 1, id: 'f1', ok: true}, {maxMessageBytes: 1024});
  assert.equal(frame.readUInt32LE(0), frame.byteLength - 4);
  const decoded = tryDecodeFrame(frame, {maxMessageBytes: 1024});
  assert.deepEqual(JSON.parse(decoded.body), {version: 1, id: 'f1', ok: true});
  assert.equal(decoded.rest.byteLength, 0);
});

test('framing refuses oversize bodies and incomplete buffers wait', () => {
  assert.throws(
    () => encodeFrame({pad: 'x'.repeat(200)}, {maxMessageBytes: 64}),
    (error) => {
      assert.ok(error instanceof FramingError);
      assert.equal(error.code, 'oversize');
      return true;
    },
  );
  const partial = encodeFrame({ok: true}, {maxMessageBytes: 1024}).subarray(0, 3);
  assert.equal(tryDecodeFrame(partial, {maxMessageBytes: 1024}), null);
});

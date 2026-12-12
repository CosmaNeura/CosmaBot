/**
 * Chromium native-messaging stdio framing: uint32 LE length + UTF-8 JSON.
 * Used by the host entry and unit-tested for bound enforcement.
 */
import {DEFAULT_MAX_MESSAGE_BYTES} from '../constants.mjs';

export class FramingError extends Error {
  constructor(code, detail) {
    super(detail);
    this.name = 'FramingError';
    this.code = code;
  }
}

/**
 * Encode a JSON-serializable object as a native-messaging frame.
 * @param {object} message
 * @param {{maxMessageBytes?: number}} [options]
 */
export function encodeFrame(message, options = {}) {
  const maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (body.byteLength > maxMessageBytes) {
    throw new FramingError('oversize', `frame body exceeds ${maxMessageBytes} bytes`);
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.byteLength, 0);
  return Buffer.concat([header, body]);
}

/**
 * Decode the next frame from a buffer. Returns null if incomplete.
 * @param {Buffer} buffer
 * @param {{maxMessageBytes?: number}} [options]
 * @returns {{message: object, rest: Buffer} | null}
 */
export function tryDecodeFrame(buffer, options = {}) {
  const maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
  if (!Buffer.isBuffer(buffer)) {
    throw new FramingError('bad_type', 'frame buffer must be a Buffer');
  }
  if (buffer.byteLength < 4) return null;
  const length = buffer.readUInt32LE(0);
  if (!Number.isInteger(length) || length < 0) {
    throw new FramingError('bad_type', 'frame length is invalid');
  }
  if (length > maxMessageBytes) {
    throw new FramingError('oversize', `frame length ${length} exceeds ${maxMessageBytes}`);
  }
  if (buffer.byteLength < 4 + length) return null;
  const body = buffer.subarray(4, 4 + length);
  let message;
  try {
    message = JSON.parse(body.toString('utf8'));
  } catch {
    throw new FramingError('bad_type', 'frame body is not valid JSON');
  }
  return {message, rest: buffer.subarray(4 + length)};
}

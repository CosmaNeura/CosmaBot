import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {PassThrough, Writable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {createRuntimeHost} from '../host.mjs';
import {createStubModelProvider} from '../providers/stub.mjs';
import {encodeFrame, tryDecodeFrame} from './framing.mjs';
import {createStdioSession, serveStdio} from './session.mjs';
import {RECIPE_PROMPT} from '../test-fixtures/recipe-prompt.mjs';

const entry = fileURLToPath(new URL('../entry.mjs', import.meta.url));

function decodeAll(buffer) {
  const messages = [];
  for (let next; (next = tryDecodeFrame(buffer)); buffer = next.rest) messages.push(JSON.parse(next.body));
  assert.equal(buffer.byteLength, 0);
  return messages;
}

function open(options = {}) {
  const frames = [];
  const session = createStdioSession({
    host: createRuntimeHost({
      pairingEnabled: true,
      readMemory: () => ({rssBytes: 1, swapUsedBytes: 0}),
      ...options,
    }),
    write: (frame) => frames.push(frame),
  });
  return {session, replies: () => decodeAll(Buffer.concat(frames))};
}

const health = (id) => encodeFrame({version: 1, id, kind: 'health', payload: {}});
const infer = (id) =>
  encodeFrame({version: 1, id, kind: 'model.infer', payload: {prompt: RECIPE_PROMPT}});

function oversizeHeader() {
  const header = Buffer.alloc(4);
  header.writeUInt32LE(64 * 1024 + 1);
  return header;
}

function rawFrame(text) {
  const header = Buffer.alloc(4);
  header.writeUInt32LE(Buffer.byteLength(text));
  return Buffer.concat([header, Buffer.from(text)]);
}

test('session reassembles split frames and answers several from one chunk', async () => {
  const {session, replies} = open();
  const bytes = Buffer.concat([health('a'), health('b')]);
  session.push(bytes.subarray(0, 3));
  session.push(bytes.subarray(3));
  await session.settled();
  assert.deepEqual(replies().map(({id, ok}) => [id, ok]), [['a', true], ['b', true]]);
});

test('requests run concurrently, so the in-flight cap applies and health is not blocked', async () => {
  const {session, replies} = open({
    maxInFlight: 1,
    provider: createStubModelProvider({delayMs: 30}),
  });
  session.push(Buffer.concat([infer('slow'), infer('extra'), health('h')]));
  await session.settled();
  const all = replies();
  assert.equal(all.find(({id}) => id === 'extra').error.code, 'in_flight_limit');
  assert.equal(all.at(-1).id, 'slow');
  assert.equal(all.at(-1).ok, true);
});

test('a bad JSON frame is refused and the next frame is still answered', async () => {
  const {session, replies} = open();
  session.push(Buffer.concat([rawFrame('{nope'), health('after')]));
  await session.settled();
  assert.equal(session.hasFailed(), false);
  const all = replies();
  assert.equal(all[0].error.code, 'bad_type');
  assert.equal(all[1].id, 'after');
});

test('an oversize frame ends the session so its body is never read as frames', async () => {
  const {session, replies} = open();
  session.push(Buffer.concat([oversizeHeader(), health('smuggled')]));
  session.push(health('smuggled-later'));
  await session.settled();
  assert.equal(session.hasFailed(), true);
  assert.deepEqual(replies().map(({error}) => error?.code), ['oversize']);
});

test('a reply over the frame limit becomes a refusal for the same id', async () => {
  const {session, replies} = open({provider: createStubModelProvider({text: 'x'.repeat(70_000)})});
  session.push(infer('big'));
  await session.settled();
  assert.deepEqual(replies().map(({id, error}) => [id, error.code]), [['big', 'oversize_response']]);
});

async function runEntry(input, {end}) {
  const child = spawn(process.execPath, [entry], {stdio: ['pipe', 'pipe', 'inherit']});
  const chunks = [];
  child.stdout.on('data', (chunk) => chunks.push(chunk));
  child.stdin.write(input);
  if (end) child.stdin.end();
  const [code] = await once(child, 'close');
  return {code, replies: decodeAll(Buffer.concat(chunks))};
}

test('entry answers over real stdio with pairing off and exits cleanly', async () => {
  const {code, replies} = await runEntry(Buffer.concat([health('h'), infer('m')]), {end: true});
  assert.equal(code, 0);
  assert.equal(replies.find(({id}) => id === 'h').result.pairingEnabled, false);
  assert.equal(replies.find(({id}) => id === 'm').error.code, 'pairing_disabled');
});

test('entry refuses an oversize frame and exits nonzero without waiting for stdin', {timeout: 10_000}, async () => {
  const {code, replies} = await runEntry(oversizeHeader(), {end: false});
  assert.equal(code, 1);
  assert.deepEqual(replies.map(({error}) => error.code), ['oversize']);
});

test('a deeply nested frame is refused and the session keeps answering', async () => {
  const nested = rawFrame('['.repeat(5_000) + ']'.repeat(5_000));
  const {session, replies} = open();
  session.push(Buffer.concat([nested, health('after')]));
  await session.settled();
  assert.deepEqual(replies().map(({ok, error}) => [ok, error?.code]), [[false, 'bad_type'], [true, undefined]]);

  const real = await runEntry(Buffer.concat([nested, health('real')]), {end: true});
  assert.equal(real.code, 0);
  assert.equal(real.replies.at(-1).id, 'real');
});

test('a host that throws still yields a refusal without the error text', async () => {
  const frames = [];
  const session = createStdioSession({
    host: {
      relay: {maxMessageBytes: 1024},
      handleRaw: async () => {
        throw new Error('synthetic secret');
      },
    },
    write: (frame) => frames.push(frame),
  });
  session.push(health('x'));
  await session.settled();
  const [{error}] = decodeAll(Buffer.concat(frames));
  assert.deepEqual(error, {code: 'internal', message: 'request failed'});
});

test('peer disconnect aborts a running job, then flushes its refusal', {timeout: 5_000}, async () => {
  const started = Promise.withResolvers();
  const host = createRuntimeHost({
    pairingEnabled: true,
    readMemory: () => ({rssBytes: 1, swapUsedBytes: 0}),
    provider: {
      id: 'until-aborted',
      complete: ({signal}) => {
        started.resolve();
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => setTimeout(reject, 10, signal.reason));
        });
      },
    },
  });
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const served = serveStdio({host, stdin, stdout});
  stdin.write(infer('running'));
  await started.promise;
  stdin.end();
  assert.equal(await served, 0);
  assert.deepEqual(decodeAll(stdout.read()).map(({id, error}) => [id, error.code]), [['running', 'closed']]);
});

test('reading pauses while the peer ignores replies and resumes when it reads', {timeout: 5_000}, async () => {
  const held = [];
  const stdout = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, done) {
      held.push(done);
    },
  });
  const stdin = new PassThrough();
  const served = serveStdio({host: createRuntimeHost(), stdin, stdout});
  stdin.write(health('one'));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(stdin.isPaused(), true);
  stdin.write(health('two'));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(held.length, 1);
  held.shift()();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(held.length, 1, 'second request answered after drain');
  stdin.end();
  while (stdout.writableLength > 0 || held.length > 0) {
    held.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(await served, 0);
});

test('a closed reply pipe stops the running job and ends cleanly', {timeout: 5_000}, async () => {
  const started = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const host = createRuntimeHost({
    pairingEnabled: true,
    readMemory: () => ({rssBytes: 1, swapUsedBytes: 0}),
    provider: {
      id: 'until-aborted',
      complete: ({signal}) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            aborted.resolve(signal.reason);
            reject(signal.reason);
          });
          started.resolve();
        }),
    },
  });
  const stdin = new PassThrough();
  const stdout = new Writable({write: (_chunk, _encoding, done) => done(new Error('EPIPE'))});
  const served = serveStdio({host, stdin, stdout});
  stdin.write(infer('running'));
  await started.promise;
  stdin.write(health('unanswerable'));
  assert.equal(await served, 0);
  assert.equal((await aborted.promise).code, 'closed');
});

test('entry exits cleanly when the peer closes both pipes with replies queued', {timeout: 10_000}, async () => {
  const child = spawn(process.execPath, [entry], {stdio: ['pipe', 'pipe', 'pipe']});
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  child.stdin.on('error', () => {});
  child.stdin.write(Buffer.concat(Array.from({length: 20_000}, (_, i) => health(`q${i}`))));
  await once(child.stdout, 'readable');
  child.stdout.destroy();
  child.stdin.destroy();
  const [code] = await once(child, 'close');
  assert.deepEqual({code, stderr}, {code: 0, stderr: ''});
});

test('lost framing stops reading from the peer', async () => {
  const stdin = new PassThrough();
  const served = serveStdio({host: createRuntimeHost(), stdin, stdout: new PassThrough()});
  stdin.write(oversizeHeader());
  assert.equal(await served, 1);
  assert.equal(stdin.isPaused(), true);
});

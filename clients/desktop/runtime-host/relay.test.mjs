import test from 'node:test';
import assert from 'node:assert/strict';
import {createBoundedRelay, RelayError} from './relay.mjs';
import {PROTOCOL_VERSION} from './constants.mjs';
import {createRuntimeHost} from './host.mjs';
import {createStubModelProvider} from './providers/stub.mjs';
import {RECIPE_PROMPT} from './test-fixtures/recipe-prompt.mjs';

test('relay refuses bad limits and non-function work', async () => {
  for (const key of ['maxInFlight', 'maxMessageBytes', 'requestTimeoutMs']) {
    for (const value of [0, -1, 1.5, NaN, Infinity, '2']) {
      assert.throws(() => createBoundedRelay({[key]: value}), {code: 'bad_config'});
    }
  }
  await assert.rejects(createBoundedRelay().run('work'), {code: 'bad_type'});
});

test('bounded relay enforces max in-flight and releases slots after completion', async () => {
  const relay = createBoundedRelay({maxInFlight: 2, requestTimeoutMs: 5_000});
  let releaseFirst;
  let releaseSecond;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const secondGate = new Promise((resolve) => {
    releaseSecond = resolve;
  });

  const first = relay.run(async () => {
    await firstGate;
    return 'one';
  });
  const second = relay.run(async () => {
    await secondGate;
    return 'two';
  });

  // Wait until both are counted in-flight.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(relay.getInFlight(), 2);

  await assert.rejects(() => relay.run(async () => 'three'), (error) => {
    assert.ok(error instanceof RelayError);
    assert.equal(error.code, 'in_flight_limit');
    return true;
  });

  releaseFirst();
  assert.equal(await first, 'one');
  // Slot freed — a new request may enter.
  const third = relay.run(async () => 'three');
  releaseSecond();
  assert.equal(await second, 'two');
  assert.equal(await third, 'three');
  assert.equal(relay.getInFlight(), 0);
});

test('deadline aborts work and keeps its slot until it settles', async () => {
  const relay = createBoundedRelay({maxInFlight: 1, requestTimeoutMs: 30});
  let release;
  let signal;
  const pending = relay.run(deadline => {
    signal = deadline;
    return new Promise(resolve => { release = resolve; });
  });
  await assert.rejects(pending, {code: 'timeout'});
  assert.equal(signal.aborted, true);
  await assert.rejects(relay.run(async () => 'blocked'), {code: 'in_flight_limit'});
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await relay.run(async () => 'ok'), 'ok');
});

test('timeout refuses the caller, aborts the work and frees the slot once it settles', async () => {
  const relay = createBoundedRelay({maxInFlight: 1, requestTimeoutMs: 20});
  let reason;
  await assert.rejects(
    relay.run(
      (signal) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            reason = signal.reason;
            reject(signal.reason);
          });
        }),
    ),
    {code: 'timeout'},
  );
  assert.equal(reason?.code, 'timeout');
  assert.equal(relay.getInFlight(), 0);
  assert.equal(await relay.run(async () => 'next'), 'next');
});

test('work that ignores the timeout abort keeps its slot until it really ends', async () => {
  const relay = createBoundedRelay({maxInFlight: 1, requestTimeoutMs: 20});
  let end;
  const gate = new Promise((resolve) => {
    end = resolve;
  });
  await assert.rejects(relay.run(() => gate), {code: 'timeout'});
  assert.equal(relay.getInFlight(), 1);
  await assert.rejects(relay.run(async () => 'too many'), {code: 'in_flight_limit'});
  end();
  await gate;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(relay.getInFlight(), 0);
});

test('host request timeout reaches the provider as an abort', async () => {
  let aborted = false;
  const host = createRuntimeHost({
    pairingEnabled: true,
    maxInFlight: 1,
    requestTimeoutMs: 20,
    readMemory: () => ({rssBytes: 1, swapUsedBytes: 0}),
    provider: {
      id: 'hanging',
      complete: ({signal}) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(signal.reason);
          });
        }),
    },
  });
  const response = await host.handle({
    version: PROTOCOL_VERSION,
    id: 'hang-1',
    kind: 'model.infer',
    payload: {prompt: RECIPE_PROMPT},
  });
  assert.equal(response.error.code, 'timeout');
  assert.equal(aborted, true);
});

test('host surfaces in-flight limit through the response envelope', async () => {
  const host = createRuntimeHost({
    pairingEnabled: true,
    maxInFlight: 1,
    requestTimeoutMs: 5_000,
    provider: createStubModelProvider({delayMs: 80}),
    // Keep watchdog quiet.
    readMemory: () => ({rssBytes: 1, swapUsedBytes: 0}),
    maxRssBytes: 100,
    maxSwapGrowthBytes: 100,
  });

  const slow = host.handle({
    version: PROTOCOL_VERSION,
    id: 'slow-1',
    kind: 'model.infer',
    payload: {prompt: 'slow synthetic'},
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const blocked = await host.handle({
    version: PROTOCOL_VERSION,
    id: 'slow-2',
    kind: 'model.infer',
    payload: {prompt: 'blocked synthetic'},
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'in_flight_limit');
  // Health does no model work, so a busy host still answers it.
  const health = await host.handle({
    version: PROTOCOL_VERSION,
    id: 'busy-health',
    kind: 'health',
    payload: {},
  });
  assert.equal(health.ok, true);
  const done = await slow;
  assert.equal(done.ok, true);
});

test('finished work leaves no deadline timer behind', async () => {
  const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
  const before = timers();
  await createBoundedRelay({requestTimeoutMs: 60_000}).run(async () => 'ok');
  assert.equal(timers(), before);
});

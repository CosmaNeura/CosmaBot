import test from 'node:test';
import assert from 'node:assert/strict';
import {createBoundedRelay, RelayError} from './relay.mjs';
import {PROTOCOL_VERSION} from './constants.mjs';
import {createRuntimeHost} from './host.mjs';
import {createStubModelProvider} from './providers/stub.mjs';

test('bounded relay refuses oversize bodies before work runs', () => {
  const relay = createBoundedRelay({maxMessageBytes: 64, maxInFlight: 2});
  let ran = 0;
  assert.throws(() => relay.assertMessageSize('x'.repeat(65)), (error) => {
    assert.equal(error.code, 'oversize');
    return true;
  });
  assert.equal(ran, 0);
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
  const done = await slow;
  assert.equal(done.ok, true);
});

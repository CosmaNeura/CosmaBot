import test from 'node:test';
import assert from 'node:assert/strict';
import {createMemoryWatchdog, WatchdogError} from './watchdog.mjs';
import {createRuntimeHost} from './host.mjs';
import {PROTOCOL_VERSION} from './constants.mjs';
import {createStubModelProvider} from './providers/stub.mjs';

test('watchdog aborts when simulated swap growth exceeds the injectable limit', async () => {
  let samples = 0;
  const watchdog = createMemoryWatchdog({
    maxRssBytes: 10_000,
    maxSwapGrowthBytes: 100,
    pollIntervalMs: 5,
    readMemory() {
      samples += 1;
      // Baseline: swap 1_000. Later samples grow past the limit.
      if (samples === 1) return {rssBytes: 100, swapUsedBytes: 1_000};
      return {rssBytes: 100, swapUsedBytes: 1_000 + 250};
    },
  });

  await assert.rejects(
    () =>
      watchdog.run(async (signal) => {
        // Stay alive until the poller trips.
        while (!signal.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        const error = new Error('should have been aborted by watchdog');
        error.name = 'AbortError';
        throw error;
      }),
    (error) => {
      assert.ok(error instanceof WatchdogError);
      assert.equal(error.code, 'swap_growth');
      return true;
    },
  );
  assert.ok(samples >= 2);
});

test('watchdog aborts when RSS exceeds the injectable limit', async () => {
  let samples = 0;
  const watchdog = createMemoryWatchdog({
    maxRssBytes: 500,
    maxSwapGrowthBytes: 10_000,
    pollIntervalMs: 5,
    readMemory() {
      samples += 1;
      if (samples === 1) return {rssBytes: 100, swapUsedBytes: 0};
      return {rssBytes: 900, swapUsedBytes: 0};
    },
  });

  await assert.rejects(
    () =>
      watchdog.run(async (signal) => {
        while (!signal.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      }),
    (error) => {
      assert.equal(error.code, 'rss_limit');
      return true;
    },
  );
});

test('watchdog evaluate fails closed on swap growth without running work', () => {
  const watchdog = createMemoryWatchdog({
    maxRssBytes: 1_000,
    maxSwapGrowthBytes: 50,
    readMemory: () => ({rssBytes: 1, swapUsedBytes: 0}),
  });
  assert.throws(
    () =>
      watchdog.evaluate(
        {rssBytes: 10, swapUsedBytes: 100},
        {rssBytes: 10, swapUsedBytes: 200},
      ),
    (error) => {
      assert.equal(error.code, 'swap_growth');
      return true;
    },
  );
});

test('host model.infer returns swap_growth when the watchdog trips mid-job', async () => {
  let samples = 0;
  const host = createRuntimeHost({
    pairingEnabled: true,
    maxInFlight: 2,
    requestTimeoutMs: 5_000,
    maxRssBytes: 10_000,
    maxSwapGrowthBytes: 40,
    pollIntervalMs: 5,
    readMemory() {
      samples += 1;
      if (samples <= 1) return {rssBytes: 10, swapUsedBytes: 100};
      return {rssBytes: 10, swapUsedBytes: 200};
    },
    provider: createStubModelProvider({
      delayMs: 80,
      text: 'should-not-finish',
    }),
  });

  const response = await host.handle({
    version: PROTOCOL_VERSION,
    id: 'watch-1',
    kind: 'model.infer',
    payload: {prompt: 'synthetic perception prompt'},
  });
  assert.equal(response.ok, false);
  assert.equal(response.error.code, 'swap_growth');
  // Mutation kill: removing the watchdog abort would yield ok:true with stub text.
  assert.notEqual(response.result?.text, 'should-not-finish');
});

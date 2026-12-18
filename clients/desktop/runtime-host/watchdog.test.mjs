import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createMacModelMemoryReader,
  createMemoryWatchdog,
  parseMacSwapUsedBytes,
  parseMemorySizeToBytes,
  readMacModelMemory,
  readProcessRssBytes,
  resolveLocalModelPid,
  WatchdogError,
} from './watchdog.mjs';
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

test('watchdog allows work when model RSS and swap stay under limits', async () => {
  let samples = 0;
  const watchdog = createMemoryWatchdog({
    maxRssBytes: 1_000,
    maxSwapGrowthBytes: 200,
    pollIntervalMs: 5,
    readMemory() {
      samples += 1;
      return {rssBytes: 100 + samples, swapUsedBytes: 50 + samples};
    },
  });

  const result = await watchdog.run(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return 'ok-under-limit';
  });
  assert.equal(result, 'ok-under-limit');
  assert.ok(samples >= 2);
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

test('watchdog evaluate fails closed when model RSS is over the limit', () => {
  const watchdog = createMemoryWatchdog({
    maxRssBytes: 500,
    maxSwapGrowthBytes: 10_000,
    readMemory: () => ({rssBytes: 1, swapUsedBytes: 0}),
  });
  assert.throws(
    () =>
      watchdog.evaluate(
        {rssBytes: 100, swapUsedBytes: 0},
        {rssBytes: 501, swapUsedBytes: 0},
      ),
    (error) => {
      assert.equal(error.code, 'rss_limit');
      return true;
    },
  );
  // Under-threshold path stays quiet (mutation kill: inverted comparison).
  assert.doesNotThrow(() =>
    watchdog.evaluate(
      {rssBytes: 100, swapUsedBytes: 0},
      {rssBytes: 500, swapUsedBytes: 0},
    ),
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

test('parseMemorySizeToBytes accepts B K M G T units', () => {
  assert.equal(parseMemorySizeToBytes('100B'), 100);
  assert.equal(parseMemorySizeToBytes('2K'), 2 * 1024);
  assert.equal(parseMemorySizeToBytes('1.5M'), Math.round(1.5 * 1024 * 1024));
  assert.equal(parseMemorySizeToBytes('2G'), 2 * 1024 ** 3);
  assert.equal(parseMemorySizeToBytes('1T'), 1024 ** 4);
  assert.equal(parseMemorySizeToBytes('512MiB'), 512 * 1024 * 1024);
  assert.equal(parseMemorySizeToBytes('1.25GB'), Math.round(1.25 * 1024 ** 3));
  assert.throws(
    () => parseMemorySizeToBytes('not-a-size'),
    (error) => error instanceof WatchdogError && error.code === 'bad_snapshot',
  );
  assert.throws(
    () => parseMemorySizeToBytes('12P'),
    (error) => error instanceof WatchdogError && error.code === 'bad_snapshot',
  );
});

test('parseMacSwapUsedBytes accepts K M G units from sysctl output', () => {
  assert.equal(
    parseMacSwapUsedBytes('total = 2048.00M  used = 319.25M  free = 1728.75M'),
    Math.round(319.25 * 1024 * 1024),
  );
  assert.equal(
    parseMacSwapUsedBytes('total = 2.00G  used = 1.5G  free = 0.5G'),
    Math.round(1.5 * 1024 ** 3),
  );
  assert.equal(
    parseMacSwapUsedBytes('total = 2048.00M  used = 512K  free = 2047.50M'),
    512 * 1024,
  );
  assert.equal(
    parseMacSwapUsedBytes('total = 1.00G  used = 100B  free = 1.00G'),
    100,
  );
  assert.throws(
    () => parseMacSwapUsedBytes('total = 1G  free = 1G'),
    (error) => error instanceof WatchdogError && error.code === 'bad_snapshot',
  );
  assert.throws(
    () => parseMacSwapUsedBytes(''),
    (error) => error instanceof WatchdogError && error.code === 'bad_snapshot',
  );
});

test('readProcessRssBytes converts ps KiB output for the model pid', async () => {
  const calls = [];
  const rssBytes = await readProcessRssBytes(4242, {
    async runFile(command, args) {
      calls.push({command, args});
      return {stdout: '  2048 \n'};
    },
  });
  assert.equal(rssBytes, 2048 * 1024);
  assert.deepEqual(calls[0], {command: '/bin/ps', args: ['-o', 'rss=', '-p', '4242']});
});

test('readProcessRssBytes fails closed on missing pid or empty ps output', async () => {
  await assert.rejects(
    () => readProcessRssBytes(0),
    (error) => error instanceof WatchdogError && error.code === 'bad_snapshot',
  );
  await assert.rejects(
    () =>
      readProcessRssBytes(99, {
        async runFile() {
          return {stdout: '   \n'};
        },
      }),
    (error) => error instanceof WatchdogError && error.code === 'bad_snapshot',
  );
  await assert.rejects(
    () =>
      readProcessRssBytes(99, {
        async runFile() {
          throw new Error('ps failed');
        },
      }),
    (error) => {
      assert.ok(error instanceof WatchdogError);
      assert.equal(error.code, 'bad_snapshot');
      assert.match(error.message, /unable to read rss/);
      return true;
    },
  );
});

test('resolveLocalModelPid prefers an explicit model pid and process-table match', async () => {
  assert.equal(await resolveLocalModelPid({modelPid: 777}), 777);
  await assert.rejects(
    () => resolveLocalModelPid({modelPid: -1}),
    (error) => error instanceof WatchdogError && error.code === 'bad_snapshot',
  );

  const pid = await resolveLocalModelPid({
    processNames: ['ollama'],
    async runFile() {
      return {
        stdout: [
          '  111 WindowServer',
          '  222 ollama',
          '  333 Chrome',
        ].join('\n'),
      };
    },
  });
  assert.equal(pid, 222);

  await assert.rejects(
    () =>
      resolveLocalModelPid({
        processNames: ['ollama'],
        async runFile() {
          return {stdout: '111 WindowServer\n'};
        },
      }),
    (error) => {
      assert.equal(error.code, 'bad_snapshot');
      assert.match(error.message, /model process pid unavailable/);
      return true;
    },
  );
});

test('createMacModelMemoryReader measures model process RSS not host RSS', async () => {
  const hostRss = process.memoryUsage().rss;
  const reader = createMacModelMemoryReader({
    platform: 'darwin',
    modelPid: 9001,
    async readProcessRss(pid) {
      assert.equal(pid, 9001);
      return 7 * 1024 * 1024 * 1024;
    },
    async readSwapUsed() {
      return 319 * 1024 * 1024;
    },
  });

  const snapshot = await reader();
  assert.equal(snapshot.rssBytes, 7 * 1024 * 1024 * 1024);
  assert.equal(snapshot.swapUsedBytes, 319 * 1024 * 1024);
  // Mutation kill: falling back to process.memoryUsage().rss would match hostRss.
  assert.notEqual(snapshot.rssBytes, hostRss);
});

test('readMacModelMemory enforces over/under RSS via the model-process reader', async () => {
  let rss = 100;
  const readMemory = createMacModelMemoryReader({
    platform: 'darwin',
    modelPid: 55,
    async readProcessRss() {
      return rss;
    },
    async readSwapUsed() {
      return 10;
    },
  });

  const under = createMemoryWatchdog({
    maxRssBytes: 500,
    maxSwapGrowthBytes: 1_000,
    pollIntervalMs: 5,
    readMemory,
  });
  assert.equal(
    await under.run(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return 'under';
    }),
    'under',
  );

  rss = 900;
  const over = createMemoryWatchdog({
    maxRssBytes: 500,
    maxSwapGrowthBytes: 1_000,
    pollIntervalMs: 5,
    readMemory,
  });
  await assert.rejects(
    () =>
      over.run(async (signal) => {
        while (!signal.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      }),
    (error) => error instanceof WatchdogError && error.code === 'rss_limit',
  );
});

test('Mac model memory reader fails closed on snapshot read failures', async () => {
  await assert.rejects(
    () => readMacModelMemory({platform: 'linux'}),
    (error) => error instanceof WatchdogError && error.code === 'bad_snapshot',
  );

  const missingPid = createMacModelMemoryReader({
    platform: 'darwin',
    async resolveModelPid() {
      throw new WatchdogError('bad_snapshot', 'model process pid unavailable');
    },
  });
  await assert.rejects(
    () => missingPid(),
    (error) => {
      assert.equal(error.code, 'bad_snapshot');
      assert.match(error.message, /model process pid unavailable/);
      return true;
    },
  );

  const badPs = createMacModelMemoryReader({
    platform: 'darwin',
    modelPid: 1,
    async readProcessRss() {
      throw new Error('ps exploded');
    },
    async readSwapUsed() {
      return 0;
    },
  });
  await assert.rejects(
    () => badPs(),
    (error) => {
      assert.ok(error instanceof WatchdogError);
      assert.equal(error.code, 'bad_snapshot');
      assert.match(error.message, /unable to read model memory|ps exploded/);
      return true;
    },
  );

  const badSwap = createMacModelMemoryReader({
    platform: 'darwin',
    modelPid: 1,
    async readProcessRss() {
      return 1024;
    },
    async readSwapUsed() {
      throw new Error('sysctl failed');
    },
  });
  await assert.rejects(
    () => badSwap(),
    (error) => error instanceof WatchdogError && error.code === 'bad_snapshot',
  );

  // Fail-closed mid-job: snapshot failure aborts the model work, not the process.
  const watchdog = createMemoryWatchdog({
    maxRssBytes: 10_000,
    maxSwapGrowthBytes: 10_000,
    pollIntervalMs: 5,
    readMemory: createMacModelMemoryReader({
      platform: 'darwin',
      modelPid: 1,
      async readProcessRss() {
        throw new Error('transient ps failure');
      },
      async readSwapUsed() {
        return 0;
      },
    }),
  });
  await assert.rejects(
    () =>
      watchdog.run(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return 'should-not-finish';
      }),
    (error) => error instanceof WatchdogError && error.code === 'bad_snapshot',
  );
});

test('host model.infer returns bad_snapshot when model memory read fails', async () => {
  const host = createRuntimeHost({
    pairingEnabled: true,
    maxInFlight: 2,
    requestTimeoutMs: 5_000,
    maxRssBytes: 10_000,
    maxSwapGrowthBytes: 10_000,
    pollIntervalMs: 5,
    readMemory: createMacModelMemoryReader({
      platform: 'darwin',
      async resolveModelPid() {
        throw new WatchdogError('bad_snapshot', 'model process pid unavailable');
      },
    }),
    provider: createStubModelProvider({
      delayMs: 40,
      text: 'should-not-finish',
    }),
  });

  const response = await host.handle({
    version: PROTOCOL_VERSION,
    id: 'watch-snap-1',
    kind: 'model.infer',
    payload: {prompt: 'synthetic perception prompt'},
  });
  assert.equal(response.ok, false);
  assert.equal(response.error.code, 'bad_snapshot');
  assert.notEqual(response.result?.text, 'should-not-finish');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createMemoryWatchdog,
  createPlatformMemoryReader,
  parseDarwinSwapUsed,
  parseLinuxSwapUsed,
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

test('a tripped limit wins even when the work ignores the abort and returns', async () => {
  let samples = 0;
  const watchdog = createMemoryWatchdog({
    maxRssBytes: 500,
    pollIntervalMs: 1,
    readMemory: () => ({rssBytes: (samples += 1) === 1 ? 100 : 900, swapUsedBytes: 0}),
  });
  await assert.rejects(
    watchdog.run(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return 'should-not-surface';
    }),
    {code: 'rss_limit'},
  );
});

test('an outer abort stops the work, before or during the job', async () => {
  const watchdog = createMemoryWatchdog({
    pollIntervalMs: 1,
    readMemory: () => ({rssBytes: 1, swapUsedBytes: 0}),
  });
  const outer = new AbortController();
  const reason = new Error('outer timeout');
  const running = watchdog.run(
    (signal) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
        outer.abort(reason);
      }),
    {signal: outer.signal},
  );
  await assert.rejects(running, reason);

  let ran = false;
  await assert.rejects(
    watchdog.run(
      async () => {
        ran = true;
      },
      {signal: outer.signal},
    ),
    reason,
  );
  assert.equal(ran, false);
});

test('swap parsers read used swap and refuse text without it', () => {
  assert.equal(
    parseLinuxSwapUsed('MemTotal: 9 kB\nSwapTotal:       2048 kB\nSwapFree:        1536 kB\n'),
    512 * 1024,
  );
  assert.equal(
    parseDarwinSwapUsed('total = 2048.00M  used = 1005.25M  free = 1042.75M  (encrypted)\n'),
    1005.25 * 1024 * 1024,
  );
  assert.equal(parseDarwinSwapUsed('total = 4.00G  used = 1.50G  free = 2.50G'), 1.5 * 1024 ** 3);
  for (const parse of [parseLinuxSwapUsed, parseDarwinSwapUsed]) {
    assert.throws(() => parse('SwapTotal: 5 kB'), {code: 'bad_snapshot'});
  }
});

test('platform reader uses the matching source and fails closed without one', async () => {
  const sources = {
    readMeminfo: async () => 'SwapTotal: 10 kB\nSwapFree: 4 kB\n',
    readSwapusage: async () => 'total = 8.00K  used = 2.00K  free = 6.00K',
  };
  const linux = await createPlatformMemoryReader({platform: 'linux', ...sources})();
  assert.equal(linux.swapUsedBytes, 6 * 1024);
  assert.ok(linux.rssBytes > 0);
  const darwin = await createPlatformMemoryReader({platform: 'darwin', ...sources})();
  assert.equal(darwin.swapUsedBytes, 2 * 1024);
  await assert.rejects(createPlatformMemoryReader({platform: 'win32', ...sources})(), {
    code: 'bad_snapshot',
  });
  await assert.rejects(
    createPlatformMemoryReader({
      platform: 'linux',
      readMeminfo: async () => {
        throw new Error('unreadable');
      },
    })(),
    (error) => error instanceof WatchdogError && error.code === 'bad_snapshot',
  );
});

test('default reader works on this machine when it has a swap source', async (t) => {
  if (!['linux', 'darwin'].includes(process.platform)) return t.skip('no swap reader here');
  const snapshot = await createPlatformMemoryReader()();
  assert.ok(Number.isFinite(snapshot.swapUsedBytes) && snapshot.swapUsedBytes >= 0);
});

test('watchdog refuses bad limits, readers and work', async () => {
  const bad = {
    maxRssBytes: [0, -1, NaN, Infinity, '1'],
    maxSwapGrowthBytes: [0, -1, NaN, Infinity, '1'],
    pollIntervalMs: [0, -1, 1.5, NaN, Infinity, 10_001, 'x'],
    readMemory: ['reader'],
  };
  for (const [key, values] of Object.entries(bad)) {
    for (const value of values) {
      assert.throws(() => createMemoryWatchdog({[key]: value}), {code: 'bad_config'}, `${key} ${value}`);
    }
  }
  assert.ok(createMemoryWatchdog({pollIntervalMs: 10_000}));
  await assert.rejects(createMemoryWatchdog().run('work'), {code: 'bad_type'});
});

test('an unreadable or over-limit starting sample refuses the work', async () => {
  const refuse = async (snapshot, code) => {
    let ran = false;
    const watchdog = createMemoryWatchdog({maxRssBytes: 500, readMemory: () => snapshot});
    await assert.rejects(
      watchdog.run(async () => {
        ran = true;
      }),
      {code},
    );
    assert.equal(ran, false);
  };
  await refuse({rssBytes: 501, swapUsedBytes: 0}, 'rss_limit');
  for (const snapshot of [
    null,
    undefined,
    [],
    'x',
    {rssBytes: NaN, swapUsedBytes: 0},
    {rssBytes: -1, swapUsedBytes: 0},
    {rssBytes: 1, swapUsedBytes: NaN},
    {rssBytes: 1, swapUsedBytes: -1},
    {rssBytes: 1},
  ]) {
    await refuse(snapshot, 'bad_snapshot');
  }
});

test('an over-limit sample still in progress when the work ends is counted', async () => {
  let samples = 0;
  const watchdog = createMemoryWatchdog({
    maxRssBytes: 500,
    pollIntervalMs: 1,
    async readMemory() {
      samples += 1;
      if (samples === 1) return {rssBytes: 1, swapUsedBytes: 0};
      await new Promise((resolve) => setTimeout(resolve, 40));
      return {rssBytes: 900, swapUsedBytes: 0};
    },
  });
  await assert.rejects(
    watchdog.run(() => new Promise((resolve) => setTimeout(resolve, 5, 'early'))),
    {code: 'rss_limit'},
  );
});

test('an outer abort wins even when the work ignores it and returns', async () => {
  const outer = new AbortController();
  const watchdog = createMemoryWatchdog({readMemory: () => ({rssBytes: 1, swapUsedBytes: 0})});
  await assert.rejects(
    watchdog.run(
      async () => {
        outer.abort(new Error('outer'));
        return 'should-not-surface';
      },
      {signal: outer.signal},
    ),
    /outer/,
  );
});

test('ordinary work errors pass through unchanged', async () => {
  const watchdog = createMemoryWatchdog({readMemory: () => ({rssBytes: 1, swapUsedBytes: 0})});
  const error = new Error('work failed');
  await assert.rejects(
    watchdog.run(async () => {
      throw error;
    }),
    error,
  );
});

test('the macOS swap parser accepts uneven spacing', () => {
  assert.equal(parseDarwinSwapUsed('total=2048.00M  used=  1.50M free=2046.50M'), 1.5 * 1024 * 1024);
});

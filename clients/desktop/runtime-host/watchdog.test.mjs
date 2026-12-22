import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createMacModelMemoryReader,
  createMemoryWatchdog,
  createPlatformMemoryReader,
  matchesModelProcess,
  parseDarwinSwapUsed,
  parseMacSwapUsedBytes,
  parseMemorySizeToBytes,
  parseProcessTable,
  readMacModelMemory,
  readModelProcessGroupRssBytes,
  readProcessRssBytes,
  resolveLocalModelPid,
  WatchdogError,
} from './watchdog.mjs';
import {createRuntimeHost} from './host.mjs';
import {PROTOCOL_VERSION} from './constants.mjs';
import {createStubModelProvider} from './providers/stub.mjs';
import {RECIPE_PROMPT} from './test-fixtures/recipe-prompt.mjs';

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

test('macOS swap parser reads used swap and refuses text without it', () => {
  assert.equal(
    parseDarwinSwapUsed('total = 2048.00M  used = 1005.25M  free = 1042.75M  (encrypted)\n'),
    1005.25 * 1024 * 1024,
  );
  assert.equal(parseDarwinSwapUsed('total = 4.00G  used = 1.50G  free = 2.50G'), 1.5 * 1024 ** 3);
  // macOS makes swap on demand, so zero is a normal starting point.
  assert.equal(parseDarwinSwapUsed('total = 0.00M  used = 0.00M  free = 0.00M'), 0);
  assert.throws(() => parseDarwinSwapUsed('total = 5.00M'), {code: 'bad_snapshot'});
});

test('platform reader reads macOS swap and the model process group, and refuses every other platform', async () => {
  const ran = [];
  const ps = [
    '  101     1  1024 /usr/local/bin/node /synthetic/host.mjs',
    '  200     1  4096 /Applications/Ollama.app/Contents/Resources/ollama serve',
    '  201   200  8192 /Applications/Ollama.app/Contents/Resources/ollama runner --port 1',
  ].join('\n');
  const run = async (...args) => {
    ran.push(args);
    if (args[0] === '/bin/ps') return {stdout: `${ps}\n`};
    return {stdout: 'total = 8.00K  used = 2.00K  free = 6.00K'};
  };
  const darwin = await createPlatformMemoryReader({platform: 'darwin', run})();
  assert.equal(darwin.swapUsedBytes, 2 * 1024);
  // The model's RSS, serve plus runner, not this host's.
  assert.equal(darwin.rssBytes, (4096 + 8192) * 1024);
  // The timeout matters: a stuck sysctl would hold the request's slot.
  const call = ['/usr/sbin/sysctl', ['-n', 'vm.swapusage'], {timeout: 2_000, env: {LC_ALL: 'C'}}];
  assert.deepEqual(ran[0], call);
  assert.equal(ran[1][0], '/bin/ps');
  assert.equal(ran.length, 2);
  for (const platform of ['linux', 'win32', 'freebsd']) {
    await assert.rejects(createPlatformMemoryReader({platform, run})(), {code: 'bad_snapshot'});
  }
  assert.equal(ran.length, 2);
  const broken = async () => {
    throw new Error('/synthetic/path');
  };
  await assert.rejects(createPlatformMemoryReader({platform: 'darwin', run: broken})(), {
    code: 'bad_snapshot',
    message: 'unable to read swap usage',
  });
  // No model process running: refuse, with fixed text that names no path.
  const noModel = async (...args) =>
    args[0] === '/bin/ps'
      ? {stdout: '  101     1  1024 /synthetic/path/node host.mjs\n'}
      : {stdout: 'total = 8.00K  used = 2.00K  free = 6.00K'};
  await assert.rejects(createPlatformMemoryReader({platform: 'darwin', run: noModel})(), {
    code: 'bad_snapshot',
    message: 'unable to read model process memory',
  });
  const psBroken = async (...args) => {
    if (args[0] === '/bin/ps') throw new Error('/synthetic/path');
    return {stdout: 'total = 8.00K  used = 2.00K  free = 6.00K'};
  };
  await assert.rejects(createPlatformMemoryReader({platform: 'darwin', run: psBroken})(), {
    code: 'bad_snapshot',
    message: 'unable to read model process memory',
  });
});

test('default reader works on a real Mac', {skip: process.platform !== 'darwin'}, async () => {
  // This test process stands in for the model process.
  const snapshot = await createPlatformMemoryReader({modelPid: process.pid})();
  assert.ok(snapshot.swapUsedBytes >= 0);
  assert.ok(snapshot.rssBytes > 1024 * 1024);
});

test('by default a real provider needs a platform swap reading and the stub does not', async (t) => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', original));
  let calls = 0;
  const complete = async () => {
    calls += 1;
    return {text: 'ok'};
  };
  const ask = (options) =>
    createRuntimeHost({pairingEnabled: true, ...options}).handle({
      version: PROTOCOL_VERSION,
      id: 'default-reader',
      kind: 'model.infer',
      payload: {prompt: RECIPE_PROMPT},
    });
  for (const platform of ['linux', 'win32']) {
    Object.defineProperty(process, 'platform', {...original, value: platform});
    for (const id of ['ollama', 'mlx', 'unknown', 'STUB']) {
      assert.equal((await ask({provider: {id, complete}})).error.code, 'bad_snapshot', id);
    }
    assert.equal((await ask()).ok, true);
  }
  assert.equal(calls, 0);
  assert.equal((await ask({maxRssBytes: 1})).error.code, 'rss_limit');
  await assert.rejects(createMemoryWatchdog().run(async () => 'ran'), {code: 'bad_snapshot'});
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

/** Realistic macOS `ps -axo pid=,ppid=,rss=,args=` lines (KiB RSS). */
function psFixture(lines) {
  return `${lines.join('\n')}\n`;
}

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

test('readProcessRssBytes fails closed on missing pid or empty or non-digit ps output', async () => {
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
          return {stdout: '12.5\n'};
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

test('resolveLocalModelPid prefers an explicit model pid and highest-RSS match', async () => {
  assert.equal(await resolveLocalModelPid({modelPid: 777}), 777);
  await assert.rejects(
    () => resolveLocalModelPid({modelPid: -1}),
    (error) => error instanceof WatchdogError && error.code === 'bad_snapshot',
  );

  const pid = await resolveLocalModelPid({
    processNames: ['ollama'],
    processTable: parseProcessTable(
      psFixture([
        '  111     1    10 /System/Library/PrivateFrameworks/WindowServer',
        '  222     1    40 /usr/local/bin/ollama serve',
        '  333   222  9000 /usr/local/bin/ollama runner',
        '  444     1   500 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      ]),
    ),
  });
  // Prefer the runner (highest RSS), not the first serve/menu-bar hit.
  assert.equal(pid, 333);

  await assert.rejects(
    () =>
      resolveLocalModelPid({
        processNames: ['ollama'],
        processTable: parseProcessTable(
          psFixture(['  111     1    10 /System/Library/PrivateFrameworks/WindowServer']),
        ),
      }),
    (error) => {
      assert.equal(error.code, 'bad_snapshot');
      assert.match(error.message, /model process pid unavailable/);
      return true;
    },
  );
});

test('parseProcessTable keeps paths with spaces and rejects non-digit rss', () => {
  const rows = parseProcessTable(
    psFixture([
      ' 1001     1    40 /Applications/Ollama Helper.app/Contents/MacOS/Ollama',
      ' 1002  1001   120 /usr/local/bin/ollama serve',
    ]),
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0].pid, 1001);
  assert.equal(rows[0].args, '/Applications/Ollama Helper.app/Contents/MacOS/Ollama');
  assert.equal(rows[0].rssBytes, 40 * 1024);
  assert.throws(
    () => parseProcessTable(' 1001     1  12.5 /bin/ollama\n'),
    (error) => error instanceof WatchdogError && error.code === 'bad_snapshot',
  );
});

test('matchesModelProcess matches mlx_lm in args and exact ollama basename only', () => {
  assert.equal(
    matchesModelProcess(
      {args: '/opt/homebrew/bin/python3 -m mlx_lm.server --host 127.0.0.1'},
      ['mlx_lm', 'ollama'],
    ),
    true,
  );
  assert.equal(
    matchesModelProcess({args: '/usr/local/bin/ollama serve'}, ['ollama']),
    true,
  );
  assert.equal(
    matchesModelProcess({args: '/usr/bin/python3 /tmp/notes-about-ollama.py'}, ['ollama']),
    false,
  );
  assert.equal(
    matchesModelProcess({args: '/usr/bin/python3 /tmp/not_mlx_lm_tool.py'}, ['mlx_lm']),
    false,
  );
});

test('ollama multi-process fixture sums menu-bar serve and runner RSS with spaced paths', async () => {
  const table = parseProcessTable(
    psFixture([
      ' 1001     1    40 /Applications/Ollama Helper.app/Contents/MacOS/Ollama',
      ' 1002  1001   120 /usr/local/bin/ollama serve',
      ' 1003  1002 9000000 /usr/local/bin/ollama runner --model synthetic-e4b',
      ' 2000     1  5000 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      ' 2001  2000  8000 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/chrome_crashpad_handler',
    ]),
  );
  const rssBytes = await readModelProcessGroupRssBytes({
    processNames: ['ollama'],
    processTable: table,
  });
  // Mutation kill: returning only the first ollama (40) or serve (120) misses the runner.
  assert.equal(rssBytes, (40 + 120 + 9_000_000) * 1024);
  assert.notEqual(rssBytes, 40 * 1024);
  assert.notEqual(rssBytes, 120 * 1024);

  const reader = createMacModelMemoryReader({
    platform: 'darwin',
    processNames: ['ollama'],
    async readModelRss() {
      return readModelProcessGroupRssBytes({processNames: ['ollama'], processTable: table});
    },
    async readSwapUsed() {
      return 10;
    },
  });
  const snapshot = await reader();
  assert.equal(snapshot.rssBytes, (40 + 120 + 9_000_000) * 1024);

  const over = createMemoryWatchdog({
    maxRssBytes: (40 + 120 + 8_000_000) * 1024,
    maxSwapGrowthBytes: 1_000,
    readMemory: async () => snapshot,
  });
  assert.throws(
    () => over.evaluate(snapshot, snapshot),
    (error) => error instanceof WatchdogError && error.code === 'rss_limit',
  );
});

test('python mlx_lm process is matched via args and RSS is enforced', async () => {
  const table = parseProcessTable(
    psFixture([
      ' 3000     1   200 /bin/zsh',
      ' 3001  3000 850000 /opt/homebrew/bin/python3 -m mlx_lm.server --model /Models/Med Gemma E4B',
      ' 3002     1  1000 /usr/bin/python3 /tmp/unrelated_server.py',
    ]),
  );
  assert.equal(
    matchesModelProcess(table.find((row) => row.pid === 3001), ['mlx_lm', 'mlx-lm']),
    true,
  );
  const rssBytes = await readModelProcessGroupRssBytes({
    processNames: ['mlx_lm', 'mlx-lm'],
    processTable: table,
  });
  assert.equal(rssBytes, 850_000 * 1024);

  const snapshot = {
    rssBytes,
    swapUsedBytes: 0,
  };
  const under = createMemoryWatchdog({
    maxRssBytes: 900_000 * 1024,
    maxSwapGrowthBytes: 1_000,
    readMemory: async () => snapshot,
  });
  assert.doesNotThrow(() => under.evaluate(snapshot, snapshot));

  const over = createMemoryWatchdog({
    maxRssBytes: 800_000 * 1024,
    maxSwapGrowthBytes: 1_000,
    readMemory: async () => snapshot,
  });
  assert.throws(
    () => over.evaluate(snapshot, snapshot),
    (error) => error instanceof WatchdogError && error.code === 'rss_limit',
  );
});

test('explicit modelPid sums that process and its descendant children only', async () => {
  const table = parseProcessTable(
    psFixture([
      ' 4001     1   100 /opt/local-runtime/bin/model-parent',
      ' 4002  4001  5000 /opt/local-runtime/bin/model-child-a',
      ' 4003  4001  7000 /opt/local-runtime/bin/model-child-b',
      ' 4004  4002  3000 /opt/local-runtime/bin/model-grandchild',
      ' 4999     1 99999 /usr/local/bin/ollama runner',
    ]),
  );
  const rssBytes = await readModelProcessGroupRssBytes({
    modelPid: 4001,
    processTable: table,
  });
  // Includes parent + children + grandchild; excludes unrelated ollama runner.
  assert.equal(rssBytes, (100 + 5000 + 7000 + 3000) * 1024);
  assert.notEqual(rssBytes, (100 + 5000 + 7000 + 3000 + 99_999) * 1024);

  await assert.rejects(
    () =>
      readModelProcessGroupRssBytes({
        modelPid: 404,
        processTable: table,
      }),
    (error) => error instanceof WatchdogError && error.code === 'bad_snapshot',
  );

  const snapshot = {rssBytes, swapUsedBytes: 0};
  const over = createMemoryWatchdog({
    maxRssBytes: 10_000 * 1024,
    maxSwapGrowthBytes: 1_000,
    readMemory: async () => snapshot,
  });
  assert.throws(
    () => over.evaluate(snapshot, snapshot),
    (error) => error instanceof WatchdogError && error.code === 'rss_limit',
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

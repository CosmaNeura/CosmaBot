/**
 * Memory watchdog: abort a model job on RSS over limit or swap growth.
 * Snapshot reader and limits are injectable so tests can simulate swap growth
 * without touching real process memory.
 */
import {execFile} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {promisify} from 'node:util';
import {
  DEFAULT_MAX_RSS_BYTES,
  DEFAULT_MAX_SWAP_GROWTH_BYTES,
  DEFAULT_POLL_INTERVAL_MS,
} from './constants.mjs';

export class WatchdogError extends Error {
  constructor(code, detail) {
    super(detail);
    this.name = 'WatchdogError';
    this.code = code;
  }
}

/**
 * @typedef {{rssBytes: number, swapUsedBytes: number}} MemorySnapshot
 */

/**
 * @param {{
 *   maxRssBytes?: number,
 *   maxSwapGrowthBytes?: number,
 *   readMemory?: () => MemorySnapshot | Promise<MemorySnapshot>,
 *   pollIntervalMs?: number,
 * }} [options]
 */
export function createMemoryWatchdog(options = {}) {
  const maxRssBytes = options.maxRssBytes ?? DEFAULT_MAX_RSS_BYTES;
  const maxSwapGrowthBytes = options.maxSwapGrowthBytes ?? DEFAULT_MAX_SWAP_GROWTH_BYTES;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const readMemory = options.readMemory ?? defaultReadMemory;

  if (!Number.isFinite(maxRssBytes) || maxRssBytes < 1) {
    throw new WatchdogError('bad_config', 'maxRssBytes must be a positive number');
  }
  if (!Number.isFinite(maxSwapGrowthBytes) || maxSwapGrowthBytes < 1) {
    throw new WatchdogError('bad_config', 'maxSwapGrowthBytes must be a positive number');
  }
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 1 || pollIntervalMs > 10_000) {
    throw new WatchdogError('bad_config', 'pollIntervalMs must be an integer from 1 to 10000');
  }
  if (typeof readMemory !== 'function') {
    throw new WatchdogError('bad_config', 'readMemory must be a function');
  }

  function evaluate(baseline, current) {
    assertSnapshot(baseline, 'baseline');
    assertSnapshot(current, 'current');
    if (current.rssBytes > maxRssBytes) {
      throw new WatchdogError(
        'rss_limit',
        `rss ${current.rssBytes} exceeds limit ${maxRssBytes}`,
      );
    }
    const growth = current.swapUsedBytes - baseline.swapUsedBytes;
    if (growth > maxSwapGrowthBytes) {
      throw new WatchdogError(
        'swap_growth',
        `swap grew by ${growth} bytes (limit ${maxSwapGrowthBytes})`,
      );
    }
  }

  /**
   * Run async work while polling memory. Aborts via AbortController when limits trip.
   * Settles only once the work settles, so the caller's in-flight slot stays honest.
   * A tripped limit or outer abort always wins, even if the work ignored it and returned.
   * @template T
   * @param {(signal: AbortSignal) => Promise<T>} work
   * @param {{signal?: AbortSignal}} [runOptions] outer abort (request timeout)
   * @returns {Promise<T>}
   */
  async function run(work, {signal: outer} = {}) {
    if (typeof work !== 'function') {
      throw new WatchdogError('bad_type', 'work must be a function');
    }
    const baseline = await readMemory();
    // Fail closed on the starting sample too.
    evaluate(baseline, baseline);
    outer?.throwIfAborted();

    const controller = new AbortController();
    const onOuterAbort = () => controller.abort(outer.reason);
    outer?.addEventListener('abort', onOuterAbort, {once: true});

    let tripped = null;
    const poll = async () => {
      while (!controller.signal.aborted) {
        try {
          evaluate(baseline, await readMemory());
        } catch (error) {
          tripped = error;
          controller.abort(error);
          return;
        }
        await sleep(pollIntervalMs, controller.signal);
      }
    };

    const poller = poll();
    let result;
    let failure = null;
    try {
      result = await work(controller.signal);
    } catch (error) {
      failure = {error};
    }
    // Let a sample already under way finish, so its verdict still counts.
    controller.abort();
    outer?.removeEventListener('abort', onOuterAbort);
    await poller;
    if (tripped) throw tripped;
    outer?.throwIfAborted();
    if (failure) throw failure.error;
    return result;
  }

  return {
    maxRssBytes,
    maxSwapGrowthBytes,
    evaluate,
    run,
  };
}

function assertSnapshot(snapshot, label) {
  if (
    snapshot === null ||
    typeof snapshot !== 'object' ||
    Array.isArray(snapshot) ||
    !Number.isFinite(snapshot.rssBytes) ||
    snapshot.rssBytes < 0 ||
    !Number.isFinite(snapshot.swapUsedBytes) ||
    snapshot.swapUsedBytes < 0
  ) {
    throw new WatchdogError('bad_snapshot', `${label} memory snapshot is invalid`);
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, {once: true});
  });
}

const UNIT_BYTES = {K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4};

/** System-wide swap in use, from Linux /proc/meminfo text. */
export function parseLinuxSwapUsed(text) {
  const total = /^SwapTotal:\s+(\d+) kB$/m.exec(text);
  const free = /^SwapFree:\s+(\d+) kB$/m.exec(text);
  if (!total || !free) {
    throw new WatchdogError('bad_snapshot', 'swap totals missing from /proc/meminfo');
  }
  // No swap means growth can never show, so the fence would be blind.
  if (Number(total[1]) === 0) throw new WatchdogError('bad_snapshot', 'swap is turned off');
  return (Number(total[1]) - Number(free[1])) * 1024;
}

/** System-wide swap in use, from macOS `sysctl -n vm.swapusage` text. */
export function parseDarwinSwapUsed(text) {
  const used = /\bused\s*=\s*(\d+(?:\.\d+)?)([KMGT])\b/.exec(text);
  if (!used) {
    throw new WatchdogError('bad_snapshot', 'swap usage missing from sysctl output');
  }
  return Math.round(Number(used[1]) * UNIT_BYTES[used[2]]);
}

/**
 * Default reader: this process's RSS plus system-wide swap. Swap is the fence that
 * sees the model, which runs in a separate Ollama/MLX process. Platforms without
 * a swap reader (Windows today), and Linux with swap off, refuse model work
 * instead of reporting zero. macOS makes swap on demand, so zero is normal there.
 * Limit: the model's own RSS is not measured, and growth between two samples can
 * be missed, so a memory reader for the model process is needed before wiring.
 */
export function createPlatformMemoryReader({
  platform = process.platform,
  readMeminfo = () => readFile('/proc/meminfo', 'utf8'),
  run = promisify(execFile),
} = {}) {
  return async () => {
    let swapUsedBytes;
    try {
      if (platform === 'linux') swapUsedBytes = parseLinuxSwapUsed(await readMeminfo());
      if (platform === 'darwin') {
        const {stdout} = await run('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], {
          timeout: 2_000,
          env: {LC_ALL: 'C'},
        });
        swapUsedBytes = parseDarwinSwapUsed(stdout);
      }
    } catch (error) {
      if (error instanceof WatchdogError) throw error;
      throw new WatchdogError('bad_snapshot', 'unable to read swap usage');
    }
    if (swapUsedBytes === undefined) {
      throw new WatchdogError('bad_snapshot', `no swap reader for platform ${platform}`);
    }
    return {rssBytes: process.memoryUsage.rss(), swapUsedBytes};
  };
}

/** Platform is looked up per sample, so a test can stand in for another system. */
export const defaultReadMemory = () => createPlatformMemoryReader()();

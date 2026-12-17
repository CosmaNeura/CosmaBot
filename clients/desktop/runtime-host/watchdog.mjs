/**
 * Memory watchdog: abort a model job on RSS over limit or swap growth.
 * Snapshot reader and limits are injectable so tests can simulate swap growth
 * without touching real process memory.
 */
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {
  DEFAULT_MAX_RSS_BYTES,
  DEFAULT_MAX_SWAP_GROWTH_BYTES,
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
  const pollIntervalMs = options.pollIntervalMs ?? 25;
  const readMemory = options.readMemory ?? defaultReadMemory;

  if (!Number.isFinite(maxRssBytes) || maxRssBytes < 1) {
    throw new WatchdogError('bad_config', 'maxRssBytes must be a positive number');
  }
  if (!Number.isFinite(maxSwapGrowthBytes) || maxSwapGrowthBytes < 1) {
    throw new WatchdogError('bad_config', 'maxSwapGrowthBytes must be a positive number');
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
   * @template T
   * @param {(signal: AbortSignal) => Promise<T>} work
   * @returns {Promise<T>}
   */
  async function run(work) {
    if (typeof work !== 'function') {
      throw new WatchdogError('bad_type', 'work must be a function');
    }
    const baseline = await Promise.resolve(readMemory());
    assertSnapshot(baseline, 'baseline');
    // Fail closed on the starting sample too.
    evaluate(baseline, baseline);

    const controller = new AbortController();
    let lastError = null;
    const poll = async () => {
      while (!controller.signal.aborted) {
        try {
          const current = await Promise.resolve(readMemory());
          evaluate(baseline, current);
        } catch (error) {
          lastError = error;
          controller.abort(error);
          return;
        }
        await sleep(pollIntervalMs, controller.signal);
      }
    };

    const poller = poll();
    try {
      return await work(controller.signal);
    } catch (error) {
      if (controller.signal.aborted && lastError) {
        throw lastError;
      }
      if (controller.signal.aborted && error?.name === 'AbortError') {
        throw lastError ?? new WatchdogError('aborted', 'model job aborted by memory watchdog');
      }
      throw error;
    } finally {
      if (!controller.signal.aborted) {
        controller.abort();
      }
      await poller.catch(() => {});
    }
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
  return new Promise((resolve, reject) => {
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

/** Conservative default reader for Linux; tests should inject their own. */
export function defaultReadMemory() {
  try {
    const usage = process.memoryUsage();
    return {
      rssBytes: usage.rss,
      // Process-level swap is not portable; default reports zero so production
      // hosts must inject a platform reader. Zero growth never trips the fence.
      swapUsedBytes: 0,
    };
  } catch {
    throw new WatchdogError('bad_snapshot', 'unable to read process memory');
  }
}

const runFile = promisify(execFile);

/** Real provider jobs require a platform swap reading. macOS exposes system-wide
 * usage, so other processes can also trip this conservative bound. */
export async function readMacModelMemory() {
  if (process.platform !== 'darwin') throw new WatchdogError('bad_snapshot', 'platform reader required');
  const {stdout} = await runFile('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], {timeout: 1000});
  const match = stdout.match(/\bused\s*=\s*([0-9]+(?:\.[0-9]+)?)M\b/);
  if (!match) throw new WatchdogError('bad_snapshot', 'unable to read Mac swap');
  return {rssBytes: process.memoryUsage().rss, swapUsedBytes: Math.round(Number(match[1]) * 1024 * 1024)};
}

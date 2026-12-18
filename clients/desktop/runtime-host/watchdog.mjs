/**
 * Memory watchdog: abort a model job on model-process RSS over limit or swap growth.
 * Snapshot reader and limits are injectable so tests can simulate growth and
 * process-table reads without touching real process memory.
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

const MEMORY_UNIT_MULTIPLIERS = Object.freeze({
  B: 1,
  K: 1024,
  M: 1024 ** 2,
  G: 1024 ** 3,
  T: 1024 ** 4,
});

/** Default names matched when resolving the local model process on macOS. */
export const DEFAULT_MODEL_PROCESS_NAMES = Object.freeze(['ollama', 'mlx_lm', 'mlx-lm']);

const runFileDefault = promisify(execFile);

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

/**
 * Parse a memory quantity such as `512M`, `1.5G`, `1024K`, `100B`, or `2T`.
 * Accepts optional `i` / `iB` / `B` suffixes (e.g. `MiB`, `GB`).
 * @param {string} text
 * @returns {number} bytes
 */
export function parseMemorySizeToBytes(text) {
  if (typeof text !== 'string') {
    throw new WatchdogError('bad_snapshot', 'memory size must be a string');
  }
  const match = text.trim().match(/^([0-9]+(?:\.[0-9]+)?)\s*([BKMGT])(?:iB?|B)?$/i);
  if (!match) {
    throw new WatchdogError('bad_snapshot', `unable to parse memory size: ${text}`);
  }
  const value = Number(match[1]);
  const unit = match[2].toUpperCase();
  const multiplier = MEMORY_UNIT_MULTIPLIERS[unit];
  if (!Number.isFinite(value) || value < 0 || multiplier === undefined) {
    throw new WatchdogError('bad_snapshot', `unable to parse memory size: ${text}`);
  }
  return Math.round(value * multiplier);
}

/**
 * Parse the `used=` field from `sysctl -n vm.swapusage` with B/K/M/G/T units.
 * @param {string} stdout
 * @returns {number} bytes
 */
export function parseMacSwapUsedBytes(stdout) {
  if (typeof stdout !== 'string') {
    throw new WatchdogError('bad_snapshot', 'unable to read Mac swap');
  }
  const match = stdout.match(/\bused\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*([BKMGT])(?:iB?|B)?\b/i);
  if (!match) {
    throw new WatchdogError('bad_snapshot', 'unable to read Mac swap');
  }
  return parseMemorySizeToBytes(`${match[1]}${match[2]}`);
}

/**
 * Read RSS for one PID from the process table (`ps -o rss=` reports KiB).
 * @param {number} pid
 * @param {{runFile?: typeof runFileDefault}} [options]
 * @returns {Promise<number>} bytes
 */
export async function readProcessRssBytes(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new WatchdogError('bad_snapshot', 'model process pid unavailable');
  }
  const runFile = options.runFile ?? runFileDefault;
  let stdout;
  try {
    ({stdout} = await runFile('/bin/ps', ['-o', 'rss=', '-p', String(pid)], {timeout: 1000}));
  } catch (error) {
    throw new WatchdogError(
      'bad_snapshot',
      `unable to read rss for pid ${pid}: ${error?.message ?? error}`,
    );
  }
  const trimmed = String(stdout ?? '').trim();
  const kib = Number(trimmed);
  if (trimmed === '' || !Number.isFinite(kib) || kib < 0) {
    throw new WatchdogError('bad_snapshot', `unable to read rss for pid ${pid}`);
  }
  return Math.round(kib * 1024);
}

/**
 * Resolve the local model process PID from the process table.
 * Prefers an explicit pid, then an injectable resolver list of process names.
 * @param {{
 *   modelPid?: number,
 *   processNames?: readonly string[],
 *   runFile?: typeof runFileDefault,
 * }} [options]
 * @returns {Promise<number>}
 */
export async function resolveLocalModelPid(options = {}) {
  if (options.modelPid !== undefined) {
    if (!Number.isInteger(options.modelPid) || options.modelPid <= 0) {
      throw new WatchdogError('bad_snapshot', 'model process pid unavailable');
    }
    return options.modelPid;
  }
  const runFile = options.runFile ?? runFileDefault;
  const processNames = options.processNames ?? DEFAULT_MODEL_PROCESS_NAMES;
  let stdout;
  try {
    ({stdout} = await runFile('/bin/ps', ['-axo', 'pid=,comm='], {timeout: 1000}));
  } catch (error) {
    throw new WatchdogError(
      'bad_snapshot',
      `unable to resolve model process: ${error?.message ?? error}`,
    );
  }
  const wanted = new Set(
    [...processNames]
      .map((name) => (typeof name === 'string' ? name.trim().toLowerCase() : ''))
      .filter((name) => name.length > 0),
  );
  if (wanted.size === 0) {
    throw new WatchdogError('bad_snapshot', 'model process pid unavailable');
  }
  for (const line of String(stdout ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([0-9]+)\s+(\S+)/);
    if (!match) continue;
    const pid = Number(match[1]);
    const command = match[2].toLowerCase();
    const base = command.split('/').pop() ?? command;
    if (wanted.has(base) || [...wanted].some((name) => base.includes(name))) {
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
  }
  throw new WatchdogError('bad_snapshot', 'model process pid unavailable');
}

/**
 * Build a Mac model-memory snapshot reader.
 * Measures the local model process RSS (not the Node host) plus system swap used.
 * All OS readers are injectable for deterministic tests.
 * @param {{
 *   platform?: NodeJS.Platform,
 *   modelPid?: number,
 *   processNames?: readonly string[],
 *   resolveModelPid?: (opts: object) => number | Promise<number>,
 *   readProcessRss?: (pid: number, opts?: object) => number | Promise<number>,
 *   readSwapUsed?: (opts?: object) => number | Promise<number>,
 *   runFile?: typeof runFileDefault,
 * }} [options]
 * @returns {() => Promise<MemorySnapshot>}
 */
export function createMacModelMemoryReader(options = {}) {
  const platform = options.platform ?? process.platform;
  const runFile = options.runFile ?? runFileDefault;
  const resolveModelPid = options.resolveModelPid ?? resolveLocalModelPid;
  const readProcessRss = options.readProcessRss ?? readProcessRssBytes;
  const readSwapUsed =
    options.readSwapUsed ??
    (async (deps = {}) => {
      const exec = deps.runFile ?? runFile;
      let stdout;
      try {
        ({stdout} = await exec('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], {timeout: 1000}));
      } catch (error) {
        throw new WatchdogError(
          'bad_snapshot',
          `unable to read Mac swap: ${error?.message ?? error}`,
        );
      }
      return parseMacSwapUsedBytes(String(stdout ?? ''));
    });

  return async function readMacModelMemorySnapshot() {
    if (platform !== 'darwin') {
      throw new WatchdogError('bad_snapshot', 'platform reader required');
    }
    try {
      const pid = await Promise.resolve(
        resolveModelPid({
          modelPid: options.modelPid,
          processNames: options.processNames,
          runFile,
        }),
      );
      const rssBytes = await Promise.resolve(readProcessRss(pid, {runFile}));
      const swapUsedBytes = await Promise.resolve(readSwapUsed({runFile}));
      const snapshot = {rssBytes, swapUsedBytes};
      assertSnapshot(snapshot, 'model');
      return snapshot;
    } catch (error) {
      if (error instanceof WatchdogError) throw error;
      throw new WatchdogError(
        'bad_snapshot',
        `unable to read model memory: ${error?.message ?? error}`,
      );
    }
  };
}

/**
 * Real provider jobs require platform model-process RSS + swap reading.
 * Defaults to the local model process table entry on macOS; inject deps in tests.
 * @param {Parameters<typeof createMacModelMemoryReader>[0]} [options]
 * @returns {Promise<MemorySnapshot>}
 */
export async function readMacModelMemory(options = {}) {
  return createMacModelMemoryReader(options)();
}

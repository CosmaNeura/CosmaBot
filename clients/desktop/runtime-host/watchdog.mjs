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

/**
 * @typedef {{
 *   pid: number,
 *   ppid: number,
 *   rssKiB: number,
 *   rssBytes: number,
 *   args: string,
 * }} ProcessTableRow
 */

const MEMORY_UNIT_MULTIPLIERS = Object.freeze({
  B: 1,
  K: 1024,
  M: 1024 ** 2,
  G: 1024 ** 3,
  T: 1024 ** 4,
});

/** Default names matched when resolving the local model process on macOS. */
export const DEFAULT_MODEL_PROCESS_NAMES = Object.freeze([
  'ollama',
  'llama-server',
  'mlx_lm',
  'mlx-lm',
]);

/** Names matched against full command args (Python `-m` modules), not only argv0. */
const ARGS_SUBSTRING_MODEL_NAMES = Object.freeze(new Set(['mlx_lm', 'mlx-lm']));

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
 * Parse `ps -axo pid=,ppid=,rss=,args=` output. Args keep spaces (paths with spaces).
 * @param {string} stdout
 * @returns {ProcessTableRow[]}
 */
export function parseProcessTable(stdout) {
  if (typeof stdout !== 'string') {
    throw new WatchdogError('bad_snapshot', 'unable to read process table');
  }
  /** @type {ProcessTableRow[]} */
  const rows = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*\S)\s*$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const rssToken = match[3];
    if (!/^\d+$/.test(rssToken)) {
      throw new WatchdogError('bad_snapshot', `unable to parse process rss: ${rssToken}`);
    }
    const rssKiB = Number(rssToken);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) {
      continue;
    }
    rows.push({
      pid,
      ppid,
      rssKiB,
      rssBytes: rssKiB * 1024,
      args: match[4],
    });
  }
  return rows;
}

/**
 * Exact binary match against a full args string without truncating paths that
 * contain spaces (e.g. `/Applications/Ollama Helper.app/.../Ollama`).
 * Requires the name at argv start or after `/`, ending at whitespace or EOL.
 * @param {string} args
 * @param {string} name
 * @returns {boolean}
 */
function matchesExactBinaryName(args, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|/)${escaped}(?:\\s|$)`, 'i').test(args);
}

/**
 * Whether a process-table row matches a configured model process name.
 * Exact path/basename match for binaries (ollama, llama-server); full-args
 * match for Python modules (mlx_lm / mlx-lm).
 * @param {ProcessTableRow} row
 * @param {Iterable<string>} processNames
 * @returns {boolean}
 */
export function matchesModelProcess(row, processNames) {
  if (!row || typeof row.args !== 'string') return false;
  const args = row.args;

  for (const rawName of processNames) {
    if (typeof rawName !== 'string') continue;
    const name = rawName.trim().toLowerCase();
    if (!name) continue;

    if (ARGS_SUBSTRING_MODEL_NAMES.has(name)) {
      // Match `python3 -m mlx_lm.server`, `/path/mlx_lm/...`, or `mlx-lm`.
      if (/(?:^|[\s/\\.-])mlx[_-]lm(?:$|[\s/\\.-])/i.test(args)) return true;
      continue;
    }

    if (matchesExactBinaryName(args, name)) return true;
  }
  return false;
}

/**
 * Collect root PIDs and every descendant, without double-counting.
 * @param {ProcessTableRow[]} rows
 * @param {Iterable<number>} rootPids
 * @returns {Set<number>}
 */
export function collectProcessTreePids(rows, rootPids) {
  const childrenByParent = new Map();
  for (const row of rows) {
    const list = childrenByParent.get(row.ppid);
    if (list) list.push(row.pid);
    else childrenByParent.set(row.ppid, [row.pid]);
  }
  const selected = new Set();
  const stack = [...rootPids];
  while (stack.length > 0) {
    const pid = stack.pop();
    if (!Number.isInteger(pid) || pid <= 0 || selected.has(pid)) continue;
    selected.add(pid);
    const children = childrenByParent.get(pid);
    if (children) {
      for (const child of children) stack.push(child);
    }
  }
  return selected;
}

/**
 * Read the process table via `ps -axo pid=,ppid=,rss=,args=`.
 * @param {{runFile?: typeof runFileDefault}} [options]
 * @returns {Promise<ProcessTableRow[]>}
 */
export async function listProcessTable(options = {}) {
  const runFile = options.runFile ?? runFileDefault;
  let stdout;
  try {
    ({stdout} = await runFile('/bin/ps', ['-axo', 'pid=,ppid=,rss=,args='], {timeout: 1000}));
  } catch (error) {
    throw new WatchdogError(
      'bad_snapshot',
      `unable to read process table: ${error?.message ?? error}`,
    );
  }
  return parseProcessTable(String(stdout ?? ''));
}

/**
 * Sum RSS for matching model processes and their descendants (or an explicit
 * modelPid tree). Each PID is counted at most once.
 * @param {{
 *   modelPid?: number,
 *   processNames?: readonly string[],
 *   runFile?: typeof runFileDefault,
 *   processTable?: ProcessTableRow[],
 * }} [options]
 * @returns {Promise<number>} bytes
 */
export async function readModelProcessGroupRssBytes(options = {}) {
  const processNames = options.processNames ?? DEFAULT_MODEL_PROCESS_NAMES;
  const rows = options.processTable ?? (await listProcessTable({runFile: options.runFile}));
  const byPid = new Map(rows.map((row) => [row.pid, row]));

  /** @type {Set<number>} */
  const roots = new Set();
  if (options.modelPid !== undefined) {
    if (!Number.isInteger(options.modelPid) || options.modelPid <= 0) {
      throw new WatchdogError('bad_snapshot', 'model process pid unavailable');
    }
    if (!byPid.has(options.modelPid)) {
      throw new WatchdogError('bad_snapshot', `model process pid unavailable: ${options.modelPid}`);
    }
    roots.add(options.modelPid);
  } else {
    const wanted = [...processNames]
      .map((name) => (typeof name === 'string' ? name.trim() : ''))
      .filter((name) => name.length > 0);
    if (wanted.length === 0) {
      throw new WatchdogError('bad_snapshot', 'model process pid unavailable');
    }
    for (const row of rows) {
      if (matchesModelProcess(row, wanted)) roots.add(row.pid);
    }
    if (roots.size === 0) {
      throw new WatchdogError('bad_snapshot', 'model process pid unavailable');
    }
  }

  const selected = collectProcessTreePids(rows, roots);
  let totalBytes = 0;
  for (const pid of selected) {
    const row = byPid.get(pid);
    if (row) totalBytes += row.rssBytes;
  }
  if (!Number.isFinite(totalBytes) || totalBytes < 0) {
    throw new WatchdogError('bad_snapshot', 'unable to sum model process rss');
  }
  return totalBytes;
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
  if (!/^\d+$/.test(trimmed)) {
    throw new WatchdogError('bad_snapshot', `unable to read rss for pid ${pid}`);
  }
  const kib = Number(trimmed);
  return kib * 1024;
}

/**
 * Resolve a representative local model process PID from the process table.
 * Prefers an explicit pid; otherwise returns the matching process with the
 * largest RSS (measurement still sums the full tree separately).
 * @param {{
 *   modelPid?: number,
 *   processNames?: readonly string[],
 *   runFile?: typeof runFileDefault,
 *   processTable?: ProcessTableRow[],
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
  const processNames = options.processNames ?? DEFAULT_MODEL_PROCESS_NAMES;
  const rows = options.processTable ?? (await listProcessTable({runFile: options.runFile}));
  const wanted = [...processNames]
    .map((name) => (typeof name === 'string' ? name.trim() : ''))
    .filter((name) => name.length > 0);
  if (wanted.length === 0) {
    throw new WatchdogError('bad_snapshot', 'model process pid unavailable');
  }
  let best = null;
  for (const row of rows) {
    if (!matchesModelProcess(row, wanted)) continue;
    if (!best || row.rssKiB > best.rssKiB) best = row;
  }
  if (!best) {
    throw new WatchdogError('bad_snapshot', 'model process pid unavailable');
  }
  return best.pid;
}

/**
 * Build a Mac model-memory snapshot reader.
 * Measures local model-process group RSS (matching processes + descendants),
 * not the Node host, plus system swap used. All OS readers are injectable.
 * @param {{
 *   platform?: NodeJS.Platform,
 *   modelPid?: number,
 *   processNames?: readonly string[],
 *   resolveModelPid?: (opts: object) => number | Promise<number>,
 *   readProcessRss?: (pid: number, opts?: object) => number | Promise<number>,
 *   readModelRss?: (opts?: object) => number | Promise<number>,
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
  const readModelRss =
    options.readModelRss ??
    ((deps = {}) =>
      readModelProcessGroupRssBytes({
        modelPid: options.modelPid,
        processNames: options.processNames,
        runFile: deps.runFile ?? runFile,
      }));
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

  const useSinglePidPath =
    typeof options.readProcessRss === 'function' || typeof options.resolveModelPid === 'function';

  return async function readMacModelMemorySnapshot() {
    if (platform !== 'darwin') {
      throw new WatchdogError('bad_snapshot', 'platform reader required');
    }
    try {
      let rssBytes;
      if (useSinglePidPath) {
        const pid = await Promise.resolve(
          resolveModelPid({
            modelPid: options.modelPid,
            processNames: options.processNames,
            runFile,
          }),
        );
        rssBytes = await Promise.resolve(readProcessRss(pid, {runFile}));
      } else {
        rssBytes = await Promise.resolve(readModelRss({runFile}));
      }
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
 * Defaults to the local model process-group RSS on macOS; inject deps in tests.
 * @param {Parameters<typeof createMacModelMemoryReader>[0]} [options]
 * @returns {Promise<MemorySnapshot>}
 */
export async function readMacModelMemory(options = {}) {
  return createMacModelMemoryReader(options)();
}

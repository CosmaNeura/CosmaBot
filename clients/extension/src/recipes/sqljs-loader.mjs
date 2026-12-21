/**
 * Load sql.js with the locally packaged WASM binary only.
 * Zero remote fetch: wasm bytes come from chrome.runtime.getURL('sql-wasm.wasm')
 * or an explicit wasmBinary (tests).
 */

import initSqlJs from 'sql.js';

/**
 * @param {{
 *   runtime?: {getURL(path: string): string},
 *   fetcher?: typeof fetch,
 *   wasmBinary?: Uint8Array|null,
 * }} [options]
 * @returns {Promise<{initSqlJs: typeof initSqlJs, wasmBinary: Uint8Array}>}
 */
export async function loadLocalSqlJs({
  runtime = globalThis.chrome?.runtime,
  fetcher = globalThis.fetch?.bind(globalThis),
  wasmBinary = null,
} = {}) {
  let bytes = wasmBinary;
  if (!bytes) {
    if (!runtime?.getURL || typeof fetcher !== 'function') {
      throw new Error('sql-wasm.wasm loader requires chrome.runtime.getURL and fetch');
    }
    const url = runtime.getURL('sql-wasm.wasm');
    if (!url || /^https?:/i.test(url)) {
      throw new Error('sql-wasm.wasm must resolve to a local extension URL');
    }
    const response = await fetcher(url);
    if (!response?.ok) {
      throw new Error('sql-wasm.wasm missing from extension package');
    }
    bytes = new Uint8Array(await response.arrayBuffer());
  }
  return {initSqlJs, wasmBinary: bytes};
}

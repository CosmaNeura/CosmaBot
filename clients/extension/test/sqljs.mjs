/** Load sql.js with the local WASM binary for Node tests. */

import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import initSqlJs from 'sql.js';

const wasmPath = fileURLToPath(new URL('../node_modules/sql.js/dist/sql-wasm.wasm', import.meta.url));
const wasmBinary = readFileSync(wasmPath);

export async function loadSqlJs() {
  return initSqlJs({wasmBinary});
}

export {initSqlJs, wasmBinary};

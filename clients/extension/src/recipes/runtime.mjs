/**
 * Extension-runtime recipe store: local sql.js + chrome.storage.local only.
 * No network, no cloud sync, no typed values.
 */

import {createStubEmbedder} from './embedder.mjs';
import {ingestWatchSession} from './ingest.mjs';
import {createChromeStoragePersist} from './persist.mjs';
import {loadLocalSqlJs} from './sqljs-loader.mjs';
import {openRecipeStore} from './store.mjs';

/**
 * Open the on-device recipe store for the extension service worker.
 * @param {{
 *   initSqlJs?: Function,
 *   wasmBinary?: Uint8Array|null,
 *   persist?: {load(): Promise<Uint8Array|null>, save(bytes: Uint8Array|null): Promise<void>},
 *   runtime?: {getURL(path: string): string},
 *   fetcher?: typeof fetch,
 *   storage?: object,
 * }} [options]
 */
export async function openExtensionRecipeStore(options = {}) {
  const loaded = options.initSqlJs && options.wasmBinary
    ? {initSqlJs: options.initSqlJs, wasmBinary: options.wasmBinary}
    : await loadLocalSqlJs({
      runtime: options.runtime,
      fetcher: options.fetcher,
      wasmBinary: options.wasmBinary ?? null,
    });
  const persist = options.persist
    || createChromeStoragePersist(options.storage || globalThis.chrome?.storage?.local);
  const store = await openRecipeStore({
    initSqlJs: options.initSqlJs || loaded.initSqlJs,
    wasmBinary: loaded.wasmBinary,
    persist,
  });
  return store;
}

/**
 * Strip → validate → persist a finished watch dump. Returns metadata only.
 * @param {object} dump
 * @param {{
 *   store: {save(recipe: object, embedding: number[]|null): Promise<{id: string, created_at?: number, recipe?: object}>, list(): Promise<object[]>},
 *   embedder?: {embed(recipe: object): number[]}|null,
 * }} options
 */
export async function persistWatchDump(dump, {store, embedder = createStubEmbedder()} = {}) {
  if (!store?.save) {
    return {stored: false, reason: 'no-store', recipeCount: 0};
  }
  const result = await ingestWatchSession({dump, store, embedder});
  const rows = await store.list();
  return {
    stored: result.stored === true,
    id: result.id ?? null,
    reason: result.stored ? null : (result.reason || 'schema'),
    recipeCount: rows.length,
    // Metadata only — never recipe JSON, typed values, or page text.
    recipes: rows.map((row) => ({
      id: row.id,
      created_at: row.created_at,
    })),
  };
}

/**
 * Panel-safe recipe list: id + created_at only.
 * @param {{list(): Promise<object[]>}|null} store
 */
export async function listRecipeMetadata(store) {
  if (!store?.list) return {recipeCount: 0, recipes: []};
  const rows = await store.list();
  return {
    recipeCount: rows.length,
    recipes: rows.map((row) => ({id: row.id, created_at: row.created_at})),
  };
}

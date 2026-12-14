/**
 * Local-only recipe SQLite store (sql.js / SQLite WASM).
 * No network calls, no sync, no export endpoint, no server upload.
 */

import {createMemoryPersist} from './persist.mjs';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS recipes (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  recipe_json TEXT NOT NULL,
  embedding BLOB
);
`;

function encodeEmbedding(vector) {
  if (vector == null) return null;
  if (!Array.isArray(vector) || !vector.every(n => typeof n === 'number' && Number.isFinite(n))) {
    throw new Error('embedding must be a finite number vector or null');
  }
  const buf = new Float64Array(vector);
  return new Uint8Array(buf.buffer.slice(0));
}

function decodeEmbedding(blob) {
  if (blob == null) return null;
  const bytes = blob instanceof Uint8Array ? blob : Uint8Array.from(blob);
  if (bytes.byteLength % 8 !== 0) return null;
  return Array.from(new Float64Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 8));
}

function newId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `recipe-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/**
 * @param {object} options
 * @param {() => Promise<any>} options.initSqlJs factory that returns the sql.js module
 * @param {{load(): Promise<Uint8Array|null>, save(bytes: Uint8Array|null): Promise<void>}} [options.persist]
 * @param {string} [options.wasmUrl] optional locateFile override for sql.js
 */
export async function openRecipeStore({
  initSqlJs,
  persist = createMemoryPersist(),
  wasmBinary = null,
  locateFile = null,
} = {}) {
  if (typeof initSqlJs !== 'function') {
    throw new Error('initSqlJs is required');
  }
  const config = {};
  if (wasmBinary) config.wasmBinary = wasmBinary;
  if (locateFile) config.locateFile = locateFile;
  const SQL = await initSqlJs(config);

  const existing = await persist.load();
  const db = existing?.byteLength ? new SQL.Database(existing) : new SQL.Database();
  db.run(SCHEMA_SQL);

  async function flush() {
    const bytes = db.export();
    await persist.save(bytes);
    return bytes;
  }

  return {
    /**
     * Persist a validated, PHI-stripped recipe. embedding may be null.
     * @param {object} recipe
     * @param {number[]|null} [embedding]
     * @param {{id?: string, created_at?: number}} [meta] test hooks only
     */
    async save(recipe, embedding = null, meta = {}) {
      const id = meta.id || newId();
      const createdAt = Number.isFinite(meta.created_at) ? meta.created_at : Date.now();
      const recipeJson = JSON.stringify(recipe);
      const blob = encodeEmbedding(embedding);
      db.run(
        'INSERT INTO recipes (id, created_at, recipe_json, embedding) VALUES (?, ?, ?, ?)',
        [id, createdAt, recipeJson, blob],
      );
      await flush();
      return {id, created_at: createdAt};
    },

    async list() {
      const result = db.exec('SELECT id, created_at, recipe_json, embedding FROM recipes ORDER BY created_at ASC');
      if (!result.length) return [];
      const {columns, values} = result[0];
      return values.map(row => {
        const record = Object.fromEntries(columns.map((col, i) => [col, row[i]]));
        return {
          id: record.id,
          created_at: record.created_at,
          recipe: JSON.parse(record.recipe_json),
          embedding: decodeEmbedding(record.embedding),
        };
      });
    },

    /** Serialized SQLite bytes after last flush — for G1 scans. */
    async exportBytes() {
      return flush();
    },

    /** Every recipe_json string currently in the DB. */
    async recipeJsonTexts() {
      const result = db.exec('SELECT recipe_json FROM recipes ORDER BY created_at ASC');
      if (!result.length) return [];
      return result[0].values.map(row => String(row[0]));
    },

    /** Serialized SQLite bytes plus JSON rows — for G1 scans. */
    async serializedText() {
      const rows = await this.list();
      const bytes = await this.exportBytes();
      const dbText = new TextDecoder('utf-8', {fatal: false}).decode(bytes);
      return `${JSON.stringify(rows)}\n${dbText}`;
    },

    /** True when the UTF-8 bytes of `needle` occur in the exported DB. */
    async bytesContain(needle) {
      const bytes = await this.exportBytes();
      const target = new TextEncoder().encode(String(needle));
      outer: for (let i = 0; i <= bytes.length - target.length; i++) {
        for (let j = 0; j < target.length; j++) {
          if (bytes[i + j] !== target[j]) continue outer;
        }
        return true;
      }
      return false;
    },

    close() {
      db.close();
    },
  };
}

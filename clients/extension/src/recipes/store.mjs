/**
 * Local-only recipe SQLite store (sql.js / SQLite WASM).
 * No network calls, no sync, no export endpoint, no server upload.
 */

import {createMemoryPersist} from './persist.mjs';
import {isValidMetaId, stripPhi} from './strip.mjs';
import {validateRecipe} from './validate.mjs';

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

  // Rebuild old rows before exposing or exporting the database. Remove the
  // old serialized text from free pages and invalidate embeddings derived from it.
  if (db.exec('PRAGMA user_version')[0].values[0][0] === 0) {
    try {
      db.run('PRAGMA secure_delete = ON');
      const rows = db.exec('SELECT id, recipe_json FROM recipes')[0]?.values || [];
      for (const [id, json] of rows) {
        const recipe = stripPhi(JSON.parse(json));
        if (!validateRecipe(recipe).ok) throw new Error('invalid legacy recipe');
        const clean = JSON.stringify(recipe);
        if (clean !== json) {
          db.run('UPDATE recipes SET recipe_json = ?, embedding = NULL WHERE id = ?', [clean, id]);
        }
      }
      db.run('PRAGMA user_version = 1');
      if (existing?.byteLength) {
        db.run('VACUUM');
        await flush();
      }
    } catch (error) {
      db.close();
      throw error;
    }
  }

  return {
    /**
     * Strip + validate, then persist. Throws and stores nothing on failure.
     * Inserts the stripped copy only.
     * @param {object} recipe
     * @param {number[]|null} [embedding]
     * @param {{id?: string, created_at?: number}} [meta] test hooks; id must match ^[a-z][a-z0-9_-]{0,63}$
     */
    async save(recipe, embedding = null, meta = {}) {
      const stripped = stripPhi(recipe);
      const check = validateRecipe(stripped);
      if (!check.ok) {
        throw new Error(`recipe rejected: ${check.path || ''} ${check.message || 'invalid'}`.trim());
      }

      let id;
      if (meta.id != null) {
        if (!isValidMetaId(meta.id)) {
          throw new Error('invalid meta.id');
        }
        id = meta.id;
      } else {
        id = newId();
      }
      const createdAt = Number.isFinite(meta.created_at) ? meta.created_at : Date.now();
      const recipeJson = JSON.stringify(stripped);
      const blob = encodeEmbedding(embedding);
      db.run(
        'INSERT INTO recipes (id, created_at, recipe_json, embedding) VALUES (?, ?, ?, ?)',
        [id, createdAt, recipeJson, blob],
      );
      await flush();
      return {id, created_at: createdAt, recipe: stripped};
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

    async exportBytes() {
      return flush();
    },

    async recipeJsonTexts() {
      const result = db.exec('SELECT recipe_json FROM recipes ORDER BY created_at ASC');
      if (!result.length) return [];
      return result[0].values.map(row => String(row[0]));
    },

    async serializedText() {
      const rows = await this.list();
      const bytes = await this.exportBytes();
      const dbText = new TextDecoder('utf-8', {fatal: false}).decode(bytes);
      return `${JSON.stringify(rows)}\n${dbText}`;
    },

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

/**
 * Persistence adapters for the local recipe SQLite bytes.
 * No network. chrome.storage.local in the extension; memory map in tests.
 */

const STORAGE_KEY = 'cosmabot_recipe_sqlite_v1';

/** In-memory adapter for unit tests. */
export function createMemoryPersist(initial = null) {
  let bytes = initial;
  return {
    async load() {
      return bytes ? new Uint8Array(bytes) : null;
    },
    async save(next) {
      bytes = next ? new Uint8Array(next) : null;
    },
  };
}

/**
 * chrome.storage.local adapter. Uses existing "storage" permission.
 * Stores the DB as a number array (JSON-safe). No unlimitedStorage required
 * for the alpha recipe volume; quota stays on the default storage.local limit.
 */
export function createChromeStoragePersist(storage = globalThis.chrome?.storage?.local) {
  if (!storage?.get || !storage?.set) {
    throw new Error('chrome.storage.local is required for recipe persistence');
  }
  return {
    async load() {
      const result = await storage.get(STORAGE_KEY);
      const raw = result?.[STORAGE_KEY];
      if (!raw) return null;
      if (raw instanceof Uint8Array) return raw;
      if (Array.isArray(raw)) return Uint8Array.from(raw);
      return null;
    },
    async save(next) {
      if (!next) {
        await storage.remove?.(STORAGE_KEY);
        await storage.set({[STORAGE_KEY]: null});
        return;
      }
      await storage.set({[STORAGE_KEY]: Array.from(next)});
    },
  };
}

export {STORAGE_KEY};

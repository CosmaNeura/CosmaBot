import {HdsDemoHostGuard} from './host-guard';

type FetchFn = typeof fetch;

/**
 * Installs a scoped `globalThis.fetch` wrapper so every network call made by
 * `hds-lib` / `pryv` (which use global `fetch`, not superagent) is checked
 * against the demo allowlist and forced to `redirect: 'error'`.
 *
 * Ref-counted install/restore so nested engine + adapter wrappers stay safe.
 */
export class DemoFetchGuard {
  private static original: FetchFn | null = null;
  private static depth = 0;

  static isInstalled(): boolean {
    return DemoFetchGuard.depth > 0;
  }

  static install(): void {
    if (DemoFetchGuard.depth === 0) {
      const underlying = globalThis.fetch;
      DemoFetchGuard.original = underlying;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const raw =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        HdsDemoHostGuard.assertAllowedFetchUrl(raw);
        // Force redirect:'error' — caller init.redirect cannot override.
        return underlying.call(globalThis, input, {...init, redirect: 'error'});
      }) as FetchFn;
    }
    DemoFetchGuard.depth += 1;
  }

  static restore(): void {
    if (DemoFetchGuard.depth <= 0) return;
    DemoFetchGuard.depth -= 1;
    if (DemoFetchGuard.depth === 0 && DemoFetchGuard.original) {
      globalThis.fetch = DemoFetchGuard.original;
      DemoFetchGuard.original = null;
    }
  }

  static async withDemoFetchGuard<T>(fn: () => Promise<T>): Promise<T> {
    DemoFetchGuard.install();
    try {
      return await fn();
    } finally {
      DemoFetchGuard.restore();
    }
  }
}

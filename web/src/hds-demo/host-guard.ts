import {
  HDS_DEMO_DATA_HOST,
  HDS_DEMO_FETCH_ALLOWLIST,
  HDS_PRODUCTION_HOST_BLOCKLIST,
} from './constants';
import {HdsTokenRedactor} from './redact';

export class HdsDemoHostBlockedError extends Error {
  readonly code = 'HDS_DEMO_HOST_BLOCKED' as const;
  readonly hostname: string;

  constructor(hostname: string, detail: string) {
    super(HdsTokenRedactor.redact(`HDS demo host blocked: ${hostname} (${detail})`));
    this.name = 'HdsDemoHostBlockedError';
    this.hostname = hostname;
  }
}

/**
 * Runtime host guard for CB-HDS-1.
 * - Fetch allowlist: demo data host + static model-definition hosts.
 * - Demo data host: registry / personal apiEndpoints only on `demo.datasafe.dev`.
 * - Always hard-blocks HDS production hosts before any network call.
 */
export class HdsDemoHostGuard {
  static normalizeHostname(hostname: string): string {
    return hostname.trim().replace(/\.+$/g, '').toLowerCase();
  }

  static isProductionHost(hostname: string): boolean {
    const host = HdsDemoHostGuard.normalizeHostname(hostname);
    if ((HDS_PRODUCTION_HOST_BLOCKLIST as readonly string[]).includes(host)) return true;
    if (host.endsWith('.api.datasafe.dev')) return true;
    return false;
  }

  static isAllowedFetchHost(hostname: string): boolean {
    const host = HdsDemoHostGuard.normalizeHostname(hostname);
    return (HDS_DEMO_FETCH_ALLOWLIST as readonly string[]).includes(host);
  }

  static isDemoDataHost(hostname: string): boolean {
    return HdsDemoHostGuard.normalizeHostname(hostname) === HDS_DEMO_DATA_HOST;
  }

  /** @deprecated Prefer {@link assertAllowedFetchUrl} or {@link assertDemoDataUrl}. */
  static isAllowedDemoHost(hostname: string): boolean {
    return HdsDemoHostGuard.isDemoDataHost(hostname);
  }

  private static parseHttpsUrl(rawUrl: string): URL {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new HdsDemoHostBlockedError('(unparseable)', 'invalid URL');
    }
    if (url.protocol !== 'https:') {
      throw new HdsDemoHostBlockedError(url.hostname, 'HTTPS required');
    }
    const rawHost = url.hostname.trim().toLowerCase();
    if (rawHost.endsWith('.')) {
      throw new HdsDemoHostBlockedError(rawHost, 'trailing-dot hostname rejected');
    }
    const host = HdsDemoHostGuard.normalizeHostname(url.hostname);
    if (HdsDemoHostGuard.isProductionHost(host)) {
      throw new HdsDemoHostBlockedError(host, 'production HDS host');
    }
    return url;
  }

  /**
   * Allows demo.datasafe.dev plus static model-definition hosts.
   * Used by the installed `globalThis.fetch` guard and guarded-fetch.
   */
  static assertAllowedFetchUrl(rawUrl: string): URL {
    const url = HdsDemoHostGuard.parseHttpsUrl(rawUrl);
    const host = HdsDemoHostGuard.normalizeHostname(url.hostname);
    if (!HdsDemoHostGuard.isAllowedFetchHost(host)) {
      throw new HdsDemoHostBlockedError(host, 'not on the demo fetch allowlist');
    }
    return url;
  }

  /**
   * Allows only `demo.datasafe.dev` for registry / personal apiEndpoints /
   * service-info hard-lock.
   */
  static assertDemoDataUrl(rawUrl: string): URL {
    const url = HdsDemoHostGuard.parseHttpsUrl(rawUrl);
    const host = HdsDemoHostGuard.normalizeHostname(url.hostname);
    if (!HdsDemoHostGuard.isDemoDataHost(host)) {
      throw new HdsDemoHostBlockedError(host, 'not the demo data host');
    }
    return url;
  }

  /** Alias for fetch allowlist (callers / older tests). */
  static assertAllowedUrl(rawUrl: string): URL {
    return HdsDemoHostGuard.assertAllowedFetchUrl(rawUrl);
  }
}

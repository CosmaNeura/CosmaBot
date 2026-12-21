import {
  HDS_DEMO_ALLOWED_HOST,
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
 * Runtime production-host guard. Allows only `https://demo.datasafe.dev`
 * (case-insensitive hostname, no trailing-dot bypass, HTTPS only) and
 * throws {@link HdsDemoHostBlockedError} before any network call otherwise.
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

  static isAllowedDemoHost(hostname: string): boolean {
    return HdsDemoHostGuard.normalizeHostname(hostname) === HDS_DEMO_ALLOWED_HOST;
  }

  /** Validates a URL string; throws before any network use. */
  static assertAllowedUrl(rawUrl: string): URL {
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
    // Reject trailing-dot absolute DNS forms so they cannot bypass host checks.
    if (rawHost.endsWith('.')) {
      throw new HdsDemoHostBlockedError(rawHost, 'trailing-dot hostname rejected');
    }
    const host = HdsDemoHostGuard.normalizeHostname(url.hostname);
    if (HdsDemoHostGuard.isProductionHost(host)) {
      throw new HdsDemoHostBlockedError(host, 'production HDS host');
    }
    if (!HdsDemoHostGuard.isAllowedDemoHost(host)) {
      throw new HdsDemoHostBlockedError(host, 'not the demo allowlist host');
    }
    return url;
  }
}

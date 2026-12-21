import {HdsDemoHostGuard} from './host-guard';
import {HdsTokenRedactor} from './redact';

export type ParsedApiEndpoint = {
  /** Username path segment on the Pryv account host. */
  accountUsername: string;
  /** Bearer token extracted from the credentialed URL (never log). */
  token: string;
  /** HTTPS origin+path without embedded credentials, trailing slash kept. */
  baseUrl: string;
};

/**
 * Browser/Node `fetch` rejects URLs with embedded credentials. Parse a Pryv
 * `apiEndpoint` (`https://token@host/user/`) into a clean base URL + token
 * for the Authorization header. Account endpoints must be on demo.datasafe.dev.
 */
export class HdsApiEndpoint {
  static parse(apiEndpoint: string): ParsedApiEndpoint {
    const url = HdsDemoHostGuard.assertDemoDataUrl(apiEndpoint);
    const token = decodeURIComponent(url.username || url.password || '');
    if (!token) {
      throw new Error(HdsTokenRedactor.redact('HDS apiEndpoint missing embedded token'));
    }
    const accountUsername = url.pathname.replace(/^\/+|\/+$/g, '').split('/')[0] || '';
    url.username = '';
    url.password = '';
    let baseUrl = url.toString();
    if (!baseUrl.endsWith('/')) baseUrl += '/';
    return {accountUsername, token, baseUrl};
  }

  /** Safe display form — never includes the token. */
  static redact(apiEndpoint: string): string {
    return HdsTokenRedactor.redact(apiEndpoint);
  }
}

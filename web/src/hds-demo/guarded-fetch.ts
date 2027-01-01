import {HDS_INVALID_ACCESS_TOKEN} from './constants';
import {HdsApiEndpoint} from './api-endpoint';
import {HdsDemoHostGuard} from './host-guard';
import {HdsTokenRedactor} from './redact';

export class HdsInvalidAccessTokenError extends Error {
  readonly code = 'HDS_INVALID_ACCESS_TOKEN' as const;
  readonly httpStatus: number;

  constructor(httpStatus = 403) {
    super('invalid-access-token');
    this.name = 'HdsInvalidAccessTokenError';
    this.httpStatus = httpStatus;
  }
}

export type GuardedFetch = typeof fetch;

type BatchRow = {error?: {id?: string; message?: string}; [key: string]: unknown};

/**
 * fetch wrapper that refuses non-allowlisted hosts before the request,
 * forces `redirect: 'error'`, and detects HTTP 403 revoke (including
 * non-JSON bodies and Pryv batch-wrapped `invalid-access-token`).
 */
export class HdsGuardedFetch {
  constructor(private readonly fetchImpl: GuardedFetch = fetch.bind(globalThis)) {}

  async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    HdsDemoHostGuard.assertAllowedFetchUrl(raw);
    // Force redirect:'error' — caller init.redirect cannot override (M2).
    return this.fetchImpl(input, {...init, redirect: 'error'});
  }

  /**
   * POST a Pryv method batch to a credentialed apiEndpoint using Authorization
   * (never a credential-embedded URL). Throws {@link HdsInvalidAccessTokenError}
   * when the grant was revoked.
   */
  async pryvMethod(
    apiEndpoint: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const parsed = HdsApiEndpoint.parse(apiEndpoint);
    const response = await this.fetch(parsed.baseUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${parsed.token}`,
      },
      body: JSON.stringify([{method, params}]),
    });

    // M5: check HTTP 403 before JSON parsing so HTML/proxy bodies still revoke.
    if (response.status === 403) {
      try {
        await response.text();
      } catch {
        /* ignore body read failures */
      }
      throw new HdsInvalidAccessTokenError(403);
    }

    const text = await response.text();
    let json: unknown;
    try {
      json = JSON.parse(text) as unknown;
    } catch {
      throw new Error(HdsTokenRedactor.redact(`HDS Pryv response was not JSON (${response.status})`));
    }

    const topErrorId = HdsGuardedFetch.errorIdOf(json);
    if (topErrorId === HDS_INVALID_ACCESS_TOKEN) {
      throw new HdsInvalidAccessTokenError(response.status);
    }

    const rows = HdsGuardedFetch.batchRows(json);
    const first = rows[0] as BatchRow | undefined;
    if (first?.error?.id === HDS_INVALID_ACCESS_TOKEN) {
      throw new HdsInvalidAccessTokenError(403);
    }
    if (first?.error) {
      throw new Error(HdsTokenRedactor.redact(JSON.stringify(first.error)));
    }
    return (first ?? {}) as Record<string, unknown>;
  }

  private static batchRows(json: unknown): unknown[] {
    if (Array.isArray(json)) return json;
    if (json && typeof json === 'object' && Array.isArray((json as {results?: unknown[]}).results)) {
      return (json as {results: unknown[]}).results;
    }
    return [];
  }

  private static errorIdOf(json: unknown): string | undefined {
    if (!json || typeof json !== 'object') return undefined;
    const obj = json as {error?: {id?: string}; results?: Array<{error?: {id?: string}}>};
    return obj.error?.id ?? obj.results?.[0]?.error?.id;
  }
}

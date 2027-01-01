/**
 * Redacts tokens and credentialed URLs from strings that may be logged or
 * thrown. Never log raw apiEndpoints that embed personal tokens.
 */
export class HdsTokenRedactor {
  static redact(value: unknown): string {
    const text = typeof value === 'string' ? value : HdsTokenRedactor.stringify(value);
    return text
      .replace(/https:\/\/[^/\s"'`]+@/gi, 'https://REDACTED@')
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer REDACTED')
      .replace(/("?(?:token|accessToken|apiEndpoint|authorization)"?\s*[:=]\s*")([^"]+)(")/gi, '$1REDACTED$3')
      .replace(/([?&](?:auth|token|access_token)=)[^&\s"']+/gi, '$1REDACTED');
  }

  static sanitizeError(error: unknown): Error {
    if (error instanceof Error) {
      const safe = new Error(HdsTokenRedactor.redact(error.message));
      safe.name = error.name;
      if (error.stack) safe.stack = HdsTokenRedactor.redact(error.stack);
      return safe;
    }
    return new Error(HdsTokenRedactor.redact(error));
  }

  private static stringify(value: unknown): string {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
}

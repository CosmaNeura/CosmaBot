/** Staging CosmaBot account origin. Never invent a production URL as a fallback. */
export const STAGING_ONBOARDING_ORIGIN = 'https://onboarding.staging.cosmas.ai';

/**
 * Account-setup origin for invite-only beta cross-links.
 * Uses `VITE_ENROLLMENT_ACCOUNT_ORIGIN` when it is an exact https origin;
 * otherwise falls back to the staging onboarding host. Does not invent production.
 */
export function onboardingAccountOrigin(
  envOrigin: string | undefined = import.meta.env.VITE_ENROLLMENT_ACCOUNT_ORIGIN,
): string {
  if (typeof envOrigin !== 'string') return STAGING_ONBOARDING_ORIGIN;
  const value = envOrigin.trim();
  if (!value) return STAGING_ONBOARDING_ORIGIN;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.origin !== value) {
      return STAGING_ONBOARDING_ORIGIN;
    }
    return url.origin;
  } catch {
    return STAGING_ONBOARDING_ORIGIN;
  }
}

/** Exact account-setup path on the configured (or staging) origin. */
export function onboardingSiteUrl(
  path = '/onboarding',
  envOrigin: string | undefined = import.meta.env.VITE_ENROLLMENT_ACCOUNT_ORIGIN,
): string {
  const origin = onboardingAccountOrigin(envOrigin);
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return `${origin}${normalized === '/' ? '/onboarding' : normalized}`;
}

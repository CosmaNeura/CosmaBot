import { afterEach, expect, it, vi } from 'vitest';
import { onboardingAccountOrigin, onboardingSiteUrl, STAGING_ONBOARDING_ORIGIN } from './onboarding-site-url';

afterEach(() => {
  vi.unstubAllEnvs();
});

it('falls back to the staging onboarding origin when env is unset or blank', () => {
  expect(onboardingAccountOrigin(undefined)).toBe(STAGING_ONBOARDING_ORIGIN);
  expect(onboardingAccountOrigin('')).toBe(STAGING_ONBOARDING_ORIGIN);
  expect(onboardingAccountOrigin('   ')).toBe(STAGING_ONBOARDING_ORIGIN);
  expect(onboardingSiteUrl()).toBe(`${STAGING_ONBOARDING_ORIGIN}/onboarding`);
});

it('uses an exact https VITE_ENROLLMENT_ACCOUNT_ORIGIN when configured', () => {
  const origin = 'https://onboarding.staging.cosmas.ai';
  expect(onboardingAccountOrigin(origin)).toBe(origin);
  expect(onboardingSiteUrl('/onboarding', origin)).toBe(`${origin}/onboarding`);
});

it('never invents a production URL when env is missing or invalid', () => {
  for (const bad of [
    'http://onboarding.staging.cosmas.ai',
    'https://user:pass@onboarding.staging.cosmas.ai',
    'https://onboarding.staging.cosmas.ai/',
    'https://onboarding.staging.cosmas.ai/onboarding',
    'not-a-url',
    '//onboarding.staging.cosmas.ai',
  ]) {
    expect(onboardingAccountOrigin(bad)).toBe(STAGING_ONBOARDING_ORIGIN);
  }
  expect(onboardingAccountOrigin(undefined)).not.toBe('https://app.cosmas.ai');
  expect(onboardingSiteUrl('/onboarding', undefined)).not.toContain('app.cosmas.ai');
});

it('reads import.meta env when no override is passed', () => {
  vi.stubEnv('VITE_ENROLLMENT_ACCOUNT_ORIGIN', 'https://onboarding.staging.cosmas.ai');
  expect(onboardingAccountOrigin()).toBe('https://onboarding.staging.cosmas.ai');
  expect(onboardingSiteUrl('/sign-in')).toBe('https://onboarding.staging.cosmas.ai/sign-in');
});

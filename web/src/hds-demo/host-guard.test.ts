import {describe,expect,it} from 'vitest';
import {HdsDemoHostBlockedError,HdsDemoHostGuard} from './host-guard';

describe('HdsDemoHostGuard', () => {
  it('allows https://demo.datasafe.dev (case-insensitive host)', () => {
    expect(HdsDemoHostGuard.assertAllowedUrl('https://demo.datasafe.dev/reg/service/info').hostname)
      .toBe('demo.datasafe.dev');
    expect(HdsDemoHostGuard.assertAllowedUrl('https://DEMO.DataSafe.DEV/x').hostname.toLowerCase())
      .toBe('demo.datasafe.dev');
  });

  it('blocks trailing-dot hostname bypass on demo and production hosts', () => {
    expect(() => HdsDemoHostGuard.assertAllowedUrl('https://demo.datasafe.dev./reg/service/info'))
      .toThrow(HdsDemoHostBlockedError);
    expect(() => HdsDemoHostGuard.assertAllowedUrl('https://reg.api.datasafe.dev./x'))
      .toThrow(HdsDemoHostBlockedError);
  });

  it('blocks production hosts before any network call', () => {
    for (const host of [
      'https://reg.api.datasafe.dev/service/info',
      'https://access.api.datasafe.dev/',
      'https://account.hds.ngo/',
      'https://foo.api.datasafe.dev/bar',
      'https://api.datasafe.dev/',
    ]) {
      expect(() => HdsDemoHostGuard.assertAllowedUrl(host), host).toThrow(HdsDemoHostBlockedError);
    }
  });

  it('blocks non-HTTPS and non-allowlisted hosts', () => {
    expect(() => HdsDemoHostGuard.assertAllowedUrl('http://demo.datasafe.dev/x'))
      .toThrow(HdsDemoHostBlockedError);
    expect(() => HdsDemoHostGuard.assertAllowedUrl('https://evil.example/x'))
      .toThrow(HdsDemoHostBlockedError);
  });

  it('typed error exposes code for callers', () => {
    try {
      HdsDemoHostGuard.assertAllowedUrl('https://reg.api.datasafe.dev/x');
      expect.unreachable('should throw');
    } catch (error) {
      expect(error).toBeInstanceOf(HdsDemoHostBlockedError);
      expect((error as HdsDemoHostBlockedError).code).toBe('HDS_DEMO_HOST_BLOCKED');
    }
  });
});

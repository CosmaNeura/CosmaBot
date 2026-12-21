import {describe,expect,it} from 'vitest';
import {HdsDemoHostBlockedError,HdsDemoHostGuard} from './host-guard';

describe('HdsDemoHostGuard', () => {
  it('allows demo data host and static model-definition hosts on the fetch allowlist', () => {
    expect(HdsDemoHostGuard.assertAllowedFetchUrl('https://demo.datasafe.dev/reg/service/info').hostname)
      .toBe('demo.datasafe.dev');
    expect(HdsDemoHostGuard.assertAllowedFetchUrl('https://DEMO.DataSafe.DEV/x').hostname.toLowerCase())
      .toBe('demo.datasafe.dev');
    expect(HdsDemoHostGuard.assertAllowedFetchUrl('https://model.datasafe.dev/pack.json').hostname)
      .toBe('model.datasafe.dev');
    expect(HdsDemoHostGuard.assertAllowedFetchUrl('https://pryv.github.io/event-types/flat.json').hostname)
      .toBe('pryv.github.io');
    expect(HdsDemoHostGuard.assertAllowedFetchUrl('https://healthdatasafe.github.io/assets-demo/index.json').hostname)
      .toBe('healthdatasafe.github.io');
  });

  it('restricts demo data URLs to demo.datasafe.dev only', () => {
    expect(HdsDemoHostGuard.assertDemoDataUrl('https://demo.datasafe.dev/u/').hostname)
      .toBe('demo.datasafe.dev');
    expect(() => HdsDemoHostGuard.assertDemoDataUrl('https://model.datasafe.dev/pack.json'))
      .toThrow(HdsDemoHostBlockedError);
  });

  it('blocks trailing-dot hostname bypass on demo and production hosts', () => {
    expect(() => HdsDemoHostGuard.assertAllowedFetchUrl('https://demo.datasafe.dev./reg/service/info'))
      .toThrow(HdsDemoHostBlockedError);
    expect(() => HdsDemoHostGuard.assertAllowedFetchUrl('https://reg.api.datasafe.dev./x'))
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
      expect(() => HdsDemoHostGuard.assertAllowedFetchUrl(host), host).toThrow(HdsDemoHostBlockedError);
    }
  });

  it('blocks non-HTTPS and non-allowlisted hosts', () => {
    expect(() => HdsDemoHostGuard.assertAllowedFetchUrl('http://demo.datasafe.dev/x'))
      .toThrow(HdsDemoHostBlockedError);
    expect(() => HdsDemoHostGuard.assertAllowedFetchUrl('https://evil.example/x'))
      .toThrow(HdsDemoHostBlockedError);
    expect(() => HdsDemoHostGuard.assertAllowedFetchUrl('https://demo-datasets.datasafe.dev/'))
      .toThrow(HdsDemoHostBlockedError);
  });

  it('typed error exposes code for callers', () => {
    try {
      HdsDemoHostGuard.assertAllowedFetchUrl('https://reg.api.datasafe.dev/x');
      expect.unreachable('should throw');
    } catch (error) {
      expect(error).toBeInstanceOf(HdsDemoHostBlockedError);
      expect((error as HdsDemoHostBlockedError).code).toBe('HDS_DEMO_HOST_BLOCKED');
    }
  });
});

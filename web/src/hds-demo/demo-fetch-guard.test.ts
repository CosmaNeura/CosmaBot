import {afterEach,describe,expect,it,vi} from 'vitest';
import {DemoFetchGuard} from './demo-fetch-guard';
import {HdsDemoHostBlockedError} from './host-guard';

describe('DemoFetchGuard', () => {
  afterEach(() => {
    while (DemoFetchGuard.isInstalled()) DemoFetchGuard.restore();
  });

  it('installs globalThis.fetch that blocks production hosts and restores cleanly', async () => {
    const underlying = vi.fn(async () => new Response('ok'));
    const previous = globalThis.fetch;
    globalThis.fetch = underlying as unknown as typeof fetch;

    DemoFetchGuard.install();
    expect(DemoFetchGuard.isInstalled()).toBe(true);
    await expect(globalThis.fetch('https://reg.api.datasafe.dev/x')).rejects.toBeInstanceOf(
      HdsDemoHostBlockedError,
    );
    expect(underlying).not.toHaveBeenCalled();

    await globalThis.fetch('https://demo.datasafe.dev/reg/service/info');
    expect(underlying).toHaveBeenCalledOnce();
    const [, init] = underlying.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.redirect).toBe('error');

    DemoFetchGuard.restore();
    expect(DemoFetchGuard.isInstalled()).toBe(false);
    expect(globalThis.fetch).toBe(underlying);

    globalThis.fetch = previous;
  });

  it('forces redirect:error even when caller passes redirect:follow', async () => {
    const underlying = vi.fn(async () => new Response('ok'));
    const previous = globalThis.fetch;
    globalThis.fetch = underlying as unknown as typeof fetch;
    DemoFetchGuard.install();
    await globalThis.fetch('https://model.datasafe.dev/pack.json', {redirect: 'follow'});
    expect((underlying.mock.calls[0] as unknown as [string, RequestInit])[1].redirect).toBe('error');
    DemoFetchGuard.restore();
    globalThis.fetch = previous;
  });

  it('withDemoFetchGuard restores after success and failure', async () => {
    const previous = globalThis.fetch;
    await DemoFetchGuard.withDemoFetchGuard(async () => 'ok');
    expect(DemoFetchGuard.isInstalled()).toBe(false);
    expect(globalThis.fetch).toBe(previous);

    await expect(
      DemoFetchGuard.withDemoFetchGuard(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(DemoFetchGuard.isInstalled()).toBe(false);
    expect(globalThis.fetch).toBe(previous);
  });

  it('supports nested install/restore refcount', () => {
    const previous = globalThis.fetch;
    DemoFetchGuard.install();
    DemoFetchGuard.install();
    expect(DemoFetchGuard.isInstalled()).toBe(true);
    DemoFetchGuard.restore();
    expect(DemoFetchGuard.isInstalled()).toBe(true);
    DemoFetchGuard.restore();
    expect(DemoFetchGuard.isInstalled()).toBe(false);
    expect(globalThis.fetch).toBe(previous);
  });
});

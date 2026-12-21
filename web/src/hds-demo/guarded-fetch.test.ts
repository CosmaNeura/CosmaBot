import {describe,expect,it,vi} from 'vitest';
import {HdsGuardedFetch,HdsInvalidAccessTokenError} from './guarded-fetch';
import {HdsDemoHostBlockedError} from './host-guard';

describe('HdsGuardedFetch', () => {
  it('throws host blocked before invoking fetch for production hosts', async () => {
    const fetchImpl = vi.fn();
    const guarded = new HdsGuardedFetch(fetchImpl as unknown as typeof fetch);
    await expect(guarded.fetch('https://reg.api.datasafe.dev/x')).rejects.toBeInstanceOf(HdsDemoHostBlockedError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('detects invalid-access-token from HTTP 403 JSON body', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({error: {id: 'invalid-access-token'}}), {status: 403}),
    );
    const guarded = new HdsGuardedFetch(fetchImpl as unknown as typeof fetch);
    await expect(
      guarded.pryvMethod('https://tok@demo.datasafe.dev/user/', 'events.get', {streams: ['body-weight']}),
    ).rejects.toBeInstanceOf(HdsInvalidAccessTokenError);
  });

  it('detects invalid-access-token inside Pryv batch results', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({results: [{error: {id: 'invalid-access-token'}}]}), {status: 200}),
    );
    const guarded = new HdsGuardedFetch(fetchImpl as unknown as typeof fetch);
    await expect(
      guarded.pryvMethod('https://tok@demo.datasafe.dev/user/', 'events.get', {}),
    ).rejects.toBeInstanceOf(HdsInvalidAccessTokenError);
  });

  it('passes Authorization bearer and strips embedded credentials from the URL', async () => {
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      expect(String(url)).toBe('https://demo.datasafe.dev/user/');
      expect(String(url)).not.toContain('@');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer secret-token');
      return new Response(JSON.stringify({results: [{events: []}]}), {status: 200});
    });
    const guarded = new HdsGuardedFetch(fetchImpl as unknown as typeof fetch);
    const result = await guarded.pryvMethod(
      'https://secret-token@demo.datasafe.dev/user/',
      'events.get',
      {streams: ['body-weight']},
    );
    expect(result.events).toEqual([]);
  });
});

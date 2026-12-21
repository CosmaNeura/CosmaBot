import {describe,expect,it,vi} from 'vitest';
import {HdsGuardedFetch,HdsInvalidAccessTokenError} from './guarded-fetch';
import {HdsDemoHostBlockedError} from './host-guard';
import {HdsDemoEngine} from './hds-demo-engine';
import type {HdsCmcPort} from './cmc-port';

describe('HdsGuardedFetch', () => {
  it('throws host blocked before invoking fetch for production hosts', async () => {
    const fetchImpl = vi.fn();
    const guarded = new HdsGuardedFetch(fetchImpl as unknown as typeof fetch);
    await expect(guarded.fetch('https://reg.api.datasafe.dev/x')).rejects.toBeInstanceOf(HdsDemoHostBlockedError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('forces redirect:error and ignores caller redirect override (M2)', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.redirect).toBe('error');
      return new Response(JSON.stringify({results: [{events: []}]}), {status: 200});
    });
    const guarded = new HdsGuardedFetch(fetchImpl as unknown as typeof fetch);
    await guarded.fetch('https://demo.datasafe.dev/x', {redirect: 'follow'});
    expect(fetchImpl).toHaveBeenCalledOnce();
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

  it('treats non-JSON HTTP 403 as revoke before JSON parse (M5)', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response('<html>forbidden</html>', {status: 403, headers: {'content-type': 'text/html'}}),
    );
    const guarded = new HdsGuardedFetch(fetchImpl as unknown as typeof fetch);
    await expect(
      guarded.pryvMethod('https://tok@demo.datasafe.dev/user/', 'events.get', {}),
    ).rejects.toBeInstanceOf(HdsInvalidAccessTokenError);
  });

  it('clears engine session immediately on non-JSON 403 via refreshReadings (M5+M6)', async () => {
    const port: HdsCmcPort = {
      initializeDemoService: vi.fn(async () => undefined),
      registerSyntheticAccount: vi.fn(async (role) => ({
        username: role === 'clinician' ? 'clinician1' : 'patient1',
        apiEndpoint: 'https://token@demo.datasafe.dev/clinician1/',
      })),
      createClinicianInvite: vi.fn(async () => ({
        inviteEventId: 'inv1',
        capabilityUrl: 'https://cap@demo.datasafe.dev/clinician1/',
        collectorScopeStreamId: ':_cmc:apps:hds-collector:body-weight-demo',
      })),
      acceptInviteAsPatient: vi.fn(async () => ({
        acceptEventId: 'acc1',
        dataGrantAccessId: 'grant1',
        counterpartyUsername: 'clinician1',
        patientScopeStreamId: ':_cmc:apps:hds-patient:body-weight-demo',
      })),
      waitForPatientGrant: vi.fn(async () => ({
        grantedAccessApiEndpoint: 'https://grant@demo.datasafe.dev/patient1/',
        patientUsername: 'patient1',
      })),
      revokeAsPatient: vi.fn(async () => undefined),
      readBodyWeight: vi.fn()
        .mockResolvedValueOnce([{eventId: 'e1', type: 'mass/kg', content: 72.5}])
        .mockRejectedValueOnce(new HdsInvalidAccessTokenError(403)),
    };
    const engine = new HdsDemoEngine(port);
    await engine.runInviteAcceptLinkAndRead({COSMABOT_HDS_DEMO_ENABLED: 'true'});
    expect(engine.snapshot().status).toBe('linked');
    const after = await engine.refreshReadings();
    expect(after.status).toBe('revoked');
    expect(after.opaqueLink).toBeNull();
    expect(after.grantEndpointRedacted).toBeNull();
    expect(after.readings).toEqual([]);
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
      expect(init?.redirect).toBe('error');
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

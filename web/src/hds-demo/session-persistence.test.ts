import {describe,expect,it,vi} from 'vitest';
import {HdsInvalidAccessTokenError} from './guarded-fetch';
import {HdsDemoEngine} from './hds-demo-engine';
import {HdsOpaqueLinkRegistry} from './opaque-link';
import {HdsTokenRedactor} from './redact';
import {HdsDemoSessionStore} from './session-store';
import type {HdsCmcPort} from './cmc-port';

function fakePort(overrides: Partial<HdsCmcPort> = {}): HdsCmcPort {
  return {
    initializeDemoService: vi.fn(async () => undefined),
    registerSyntheticAccount: vi.fn(async (role) => ({
      username: role === 'clinician' ? 'clinician1' : 'patient1',
      apiEndpoint: 'https://token-clin@demo.datasafe.dev/clinician1/',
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
      grantedAccessApiEndpoint: 'https://grant-token@demo.datasafe.dev/patient1/',
      patientUsername: 'patient1',
    })),
    revokeAsPatient: vi.fn(async () => undefined),
    readBodyWeight: vi.fn(async () => [{eventId: 'e1', type: 'mass/kg', content: 72.5}]),
    ...overrides,
  };
}

describe('HDS demo session-only state + opaque link + revoke clear', () => {
  it('never writes localStorage, sessionStorage, cookie, or indexedDB during link+read', async () => {
    const localSet = vi.spyOn(localStorage, 'setItem');
    const sessionSet = vi.spyOn(sessionStorage, 'setItem');
    const cookieSet = vi.fn();
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get: () => '',
      set: cookieSet,
    });
    const idbOpen = vi.fn();
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: {open: idbOpen},
    });

    const beforeLocal = localStorage.length;
    const beforeSession = sessionStorage.length;
    const engine = new HdsDemoEngine(fakePort());
    await engine.runInviteAcceptLinkAndRead({COSMABOT_HDS_DEMO_ENABLED: 'true'});

    expect(localSet).not.toHaveBeenCalled();
    expect(sessionSet).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(beforeLocal);
    expect(sessionStorage.length).toBe(beforeSession);
    expect(cookieSet).not.toHaveBeenCalled();
    expect(document.cookie).toBe('');
    expect(idbOpen).not.toHaveBeenCalled();
    expect(engine.snapshot().status).toBe('linked');
    expect(engine.snapshot().readings).toHaveLength(1);
  });

  it('opaque-links without email matching or Clerk coupling', () => {
    const registry = new HdsOpaqueLinkRegistry();
    expect(() => registry.create('doc@example.com', 'patient1')).toThrow(/email/i);
    const link = registry.create('clinician1', 'patient1');
    expect(link.linkId).toBeTruthy();
    expect(link.clinicianAccountId).toBe('clinician1');
    expect(link.patientAccountId).toBe('patient1');
    expect(JSON.stringify(link)).not.toMatch(/clerk/i);
    expect(JSON.stringify(link)).not.toContain('@');
  });

  it('immediately clears in-memory state on HTTP 403 invalid-access-token', async () => {
    const port = fakePort({
      readBodyWeight: vi.fn(async () => {
        throw new HdsInvalidAccessTokenError(403);
      }),
    });
    // Seed linked state via a successful path, then prove clearOnRevoke.
    const seed = fakePort();
    const seeded = new HdsDemoEngine(seed);
    await seeded.runInviteAcceptLinkAndRead({COSMABOT_HDS_DEMO_ENABLED: 'true'});
    expect(seeded.snapshot().status).toBe('linked');

    const store = new HdsDemoSessionStore();
    store.setLinked({
      opaqueLink: {
        linkId: 'l1',
        clinicianAccountId: 'c',
        patientAccountId: 'p',
        linkedAt: new Date().toISOString(),
      },
      clinicianUsername: 'c',
      patientUsername: 'p',
      grantApiEndpoint: 'https://grant@demo.datasafe.dev/p/',
      accessId: 'a1',
    });
    store.setReadings([{eventId: 'e', type: 'mass/kg', content: 1}]);
    expect(store.grantApiEndpoint()).toBeTruthy();
    store.clearOnRevoke();
    expect(store.snapshot()).toMatchObject({
      status: 'revoked',
      opaqueLink: null,
      clinicianUsername: null,
      patientUsername: null,
      grantEndpointRedacted: null,
      readings: [],
      lastError: 'invalid-access-token',
    });
    expect(store.grantApiEndpoint()).toBeNull();

    const engine2 = new HdsDemoEngine(port);
    await engine2.runInviteAcceptLinkAndRead({COSMABOT_HDS_DEMO_ENABLED: 'true'});
    // runInviteAcceptLinkAndRead catches invalid token during initial read and clears
    expect(engine2.snapshot().status).toBe('revoked');
    expect(engine2.snapshot().opaqueLink).toBeNull();
    expect(engine2.snapshot().readings).toEqual([]);
  });

  it('redacts tokens from errors and logs', () => {
    const raw = 'fail https://super-secret-token@demo.datasafe.dev/u/ Bearer abc.def.ghi';
    const redacted = HdsTokenRedactor.redact(raw);
    expect(redacted).not.toContain('super-secret-token');
    expect(redacted).not.toContain('abc.def.ghi');
    expect(redacted).toContain('REDACTED');
    const err = HdsTokenRedactor.sanitizeError(new Error(raw));
    expect(err.message).not.toContain('super-secret-token');
  });

  it('refuses to run when the feature flag is off (mutation: deleted guard)', async () => {
    const engine = new HdsDemoEngine(fakePort());
    await expect(engine.runInviteAcceptLinkAndRead({COSMABOT_HDS_DEMO_ENABLED: 'false'}))
      .rejects.toThrow(/disabled/i);
  });

  it('redacts credentialed URLs thrown from revokeAsPatient (M6)', async () => {
    const engine = new HdsDemoEngine(fakePort({
      revokeAsPatient: vi.fn(async () => {
        throw new Error('revoke failed https://super-secret-token@demo.datasafe.dev/patient1/ Bearer abc.def');
      }),
    }));
    await engine.runInviteAcceptLinkAndRead({COSMABOT_HDS_DEMO_ENABLED: 'true'});
    await expect(engine.revokeAsPatient()).rejects.toThrow(/REDACTED/);
    await expect(engine.revokeAsPatient()).rejects.not.toThrow(/super-secret-token/);
  });

  it('refreshReadings clears session on HTTP 403 invalid-access-token (M6)', async () => {
    const engine = new HdsDemoEngine(fakePort({
      readBodyWeight: vi.fn()
        .mockResolvedValueOnce([{eventId: 'e1', type: 'mass/kg', content: 72.5}])
        .mockRejectedValueOnce(new HdsInvalidAccessTokenError(403)),
    }));
    await engine.runInviteAcceptLinkAndRead({COSMABOT_HDS_DEMO_ENABLED: 'true'});
    expect(engine.snapshot().status).toBe('linked');
    const after = await engine.refreshReadings();
    expect(after.status).toBe('revoked');
    expect(after.opaqueLink).toBeNull();
    expect(after.grantEndpointRedacted).toBeNull();
    expect(after.readings).toEqual([]);
    expect(after.lastError).toBe('invalid-access-token');
  });
});

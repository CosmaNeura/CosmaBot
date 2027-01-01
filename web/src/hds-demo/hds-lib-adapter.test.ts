import {describe,expect,it,vi} from 'vitest';
import {HDS_DEMO_SERVICE_INFO_URL} from './constants';
import {HdsDemoHostBlockedError} from './host-guard';
import {HdsLibCmcAdapter, type HdsLibModule} from './hds-lib-adapter';

function fakeLib(overrides: Partial<HdsLibModule> = {}): HdsLibModule {
  const connection = {
    apiOne: vi.fn(async () => ({id: 'evt'})),
  };
  return {
    settings: {
      setServiceInfoURL: vi.fn(),
      getServiceInfoURL: vi.fn(() => HDS_DEMO_SERVICE_INFO_URL),
    },
    initHDSModel: vi.fn(async () => ({})),
    pryv: {
      Connection: vi.fn(function Connection() {
        return connection;
      }) as unknown as HdsLibModule['pryv']['Connection'],
    },
    cmc: {
      acceptInvite: vi.fn(async () => ({
        acceptEventId: 'acc',
        dataGrantAccessId: 'grant',
        counterparty: {username: 'clinician1'},
      })),
      waitForAccept: vi.fn(async () => ({
        grantedAccessApiEndpoint: 'https://grant@demo.datasafe.dev/patient1/',
        counterparty: {username: 'patient1'},
      })),
      revokeAcceptance: vi.fn(async () => ({status: 'completed'})),
      appScope: vi.fn((code: string) => `:_cmc:apps:${code}`),
    },
    cmcFormSpec: {
      saveFormSpec: vi.fn(async () => ({})),
      createInviteWithFormSpec: vi.fn(async () => ({
        inviteEventId: 'inv',
        capabilityUrl: 'https://cap@demo.datasafe.dev/clinician1/',
      })),
      readOfferWithFormSpec: vi.fn(async () => ({
        content: {},
        hdsFormSpec: {permissions: [{streamId: 'body-weight', level: 'read'}]},
      })),
      deriveCmcPermissions: vi.fn((spec: {permissions: unknown[]}) => spec.permissions),
    },
    cmcAppScope: {
      ensureAppScope: vi.fn(async (_c, app, sub) => `:_cmc:apps:${app}:${sub}`),
    },
    ...overrides,
  } as unknown as HdsLibModule;
}

describe('HdsLibCmcAdapter', () => {
  it('hard-locks service info URL before initHDSModel', async () => {
    const lib = fakeLib();
    const adapter = new HdsLibCmcAdapter({loadLib: async () => lib});
    await adapter.initializeDemoService();
    expect(lib.settings.setServiceInfoURL).toHaveBeenCalledWith(HDS_DEMO_SERVICE_INFO_URL);
    expect(lib.initHDSModel).toHaveBeenCalledOnce();
  });

  it('blocks production hosts via DemoFetchGuard before underlying fetch (H1)', async () => {
    const previous = globalThis.fetch;
    const underlying = vi.fn(async () => new Response('ok'));
    globalThis.fetch = underlying as unknown as typeof fetch;
    const {DemoFetchGuard} = await import('./demo-fetch-guard');
    DemoFetchGuard.install();
    await expect(globalThis.fetch('https://reg.api.datasafe.dev/reg/users')).rejects.toBeInstanceOf(
      HdsDemoHostBlockedError,
    );
    expect(underlying).not.toHaveBeenCalled();
    DemoFetchGuard.restore();
    globalThis.fetch = previous;

    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({
        username: 'cbcx',
        apiEndpoint: 'https://tok@demo.datasafe.dev/cbcx/',
      }), {status: 201}),
    );
    const adapter = new HdsLibCmcAdapter({
      loadLib: async () => fakeLib(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const account = await adapter.registerSyntheticAccount('clinician');
    expect(account.username).toBe('cbcx');
    expect(account.apiEndpoint).toContain('demo.datasafe.dev');
  });

  it('delegates invite/accept/wait/revoke through hds-lib CMC APIs', async () => {
    const lib = fakeLib();
    const adapter = new HdsLibCmcAdapter({
      loadLib: async () => lib,
      fetchImpl: vi.fn(async () =>
        new Response(JSON.stringify({results: [{events: [{id: 'e', type: 'mass/kg', content: 72.5}]}]}), {
          status: 200,
        }),
      ) as unknown as typeof fetch,
    });
    const clinician = {username: 'clinician1', apiEndpoint: 'https://tok@demo.datasafe.dev/clinician1/'};
    const patient = {username: 'patient1', apiEndpoint: 'https://tok@demo.datasafe.dev/patient1/'};
    const invite = await adapter.createClinicianInvite(clinician);
    expect(lib.cmcFormSpec.createInviteWithFormSpec).toHaveBeenCalled();
    expect(invite.capabilityUrl).toContain('demo.datasafe.dev');

    const accept = await adapter.acceptInviteAsPatient(patient, invite);
    expect(lib.cmc.acceptInvite).toHaveBeenCalled();
    expect(accept.counterpartyUsername).toBe('clinician1');

    const grant = await adapter.waitForPatientGrant(clinician, patient.username);
    expect(lib.cmc.waitForAccept).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({fromUsername: 'patient1'}),
    );
    expect(grant.grantedAccessApiEndpoint).toContain('demo.datasafe.dev');

    await adapter.revokeAsPatient(patient, accept);
    expect(lib.cmc.revokeAcceptance).toHaveBeenCalled();

    const readings = await adapter.readBodyWeight(grant.grantedAccessApiEndpoint);
    expect(readings[0]?.content).toBe(72.5);
  });

  it('redacts credentialed URLs from thrown register errors', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({
        error: {message: 'fail https://super-secret@demo.datasafe.dev/x/'},
      }), {status: 500}),
    );
    const adapter = new HdsLibCmcAdapter({
      loadLib: async () => fakeLib(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(adapter.registerSyntheticAccount('patient')).rejects.toThrow(/REDACTED/);
    await expect(adapter.registerSyntheticAccount('patient')).rejects.not.toThrow(/super-secret/);
  });
});

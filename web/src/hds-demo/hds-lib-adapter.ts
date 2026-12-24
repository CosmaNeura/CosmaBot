import {
  HDS_DEMO_APP_ID,
  HDS_DEMO_COLLECTOR_APP_CODE,
  HDS_DEMO_COLLECTOR_ID,
  HDS_DEMO_EVENT_TYPE,
  HDS_DEMO_PATIENT_APP_CODE,
  HDS_DEMO_SERVICE_INFO_URL,
  HDS_DEMO_STREAM_ID,
} from './constants';
import type {
  HdsCmcPort,
  HdsDemoAcceptResult,
  HdsDemoAccount,
  HdsDemoGrantArrival,
  HdsDemoInvite,
} from './cmc-port';
import {DemoFetchGuard} from './demo-fetch-guard';
import {HdsGuardedFetch} from './guarded-fetch';
import {HdsDemoHostGuard} from './host-guard';
import {HdsTokenRedactor} from './redact';
import type {HdsBodyWeightReading} from './session-store';

export type HdsLibModule = typeof import('hds-lib');
export type HdsLibLoader = () => Promise<HdsLibModule>;

function pryvErrorId(error: unknown): string | undefined {
  const e = error as {innerObject?: {id?: string}; id?: string};
  return e?.innerObject?.id ?? e?.id;
}

// Non-literal + @vite-ignore: CI installs hds-lib with scripts ignored, so
// js/index.js is absent. Vite must not statically resolve this package entry
// during offline Vitest; lab/E2E inject/alias hds-lib when they need it.
const HDS_LIB_SPECIFIER = 'hds-lib';
const defaultLoadLib: HdsLibLoader = async () =>
  import(/* @vite-ignore */ HDS_LIB_SPECIFIER) as Promise<HdsLibModule>;

/**
 * Real CMC/Pryv adapter backed by `hds-lib` 2.138.x.
 * Hard-locks the demo service-info URL before `initHDSModel()`.
 * Network calls run under {@link DemoFetchGuard} so pryv's global `fetch`
 * cannot reach HDS production hosts.
 */
export class HdsLibCmcAdapter implements HdsCmcPort {
  private lib: HdsLibModule | null = null;
  private readonly loadLib: HdsLibLoader;
  private readonly guarded: HdsGuardedFetch;

  constructor(
    options: {
      loadLib?: HdsLibLoader;
      fetchImpl?: typeof fetch;
    } = {},
  ) {
    this.loadLib = options.loadLib ?? defaultLoadLib;
    this.guarded = new HdsGuardedFetch(options.fetchImpl ?? fetch.bind(globalThis));
  }

  private async load(): Promise<HdsLibModule> {
    if (this.lib) return this.lib;
    this.lib = await this.loadLib();
    return this.lib;
  }

  async initializeDemoService(): Promise<void> {
    return DemoFetchGuard.withDemoFetchGuard(async () => {
      HdsDemoHostGuard.assertDemoDataUrl(HDS_DEMO_SERVICE_INFO_URL);
      const lib = await this.load();
      lib.settings.setServiceInfoURL(HDS_DEMO_SERVICE_INFO_URL);
      await lib.initHDSModel();
    });
  }

  async registerSyntheticAccount(role: 'clinician' | 'patient'): Promise<HdsDemoAccount> {
    return DemoFetchGuard.withDemoFetchGuard(async () => {
      const stamp = Date.now().toString(36);
      const username = `cb${role[0]}${stamp}`.slice(0, 20).toLowerCase();
      const email = `${username}@example.com`;
      const registerUrl = 'https://demo.datasafe.dev/reg/users';
      HdsDemoHostGuard.assertDemoDataUrl(registerUrl);
      const response = await this.guarded.fetch(registerUrl, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({
          appId: HDS_DEMO_APP_ID,
          username,
          password: `SynthPass1!${stamp}`,
          email,
        }),
      });
      const body = (await response.json()) as {
        username?: string;
        apiEndpoint?: string;
        error?: unknown;
      };
      if (!response.ok || !body.apiEndpoint || !body.username) {
        throw new Error(HdsTokenRedactor.redact(`demo register failed: ${JSON.stringify(body)}`));
      }
      HdsDemoHostGuard.assertDemoDataUrl(body.apiEndpoint);
      return {username: body.username, apiEndpoint: body.apiEndpoint};
    });
  }

  async createClinicianInvite(clinician: HdsDemoAccount): Promise<HdsDemoInvite> {
    return DemoFetchGuard.withDemoFetchGuard(async () => {
      HdsDemoHostGuard.assertDemoDataUrl(clinician.apiEndpoint);
      const lib = await this.load();
      const conn = new lib.pryv.Connection(clinician.apiEndpoint);
      const scopeStreamId = await lib.cmcAppScope.ensureAppScope(
        conn,
        HDS_DEMO_COLLECTOR_APP_CODE,
        HDS_DEMO_COLLECTOR_ID,
      );
      const formSpec = {
        version: 1 as const,
        title: {en: 'CosmaBot HDS demo body-weight'},
        description: {en: 'Synthetic demo read-only body-weight grant'},
        consent: {en: 'Synthetic patient consents to share body-weight read-only.'},
        permissions: [{streamId: HDS_DEMO_STREAM_ID, level: 'read'}],
        sections: [
          {
            key: 'weight',
            type: 'recurring',
            name: {en: 'Body weight'},
            itemKeys: [HDS_DEMO_STREAM_ID],
          },
        ],
      };
      await lib.cmcFormSpec.saveFormSpec(conn, scopeStreamId, formSpec);
      const invite = await lib.cmcFormSpec.createInviteWithFormSpec(conn, {
        appCode: HDS_DEMO_COLLECTOR_APP_CODE,
        scopeStreamId,
        displayName: 'CosmaBot Demo Clinician',
        requestedPermissions: lib.cmcFormSpec.deriveCmcPermissions(formSpec),
        formSpec,
        mode: 'single-use',
      });
      if (!invite.capabilityUrl) {
        throw new Error('createInviteWithFormSpec returned no capabilityUrl');
      }
      HdsDemoHostGuard.assertDemoDataUrl(invite.capabilityUrl);
      return {
        inviteEventId: invite.inviteEventId,
        capabilityUrl: invite.capabilityUrl,
        collectorScopeStreamId: scopeStreamId,
      };
    });
  }

  async acceptInviteAsPatient(
    patient: HdsDemoAccount,
    invite: HdsDemoInvite,
  ): Promise<HdsDemoAcceptResult> {
    return DemoFetchGuard.withDemoFetchGuard(async () => {
      const lib = await this.load();
      HdsDemoHostGuard.assertDemoDataUrl(invite.capabilityUrl);
      HdsDemoHostGuard.assertDemoDataUrl(patient.apiEndpoint);
      await lib.cmcFormSpec.readOfferWithFormSpec(invite.capabilityUrl);

      const conn = new lib.pryv.Connection(patient.apiEndpoint);
      // Day-1: acceptInvite does not create body-weight; create it before writing.
      try {
        await conn.apiOne('streams.create', {id: HDS_DEMO_STREAM_ID, name: 'Body weight'});
      } catch (error) {
        if (pryvErrorId(error) !== 'item-already-exists') throw HdsTokenRedactor.sanitizeError(error);
      }
      await conn.apiOne('events.create', {
        streamIds: [HDS_DEMO_STREAM_ID],
        type: HDS_DEMO_EVENT_TYPE,
        content: 72.5,
      });

      const patientScope = await lib.cmcAppScope.ensureAppScope(
        conn,
        HDS_DEMO_PATIENT_APP_CODE,
        HDS_DEMO_COLLECTOR_ID,
      );
      const accept = await lib.cmc.acceptInvite(conn, invite.capabilityUrl, {
        scopeStreamId: patientScope,
      });
      return {
        acceptEventId: accept.acceptEventId,
        dataGrantAccessId: accept.dataGrantAccessId,
        counterpartyUsername: accept.counterparty?.username ?? null,
        patientScopeStreamId: patientScope,
      };
    });
  }

  async waitForPatientGrant(
    clinician: HdsDemoAccount,
    patientUsername: string,
  ): Promise<HdsDemoGrantArrival> {
    return DemoFetchGuard.withDemoFetchGuard(async () => {
      HdsDemoHostGuard.assertDemoDataUrl(clinician.apiEndpoint);
      const lib = await this.load();
      const conn = new lib.pryv.Connection(clinician.apiEndpoint);
      // Day-1: pass the patient's opaque username (accept counterparty is clinician).
      const arrival = await lib.cmc.waitForAccept(conn, {
        fromUsername: patientUsername,
        appCode: HDS_DEMO_COLLECTOR_APP_CODE,
        timeoutMs: 20000,
      });
      if (!arrival.grantedAccessApiEndpoint) {
        throw new Error('waitForAccept returned no grantedAccessApiEndpoint');
      }
      HdsDemoHostGuard.assertDemoDataUrl(arrival.grantedAccessApiEndpoint);
      return {
        grantedAccessApiEndpoint: arrival.grantedAccessApiEndpoint,
        patientUsername,
      };
    });
  }

  async revokeAsPatient(patient: HdsDemoAccount, accept: HdsDemoAcceptResult): Promise<void> {
    return DemoFetchGuard.withDemoFetchGuard(async () => {
      if (!accept.dataGrantAccessId) {
        throw new Error('revoke requires dataGrantAccessId');
      }
      HdsDemoHostGuard.assertDemoDataUrl(patient.apiEndpoint);
      const lib = await this.load();
      const conn = new lib.pryv.Connection(patient.apiEndpoint);
      await lib.cmc.revokeAcceptance(conn, {
        scopeStreamId: accept.patientScopeStreamId,
        accessId: accept.dataGrantAccessId,
      });
    });
  }

  async readBodyWeight(grantApiEndpoint: string): Promise<HdsBodyWeightReading[]> {
    return DemoFetchGuard.withDemoFetchGuard(async () => {
      // Day-1: use guarded fetch so 403 invalid-access-token is not masked by PryvError.
      const result = await this.guarded.pryvMethod(grantApiEndpoint, 'events.get', {
        streams: [HDS_DEMO_STREAM_ID],
        limit: 20,
      });
      const events = (result.events as Array<Record<string, unknown>> | undefined) ?? [];
      return events.map((event) => ({
        eventId: String(event.id ?? ''),
        type: String(event.type ?? ''),
        content: Number(event.content),
        time: typeof event.time === 'number' ? event.time : undefined,
      }));
    });
  }
}

export function createHdsLibCmcPort(
  options: {
    loadLib?: HdsLibLoader;
    fetchImpl?: typeof fetch;
  } = {},
): HdsCmcPort {
  return new HdsLibCmcAdapter(options);
}

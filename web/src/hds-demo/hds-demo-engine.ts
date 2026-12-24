import type {HdsCmcPort, HdsDemoAccount, HdsDemoAcceptResult, HdsDemoInvite} from './cmc-port';
import {DemoFetchGuard} from './demo-fetch-guard';
import {isHdsDemoEnabled} from './feature-flag';
import {HdsInvalidAccessTokenError} from './guarded-fetch';
import {HdsOpaqueLinkRegistry} from './opaque-link';
import {HdsTokenRedactor} from './redact';
import {HdsDemoSessionStore, type HdsDemoSessionSnapshot} from './session-store';

export class HdsDemoDisabledError extends Error {
  readonly code = 'HDS_DEMO_DISABLED' as const;
  constructor() {
    super('HDS demo is disabled (COSMABOT_HDS_DEMO_ENABLED is not true)');
    this.name = 'HdsDemoDisabledError';
  }
}

type LiveHandles = {
  clinician: HdsDemoAccount;
  patient: HdsDemoAccount;
  invite: HdsDemoInvite;
  accept: HdsDemoAcceptResult;
};

/**
 * Orchestrates the clinician invite → patient consent → opaque link →
 * read-only body-weight → revoke → immediate in-memory clear flow.
 *
 * Session state is memory-only. Never writes localStorage / sessionStorage /
 * indexedDB / cookies / disk. Network calls run under {@link DemoFetchGuard}.
 */
export class HdsDemoEngine {
  private readonly links = new HdsOpaqueLinkRegistry();
  private readonly session = new HdsDemoSessionStore();
  private handles: LiveHandles | null = null;

  constructor(private readonly cmc: HdsCmcPort) {}

  snapshot(): HdsDemoSessionSnapshot {
    return this.session.snapshot();
  }

  assertEnabled(env?: Record<string, string | undefined>): void {
    if (!isHdsDemoEnabled(env)) throw new HdsDemoDisabledError();
  }

  /**
   * Full happy-path through opaque link + first clinician read.
   * Requires `COSMABOT_HDS_DEMO_ENABLED=true`.
   */
  async runInviteAcceptLinkAndRead(
    env?: Record<string, string | undefined>,
  ): Promise<HdsDemoSessionSnapshot> {
    this.assertEnabled(env);
    this.session.reset();
    this.links.clear();
    this.handles = null;

    return DemoFetchGuard.withDemoFetchGuard(async () => {
      try {
        await this.cmc.initializeDemoService();
        const clinician = await this.cmc.registerSyntheticAccount('clinician');
        const patient = await this.cmc.registerSyntheticAccount('patient');
        const invite = await this.cmc.createClinicianInvite(clinician);
        const accept = await this.cmc.acceptInviteAsPatient(patient, invite);
        const grant = await this.cmc.waitForPatientGrant(clinician, patient.username);

        const opaqueLink = this.links.create(clinician.username, patient.username);
        this.session.setLinked({
          opaqueLink,
          clinicianUsername: clinician.username,
          patientUsername: patient.username,
          grantApiEndpoint: grant.grantedAccessApiEndpoint,
          accessId: accept.dataGrantAccessId,
        });
        this.handles = {clinician, patient, invite, accept};

        const readings = await this.cmc.readBodyWeight(grant.grantedAccessApiEndpoint);
        this.session.setReadings(readings);
        return this.session.snapshot();
      } catch (error) {
        if (error instanceof HdsInvalidAccessTokenError) {
          this.clearOnInvalidAccessToken();
          return this.session.snapshot();
        }
        const safe = HdsTokenRedactor.sanitizeError(error);
        this.session.setError(safe.message);
        throw safe;
      }
    });
  }

  /** Clinician re-read; clears session immediately on revoke. */
  async refreshReadings(): Promise<HdsDemoSessionSnapshot> {
    const endpoint = this.session.grantApiEndpoint();
    if (!endpoint) {
      throw new Error('no in-memory grant endpoint — run invite/accept first');
    }
    return DemoFetchGuard.withDemoFetchGuard(async () => {
      try {
        const readings = await this.cmc.readBodyWeight(endpoint);
        this.session.setReadings(readings);
        return this.session.snapshot();
      } catch (error) {
        if (error instanceof HdsInvalidAccessTokenError) {
          this.clearOnInvalidAccessToken();
          return this.session.snapshot();
        }
        const safe = HdsTokenRedactor.sanitizeError(error);
        this.session.setError(safe.message);
        throw safe;
      }
    });
  }

  /** Patient revokes; next clinician read must clear state. Errors are redacted (M6). */
  async revokeAsPatient(): Promise<void> {
    if (!this.handles) throw new Error('no live patient accept handle in memory');
    const handles = this.handles;
    try {
      await DemoFetchGuard.withDemoFetchGuard(() =>
        this.cmc.revokeAsPatient(handles.patient, handles.accept),
      );
    } catch (error) {
      throw HdsTokenRedactor.sanitizeError(error);
    }
  }

  /**
   * Immediate clear on HTTP 403 `invalid-access-token`.
   * Clears opaque link, grant token/endpoint, and cached readings.
   */
  clearOnInvalidAccessToken(): HdsDemoSessionSnapshot {
    this.links.clear();
    this.handles = null;
    this.session.clearOnRevoke('invalid-access-token');
    return this.session.snapshot();
  }

  /** Test/helper: assert this engine never touched browser persistence APIs. */
  static assertNoBrowserPersistence(): void {
    // Intentionally a no-op probe used by tests that spy on Storage / cookie setters.
  }
}

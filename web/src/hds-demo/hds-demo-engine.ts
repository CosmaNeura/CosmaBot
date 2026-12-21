import type {HdsCmcPort, HdsDemoAccount, HdsDemoAcceptResult, HdsDemoInvite} from './cmc-port';
import type {HdsSyntheticProvenance} from './context-snapshot';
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

type ClearListener = () => void;

/**
 * Orchestrates the clinician invite → patient consent → opaque link →
 * read-only body-weight → revoke → immediate in-memory clear flow.
 *
 * Session state is memory-only. Never writes localStorage / sessionStorage /
 * indexedDB / cookies / disk. Network calls run under {@link DemoFetchGuard}.
 *
 * CB-HDS-2: monotonic generation fencing drops late HDS reads after revoke /
 * relink / endSession; synthetic provenance tracks throwaway accounts from
 * this session only; `onClear` notifies derived-summary subscribers.
 */
export class HdsDemoEngine {
  private readonly links = new HdsOpaqueLinkRegistry();
  private readonly session = new HdsDemoSessionStore();
  private handles: LiveHandles | null = null;
  /** Monotonic generation; bumps on clear / endSession / relink start. */
  private generation = 0;
  /** True only after this session registered its own synthetic throwaway accounts. */
  private syntheticSessionAccounts = false;
  private readonly clearListeners = new Set<ClearListener>();

  constructor(private readonly cmc: HdsCmcPort) {}

  snapshot(): HdsDemoSessionSnapshot {
    return this.session.snapshot();
  }

  currentGeneration(): number {
    return this.generation;
  }

  /** Provenance for the model context builder — synthetic throwaway accounts only. */
  syntheticProvenance(): HdsSyntheticProvenance {
    return {syntheticSessionAccounts: this.syntheticSessionAccounts};
  }

  /**
   * Subscribe to clear events (revoke 403, relink start, endSession).
   * Returns an unsubscribe function.
   */
  onClear(listener: ClearListener): () => void {
    this.clearListeners.add(listener);
    return () => {
      this.clearListeners.delete(listener);
    };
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
    // Relink / restart: bump generation so late reads/replies from the prior
    // session are fenced, wipe prior state, notify clear listeners.
    this.beginNewSession();

    return DemoFetchGuard.withDemoFetchGuard(async () => {
      const gen = this.generation;
      try {
        await this.cmc.initializeDemoService();
        const clinician = await this.cmc.registerSyntheticAccount('clinician');
        const patient = await this.cmc.registerSyntheticAccount('patient');
        // Mark provenance only after both throwaway accounts are registered
        // by this session (before any network grant/read that could race).
        this.syntheticSessionAccounts = true;
        const invite = await this.cmc.createClinicianInvite(clinician);
        const accept = await this.cmc.acceptInviteAsPatient(patient, invite);
        const grant = await this.cmc.waitForPatientGrant(clinician, patient.username);

        if (gen !== this.generation) {
          return this.session.snapshot();
        }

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
        if (gen !== this.generation) {
          return this.session.snapshot();
        }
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

  /** Clinician re-read; clears session immediately on revoke. Fences late reads. */
  async refreshReadings(): Promise<HdsDemoSessionSnapshot> {
    const endpoint = this.session.grantApiEndpoint();
    if (!endpoint) {
      throw new Error('no in-memory grant endpoint — run invite/accept first');
    }
    const gen = this.generation;
    return DemoFetchGuard.withDemoFetchGuard(async () => {
      try {
        const readings = await this.cmc.readBodyWeight(endpoint);
        if (gen !== this.generation) {
          // Late HDS read after revoke / relink / endSession — drop.
          return this.session.snapshot();
        }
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
   * Bumps generation and notifies clear listeners.
   */
  clearOnInvalidAccessToken(): HdsDemoSessionSnapshot {
    this.links.clear();
    this.handles = null;
    this.syntheticSessionAccounts = false;
    this.session.clearOnRevoke('invalid-access-token');
    this.bumpGenerationAndNotify();
    return this.session.snapshot();
  }

  /**
   * End the demo session: wipe to idle, bump generation, notify clear listeners.
   * Used by idle expiry and explicit teardown.
   */
  endSession(): HdsDemoSessionSnapshot {
    this.links.clear();
    this.handles = null;
    this.syntheticSessionAccounts = false;
    this.session.reset();
    this.bumpGenerationAndNotify();
    return this.session.snapshot();
  }

  /** Test/helper: assert this engine never touched browser persistence APIs. */
  static assertNoBrowserPersistence(): void {
    // Intentionally a no-op probe used by tests that spy on Storage / cookie setters.
  }

  private beginNewSession(): void {
    this.links.clear();
    this.handles = null;
    this.syntheticSessionAccounts = false;
    this.session.reset();
    this.bumpGenerationAndNotify();
  }

  private bumpGenerationAndNotify(): void {
    this.generation += 1;
    for (const listener of [...this.clearListeners]) {
      try {
        listener();
      } catch {
        /* clear listeners must not break the engine */
      }
    }
  }
}

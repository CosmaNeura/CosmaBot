import type {HdsBodyWeightReading} from './session-store';

export type HdsDemoAccount = {
  username: string;
  /** Credentialed personal apiEndpoint from POST /reg/users — never log raw. */
  apiEndpoint: string;
};

export type HdsDemoInvite = {
  inviteEventId: string;
  capabilityUrl: string;
  collectorScopeStreamId: string;
};

export type HdsDemoAcceptResult = {
  acceptEventId: string;
  dataGrantAccessId: string | null;
  /** Counterparty on accept is the clinician, not the patient. */
  counterpartyUsername: string | null;
  patientScopeStreamId: string;
};

export type HdsDemoGrantArrival = {
  grantedAccessApiEndpoint: string;
  patientUsername: string;
};

/**
 * Port for HDS CMC + Pryv demo operations. Core engine depends on this
 * interface only — zero direct React/Clerk/DB/storage imports.
 */
export interface HdsCmcPort {
  /** Hard-lock service info URL and init the HDS model. */
  initializeDemoService(): Promise<void>;

  /** Create a synthetic demo account (email required by demo registry). */
  registerSyntheticAccount(role: 'clinician' | 'patient'): Promise<HdsDemoAccount>;

  /** Clinician: store FormSpec (body-weight read) and mint a single-use invite. */
  createClinicianInvite(clinician: HdsDemoAccount): Promise<HdsDemoInvite>;

  /**
   * Patient: read offer, ensure `body-weight` stream exists, write a synthetic
   * mass/kg event, accept into patient app scope.
   */
  acceptInviteAsPatient(patient: HdsDemoAccount, invite: HdsDemoInvite): Promise<HdsDemoAcceptResult>;

  /**
   * Clinician: wait for accept using the patient's opaque username
   * (Day-1: counterparty on accept is the clinician).
   */
  waitForPatientGrant(
    clinician: HdsDemoAccount,
    patientUsername: string,
  ): Promise<HdsDemoGrantArrival>;

  /** Patient revokes the data-grant acceptance. */
  revokeAsPatient(
    patient: HdsDemoAccount,
    accept: HdsDemoAcceptResult,
  ): Promise<void>;

  /** Clinician read-only stream read via guarded fetch (detects revoke). */
  readBodyWeight(grantApiEndpoint: string): Promise<HdsBodyWeightReading[]>;
}

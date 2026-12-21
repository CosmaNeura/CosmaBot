import type {HdsOpaqueLinkRecord} from './opaque-link';

export type HdsBodyWeightReading = {
  eventId: string;
  type: string;
  content: number;
  time?: number;
};

export type HdsDemoSessionSnapshot = {
  status: 'idle' | 'linked' | 'revoked';
  opaqueLink: HdsOpaqueLinkRecord | null;
  clinicianUsername: string | null;
  patientUsername: string | null;
  /** Redacted grant endpoint host/path only — never the token. */
  grantEndpointRedacted: string | null;
  readings: HdsBodyWeightReading[];
  lastError: string | null;
};

type InternalGrant = {
  apiEndpoint: string;
  accessId: string | null;
};

/**
 * Session-only in-memory state for the HDS demo. Zero DB, disk,
 * localStorage, sessionStorage, indexedDB, or cookie persistence.
 */
export class HdsDemoSessionStore {
  private status: HdsDemoSessionSnapshot['status'] = 'idle';
  private opaqueLink: HdsOpaqueLinkRecord | null = null;
  private clinicianUsername: string | null = null;
  private patientUsername: string | null = null;
  private grant: InternalGrant | null = null;
  private readings: HdsBodyWeightReading[] = [];
  private lastError: string | null = null;

  snapshot(): HdsDemoSessionSnapshot {
    return {
      status: this.status,
      opaqueLink: this.opaqueLink ? {...this.opaqueLink} : null,
      clinicianUsername: this.clinicianUsername,
      patientUsername: this.patientUsername,
      grantEndpointRedacted: this.grant
        ? this.grant.apiEndpoint.replace(/https:\/\/[^/]+@/i, 'https://REDACTED@')
        : null,
      readings: this.readings.map((row) => ({...row})),
      lastError: this.lastError,
    };
  }

  /** Returns the live grant endpoint for clinician reads (in-memory only). */
  grantApiEndpoint(): string | null {
    return this.grant?.apiEndpoint ?? null;
  }

  patientAccessId(): string | null {
    return this.grant?.accessId ?? null;
  }

  setLinked(input: {
    opaqueLink: HdsOpaqueLinkRecord;
    clinicianUsername: string;
    patientUsername: string;
    grantApiEndpoint: string;
    accessId: string | null;
  }): void {
    this.status = 'linked';
    this.opaqueLink = input.opaqueLink;
    this.clinicianUsername = input.clinicianUsername;
    this.patientUsername = input.patientUsername;
    this.grant = {apiEndpoint: input.grantApiEndpoint, accessId: input.accessId};
    this.lastError = null;
  }

  setReadings(readings: HdsBodyWeightReading[]): void {
    this.readings = readings.map((row) => ({...row}));
  }

  setError(message: string): void {
    this.lastError = message;
  }

  /**
   * Immediately clear all in-memory session state (opaque link, grant
   * token/endpoint, cached readings) and mark revoked.
   */
  clearOnRevoke(errorMessage = 'invalid-access-token'): void {
    this.status = 'revoked';
    this.opaqueLink = null;
    this.clinicianUsername = null;
    this.patientUsername = null;
    this.grant = null;
    this.readings = [];
    this.lastError = errorMessage;
  }

  reset(): void {
    this.status = 'idle';
    this.opaqueLink = null;
    this.clinicianUsername = null;
    this.patientUsername = null;
    this.grant = null;
    this.readings = [];
    this.lastError = null;
  }
}

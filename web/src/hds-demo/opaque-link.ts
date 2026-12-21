/**
 * Explicit opaque account linking. Links a clinician view to a patient grant
 * via an opaque id only — never email matching, never Clerk/live sign-in.
 */
export type HdsOpaqueLinkRecord = {
  /** Opaque link id (random, not derived from email). */
  linkId: string;
  /** Opaque clinician account handle (demo username, not email). */
  clinicianAccountId: string;
  /** Opaque patient account handle (demo username, not email). */
  patientAccountId: string;
  /** When the explicit link was created (ISO). */
  linkedAt: string;
};

export class HdsOpaqueLinkRegistry {
  private readonly links = new Map<string, HdsOpaqueLinkRecord>();

  create(clinicianAccountId: string, patientAccountId: string): HdsOpaqueLinkRecord {
    if (!clinicianAccountId || !patientAccountId) {
      throw new Error('opaque link requires clinician and patient account ids');
    }
    if (clinicianAccountId.includes('@') || patientAccountId.includes('@')) {
      throw new Error('opaque link must not use email addresses');
    }
    const record: HdsOpaqueLinkRecord = {
      linkId: HdsOpaqueLinkRegistry.newId(),
      clinicianAccountId,
      patientAccountId,
      linkedAt: new Date().toISOString(),
    };
    this.links.set(record.linkId, record);
    return record;
  }

  get(linkId: string): HdsOpaqueLinkRecord | undefined {
    return this.links.get(linkId);
  }

  clear(): void {
    this.links.clear();
  }

  size(): number {
    return this.links.size;
  }

  private static newId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return `link-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

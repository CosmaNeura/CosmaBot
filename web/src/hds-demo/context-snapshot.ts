import {HDS_DEMO_EVENT_TYPE, HDS_DEMO_STREAM_ID} from './constants';
import type {HdsDemoSessionSnapshot} from './session-store';

/** Dist-exclusion marker — must never appear in production/beta/enrollment bundles. */
export const HDS_MODEL_CONTEXT_MARKER = 'toHdsModelContext' as const;

/** Provenance confirming readings came from this engine's synthetic demo session. */
export type HdsSyntheticProvenance = {
  /** True only for throwaway accounts registered by the current engine session. */
  readonly syntheticSessionAccounts: boolean;
};

/** Stripped, model-safe body-weight context — no usernames, link IDs, event IDs, or endpoints. */
export type HdsModelContext = {
  readonly stream: typeof HDS_DEMO_STREAM_ID;
  readonly unit: 'kg';
  readonly readings: ReadonlyArray<{readonly t: number; readonly kg: number}>;
  readonly count: number;
};

export class HdsModelContextRefusedError extends Error {
  readonly code = 'HDS_MODEL_CONTEXT_REFUSED' as const;
  constructor(reason: string) {
    super(`HDS model context refused: ${reason}`);
    this.name = 'HdsModelContextRefusedError';
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Pure builder: converts a linked synthetic snapshot into a stripped model
 * context. Refuses (throws, no model call) unless status is linked, provenance
 * confirms this session's synthetic throwaway accounts, and every reading is
 * a valid `mass/kg` with finite content and numeric time.
 *
 * Zero `hds-lib` import. Strips usernames, opaque link IDs, event IDs, endpoints.
 */
export function toHdsModelContext(
  snapshot: HdsDemoSessionSnapshot,
  provenance: HdsSyntheticProvenance,
): HdsModelContext {
  void HDS_MODEL_CONTEXT_MARKER;
  if (snapshot.status !== 'linked') {
    throw new HdsModelContextRefusedError(`snapshot status is ${snapshot.status}, expected linked`);
  }
  if (!provenance.syntheticSessionAccounts) {
    throw new HdsModelContextRefusedError('readings are not from this session synthetic throwaway accounts');
  }
  if (!Array.isArray(snapshot.readings) || snapshot.readings.length === 0) {
    throw new HdsModelContextRefusedError('no readings available');
  }

  const readings: Array<{t: number; kg: number}> = [];
  for (const row of snapshot.readings) {
    if (row.type !== HDS_DEMO_EVENT_TYPE) {
      throw new HdsModelContextRefusedError(`reading type must be ${HDS_DEMO_EVENT_TYPE}`);
    }
    if (!isFiniteNumber(row.content)) {
      throw new HdsModelContextRefusedError('reading content must be a finite number');
    }
    if (!isFiniteNumber(row.time)) {
      throw new HdsModelContextRefusedError('reading time must be a finite number');
    }
    readings.push({t: row.time, kg: row.content});
  }

  return {
    stream: HDS_DEMO_STREAM_ID,
    unit: 'kg',
    readings,
    count: readings.length,
  };
}

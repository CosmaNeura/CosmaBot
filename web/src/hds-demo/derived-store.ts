/** Dist-exclusion marker — must never appear in production/beta/enrollment bundles. */
export const DERIVED_STORE_MARKER = 'derived-store' as const;

/**
 * Memory-only holder for derived visit-prep summaries.
 * Keyed by generation number; discards any write whose generation is stale.
 * Zero disk, DB, localStorage, sessionStorage, indexedDB, or cookie writes.
 */
export class DerivedSummaryStore {
  /** Survives bundling so dist assert can detect accidental prod inclusion. */
  readonly storeMarker = DERIVED_STORE_MARKER;
  private generation = 0;
  private summary: string | null = null;
  private boundGeneration: number | null = null;

  currentGeneration(): number {
    void this.storeMarker;
    return this.generation;
  }

  get(): string | null {
    return this.summary;
  }

  boundToGeneration(): number | null {
    return this.boundGeneration;
  }

  /**
   * Write a summary for a captured generation. Returns false (and does not
   * mutate) when the generation is stale relative to the store.
   */
  write(generation: number, text: string): boolean {
    if (generation !== this.generation) return false;
    if (typeof text !== 'string' || !text.trim()) return false;
    this.summary = text;
    this.boundGeneration = generation;
    return true;
  }

  /** Wipe output and bump generation so in-flight writes become stale. */
  clear(): void {
    this.summary = null;
    this.boundGeneration = null;
    this.generation += 1;
  }
}

import {
  toHdsModelContext,
  type HdsSyntheticProvenance,
} from './context-snapshot';
import {DerivedSummaryStore} from './derived-store';
import {HdsDemoDisabledError, type HdsDemoEngine} from './hds-demo-engine';
import {isHdsDemoEnabled} from './feature-flag';
import type {LocalModelPort} from './local-model-port';
import {buildVisitPrepPrompt} from './visit-prep-prompt';

/** Dist-exclusion marker — must never appear in production/beta/enrollment bundles. */
export const HDS_MEDGEMMA_BRIDGE_MARKER = 'hds-medgemma-bridge' as const;

export const HDS_DEMO_IDLE_MS_DEFAULT = 15 * 60 * 1000;

export type HdsMedGemmaBridgeOptions = {
  engine: HdsDemoEngine;
  model: LocalModelPort;
  store?: DerivedSummaryStore;
  /** Bounded idle expiry; default 15 minutes. */
  idleMs?: number;
  /** Injectable clock (ms since epoch) for tests. */
  clock?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
};

export type HdsVisitPrepResult = {
  readonly status: 'ok' | 'cleared' | 'refused';
  readonly generation: number;
  readonly modelId: string;
  readonly readingCount: number;
  readonly latencyMs: number;
  /** Present only on ok — callers must not log this in demo runners. */
  readonly summary?: string;
  readonly reason?: string;
};

/**
 * Demo-only bridge: consented synthetic HDS readings (in memory) → local
 * MedGemma 2 E4B (or mock) → memory-only derived summary.
 *
 * Aborts in-flight model calls and bumps generation on revoke (403), relink,
 * endSession(), or idle expiry so late HDS reads and late model replies are
 * both dropped. Wipes raw readings (via engine clear hooks) and derived
 * summary together. Zero persistence.
 */
export class HdsMedGemmaBridge {
  /** Survives bundling so dist assert can detect accidental prod inclusion. */
  readonly bridgeMarker = HDS_MEDGEMMA_BRIDGE_MARKER;
  private readonly engine: HdsDemoEngine;
  private readonly model: LocalModelPort;
  private readonly store: DerivedSummaryStore;
  private readonly idleMs: number;
  private readonly clock: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (id: unknown) => void;
  private readonly unsubscribe: () => void;
  private abort: AbortController | null = null;
  private idleTimer: unknown = null;
  private disposed = false;

  constructor(options: HdsMedGemmaBridgeOptions) {
    this.engine = options.engine;
    this.model = options.model;
    this.store = options.store ?? new DerivedSummaryStore();
    void this.bridgeMarker;
    this.idleMs = options.idleMs ?? HDS_DEMO_IDLE_MS_DEFAULT;
    this.clock = options.clock ?? (() => Date.now());
    this.setTimer =
      options.setTimer ??
      ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer =
      options.clearTimer ??
      ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));

    this.unsubscribe = this.engine.onClear(() => {
      this.handleEngineClear();
    });
  }

  getStore(): DerivedSummaryStore {
    return this.store;
  }

  derivedSummary(): string | null {
    return this.store.get();
  }

  /**
   * Flag check → provenance + context → prompt → LocalModelPort → store.
   * Returns metadata-friendly result; never persists.
   */
  async summarizeVisitPrep(
    env?: Record<string, string | undefined>,
  ): Promise<HdsVisitPrepResult> {
    if (this.disposed) {
      return {
        status: 'refused',
        generation: this.store.currentGeneration(),
        modelId: this.model.id,
        readingCount: 0,
        latencyMs: 0,
        reason: 'bridge disposed',
      };
    }
    if (!isHdsDemoEnabled(env)) {
      throw new HdsDemoDisabledError();
    }

    const started = this.clock();
    const snapshot = this.engine.snapshot();
    const provenance: HdsSyntheticProvenance = this.engine.syntheticProvenance();
    const context = toHdsModelContext(snapshot, provenance);
    const prompt = buildVisitPrepPrompt(context);

    // Capture generations before the async model call.
    const engineGen = this.engine.currentGeneration();
    const storeGen = this.store.currentGeneration();

    this.abortInFlight();
    const controller = new AbortController();
    this.abort = controller;

    let summary: string;
    try {
      summary = await this.model.complete(prompt, controller.signal);
    } catch (error) {
      if ((error as {name?: string})?.name === 'AbortError') {
        return {
          status: 'cleared',
          generation: this.store.currentGeneration(),
          modelId: this.model.id,
          readingCount: context.count,
          latencyMs: this.clock() - started,
          reason: 'aborted',
        };
      }
      throw error;
    } finally {
      if (this.abort === controller) this.abort = null;
    }

    // Drop late model replies after revoke / relink / endSession / idle.
    if (
      engineGen !== this.engine.currentGeneration() ||
      storeGen !== this.store.currentGeneration()
    ) {
      return {
        status: 'cleared',
        generation: this.store.currentGeneration(),
        modelId: this.model.id,
        readingCount: context.count,
        latencyMs: this.clock() - started,
        reason: 'stale-generation',
      };
    }

    if (typeof summary !== 'string' || !summary.trim()) {
      return {
        status: 'refused',
        generation: storeGen,
        modelId: this.model.id,
        readingCount: context.count,
        latencyMs: this.clock() - started,
        reason: 'empty-model-output',
      };
    }

    const written = this.store.write(storeGen, summary);
    if (!written) {
      return {
        status: 'cleared',
        generation: this.store.currentGeneration(),
        modelId: this.model.id,
        readingCount: context.count,
        latencyMs: this.clock() - started,
        reason: 'stale-write',
      };
    }

    this.armIdleTimer();
    return {
      status: 'ok',
      generation: storeGen,
      modelId: this.model.id,
      readingCount: context.count,
      latencyMs: this.clock() - started,
      summary,
    };
  }

  /** Tear down timers, abort, and unsubscribe. */
  dispose(): void {
    this.disposed = true;
    this.clearIdleTimer();
    this.abortInFlight();
    this.unsubscribe();
    this.store.clear();
  }

  private handleEngineClear(): void {
    this.abortInFlight();
    this.clearIdleTimer();
    this.store.clear();
  }

  private abortInFlight(): void {
    if (this.abort) {
      this.abort.abort();
      this.abort = null;
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    this.idleTimer = this.setTimer(() => {
      this.idleTimer = null;
      // Idle expiry: wipe derived + bump generation; also end engine session
      // so raw readings and derived summary clear together.
      this.abortInFlight();
      this.store.clear();
      this.engine.endSession();
    }, this.idleMs);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer != null) {
      this.clearTimer(this.idleTimer);
      this.idleTimer = null;
    }
  }
}

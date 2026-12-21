// @vitest-environment node
import {afterEach, describe, expect, it, vi} from 'vitest';
import {HdsInvalidAccessTokenError} from './guarded-fetch';
import {DerivedSummaryStore} from './derived-store';
import {HdsDemoDisabledError, HdsDemoEngine} from './hds-demo-engine';
import {HdsMedGemmaBridge} from './hds-medgemma-bridge';
import type {HdsCmcPort} from './cmc-port';
import type {LocalModelPort} from './local-model-port';
import type {HdsBodyWeightReading} from './session-store';

function readings(n = 3): HdsBodyWeightReading[] {
  return Array.from({length: n}, (_, i) => ({
    eventId: `e${i}`,
    type: 'mass/kg',
    content: 70 + i,
    time: 1_000 + i,
  }));
}

function fakePort(overrides: Partial<HdsCmcPort> = {}): HdsCmcPort {
  return {
    initializeDemoService: vi.fn(async () => undefined),
    registerSyntheticAccount: vi.fn(async (role) => ({
      username: role === 'clinician' ? 'clinician1' : 'patient1',
      apiEndpoint: 'https://token@demo.datasafe.dev/u/',
    })),
    createClinicianInvite: vi.fn(async () => ({
      inviteEventId: 'inv1',
      capabilityUrl: 'https://cap@demo.datasafe.dev/u/',
      collectorScopeStreamId: ':_cmc:apps:hds-collector:body-weight-demo',
    })),
    acceptInviteAsPatient: vi.fn(async () => ({
      acceptEventId: 'acc1',
      dataGrantAccessId: 'grant1',
      counterpartyUsername: 'clinician1',
      patientScopeStreamId: ':_cmc:apps:hds-patient:body-weight-demo',
    })),
    waitForPatientGrant: vi.fn(async () => ({
      grantedAccessApiEndpoint: 'https://grant@demo.datasafe.dev/patient1/',
      patientUsername: 'patient1',
    })),
    revokeAsPatient: vi.fn(async () => undefined),
    readBodyWeight: vi.fn(async () => readings(3)),
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

function mockModel(overrides: Partial<LocalModelPort> = {}): LocalModelPort & {
  complete: ReturnType<typeof vi.fn>;
} {
  return {
    id: 'mock',
    complete: vi.fn(async () => 'SYNTHETIC DEMO summary kg=[70, 71, 72]'),
    ...overrides,
  } as LocalModelPort & {complete: ReturnType<typeof vi.fn>};
}

async function linkedEngine(port?: HdsCmcPort): Promise<HdsDemoEngine> {
  const engine = new HdsDemoEngine(port ?? fakePort());
  await engine.runInviteAcceptLinkAndRead({COSMABOT_HDS_DEMO_ENABLED: 'true'});
  expect(engine.snapshot().status).toBe('linked');
  expect(engine.syntheticProvenance().syntheticSessionAccounts).toBe(true);
  return engine;
}

describe('HdsMedGemmaBridge + generation fencing', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('happy path: mock model writes derived summary in memory only', async () => {
    const memory = new Map<string, string>();
    const localStorageStub = {
      get length() {
        return memory.size;
      },
      setItem: vi.fn((k: string, v: string) => {
        memory.set(k, v);
      }),
      getItem: vi.fn((k: string) => memory.get(k) ?? null),
      removeItem: vi.fn((k: string) => {
        memory.delete(k);
      }),
      clear: vi.fn(() => memory.clear()),
    };
    const sessionMemory = new Map<string, string>();
    const sessionStorageStub = {
      get length() {
        return sessionMemory.size;
      },
      setItem: vi.fn((k: string, v: string) => {
        sessionMemory.set(k, v);
      }),
      getItem: vi.fn((k: string) => sessionMemory.get(k) ?? null),
      removeItem: vi.fn((k: string) => {
        sessionMemory.delete(k);
      }),
      clear: vi.fn(() => sessionMemory.clear()),
    };
    const cookieSet = vi.fn();
    const idbOpen = vi.fn();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: localStorageStub,
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: sessionStorageStub,
    });
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: {open: idbOpen},
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        get cookie() {
          return '';
        },
        set cookie(value: string) {
          cookieSet(value);
        },
      },
    });
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const consoleDebug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);

    const engine = await linkedEngine();
    const store = new DerivedSummaryStore();
    const model = mockModel();
    const bridge = new HdsMedGemmaBridge({engine, model, store});
    const result = await bridge.summarizeVisitPrep({COSMABOT_HDS_DEMO_ENABLED: 'true'});

    expect(result.status).toBe('ok');
    expect(result.readingCount).toBe(3);
    expect(result.modelId).toBe('mock');
    expect(store.get()).toMatch(/SYNTHETIC DEMO/);
    expect(model.complete).toHaveBeenCalledOnce();

    expect(localStorageStub.setItem).not.toHaveBeenCalled();
    expect(sessionStorageStub.setItem).not.toHaveBeenCalled();
    expect(cookieSet).not.toHaveBeenCalled();
    expect(idbOpen).not.toHaveBeenCalled();
    // Bridge itself must not log prompt/readings/output.
    expect(consoleLog).not.toHaveBeenCalled();
    expect(consoleInfo).not.toHaveBeenCalled();
    expect(consoleDebug).not.toHaveBeenCalled();

    bridge.dispose();
    consoleLog.mockRestore();
    consoleInfo.mockRestore();
    consoleDebug.mockRestore();
  });

  it('refuses when feature flag is off (mutation: deleted flag guard)', async () => {
    const engine = await linkedEngine();
    const bridge = new HdsMedGemmaBridge({engine, model: mockModel()});
    await expect(bridge.summarizeVisitPrep({COSMABOT_HDS_DEMO_ENABLED: 'false'})).rejects.toThrow(
      HdsDemoDisabledError,
    );
    bridge.dispose();
  });

  it('provenance gate: non-synthetic refuses with zero model calls', async () => {
    const engine = new HdsDemoEngine(fakePort());
    // Idle engine never registered throwaway accounts — refuse before model call.
    const model = mockModel();
    const bridge = new HdsMedGemmaBridge({engine, model});
    await expect(
      bridge.summarizeVisitPrep({COSMABOT_HDS_DEMO_ENABLED: 'true'}),
    ).rejects.toThrow(/refused|linked/i);
    expect(model.complete).not.toHaveBeenCalled();
    bridge.dispose();
  });

  it('(1) late HDS read after revoke (403) is dropped and derived wiped', async () => {
    let releaseRead!: (value: HdsBodyWeightReading[]) => void;
    let rejectRead!: (error: unknown) => void;
    const pending = new Promise<HdsBodyWeightReading[]>((res, rej) => {
      releaseRead = res;
      rejectRead = rej;
    });
    const readBodyWeight = vi
      .fn()
      .mockResolvedValueOnce(readings(2))
      .mockImplementationOnce(() => pending);

    const engine = await linkedEngine(fakePort({readBodyWeight}));
    const store = new DerivedSummaryStore();
    const bridge = new HdsMedGemmaBridge({engine, model: mockModel(), store});
    await bridge.summarizeVisitPrep({COSMABOT_HDS_DEMO_ENABLED: 'true'});
    expect(store.get()).toBeTruthy();

    const refreshPromise = engine.refreshReadings();
    // Revoke mid-flight: clear + bump generation before late read resolves.
    engine.clearOnInvalidAccessToken();
    expect(engine.snapshot().status).toBe('revoked');
    expect(store.get()).toBeNull();

    releaseRead(readings(8));
    const after = await refreshPromise;
    expect(after.readings).toEqual([]);
    expect(after.status).toBe('revoked');
    expect(store.get()).toBeNull();
    // silence unused
    void rejectRead;
    bridge.dispose();
  });

  it('(2) late model reply after revoke (403) is dropped', async () => {
    const gate = deferred<string>();
    const model = mockModel({
      complete: vi.fn((_prompt: string, signal?: AbortSignal) => {
        return new Promise<string>((resolve, reject) => {
          const onAbort = () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, {once: true});
          gate.promise.then(resolve, reject);
        });
      }),
    });
    const engine = await linkedEngine();
    const store = new DerivedSummaryStore();
    const bridge = new HdsMedGemmaBridge({engine, model, store});

    const summarizePromise = bridge.summarizeVisitPrep({COSMABOT_HDS_DEMO_ENABLED: 'true'});
    // Let the model call start.
    await Promise.resolve();
    engine.clearOnInvalidAccessToken();
    expect(store.get()).toBeNull();

    // Even if a late resolve sneaks through after abort handling, write must be stale.
    gate.resolve('LATE SYNTHETIC OUTPUT THAT MUST NOT PERSIST');
    const result = await summarizePromise;
    expect(result.status).toBe('cleared');
    expect(store.get()).toBeNull();
    expect(engine.snapshot().readings).toEqual([]);
    bridge.dispose();
  });

  it('(3) relink mid-flight aborts model and wipes derived', async () => {
    const gate = deferred<string>();
    const model = mockModel({
      complete: vi.fn((_prompt: string, signal?: AbortSignal) => {
        return new Promise<string>((resolve, reject) => {
          const onAbort = () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (signal?.aborted) return onAbort();
          signal?.addEventListener('abort', onAbort, {once: true});
          gate.promise.then(resolve, reject);
        });
      }),
    });
    const engine = await linkedEngine();
    const store = new DerivedSummaryStore();
    const bridge = new HdsMedGemmaBridge({engine, model, store});

    const first = bridge.summarizeVisitPrep({COSMABOT_HDS_DEMO_ENABLED: 'true'});
    await Promise.resolve();

    // Relink starts a new session → generation bump → clear listeners.
    const relink = engine.runInviteAcceptLinkAndRead({COSMABOT_HDS_DEMO_ENABLED: 'true'});
    const mid = await first;
    expect(mid.status).toBe('cleared');
    expect(store.get()).toBeNull();

    await relink;
    expect(engine.snapshot().status).toBe('linked');
    gate.resolve('stale');
    bridge.dispose();
  });

  it('(4) endSession wipes raw readings and derived summary together', async () => {
    const engine = await linkedEngine();
    const store = new DerivedSummaryStore();
    const bridge = new HdsMedGemmaBridge({engine, model: mockModel(), store});
    await bridge.summarizeVisitPrep({COSMABOT_HDS_DEMO_ENABLED: 'true'});
    expect(store.get()).toBeTruthy();
    expect(engine.snapshot().readings.length).toBeGreaterThan(0);

    const genBefore = engine.currentGeneration();
    engine.endSession();
    expect(engine.currentGeneration()).toBeGreaterThan(genBefore);
    expect(engine.snapshot().status).toBe('idle');
    expect(engine.snapshot().readings).toEqual([]);
    expect(store.get()).toBeNull();
    expect(engine.syntheticProvenance().syntheticSessionAccounts).toBe(false);
    bridge.dispose();
  });

  it('(5) idle expiry (15 min default) clears via fake timers', async () => {
    vi.useFakeTimers();
    let now = 1_000_000;
    const timers = new Map<number, {fn: () => void; due: number}>();
    let nextId = 1;

    const engine = await linkedEngine();
    const store = new DerivedSummaryStore();
    const bridge = new HdsMedGemmaBridge({
      engine,
      model: mockModel(),
      store,
      idleMs: 15 * 60 * 1000,
      clock: () => now,
      setTimer: (fn, ms) => {
        const id = nextId++;
        timers.set(id, {fn, due: now + ms});
        return id;
      },
      clearTimer: (id) => {
        timers.delete(id as number);
      },
    });

    await bridge.summarizeVisitPrep({COSMABOT_HDS_DEMO_ENABLED: 'true'});
    expect(store.get()).toBeTruthy();
    expect(timers.size).toBe(1);

    // Advance just under 15 minutes — still present.
    now += 15 * 60 * 1000 - 1;
    for (const [id, t] of [...timers]) {
      if (t.due <= now) {
        timers.delete(id);
        t.fn();
      }
    }
    expect(store.get()).toBeTruthy();

    // Cross idle boundary.
    now += 1;
    for (const [id, t] of [...timers]) {
      if (t.due <= now) {
        timers.delete(id);
        t.fn();
      }
    }
    expect(store.get()).toBeNull();
    expect(engine.snapshot().status).toBe('idle');
    expect(engine.snapshot().readings).toEqual([]);
    bridge.dispose();
  });

  it('malformed readings refuse model call', async () => {
    const engine = await linkedEngine(
      fakePort({
        readBodyWeight: vi.fn(async () => [
          {eventId: 'e', type: 'mass/kg', content: Number.NaN, time: 1},
        ]),
      }),
    );
    const model = mockModel();
    const bridge = new HdsMedGemmaBridge({engine, model});
    await expect(
      bridge.summarizeVisitPrep({COSMABOT_HDS_DEMO_ENABLED: 'true'}),
    ).rejects.toThrow(/finite|refused/i);
    expect(model.complete).not.toHaveBeenCalled();
    bridge.dispose();
  });

  it('refreshReadings 403 path also notifies clear listeners', async () => {
    const engine = await linkedEngine(
      fakePort({
        readBodyWeight: vi
          .fn()
          .mockResolvedValueOnce(readings(2))
          .mockRejectedValueOnce(new HdsInvalidAccessTokenError(403)),
      }),
    );
    const store = new DerivedSummaryStore();
    const bridge = new HdsMedGemmaBridge({engine, model: mockModel(), store});
    await bridge.summarizeVisitPrep({COSMABOT_HDS_DEMO_ENABLED: 'true'});
    expect(store.get()).toBeTruthy();

    await engine.refreshReadings();
    expect(engine.snapshot().status).toBe('revoked');
    expect(store.get()).toBeNull();
    bridge.dispose();
  });
});

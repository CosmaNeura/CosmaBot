/**
 * Node-only MedGemma demo bridge E2E (CB-HDS-2).
 * Default: COSMABOT_HDS_DEMO_MODEL=mock (offline, CI-safe).
 * Live: COSMABOT_HDS_DEMO_MODEL=ollama|mlx hits demo.datasafe.dev + local loopback.
 *
 * Prints STATUS METADATA ONLY — never prompt text, raw readings, tokens,
 * or model output to stdout/stderr.
 *
 * Usage (from web/):
 *   COSMABOT_HDS_DEMO_ENABLED=true pnpm run hds-demo:medgemma-e2e
 *
 * Do NOT run ollama/mlx in automated agent runs without an explicit live ask.
 * Do NOT import this file from index.ts or any Vite app entry.
 */

/** Dist-exclusion marker — must never appear in production/beta/enrollment bundles. */
export const RUN_MEDGEMMA_DEMO_E2E_MARKER = 'run-medgemma-demo-e2e' as const;

import type {HdsCmcPort} from './cmc-port';
import {DemoFetchGuard} from './demo-fetch-guard';
import {DerivedSummaryStore} from './derived-store';
import {HdsDemoEngine} from './hds-demo-engine';
import {HdsMedGemmaBridge} from './hds-medgemma-bridge';
import {createHdsLibCmcPort} from './hds-lib-adapter';
import {
  createLocalModelPort,
  resolveHdsDemoModelMode,
  resolveHdsDemoModelTag,
  type HdsDemoModelMode,
} from './local-model-port';
import type {HdsBodyWeightReading} from './session-store';

type ProcessLike = {
  env?: Record<string, string | undefined>;
  exit: (code?: number) => never;
  stdout: {write: (chunk: string) => boolean};
  stderr: {write: (chunk: string) => boolean};
};

function nodeProcess(): ProcessLike {
  return (globalThis as typeof globalThis & {process: ProcessLike}).process;
}

/** Metadata-only status line — never includes content. */
function status(fields: Record<string, string | number | boolean | null | undefined>): void {
  void RUN_MEDGEMMA_DEMO_E2E_MARKER;
  const parts = Object.entries(fields)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${v}`);
  nodeProcess().stdout.write(
    `HDS_MEDGEMMA_DEMO runner=${RUN_MEDGEMMA_DEMO_E2E_MARKER} ${parts.join(' ')}\n`,
  );
}

function syntheticReadings(count: number): HdsBodyWeightReading[] {
  const base = 70;
  const now = 1_700_000_000;
  return Array.from({length: count}, (_, i) => ({
    eventId: `synth-e${i + 1}`,
    type: 'mass/kg',
    content: base + i * 0.4,
    time: now + i * 86_400,
  }));
}

/** In-memory CMC port for the offline mock E2E (no network). */
function offlineSyntheticPort(readingCount = 5): HdsCmcPort {
  return {
    initializeDemoService: async () => undefined,
    registerSyntheticAccount: async (role) => ({
      username: role === 'clinician' ? 'synth-clinician' : 'synth-patient',
      apiEndpoint: 'https://token@demo.datasafe.dev/synth/',
    }),
    createClinicianInvite: async () => ({
      inviteEventId: 'inv-synth',
      capabilityUrl: 'https://cap@demo.datasafe.dev/synth/',
      collectorScopeStreamId: ':_cmc:apps:hds-collector:body-weight-demo',
    }),
    acceptInviteAsPatient: async () => ({
      acceptEventId: 'acc-synth',
      dataGrantAccessId: 'grant-synth',
      counterpartyUsername: 'synth-clinician',
      patientScopeStreamId: ':_cmc:apps:hds-patient:body-weight-demo',
    }),
    waitForPatientGrant: async () => ({
      grantedAccessApiEndpoint: 'https://grant@demo.datasafe.dev/synth-patient/',
      patientUsername: 'synth-patient',
    }),
    revokeAsPatient: async () => undefined,
    readBodyWeight: async () => syntheticReadings(readingCount),
  };
}

function fail(code: number, reason: string): never {
  status({step: 'refuse', reason});
  return nodeProcess().exit(code);
}

async function main(): Promise<void> {
  const env = nodeProcess().env ?? {};
  if (env.COSMABOT_HDS_DEMO_ENABLED !== 'true') {
    nodeProcess().stderr.write('Refusing: set COSMABOT_HDS_DEMO_ENABLED=true\n');
    nodeProcess().exit(2);
  }

  const mode: HdsDemoModelMode = resolveHdsDemoModelMode(env);
  const live = mode === 'ollama' || mode === 'mlx';
  // Metadata only — model tag string is non-sensitive (not readings/prompt/output).
  const modelTag = live ? resolveHdsDemoModelTag(env) : 'mock';
  status({step: 'start', modelMode: mode, modelTag, enabled: true});

  const model = createLocalModelPort(env);
  // Live-mode proof gates: reject mock id.
  if (live && model.id === 'mock') {
    status({step: 'refuse', reason: 'live-mode-got-mock-model', modelId: model.id});
    nodeProcess().exit(3);
  }

  const engine = live
    ? new HdsDemoEngine(
        // Literal import('hds-lib') so vite-node + lab alias resolve TS source.
        createHdsLibCmcPort({
          loadLib: () => import('hds-lib'),
        }),
      )
    : new HdsDemoEngine(offlineSyntheticPort(5));
  const store = new DerivedSummaryStore();
  const bridge = new HdsMedGemmaBridge({engine, model, store});

  const linked = live
    ? await DemoFetchGuard.withDemoFetchGuard(() =>
        engine.runInviteAcceptLinkAndRead({COSMABOT_HDS_DEMO_ENABLED: 'true'}),
      )
    : await engine.runInviteAcceptLinkAndRead({COSMABOT_HDS_DEMO_ENABLED: 'true'});

  status({
    step: 'linked',
    status: linked.status,
    readingCount: linked.readings.length,
    generation: engine.currentGeneration(),
    synthetic: engine.syntheticProvenance().syntheticSessionAccounts,
  });

  // Summarize OUTSIDE DemoFetchGuard — direct loopback node:http to 127.0.0.1.
  const result = await bridge.summarizeVisitPrep({COSMABOT_HDS_DEMO_ENABLED: 'true'});
  if (live && (!result.summary || !result.summary.trim())) {
    status({
      step: 'refuse',
      reason: 'live-mode-empty-output',
      modelId: result.modelId,
      status: result.status,
    });
    bridge.dispose();
    nodeProcess().exit(4);
  }

  status({
    step: 'summarize',
    status: result.status,
    readingCount: result.readingCount,
    modelId: result.modelId,
    latencyMs: result.latencyMs,
    generation: result.generation,
    hasSummary: Boolean(result.summary && result.summary.trim()),
    // Never print summary / prompt / readings.
  });

  if (live) {
    await DemoFetchGuard.withDemoFetchGuard(() => engine.revokeAsPatient());
    const revoked = await DemoFetchGuard.withDemoFetchGuard(() => engine.refreshReadings());
    if (revoked.status !== 'revoked') fail(5, `expected-revoked-got-${revoked.status}`);
    if (revoked.lastError !== 'invalid-access-token') {
      fail(5, 'expected-invalid-access-token');
    }
    if (revoked.readings.length !== 0) fail(5, 'expected-readings-empty');
    if (revoked.opaqueLink !== null) fail(5, 'expected-opaqueLink-null');
    if (revoked.grantEndpointRedacted !== null) fail(5, 'expected-grant-cleared');
    if (store.get() !== null) fail(5, 'expected-derived-cleared');

    status({
      step: 'revoked',
      status: revoked.status,
      lastError: revoked.lastError,
      readingCount: revoked.readings.length,
      derivedCleared: store.get() === null,
      generation: engine.currentGeneration(),
    });
  }

  engine.endSession();
  status({
    step: 'endSession',
    status: engine.snapshot().status,
    readingCount: engine.snapshot().readings.length,
    derivedCleared: store.get() === null,
    generation: engine.currentGeneration(),
  });

  bridge.dispose();
  status({step: 'done', ok: result.status === 'ok'});
  if (result.status !== 'ok') nodeProcess().exit(1);
}

main().catch((error) => {
  // Metadata only — message may be redacted class name / code, never content.
  const name = (error as {name?: string})?.name ?? 'Error';
  const code = (error as {code?: string})?.code ?? '';
  nodeProcess().stderr.write(`HDS_MEDGEMMA_DEMO step=fail name=${name} code=${code}\n`);
  nodeProcess().exit(1);
});

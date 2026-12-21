/**
 * Node-only MedGemma demo bridge E2E (CB-HDS-2).
 * Default: COSMABOT_HDS_DEMO_MODEL=mock (offline, CI-safe).
 *
 * Prints STATUS METADATA ONLY — never prompt text, raw readings, tokens,
 * or model output to stdout/stderr.
 *
 * Usage (from web/):
 *   COSMABOT_HDS_DEMO_ENABLED=true pnpm run hds-demo:medgemma-e2e
 *
 * Do NOT run ollama/mlx in automated agent runs without an explicit live ask.
 */

/** Dist-exclusion marker — must never appear in production/beta/enrollment bundles. */
export const RUN_MEDGEMMA_DEMO_E2E_MARKER = 'run-medgemma-demo-e2e' as const;

import type {HdsCmcPort} from './cmc-port';
import {DerivedSummaryStore} from './derived-store';
import {HdsDemoEngine} from './hds-demo-engine';
import {HdsMedGemmaBridge} from './hds-medgemma-bridge';
import {
  createLocalModelPort,
  resolveHdsDemoModelMode,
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

async function main(): Promise<void> {
  const env = nodeProcess().env ?? {};
  if (env.COSMABOT_HDS_DEMO_ENABLED !== 'true') {
    nodeProcess().stderr.write('Refusing: set COSMABOT_HDS_DEMO_ENABLED=true\n');
    nodeProcess().exit(2);
  }

  const mode: HdsDemoModelMode = resolveHdsDemoModelMode(env);
  status({step: 'start', modelMode: mode, enabled: true});

  const model = createLocalModelPort(env);
  // Live-mode proof gates (for explicit ollama/mlx runs later): reject mock id.
  if (mode !== 'mock' && model.id === 'mock') {
    status({step: 'refuse', reason: 'live-mode-got-mock-model', modelId: model.id});
    nodeProcess().exit(3);
  }

  const engine = new HdsDemoEngine(offlineSyntheticPort(5));
  const store = new DerivedSummaryStore();
  const bridge = new HdsMedGemmaBridge({engine, model, store});

  const linked = await engine.runInviteAcceptLinkAndRead({
    COSMABOT_HDS_DEMO_ENABLED: 'true',
  });
  status({
    step: 'linked',
    status: linked.status,
    readingCount: linked.readings.length,
    generation: engine.currentGeneration(),
    synthetic: engine.syntheticProvenance().syntheticSessionAccounts,
  });

  const result = await bridge.summarizeVisitPrep({COSMABOT_HDS_DEMO_ENABLED: 'true'});
  // Live-mode: empty output is a hard fail.
  if (mode !== 'mock' && (!result.summary || !result.summary.trim())) {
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

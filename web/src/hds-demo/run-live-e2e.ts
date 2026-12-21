/**
 * On-demand synthetic E2E proof against demo.datasafe.dev.
 * NOT part of default offline `pnpm test` / CI.
 *
 * Drives the PR's real modules (HdsDemoEngine, HdsLibCmcAdapter,
 * HdsDemoSessionStore, DemoFetchGuard) — not a duplicated script-local flow.
 *
 * Usage (from web/):
 *   pnpm run hds-demo:e2e
 */
import {
  DemoFetchGuard,
  HdsDemoEngine,
  HdsTokenRedactor,
  createHdsLibCmcPort,
} from './index';

function log(message: string): void {
  console.log(HdsTokenRedactor.redact(message));
}

type ProcessLike = {env?: Record<string, string | undefined>; exit: (code?: number) => never};
function nodeProcess(): ProcessLike {
  return (globalThis as typeof globalThis & {process: ProcessLike}).process;
}

async function main(): Promise<void> {
  if (nodeProcess().env?.COSMABOT_HDS_DEMO_ENABLED !== 'true') {
    console.error('Refusing live E2E: set COSMABOT_HDS_DEMO_ENABLED=true');
    nodeProcess().exit(2);
  }

  // Confirm pryv/hds-lib traffic is covered: they use global fetch (not superagent).
  log('0. transport=globalThis.fetch guard=DemoFetchGuard (pryv uses fetch)');

  // Literal import so vite-node + lab alias resolve hds-lib TS source (CI has no js/).
  const engine = new HdsDemoEngine(
    createHdsLibCmcPort({
      loadLib: () => import('hds-lib'),
    }),
  );

  const linked = await DemoFetchGuard.withDemoFetchGuard(() =>
    engine.runInviteAcceptLinkAndRead({COSMABOT_HDS_DEMO_ENABLED: 'true'}),
  );
  log(`1. linked status=${linked.status} clinician=${linked.clinicianUsername} patient=${linked.patientUsername}`);
  log(`2. opaqueLinkId=${linked.opaqueLink?.linkId ?? 'null'}`);
  log(`3. readings=${JSON.stringify(linked.readings.map((r) => ({type: r.type, content: r.content})))}`);
  if (linked.status !== 'linked' || linked.readings.length < 1) {
    throw new Error('expected linked status with body-weight readings');
  }

  await engine.revokeAsPatient();
  log('4. patient revokeAsPatient completed (engine)');

  const revoked = await engine.refreshReadings();
  log(
    `5. after refreshReadings status=${revoked.status} grant=${revoked.grantEndpointRedacted} readings=${revoked.readings.length} opaqueLink=${revoked.opaqueLink}`,
  );
  if (revoked.status !== 'revoked') throw new Error(`expected revoked, got ${revoked.status}`);
  if (revoked.opaqueLink !== null) throw new Error('expected opaqueLink null');
  if (revoked.grantEndpointRedacted !== null) throw new Error('expected grant cleared');
  if (revoked.readings.length !== 0) throw new Error('expected readings []');
  if (revoked.lastError !== 'invalid-access-token') {
    throw new Error(`expected lastError invalid-access-token, got ${revoked.lastError}`);
  }

  log('E2E_PROOF_OK real-modules HdsDemoEngine/HdsLibCmcAdapter/HdsDemoSessionStore');
}

main().catch((error) => {
  console.error('E2E_PROOF_FAIL', HdsTokenRedactor.redact(error?.stack || error?.message || error));
  nodeProcess().exit(1);
});

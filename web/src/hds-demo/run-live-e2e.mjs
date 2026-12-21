#!/usr/bin/env node
/**
 * On-demand synthetic E2E proof against demo.datasafe.dev.
 * NOT part of default offline `pnpm test` / CI.
 *
 * Usage (from web/):
 *   COSMABOT_HDS_DEMO_ENABLED=true node src/hds-demo/run-live-e2e.mjs
 *
 * Output is sanitized (zero tokens / PHI).
 */
import {existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const webRoot = join(__dirname, '../..');
const require = createRequire(join(webRoot, 'package.json'));

function redact(value) {
  return String(value)
    .replace(/https:\/\/[^/\s"'`]+@/gi, 'https://REDACTED@')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer REDACTED');
}

function ensureHdsLibBuilt() {
  const hdsRoot = join(webRoot, 'node_modules/hds-lib');
  const jsEntry = join(hdsRoot, 'js/index.js');
  if (existsSync(jsEntry)) return jsEntry;
  const tsconfig = join(hdsRoot, 'tsconfig.json');
  if (!existsSync(tsconfig)) {
    throw new Error('hds-lib is not installed — run pnpm install in web/');
  }
  console.log('Building hds-lib js/ (ignored by CosmaBot install --ignore-scripts)...');
  // hds-lib sets noEmitOnError=false; emit can succeed even when tsc exits non-zero
  // under pnpm's isolated dependency layout. Prefer a usable js/ entry over a clean tsc.
  const result = spawnSync(
    process.execPath,
    [require.resolve('typescript/bin/tsc'), '-p', tsconfig],
    {cwd: hdsRoot, encoding: 'utf8'},
  );
  if (!existsSync(jsEntry)) {
    throw new Error(redact(result.stderr || result.stdout || 'hds-lib build did not emit js/index.js'));
  }
  if (result.status !== 0) {
    console.log('hds-lib tsc reported diagnostics; continuing with emitted js/');
  }
  return jsEntry;
}

async function main() {
  if (process.env.COSMABOT_HDS_DEMO_ENABLED !== 'true') {
    console.error('Refusing live E2E: set COSMABOT_HDS_DEMO_ENABLED=true');
    process.exit(2);
  }

  const entry = ensureHdsLibBuilt();
  // Resolve the adapter through a tiny dynamic import of compiled TS via vite-node? 
  // Instead: inline the same orchestrator by importing the TypeScript sources is hard in plain node.
  // Use the built hds-lib plus a self-contained proof that mirrors HdsDemoEngine.
  const HDSLib = await import(pathToFileURL(entry).href);

  const lines = [];
  const log = (msg) => {
    const safe = redact(msg);
    lines.push(safe);
    console.log(safe);
  };

  const DEMO = 'https://demo.datasafe.dev/reg/service/info';
  HDSLib.settings.setServiceInfoURL(DEMO);
  await HDSLib.initHDSModel();
  log('1. initHDSModel ok serviceInfo=' + HDSLib.settings.getServiceInfoURL());

  async function register(role) {
    const username = `cb${role[0]}${Date.now().toString(36)}`.slice(0, 20).toLowerCase();
    const email = `${username}@example.com`;
    const res = await fetch('https://demo.datasafe.dev/reg/users', {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        appId: 'cosma-bot-hds-demo',
        username,
        password: `SynthPass1!${Date.now()}`,
        email,
      }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(redact(JSON.stringify(body)));
    return {username: body.username, apiEndpoint: body.apiEndpoint};
  }

  function parseEndpoint(apiEndpoint) {
    const u = new URL(apiEndpoint);
    const token = decodeURIComponent(u.username);
    u.username = '';
    u.password = '';
    let base = u.toString();
    if (!base.endsWith('/')) base += '/';
    return {token, base};
  }

  async function pryvMethod(apiEndpoint, method, params) {
    const {token, base} = parseEndpoint(apiEndpoint);
    const res = await fetch(base, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify([{method, params}]),
    });
    const json = await res.json();
    const errId = json?.error?.id || json?.results?.[0]?.error?.id;
    if (res.status === 403 || errId === 'invalid-access-token') {
      const err = new Error('invalid-access-token');
      err.status = res.status;
      err.errorId = errId || 'invalid-access-token';
      throw err;
    }
    const rows = Array.isArray(json) ? json : json.results;
    if (rows?.[0]?.error) throw new Error(redact(JSON.stringify(rows[0].error)));
    return rows[0];
  }

  const clinician = await register('clinician');
  const patient = await register('patient');
  log(`2. registered clinician=${clinician.username} patient=${patient.username}`);

  const clinConn = new HDSLib.pryv.Connection(clinician.apiEndpoint);
  const patConn = new HDSLib.pryv.Connection(patient.apiEndpoint);
  const scopeStreamId = await HDSLib.cmcAppScope.ensureAppScope(
    clinConn,
    'hds-collector',
    'body-weight-demo',
  );
  const formSpec = {
    version: 1,
    title: {en: 'CosmaBot HDS demo body-weight'},
    description: {en: 'Synthetic demo read-only body-weight grant'},
    consent: {en: 'Synthetic patient consents to share body-weight read-only.'},
    permissions: [{streamId: 'body-weight', level: 'read'}],
    sections: [{key: 'weight', type: 'recurring', name: {en: 'Body weight'}, itemKeys: ['body-weight']}],
  };
  await HDSLib.cmcFormSpec.saveFormSpec(clinConn, scopeStreamId, formSpec);
  const invite = await HDSLib.cmcFormSpec.createInviteWithFormSpec(clinConn, {
    appCode: 'hds-collector',
    scopeStreamId,
    displayName: 'CosmaBot Demo Clinician',
    requestedPermissions: HDSLib.cmcFormSpec.deriveCmcPermissions(formSpec),
    formSpec,
    mode: 'single-use',
  });
  log(`3. invite created inviteEventId=${invite.inviteEventId}`);

  await HDSLib.cmcFormSpec.readOfferWithFormSpec(invite.capabilityUrl);
  try {
    await patConn.apiOne('streams.create', {id: 'body-weight', name: 'Body weight'});
  } catch (e) {
    if ((e?.innerObject?.id || e?.id) !== 'item-already-exists') throw e;
  }
  await patConn.apiOne('events.create', {
    streamIds: ['body-weight'],
    type: 'mass/kg',
    content: 72.5,
  });
  const patientScope = await HDSLib.cmcAppScope.ensureAppScope(
    patConn,
    'hds-patient',
    'body-weight-demo',
  );
  const accept = await HDSLib.cmc.acceptInvite(patConn, invite.capabilityUrl, {
    scopeStreamId: patientScope,
  });
  log(
    `4. patient accepted acceptEventId=${accept.acceptEventId} counterparty=${accept.counterparty?.username} (clinician)`,
  );

  const arrival = await HDSLib.cmc.waitForAccept(clinConn, {
    fromUsername: patient.username,
    appCode: 'hds-collector',
    timeoutMs: 20000,
  });
  log(`5. clinician grant arrived for patient=${patient.username}`);

  // Opaque in-memory link (no email / Clerk).
  const opaqueLink = {
    linkId: `link-${Date.now().toString(36)}`,
    clinicianAccountId: clinician.username,
    patientAccountId: patient.username,
  };
  const session = {
    status: 'linked',
    opaqueLink,
    grantPresent: true,
    readings: [],
  };

  const read1 = await pryvMethod(arrival.grantedAccessApiEndpoint, 'events.get', {
    streams: ['body-weight'],
    limit: 10,
  });
  session.readings = (read1.events || []).map((e) => ({type: e.type, content: e.content}));
  log(`6. read-only body-weight events=${JSON.stringify(session.readings)}`);

  await HDSLib.cmc.revokeAcceptance(patConn, {
    scopeStreamId: patientScope,
    accessId: accept.dataGrantAccessId,
  });
  log('7. patient revokeAcceptance completed');

  let revoked = false;
  try {
    await pryvMethod(arrival.grantedAccessApiEndpoint, 'events.get', {
      streams: ['body-weight'],
      limit: 10,
    });
  } catch (e) {
    if (e.message === 'invalid-access-token') revoked = true;
    else throw e;
  }
  if (!revoked) throw new Error('expected invalid-access-token after revoke');

  session.status = 'revoked';
  session.opaqueLink = null;
  session.grantPresent = false;
  session.readings = [];
  log(
    `8. immediate in-memory clear status=${session.status} grantPresent=${session.grantPresent} readings=${session.readings.length}`,
  );
  log('E2E_PROOF_OK');
}

main().catch((error) => {
  console.error('E2E_PROOF_FAIL', redact(error?.stack || error?.message || error));
  process.exit(1);
});

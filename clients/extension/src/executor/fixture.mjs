import profile from '../../local-profile.json' with {type: 'json'};
import {createExecutor, FIXTURE_PATIENT, FIXTURE_VISIT, FIXTURE_ENCOUNTER, FIXTURE_FIELDS,
  matchesFixture, preflight} from './fill.mjs';
import {attachTeaching} from '../scripts/teaching.mjs';

const encounter = {patient_id: FIXTURE_PATIENT, visit_id: FIXTURE_VISIT, encounter_id: FIXTURE_ENCOUNTER};
const documentId = crypto.randomUUID().replaceAll('-', '');
const matches = () => matchesFixture(window, profile.extensionOrigin);
const checkGuard = intent => matches() && intent?.document === documentId &&
  Object.keys(intent.encounter ?? {}).length === 3 &&
  Object.entries(encounter).every(([key, value]) => intent.encounter[key] === value);

if (matches()) {
  const executor = createExecutor({document, checkGuard});
  const teaching = attachTeaching(document, matches);
  let dryRun = null;
  const port = chrome.runtime.connect({name: 'synthetic-fill-fixture'});
  const invalidate = event => {
    if (event.isTrusted) dryRun = null;
  };
  for (const event of ['keydown', 'pointerdown', 'beforeinput', 'change']) {
    document.addEventListener(event, invalidate, true);
  }
  window.addEventListener('pagehide', executor.kill);
  port.onDisconnect.addListener(executor.kill);
  port.onMessage.addListener(message => {
    if (message.command === 'pause') { dryRun = null; executor.pause(); return; }
    if (message.command === 'kill') { dryRun = null; executor.kill(); return; }
    if (!matches()) return;
    void handle(message).then(
      result => port.postMessage({id: message.id, result}),
      () => port.postMessage({id: message.id, result: null})
    );
  });

  async function handle(message) {
    if (message.command === 'observe') {
      if (teaching.capturing()) return null;
      const before = Object.fromEntries(Object.keys(FIXTURE_FIELDS).map(slot => [
        slot, document.querySelector(`[data-slot="${slot}"]`)?.value
      ]));
      const {draft} = message;
      const script = await teaching.script();
      if (!draft) {
        return {document: documentId, encounter, before, script_digest: script?.digest ?? null};
      }
      const digest = draft.scriptDigest ?? null;
      if (digest && script?.digest !== digest) return null;
      const intent = {document: documentId, encounter, button: null, fields: draft.fields, script_digest: digest};
      if (!preflight(document, intent, checkGuard)) return null;
      if (digest) {
        dryRun = {revisionId: draft.revisionId, payloadHash: draft.payloadHash, script};
      }
      return {document: documentId, encounter, before, script_digest: digest};
    }
    if (message.command !== 'run' || teaching.capturing()) return 'failed';
    const {grant, revisionId, payloadHash} = message;
    const proof = dryRun;
    dryRun = null;
    if (grant.intent.script_digest && (
      proof?.revisionId !== revisionId || proof.payloadHash !== payloadHash ||
      proof.script.digest !== grant.intent.script_digest
    )) return 'failed';
    return executor.run(grant, grant.intent.script_digest ? proof.script.steps : null);
  }
}

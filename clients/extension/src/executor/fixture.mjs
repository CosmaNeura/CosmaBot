import profile from '../../local-profile.json' with {type: 'json'};
import {createExecutor, FIXTURE_PATIENT, FIXTURE_VISIT, FIXTURE_ENCOUNTER, FIXTURE_FIELDS,
  matchesFixture, preflight} from './fill.mjs';
import {createFixtureProtocol} from './protocol.mjs';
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
  const protocol = createFixtureProtocol({
    observe: () => ({
      document: documentId,
      encounter,
      before: Object.fromEntries(Object.keys(FIXTURE_FIELDS).map(slot => [
        slot, document.querySelector(`[data-slot="${slot}"]`)?.value
      ]))
    }),
    script: teaching.script,
    check: intent => preflight(document, intent, checkGuard),
    executor,
    capturing: teaching.capturing
  });
  const port = chrome.runtime.connect({name: 'synthetic-fill-fixture'});
  const invalidate = event => { if (event.isTrusted) protocol.invalidate(); };
  for (const event of ['keydown', 'pointerdown', 'beforeinput', 'change']) {
    document.addEventListener(event, invalidate, true);
  }
  window.addEventListener('pagehide', executor.kill);
  port.onDisconnect.addListener(executor.kill);
  port.onMessage.addListener(message => {
    if (!matches() && !['pause', 'kill'].includes(message.command)) return;
    const response = protocol.handle(message);
    if (message.id === undefined) return;
    const reply = result => {
      try { port.postMessage({id: message.id, result}); } catch { executor.kill(); }
    };
    void response.then(reply, () => reply(null));
  });
}

import profile from '../../local-profile.json' with {type: 'json'};
import {createExecutor, FIXTURE_PATIENT, FIXTURE_VISIT, FIXTURE_ENCOUNTER, FIXTURE_FIELDS,
  matchesFixture, preflight} from './fill.mjs';
import {createFixtureProtocol, replyOrKill} from './protocol.mjs';
import {attachTeaching} from '../scripts/teaching.mjs';
import {isDesktopPairingEnabled} from '../desktop-pairing.mjs';

const encounter = {patient_id: FIXTURE_PATIENT, visit_id: FIXTURE_VISIT, encounter_id: FIXTURE_ENCOUNTER};
const documentId = crypto.randomUUID().replaceAll('-', '');
const matches = () => matchesFixture(window, profile.extensionOrigin);
const checkGuard = intent => matches() && intent?.document === documentId &&
  Object.keys(intent.encounter ?? {}).length === 3 &&
  Object.entries(encounter).every(([key, value]) => intent.encounter[key] === value);

if (matches()) {
  const port = chrome.runtime.connect({name: 'synthetic-fill-fixture'});
  // Form-state logs are laptop/pairing-on only. Pairing-off builds stay a no-op.
  const publishState = isDesktopPairingEnabled()
    ? (fields) => {
      try {
        // Structured form-state log only: busy/stopped/events — never field values.
        port.postMessage({
          scope: 'laptop-fill-rpc',
          ...fields,
          t: Date.now(),
        });
      } catch {
        /* nobody listening; busy flag is still cleared in the executor finally */
      }
    }
    : null;
  const executor = createExecutor({
    document,
    checkGuard,
    ...(publishState ? {onState: publishState} : {}),
  });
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
  const invalidate = event => { if (event.isTrusted) protocol.invalidate(); };
  for (const event of ['keydown', 'pointerdown', 'beforeinput', 'change']) {
    document.addEventListener(event, invalidate, true);
  }
  window.addEventListener('pagehide', executor.kill);
  port.onDisconnect.addListener(executor.kill);
  port.onMessage.addListener(message => {
    if (!matches() && !['pause', 'kill', 'reset'].includes(message.command)) return;
    const response = protocol.handle(message);
    if (message.id === undefined) return;
    const reply = result => replyOrKill(port, message.id, result, executor);
    void response.then(reply, () => reply(null));
  });
}

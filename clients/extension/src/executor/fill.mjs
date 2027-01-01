const forbidden = /\b(?:sign(?:ature|ing)?|e[\s-]*pcs|pass(?:word|code)|mfa|otp|2fa|pin|verification code|one[ -]time|submit|save|send)\b/i;

export const FIXTURE_FIELDS = Object.freeze({
  slot_subject: Object.freeze({target: 'Subject', verb: 'set-value', type: 'text'}),
  slot_category: Object.freeze({target: 'Category', verb: 'select-option', type: 'select-one'})
});
export const FIXTURE_PATIENT = '92001';
export const FIXTURE_VISIT = '91001';
export const FIXTURE_ENCOUNTER = 'synth-fill-encounter';
export const FIXTURE_PATH = '/fill-fixture.html';

export function matchesFixture(window, extensionOrigin) {
  return window.top === window && window.location.href === extensionOrigin + FIXTURE_PATH &&
    window.document.documentElement.dataset.fixture === 'cosmabot-synthetic-fill';
}

function resolveControl(document, field, expectedValue) {
  const slot = Object.hasOwn(FIXTURE_FIELDS, field.slot) && FIXTURE_FIELDS[field.slot];
  if (!slot || slot.target !== field.target || slot.verb !== field.verb || forbidden.test(field.target)) return null;
  const matches = document.querySelectorAll(`[data-slot="${field.slot}"]`);
  if (matches.length !== 1) return null;
  const control = matches[0];
  const label = control.labels?.length === 1 && control.labels[0].textContent.trim();
  if (label !== slot.target || forbidden.test(label) || control.type !== slot.type ||
      control.form || control.value !== expectedValue || control.readOnly ||
      control.matches(':disabled') || control.closest('[hidden], [inert], [aria-hidden="true"]') ||
      !control.checkVisibility({checkOpacity: true, checkVisibilityCSS: true})) return null;
  if (slot.verb === 'select-option' &&
      Array.from(control.options).filter(option => option.value === field.after && !option.matches(':disabled')).length !== 1) {
    return null;
  }
  return control;
}

export function preflight(document, intent, checkGuard) {
  if (!checkGuard?.(intent) || intent.button !== null || !Array.isArray(intent.fields) ||
      !intent.fields.length || intent.fields.length > Object.keys(FIXTURE_FIELDS).length) return null;
  const seen = new Set();
  const controls = [];
  for (const field of intent.fields) {
    if (!field || typeof field.before !== 'string' || typeof field.after !== 'string' ||
        !field.after.trim() || field.after.length > 256 || seen.has(field.slot)) return null;
    const control = resolveControl(document, field, field.before);
    if (!control) return null;
    controls.push(control);
    seen.add(field.slot);
  }
  return controls;
}

export function stepsFor(intent) {
  return intent.fields.flatMap(({slot, verb}) =>
    ['focus', verb, 'input', 'change'].map(action => ({slot, action}))
  );
}

export function validateSteps(steps, fields) {
  if (!Array.isArray(steps) || steps.length > 25 || steps.length === 0) return false;
  const remaining = new Map(fields.map(({slot, verb}) => [slot, verb]));
  let index = 0;
  while (index < steps.length) {
    const {slot, action} = steps[index];
    if (!remaining.has(slot) || action !== 'focus') return false;
    while (steps[index]?.slot === slot && steps[index].action === 'focus') index++;
    const tail = [remaining.get(slot), 'input', 'change'];
    for (const verb of tail) {
      if (steps[index]?.slot !== slot || steps[index].action !== verb) return false;
      index++;
    }
    remaining.delete(slot);
  }
  return remaining.size === 0;
}

const effects = {
  focus: control => control.focus(),
  'set-value': (control, after) => { control.value = after; },
  'select-option': (control, after) => { control.value = after; },
  input: control => control.dispatchEvent(new Event('input', {bubbles: true})),
  change: control => control.dispatchEvent(new Event('change', {bubbles: true}))
};

export function createExecutor({document, checkGuard, now = Date.now,
  yieldTurn = () => new Promise(resolve => setTimeout(resolve, 0)), onState = null} = {}) {
  let stopped = false;
  let killed = false;
  let running = false;
  // Generation token: reset() and each new run() bump it so a timed-out run
  // cannot keep filling or clear busy under a live successor.
  let runGeneration = 0;
  const consumed = new Set();

  function note(event, fields = {}) {
    try {
      onState?.({
        event,
        busy: running,
        stopped: stopped || killed,
        ...fields,
      });
    } catch {
      /* form state logs must never break fill */
    }
  }

  function pause() {
    stopped = true;
    note('fill_state', {reason: 'pause'});
  }
  function kill() {
    killed = true;
    pause();
    note('fill_state', {reason: 'kill'});
  }
  /**
   * After a timed-out or abandoned fill: stop any in-flight work and clear busy.
   * Kill stays sticky. The next run() clears stopped at start.
   */
  function reset() {
    stopped = true;
    running = false;
    runGeneration++;
    note('fill_state', {reason: 'reset'});
  }
  const onInput = event => { if (event.isTrusted && running) pause(); };
  for (const name of ['keydown', 'pointerdown', 'beforeinput', 'click']) {
    document.addEventListener(name, onInput, true);
  }

  async function run(grant, script = null) {
    if (running || killed || !grant || typeof grant.operation_id !== 'string' ||
        !Number.isInteger(grant.attempt) || grant.attempt < 1) {
      note('fill_refused', {
        reason: running ? 'busy' : killed ? 'killed' : 'bad_grant',
      });
      return 'unknown';
    }
    const key = `${grant.operation_id}/${grant.attempt}`;
    if (consumed.has(key)) {
      note('fill_refused', {reason: 'consumed'});
      return 'unknown';
    }
    consumed.add(key);
    const myGeneration = ++runGeneration;
    running = true;
    stopped = false;
    note('fill_start', {});
    const {intent} = grant;
    let attempted = false;
    let outcome = 'failed';
    try {
      const eligible = () => myGeneration === runGeneration && !stopped && !killed &&
        now() < grant.deadline_ms && checkGuard?.(intent);
      if (!eligible()) {
        outcome = 'failed';
        return outcome;
      }
      const controls = preflight(document, intent, checkGuard);
      if (!controls) {
        outcome = 'failed';
        return outcome;
      }
      const steps = script ?? stepsFor(intent);
      if (!validateSteps(steps, intent.fields)) {
        outcome = 'failed';
        return outcome;
      }

      const positions = new Map(intent.fields.map((field, index) => [field.slot, index]));
      const expected = intent.fields.map(field => field.before);
      for (const step of steps) {
        const index = positions.get(step.slot);
        const field = intent.fields[index];
        const control = controls[index];
        if (!eligible() || resolveControl(document, field, expected[index]) !== control) {
          outcome = attempted ? 'unknown' : 'failed';
          return outcome;
        }
        attempted = true;
        effects[step.action](control, field.after);
        if (step.action === field.verb) expected[index] = field.after;
        await yieldTurn();
        if (!eligible() || resolveControl(document, field, expected[index]) !== control) {
          outcome = 'unknown';
          return outcome;
        }
      }
      outcome = controls.every((control, index) =>
        resolveControl(document, intent.fields[index], expected[index]) === control) ? 'succeeded' : 'unknown';
      return outcome;
    } catch {
      outcome = attempted ? 'unknown' : 'failed';
      return outcome;
    } finally {
      // Clear busy only for the current generation so a stale timed-out run
      // cannot turn off onInput pause under a live successor.
      if (myGeneration === runGeneration) {
        running = false;
        note('fill_end', {outcome});
      }
    }
  }
  return {run, pause, kill, reset};
}

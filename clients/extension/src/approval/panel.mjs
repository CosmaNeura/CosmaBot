const messages = {
  available: 'Open the invented form to prepare a fill.',
  ready: 'Review the proposed fill.',
  fixture_open: 'Use the invented form to teach a recipe, or prepare a fill.',
  succeeded: 'Fields filled. Review them in the fixture.',
  matched: 'Filled as approved',
  mismatch: 'Does not match',
  no_proposal: 'No proposal',
  failed: 'Nothing was filled. Check the fixture before retrying.',
  unknown: 'Fill interrupted. Review the fixture before continuing.',
  paused: 'Fill paused.',
  manual: 'You have control of the fixture.',
  killed: 'Fill stopped for this extension session. Watch recording paused; recording again needs a new consent.',
  rejected: 'Fill rejected.',
  refused: 'Fill unavailable. Refresh the proposal and check the fixture.'
};

const OPEN_VISIBLE = Object.freeze([
  'available', 'fixture_open', 'refused', 'rejected', 'manual', 'succeeded', 'paused',
  'matched', 'mismatch', 'no_proposal',
]);

export function attachApprovalPanel(document, send) {
  const section = document.querySelector('#fill-approval');
  if (!section) return;
  const status = section.querySelector('[role=status]');
  const fields = section.querySelector('#fill-fields');
  const actions = Object.fromEntries(
    Array.from(section.querySelectorAll('button[data-fill]'), button => [button.dataset.fill, button])
  );
  let draft = null;
  let generation = 0;
  let editing = false;
  let path = null;

  function render(response) {
    draft = response?.draft ?? null;
    path = response?.path ?? null;
    editing = false;
    if (response?.state === 'disabled') {
      section.hidden = true;
      return;
    }
    section.hidden = false;
    status.textContent = messages[response?.state] ?? messages.refused;
    fields.replaceChildren();
    for (const field of draft?.fields ?? []) {
      const row = document.createElement('li');
      const label = document.createElement('strong');
      label.textContent = field.target;
      const diff = document.createElement('p');
      diff.textContent = `${field.before || '(empty)'} → ${field.after}`;
      const source = document.createElement('span');
      source.className = 'fill-source';
      source.textContent = field.source;
      row.append(label, diff, source);
      fields.append(row);
    }
    actions.open.hidden = !OPEN_VISIBLE.includes(response?.state);
    if (path === 'laptop') {
      actions.open.textContent = 'Open the form to fill';
    } else {
      actions.open.textContent = response?.state === 'fixture_open' ? 'Prepare fill' : 'Open invented form';
    }
    actions.approve.hidden = actions.edit.hidden = actions.reject.hidden = response?.state !== 'ready';
    actions.retry.hidden = response?.state !== 'failed';
    actions.save.hidden = true;
    actions.pause.disabled = actions.takeover.disabled = response?.state === 'killed';
    // Kill stays available after a kill: it also stops watch recording that
    // was started again with a fresh consent (E0 Finding C).
    actions.kill.disabled = false;
  }

  async function request(action, details = {}) {
    const current = ++generation;
    for (const name of ['open', 'approve', 'edit', 'save', 'reject', 'retry']) actions[name].disabled = true;
    try {
      const response = await send({type: 'synthetic-fill', action, ...details});
      if (current === generation) render(response);
    } catch {
      if (current === generation) render({state: action === 'probe' ? 'disabled' : 'refused'});
    } finally {
      if (current === generation) {
        for (const name of ['open', 'approve', 'edit', 'save', 'reject', 'retry']) actions[name].disabled = false;
      }
    }
  }

  for (const [action, button] of Object.entries(actions)) {
    button.addEventListener('click', event => {
      if (!event.isTrusted || button.hidden || button.disabled) return;
      if (action === 'edit') {
        if (!draft || editing) return;
        editing = true;
        actions.approve.disabled = true;
        actions.edit.disabled = true;
        actions.save.hidden = false;
        for (const [index, row] of Array.from(fields.children).entries()) {
          const input = document.createElement('input');
          input.setAttribute('aria-label', draft.fields[index].target);
          input.value = draft.fields[index].after;
          input.maxLength = 256;
          row.append(input);
        }
        fields.querySelector('input')?.focus();
        return;
      }
      const binding = draft ? {revisionId: draft.revisionId, payloadHash: draft.payloadHash} : {};
      if (action === 'save') {
        if (!editing) return;
        binding.values = Array.from(fields.querySelectorAll('input'), input => input.value);
      }
      void request(action, binding);
    });
  }
  return () => request('probe');
}

/**
 * Laptop propose-fill panel refresh. Pairing-off builds must not probe or listen
 * on load, so live users match main before this path existed.
 * @returns {boolean} true when the laptop refresh path armed
 */
export function startLaptopProposalPanelRefresh(refresh, storage, pairingEnabled) {
  if (pairingEnabled !== true) return false;
  void refresh?.();
  if (storage?.session?.onChanged) {
    storage.session.onChanged.addListener((changes) => {
      if (changes.syntheticFillLaptopProposal || changes.syntheticFillKilled) {
        void refresh?.();
      }
    });
  }
  return true;
}

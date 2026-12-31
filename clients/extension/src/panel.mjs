import {attachApprovalPanel} from './approval/panel.mjs';
import {
  bindTabs,
  focusSignIn,
  renderRecipes,
  renderResult,
  selectTab,
} from './panel-view.mjs';

let revision = 0;

async function send(message) {
  const current = ++revision;
  // Neutral loading state — never flash "Sign in to CosmaBot first." on signed-in requests.
  renderResult(document, {state: 'loading'});
  try {
    const response = await chrome.runtime.sendMessage(message);
    if (revision === current) {
      renderResult(document, response);
      if (['connect', 'sign-in', 'sign-out'].includes(message.type)) void refreshApproval?.();
    }
  } catch {
    if (revision === current) renderResult(document, {state: 'box_unavailable'});
  }
}

/** Recipes status uses a separate path so it never races connect over #status/#prep. */
async function sendRecipes() {
  try {
    const response = await chrome.runtime.sendMessage({type: 'recipes-status'});
    renderRecipes(document, response);
  } catch { /* leave recipe list unchanged on transport failure */ }
}

function handleErrorAction(actionType) {
  if (actionType === 'go_to_sign_in') {
    focusSignIn(document);
    return;
  }
  if (actionType === 'connect' || actionType === 'read-fixture') {
    void send({type: actionType});
  }
}

document.querySelector('#signin').addEventListener('submit', (event) => {
  event.preventDefault();
  const password = document.querySelector('#password');
  const message = {
    type: 'sign-in',
    identifier: document.querySelector('#identifier').value,
    password: password.value,
  };
  password.value = '';
  void send(message);
});

for (const [id, type] of [
  ['connect', 'connect'],
  ['read', 'read-fixture'],
  ['signout', 'sign-out'],
]) {
  const el = document.querySelector(`#${id}`);
  if (el) el.addEventListener('click', () => void send({type}));
}

const recipesBtn = document.querySelector('#recipes');
if (recipesBtn) recipesBtn.addEventListener('click', () => void sendRecipes());

document.querySelector('#copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(document.querySelector('#prep').textContent);
    document.querySelector('#status').textContent = 'Copied prep to clipboard.';
  } catch {
    document.querySelector('#status').textContent = 'Copy unavailable. Select the prep text to copy it.';
  }
});

const errorAction = document.querySelector('#error-card-action');
if (errorAction) {
  errorAction.addEventListener('click', () => {
    const actionType = errorAction.getAttribute?.('data-action-type')
      || errorAction.attributes?.['data-action-type'];
    if (actionType) handleErrorAction(String(actionType));
  });
}

bindTabs(document, {
  onSelect(name) {
    if (name === 'recipes') void sendRecipes();
  },
});
selectTab(document, 'today');

const refreshApproval = attachApprovalPanel(document, (message) => chrome.runtime.sendMessage(message));

// Probe even before Box connect so the laptop propose-fill path can show
// without Clerk sign-in. Pairing-off builds still report disabled and stay hidden.
void refreshApproval?.();
if (chrome.storage?.session?.onChanged) {
  chrome.storage.session.onChanged.addListener((changes) => {
    if (changes.syntheticFillLaptopProposal || changes.syntheticFillKilled) {
      void refreshApproval?.();
    }
  });
}

void send({type: 'connect'});
void sendRecipes();

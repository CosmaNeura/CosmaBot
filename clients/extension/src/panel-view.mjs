const labels = {
  connected: 'Connected to your local synthetic Box.', sign_in_required: 'Sign in to CosmaBot first.',
  sign_in_unavailable: 'Sign-in unavailable. Check the local development Clerk configuration.',
  sign_in_step_required: 'This sign-in needs another step. This password-only proof cannot complete it.',
  screen_not_recognised: 'Screen not recognised. Open the local invented schedule and try again.',
  request_refused: 'Request refused.', box_unavailable: 'Local Box unavailable. Check the local server and retry.',
};

/**
 * Auth / Box responses only. Never clears or rewrites #recipe-list — that is
 * owned exclusively by renderRecipes so connect and recipes-status can race.
 */
export function renderResult(document, response) {
  const status = labels[response?.state] ?? labels.request_refused;
  document.querySelector('#status').textContent = status;
  const prep = response?.state === 'connected' && typeof response.result?.stub_prep === 'string'
    ? response.result.stub_prep
    : '';
  document.querySelector('#prep').textContent = prep;
  document.querySelector('#copy').disabled = !prep;
}

/**
 * Recipe-store metadata only. Updates #recipe-list without touching
 * #status / #prep / #copy, so it cannot clobber a concurrent connect render.
 */
export function renderRecipes(document, response) {
  const recipesEl = document.querySelector('#recipe-list');
  if (!recipesEl) return;
  if (response?.state === 'ok' && Array.isArray(response.recipes)) {
    // Metadata only — never recipe JSON or typed values.
    recipesEl.hidden = false;
    recipesEl.textContent = response.recipes
      .map((row) => `${row.id}\t${row.created_at}`)
      .join('\n');
  }
}

const labels = {
  connected: 'Connected to your local synthetic Box.', sign_in_required: 'Sign in to CosmaBot first.',
  sign_in_unavailable: 'Sign-in unavailable. Check the local development Clerk configuration.',
  sign_in_step_required: 'This sign-in needs another step. This password-only proof cannot complete it.',
  screen_not_recognised: 'Screen not recognised. Open the local invented schedule and try again.',
  request_refused: 'Request refused.', box_unavailable: 'Local Box unavailable. Check the local server and retry.',
  ok: 'Local recipe store ready.',
};
export function renderResult(document, response) {
  let status = labels[response?.state] ?? labels.request_refused;
  if (response?.state === 'ok' && Number.isFinite(response.recipeCount)) {
    const n = response.recipeCount;
    status = n === 1
      ? 'Local recipe store: 1 recipe saved on this device.'
      : `Local recipe store: ${n} recipes saved on this device.`;
  }
  document.querySelector('#status').textContent = status;
  const recipesEl = document.querySelector('#recipe-list');
  if (recipesEl) {
    if (response?.state === 'ok' && Array.isArray(response.recipes)) {
      // Metadata only — never recipe JSON or typed values.
      recipesEl.hidden = false;
      recipesEl.textContent = response.recipes
        .map((row) => `${row.id}\t${row.created_at}`)
        .join('\n');
    } else if (response?.state !== 'ok') {
      recipesEl.textContent = '';
      recipesEl.hidden = true;
    }
  }
  const prep = response?.state === 'connected' && typeof response.result?.stub_prep === 'string' ? response.result.stub_prep : '';
  document.querySelector('#prep').textContent = prep;
  document.querySelector('#copy').disabled = !prep;
}

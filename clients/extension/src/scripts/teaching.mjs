import {ingestRecipe} from '../recipes/ingest.mjs';
import {validateRecipe} from '../recipes/validate.mjs';
import {FIXTURE_FIELDS, validateSteps} from '../executor/fill.mjs';

// Teaching is gated by the packaged fixture. Its recipe only needs a
// structural screen placeholder and the privacy scrubber's bare HTML tags.
const recipeScreen = '/';
const storageKey = 'syntheticFillLesson';
const targets = Object.freeze({
  slot_subject: {tag: 'input', css: 'input', kind: 'type', role: 'textbox'},
  slot_category: {tag: 'select', css: 'select', kind: 'select', role: 'combobox'}
});

export async function compileRecipe(recipe) {
  if (!validateRecipe(recipe).ok || recipe.trigger.kind !== 'show_me_once' ||
      recipe.screens.length !== 1 || recipe.screens[0].url_pattern !== recipeScreen) return null;
  const steps = [];
  for (const action of recipe.actions) {
    const slot = Object.keys(targets).find(key => targets[key].css === action.target.locator.css);
    const target = targets[slot];
    if (!target || action.screen !== 0 || action.target.locator.tag !== target.tag ||
        action.target.role !== target.role || !['focus', target.kind].includes(action.kind)) return null;
    if (action.kind === 'focus') {
      steps.push({slot, action: 'focus'});
    } else {
      for (const verb of [FIXTURE_FIELDS[slot].verb, 'input', 'change']) steps.push({slot, action: verb});
    }
  }
  if (!validateSteps(steps, Object.entries(FIXTURE_FIELDS).map(([slot, {verb}]) => ({slot, verb})))) return null;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(steps)));
  return {steps, digest: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')};
}

export function recipeFromActions(actions) {
  return {
    trigger: {kind: 'show_me_once', start_screen: 0},
    screens: [{url_pattern: recipeScreen, title: '', landmarks: []}],
    actions: actions.map(({slot, kind}) => {
      const {role, tag, css} = targets[slot];
      return {kind, screen: 0, target: {role, name: null, nearest_interactive: {role, name: null, tag},
        locator: {css, tag}}};
    }),
    outcome: {end_screen: 0, success: true, signal: 'staged'}
  };
}

export function attachTeaching(document, fixtureMatches, storage = chrome.storage.local) {
  const teach = document.querySelector('#teach');
  const finish = document.querySelector('#finish');
  const discard = document.querySelector('#discard');
  const status = document.querySelector('#teaching-status');
  let actions = null;

  function end(message) {
    actions = null;
    teach.disabled = false;
    finish.disabled = discard.disabled = true;
    status.textContent = message;
  }

  teach.addEventListener('click', event => {
    if (!event.isTrusted || !fixtureMatches() || actions) return;
    actions = [];
    teach.disabled = true;
    finish.disabled = discard.disabled = false;
    status.textContent = 'Recording which fields you use. Enter invented values, then save the demonstration.';
  });
  discard.addEventListener('click', event => {
    if (event.isTrusted && actions) end('Demonstration discarded.');
  });
  finish.addEventListener('click', async event => {
    if (!event.isTrusted || !fixtureMatches() || !actions) return;
    const lesson = actions;
    end('Checking demonstration…');
    teach.disabled = true;
    try {
      const {stored, recipe} = await ingestRecipe({recipe: recipeFromActions(lesson)});
      if (!stored || !await compileRecipe(recipe)) {
        end('Demonstration refused. Use both form fields once and save.');
        return;
      }
      const id = crypto.randomUUID();
      await storage.set({[storageKey]: {id, recipe}});
      end(`Saved recipe ${id.slice(0, 8)}.`);
    } catch {
      end('The demonstration could not be saved.');
    }
  });
  const observe = event => {
    if (!event.isTrusted || !actions || !fixtureMatches()) return;
    const slot = event.target.dataset?.slot;
    if (!Object.hasOwn(targets, slot)) {
      if (event.type === 'change') end('Demonstration stopped at an unsupported control.');
      return;
    }
    const kind = event.type === 'focusin' ? 'focus' : targets[slot].kind;
    actions.push({slot, kind});
    if (actions.length > 25) end('Demonstration exceeded 25 steps.');
  };
  document.addEventListener('focusin', observe, true);
  document.addEventListener('change', observe, true);
  document.addEventListener('click', event => {
    if (!event.isTrusted || !actions || !fixtureMatches()) return;
    const control = event.target.closest('input, select, label');
    if (event.target !== finish && event.target !== discard && !Object.hasOwn(targets, (control?.control ?? control)?.dataset.slot)) {
      end('Demonstration stopped at an unsupported control.');
    }
  }, true);

  return {
    capturing: () => actions !== null || (teach.disabled && finish.disabled),
    async script() {
      const saved = (await storage.get(storageKey))[storageKey];
      if (!saved) return null;
      const script = await compileRecipe(saved.recipe);
      if (!script) throw new Error('stored demonstration refused');
      return script;
    }
  };
}

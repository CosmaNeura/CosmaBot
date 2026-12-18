import {test} from 'node:test';
import assert from 'node:assert/strict';
import {renderRecipes, renderResult} from '../src/panel-view.mjs';

function fakePanelDoc({status = '', prep = 'keep-prep', recipeText = 'keep-recipes', recipeHidden = false} = {}) {
  const nodes = {
    status: {textContent: status},
    prep: {textContent: prep},
    copy: {disabled: false},
    'recipe-list': {textContent: recipeText, hidden: recipeHidden},
  };
  return {
    querySelector(selector) {
      const id = String(selector).replace(/^#/, '');
      return nodes[id] || null;
    },
    _nodes: nodes,
  };
}

test('renderRecipes updates recipe-list without clobbering status, prep, or copy', () => {
  const doc = fakePanelDoc({
    status: 'Connected to your local synthetic Box.',
    prep: 'Invented stub prep',
    recipeText: '',
    recipeHidden: true,
  });
  doc._nodes.copy.disabled = false;

  renderRecipes(doc, {
    state: 'ok',
    recipeCount: 1,
    recipes: [{id: 'recipe-synth-1', created_at: 42}],
  });

  assert.equal(doc._nodes.status.textContent, 'Connected to your local synthetic Box.');
  assert.equal(doc._nodes.prep.textContent, 'Invented stub prep');
  assert.equal(doc._nodes.copy.disabled, false);
  assert.equal(doc._nodes['recipe-list'].hidden, false);
  assert.equal(doc._nodes['recipe-list'].textContent, 'recipe-synth-1\t42');
});

test('renderResult for connect does not wipe an existing recipe-list', () => {
  const doc = fakePanelDoc({
    status: 'Opening…',
    prep: '',
    recipeText: 'recipe-synth-1\t42',
    recipeHidden: false,
  });

  renderResult(doc, {
    state: 'connected',
    result: {stub_prep: 'Invented stub prep'},
  });

  assert.equal(doc._nodes.status.textContent, 'Connected to your local synthetic Box.');
  assert.equal(doc._nodes.prep.textContent, 'Invented stub prep');
  assert.equal(doc._nodes.copy.disabled, false);
  assert.equal(doc._nodes['recipe-list'].textContent, 'recipe-synth-1\t42');
  assert.equal(doc._nodes['recipe-list'].hidden, false);
});

test('concurrent connect then recipes-status leaves both surfaces intact', () => {
  const doc = fakePanelDoc({status: '', prep: '', recipeText: '', recipeHidden: true});

  // Simulate whichever order the two responses arrive.
  renderResult(doc, {state: 'connected', result: {stub_prep: 'Invented stub prep'}});
  renderRecipes(doc, {
    state: 'ok',
    recipeCount: 2,
    recipes: [
      {id: 'recipe-a', created_at: 1},
      {id: 'recipe-b', created_at: 2},
    ],
  });
  assert.equal(doc._nodes.status.textContent, 'Connected to your local synthetic Box.');
  assert.equal(doc._nodes.prep.textContent, 'Invented stub prep');
  assert.equal(doc._nodes['recipe-list'].textContent, 'recipe-a\t1\nrecipe-b\t2');

  // Reverse arrival order must not clobber either surface.
  const doc2 = fakePanelDoc({status: '', prep: '', recipeText: '', recipeHidden: true});
  renderRecipes(doc2, {
    state: 'ok',
    recipeCount: 1,
    recipes: [{id: 'recipe-z', created_at: 9}],
  });
  renderResult(doc2, {state: 'connected', result: {stub_prep: 'Later prep'}});
  assert.equal(doc2._nodes.status.textContent, 'Connected to your local synthetic Box.');
  assert.equal(doc2._nodes.prep.textContent, 'Later prep');
  assert.equal(doc2._nodes['recipe-list'].textContent, 'recipe-z\t9');
  assert.equal(doc2._nodes['recipe-list'].hidden, false);
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {isInteractive, nearestInteractiveAncestor} from '../src/recorder/interactive.mjs';
import {createElement} from './dom-mock.mjs';

test('click on inner span resolves to button and does not climb past it', () => {
  const icon = createElement('span', {}, ['🔍']);
  const label = createElement('span', {}, ['Search']);
  const button = createElement('button', {type: 'button', id: 'search-btn'}, [icon, label]);
  const outer = createElement('div', {onclick: () => {}}, [button]);
  assert.equal(nearestInteractiveAncestor(icon), button);
  assert.equal(nearestInteractiveAncestor(label), button);
  assert.notEqual(nearestInteractiveAncestor(icon), outer);
});

test('click on img inside a link resolves to the link, not a parent handler', () => {
  const img = createElement('img', {alt: ''});
  const link = createElement('a', {href: '#help', id: 'help-link'}, [img, ' Help']);
  const shell = createElement('div', {onclick: () => {}}, [link]);
  assert.equal(nearestInteractiveAncestor(img), link);
  assert.notEqual(nearestInteractiveAncestor(img), shell);
});

test('role=button / tab / menuitem / option stop at the role element', () => {
  for (const role of ['button', 'tab', 'menuitem', 'option']) {
    const inner = createElement('span', {}, ['x']);
    const host = createElement('div', {role}, [inner]);
    const climb = createElement('div', {onclick: () => {}}, [host]);
    assert.equal(nearestInteractiveAncestor(inner), host);
    assert.notEqual(nearestInteractiveAncestor(inner), climb);
    assert.equal(isInteractive(host), true);
  }
});

test('nested img inside span inside button stops at the button', () => {
  const img = createElement('img', {alt: ''});
  const span = createElement('span', {}, [img, ' Save draft']);
  const button = createElement('button', {id: 'nested-btn'}, [span]);
  const toolbar = createElement('div', {id: 'toolbar', onclick: () => {}}, [button]);
  assert.equal(nearestInteractiveAncestor(img), button);
  assert.equal(nearestInteractiveAncestor(span), button);
  assert.notEqual(nearestInteractiveAncestor(img), toolbar);
});

test('label and input are interactive; password input remains interactive but separate from masking', () => {
  const input = createElement('input', {type: 'text', id: 'q'});
  const password = createElement('input', {type: 'password', id: 'secret'});
  const label = createElement('label', {for: 'agree'}, [
    createElement('input', {type: 'checkbox', id: 'agree'}),
    ' Agree',
  ]);
  assert.equal(isInteractive(input), true);
  assert.equal(isInteractive(password), true);
  assert.equal(isInteractive(label), true);
  assert.equal(nearestInteractiveAncestor(label.children[0]), label.children[0]);
});

test('select is interactive and a non-interactive span falls back to itself when no ancestor qualifies', () => {
  const select = createElement('select', {id: 'visit-type'}, [
    createElement('option', {}, ['New visit']),
  ]);
  assert.equal(isInteractive(select), true);
  const orphan = createElement('span', {}, ['plain']);
  createElement('div', {}, [orphan]);
  assert.equal(nearestInteractiveAncestor(orphan), orphan);
});

test('mutation: deleting the early return would climb past the button — fence still stops at button', () => {
  const inner = createElement('i', {}, ['x']);
  const button = createElement('button', {}, [inner]);
  const parent = createElement('a', {href: '#outer'}, [button]);
  // If nearestInteractiveAncestor failed to stop, it would return the outer link.
  assert.equal(nearestInteractiveAncestor(inner), button);
  assert.notEqual(nearestInteractiveAncestor(inner), parent);
});

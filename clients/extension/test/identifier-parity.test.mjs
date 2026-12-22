/** The JS half of the identifier parity check. The Python half is
 * tests/unit/test_model_team_frontier_guard.py; both read the same samples. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {PLACEHOLDERS, stripPageText} from '../src/recipes/strip.mjs';

const {samples} = JSON.parse(readFileSync(new URL('./fixtures/identifier-samples.json', import.meta.url)));

test('each shared identifier sample is removed from page text by its own rule', () => {
  assert.ok(samples.length > 30);
  for (const {text, placeholder} of samples) {
    const stripped = stripPageText(text);
    if (placeholder) assert.ok(stripped.includes(placeholder), `${text} => ${stripped}`);
    assert.doesNotMatch(stripped, /quillon|marrowby|\d|invented|oak/i, text);
  }
});

test('a new kind of page identifier must be added to the shared samples', () => {
  const covered = new Set(samples.map(sample => sample.placeholder).filter(Boolean));
  // Catch-all rules for page labels. Clinical text needs short numbers and drug names, so the frontier guard has no equal.
  const pageOnly = [PLACEHOLDERS.digits, PLACEHOLDERS.text];
  assert.deepEqual([...covered, ...pageOnly].sort(), Object.values(PLACEHOLDERS).sort());
});

/** Watch-mode only: resolve the element a user would name from a nested click target. */

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'tab', 'menuitem', 'option', 'checkbox', 'radio',
  'textbox', 'searchbox', 'combobox', 'switch', 'menuitemcheckbox', 'menuitemradio',
]);

const INPUT_SKIP = new Set(['hidden']);

export function isInteractive(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = el.tagName;
  if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY') return true;
  if (tag === 'A') return el.hasAttribute('href') || el.getAttribute('role') === 'link';
  if (tag === 'INPUT') return !INPUT_SKIP.has((el.type || 'text').toLowerCase());
  if (tag === 'LABEL') return true;
  const role = el.getAttribute?.('role');
  if (role && INTERACTIVE_ROLES.has(role)) return true;
  if (el.isContentEditable) return true;
  if (typeof el.onclick === 'function') return true;
  if (el.getAttribute?.('onclick')) return true;
  return false;
}

/**
 * Climb from a click/key target to the nearest interactive ancestor.
 * Stops at the first interactive element — never climbs past it.
 */
export function nearestInteractiveAncestor(el) {
  let current = el;
  while (current && current.nodeType === 1) {
    const tag = current.tagName;
    if (tag === 'HTML' || tag === 'BODY') break;
    if (isInteractive(current)) return current;
    current = current.parentElement;
  }
  return el;
}

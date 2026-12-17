import {accessibleName, roleOf} from '../recorder/a11y.mjs';

const PROHIBITED = /\b(?:sign\w*|e\s*pcs|password\w*|pass\s*code\w*|pass\s*word\w*|pin|mfa|2\s*fa|otp|one\s*time|(?:two|multi)\s*factor|authenticat\w*|webauthn|credentials?|user\s*name|security\s*(?:key|code)|verification\s*code)\b/iu;

function securityText(value) {
  return String(value ?? '').normalize('NFKC')
    .replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[^\p{L}\p{N}]+/gu, ' ');
}

function describe(element) {
  const tag = element.tagName.toLowerCase();
  if (tag === 'input' && (element.type !== 'text' ||
      ![null, 'text'].includes(element.getAttribute('type')?.toLowerCase() ?? null))) return null;
  if (!element.isConnected || element.matches(':disabled') || element.readOnly ||
      element.closest('[hidden], [inert], [aria-hidden="true"], [aria-disabled="true"], [aria-readonly="true"]') ||
      !element.checkVisibility({opacityProperty: true, visibilityProperty: true})) return null;
  const {width, height} = element.getBoundingClientRect();
  if (width <= 0 || height <= 0) return null;
  const role = roleOf(element);
  if (role !== 'textbox') return null;
  const hasLabel = element.labels?.length || element.getAttribute('aria-label') ||
    element.getAttribute('aria-labelledby');
  const name = hasLabel && accessibleName(element);
  if (!name || name.length > 120) return null;
  const form = element.form;
  const context = [
    name, element.id, element.name, element.autocomplete, element.placeholder, element.title,
    element.closest('fieldset')?.querySelector('legend')?.textContent, form?.id, form?.name,
    form?.getAttribute('aria-label'),
  ].map(securityText);
  if (context.some(text => PROHIBITED.test(text))) return null;
  return {role, tag, name};
}

/** Snapshot only native, visibly labelled text controls. Retain actual element references locally. */
export function observeControls(document) {
  const controls = document.querySelectorAll('input, textarea');
  if (controls.length > 128) return null;
  return Array.from(controls).flatMap((element, position) => {
    const description = describe(element);
    return description ? [{element, parent: element.parentElement, form: element.form, position, description}] : [];
  });
}

export function sameControls(previous, current) {
  return current?.length === previous.length && previous.every(({element, parent, form, position, description}, i) =>
    current[i].element === element && current[i].parent === parent && current[i].form === form &&
    current[i].position === position &&
    JSON.stringify(current[i].description) === JSON.stringify(description));
}

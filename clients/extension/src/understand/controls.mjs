import {accessibleName, roleOf} from '../recorder/a11y.mjs';

// Generic text-field labels verified for the synthetic workflows.
const CHART_LABELS = new Set([
  'notes', 'free text', 'visit note', 'progress note', 'assessment', 'plan', 'assessment and plan',
  'diagnosis', 'diagnosis code', 'clinical indication', 'reason for test', 'lab test', 'test name',
  'medication', 'medication name', 'dose', 'frequency', 'directions', 'quantity', 'refills',
  'message', 'subject', 'message body', 'patient instructions',
  'vital signs', 'signs and symptoms', 'significant history',
]);

const SIGNING = /\b(?:(?:(?:co|counter|e)\s*)?sign(?:ature|atures|er|ers|ing|ed|off)?|e\s*pcs)\b/iu;
const CREDENTIAL = /\b(?:pass\s*(?:word|code|phrase)\w*|(?:txt|input|field)?(?:password|passwd|pwd)\w*|pin(?:code|number)?|mfa(?:code)?|2\s*fa(?:code)?|t?otp(?:code|input|field|token)?|one\s*time|(?:two|multi)\s*factor|authenticat\w*|web\s*authn|credentials?|(?:user|login)\s*(?:name|id)|sign\s*in|security\s*(?:key|code)|(?:verification|access)\s*code)\b/iu;

function splitWords(text) {
  return text.replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([a-zA-Z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([a-zA-Z])/g, '$1 $2')
    .replace(/[^\p{L}\p{N}]+/gu, ' ');
}

function hasProhibitedText(value) {
  const raw = String(value ?? '').normalize('NFKC');
  const acronyms = raw.replace(/([A-Z])([A-Z][a-z])/g, '$1 $2');
  const rawWords = raw.replace(/[^\p{L}\p{N}]+/gu, ' ');
  return [rawWords, splitWords(raw), splitWords(acronyms)]
    .some(text => SIGNING.test(text) || CREDENTIAL.test(text));
}

function normalizedLabel(name) {
  return name.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function visibleInViewport(element) {
  if (!element.checkVisibility({
    opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true,
  })) return false;
  const {left, top, right, bottom} = element.getBoundingClientRect();
  const document = element.ownerDocument;
  const view = document.defaultView;
  const visibleLeft = Math.max(left, 0);
  const visibleTop = Math.max(top, 0);
  const visibleRight = Math.min(right, view.innerWidth);
  const visibleBottom = Math.min(bottom, view.innerHeight);
  if (visibleLeft >= visibleRight || visibleTop >= visibleBottom) return false;
  const hit = document.elementFromPoint(
    (visibleLeft + visibleRight) / 2,
    (visibleTop + visibleBottom) / 2,
  );
  return hit === element;
}

function describe(element, scope) {
  const tag = element.tagName.toLowerCase();
  if (tag === 'input' && (element.type !== 'text' ||
      ![null, 'text'].includes(element.getAttribute('type')?.toLowerCase() ?? null))) return null;
  if (!element.isConnected || element.matches(':disabled') || element.readOnly ||
      element.closest('[hidden], [inert], [aria-hidden="true"], [aria-disabled="true"], [aria-readonly="true"]') ||
      !visibleInViewport(element)) return null;
  const role = roleOf(element);
  if (role !== 'textbox') return null;
  const hasLabel = element.labels?.length || element.getAttribute('aria-label') ||
    element.getAttribute('aria-labelledby');
  const name = hasLabel && accessibleName(element);
  if (!name || !CHART_LABELS.has(normalizedLabel(name))) return null;
  const form = element.form;
  if (element.hasAttribute('form') && (!form || !scope.contains(form))) return null;
  const context = [
    name, ...Array.from(element.labels ?? [], label => label.textContent), element.id, element.name, element.autocomplete, element.placeholder, element.title,
    element.closest('fieldset')?.querySelector('legend')?.textContent,
    form?.getAttribute('id'), form?.getAttribute('name'), form?.getAttribute('aria-label'),
  ];
  if (context.some(hasProhibitedText)) return null;
  return {role, tag, name};
}

/** Snapshot only native, visibly labelled text controls. Retain actual element references locally. */
export function observeControls(scope) {
  const controls = scope.querySelectorAll('input, textarea');
  if (controls.length > 128) return null;
  const observed = Array.from(controls).flatMap((element, position) => {
    const description = describe(element, scope);
    if (!description) return [];
    return [{element, parent: element.parentElement, form: element.form, position, description}];
  });
  const labels = new Map();
  for (const control of observed) {
    const name = normalizedLabel(control.description.name);
    // A shared accessible label gives the model no deterministic way to distinguish targets.
    labels.set(name, labels.has(name) ? null : control);
  }
  return Array.from(labels.values()).filter(control => control !== null);
}

export function sameControls(previous, current) {
  return current?.length === previous.length && previous.every(({element, parent, form, position, description}, i) =>
    current[i].element === element && current[i].parent === parent && current[i].form === form &&
    current[i].position === position &&
    JSON.stringify(current[i].description) === JSON.stringify(description));
}

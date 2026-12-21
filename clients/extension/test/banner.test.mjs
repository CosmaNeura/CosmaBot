import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import {STATES} from '../src/recorder/session.mjs';
import {
  mountWatchBanner,
  bannerHostId,
  bannerStyleText,
  consentSummaryText,
  custodyUnavailableText,
} from '../src/recorder/banner.mjs';
import {createInteractiveDocument, shadowOf} from './dom-mock.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const panelCss = readFileSync(join(here, '../panel.css'), 'utf8');
const BANNED = /\b(sync|upload|cloud|apply|fill)\b/i;

function mount(state, opts = {}) {
  const doc = createInteractiveDocument();
  const api = mountWatchBanner(doc, {
    state,
    custodyUnavailable: false,
    onAccept() {},
    onPause() {},
    onResume() {},
    onStop() {},
    ...opts,
  });
  const shadow = shadowOf(api.host);
  return {doc, api, shadow};
}

function statusEl(shadow) {
  return shadow.querySelector('[data-cosmabot-watch="status"]');
}

function indicatorEl(shadow) {
  return shadow.querySelector('[data-cosmabot-watch="indicator"]');
}

function styleEl(shadow) {
  return shadow.querySelector('style');
}

function buttonById(shadow, id) {
  return shadow.querySelector(`[data-cosmabot-watch="${id}"]`);
}

test('indicator: NEEDS_CONSENT shows Not watching with ○ symbol', () => {
  const {api, shadow} = mount(STATES.NEEDS_CONSENT);
  const indicator = indicatorEl(shadow);
  assert.ok(indicator);
  assert.match(indicator.textContent, /○/);
  assert.match(indicator.textContent, /Not watching/);
  assert.equal(api.indicatorText(), '○ Not watching');
  assert.equal(indicator.style.color, '#334155');
  assert.equal(indicator.style.background, '#e2e8f0');
});

test('indicator: RECORDING shows Recording with ● symbol', () => {
  const {api, shadow} = mount(STATES.RECORDING);
  const indicator = indicatorEl(shadow);
  assert.match(indicator.textContent, /●/);
  assert.match(indicator.textContent, /Recording/);
  assert.equal(api.indicatorText(), '● Recording');
  assert.equal(indicator.style.color, '#991b1b');
  assert.equal(indicator.style.background, '#fee2e2');
});

test('indicator: PAUSED shows Paused with ❚❚ symbol', () => {
  const {api, shadow} = mount(STATES.PAUSED);
  const indicator = indicatorEl(shadow);
  assert.match(indicator.textContent, /❚❚/);
  assert.match(indicator.textContent, /Paused/);
  assert.equal(api.indicatorText(), '❚❚ Paused');
  assert.equal(indicator.style.color, '#78350f');
  assert.equal(indicator.style.background, '#fef3c7');
});

test('consent card: shared capture scope; storage sentence depends on mode', () => {
  const shared = [
    /Nothing is recorded until you accept/i,
    /step kinds and field labels/i,
    /typed values/i,
    /patient names/i,
    /screenshots/i,
  ];

  const mac = mount(STATES.NEEDS_CONSENT, {storage: 'mac-host'});
  assert.match(mac.api.statusText(), /stored on this Mac/i);
  for (const re of shared) assert.match(mac.api.statusText(), re);
  assert.equal(BANNED.test(mac.api.statusText()), false);
  assert.equal(BANNED.test(consentSummaryText('mac-host')), false);
  assert.equal(statusEl(mac.shadow).textContent, mac.api.statusText());

  const memory = mount(STATES.NEEDS_CONSENT, {storage: 'memory'});
  assert.match(memory.api.statusText(), /memory only/i);
  assert.equal(/Mac/i.test(memory.api.statusText()), false);
  for (const re of shared) assert.match(memory.api.statusText(), re);
  assert.equal(BANNED.test(memory.api.statusText()), false);
  assert.equal(BANNED.test(consentSummaryText('memory')), false);

  const unknown = mount(STATES.NEEDS_CONSENT);
  assert.match(unknown.api.statusText(), /Stays on this device/i);
  assert.equal(/Mac/i.test(unknown.api.statusText()), false);
  for (const re of shared) assert.match(unknown.api.statusText(), re);
  assert.equal(BANNED.test(unknown.api.statusText()), false);
  assert.equal(BANNED.test(consentSummaryText()), false);
  assert.equal(BANNED.test(consentSummaryText('unknown')), false);
});

test('custodyUnavailable: clear local Keychain message and nothing recorded', () => {
  const {api} = mount(STATES.NEEDS_CONSENT, {custodyUnavailable: true});
  const text = api.statusText();
  assert.match(text, /local Mac capture host/i);
  assert.match(text, /unlocked Keychain/i);
  assert.match(text, /Nothing was recorded/i);
  assert.equal(text, custodyUnavailableText());
  assert.equal(BANNED.test(text), false);
});

test('status region: role=status and aria-live=assertive', () => {
  for (const state of [STATES.NEEDS_CONSENT, STATES.RECORDING, STATES.PAUSED]) {
    const {shadow} = mount(state);
    const status = statusEl(shadow);
    assert.equal(status.getAttribute('role'), 'status');
    assert.equal(status.getAttribute('aria-live'), 'assertive');
    assert.equal(status.getAttribute('data-cosmabot-watch'), 'status');
  }
});

test('shadow style: focus-visible ring, 44px min-height, prefers-reduced-motion', () => {
  const {shadow} = mount(STATES.NEEDS_CONSENT);
  const css = styleEl(shadow).textContent;
  assert.match(css, /:focus-visible/);
  assert.match(css, /outline:\s*3px\s+solid\s+#0b57d0/);
  assert.match(css, /outline-offset:\s*2px/);
  assert.match(css, /min-height:\s*44px/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.equal(css, bannerStyleText());
});

test('panel.css: focus-visible outline on interactive elements', () => {
  assert.match(panelCss, /button:focus-visible/);
  assert.match(panelCss, /input:focus-visible/);
  assert.match(panelCss, /a:focus-visible/);
  assert.match(panelCss, /\[tabindex\]:focus-visible/);
  assert.match(panelCss, /outline:\s*3px\s+solid\s+#0b57d0/);
  assert.match(panelCss, /outline-offset:\s*2px/);
});

test('banner controls keep data-cosmabot-watch ids, aria-labels, and trusted-only clicks', () => {
  let accepted = 0;
  let paused = 0;
  let resumed = 0;
  let stopped = 0;
  const consent = mount(STATES.NEEDS_CONSENT, {onAccept() { accepted++; }});
  const accept = buttonById(consent.shadow, 'accept');
  assert.equal(accept.getAttribute('aria-label'), 'Accept recording');
  accept.dispatchEvent({type: 'click', isTrusted: false, preventDefault() {}, stopPropagation() {}});
  assert.equal(accepted, 0);
  accept.dispatchEvent({type: 'click', isTrusted: true, preventDefault() {}, stopPropagation() {}});
  assert.equal(accepted, 1);

  const recording = mount(STATES.RECORDING, {
    onPause() { paused++; },
    onStop() { stopped++; },
  });
  assert.equal(buttonById(recording.shadow, 'pause').getAttribute('aria-label'), 'Pause recording');
  assert.equal(buttonById(recording.shadow, 'stop').getAttribute('aria-label'), 'Stop and discard recording');
  buttonById(recording.shadow, 'pause').dispatchEvent({
    type: 'click', isTrusted: true, preventDefault() {}, stopPropagation() {},
  });
  buttonById(recording.shadow, 'stop').dispatchEvent({
    type: 'click', isTrusted: true, preventDefault() {}, stopPropagation() {},
  });
  assert.equal(paused, 1);
  assert.equal(stopped, 1);

  const pausedMount = mount(STATES.PAUSED, {onResume() { resumed++; }});
  assert.equal(buttonById(pausedMount.shadow, 'resume').getAttribute('aria-label'), 'Resume recording');
  buttonById(pausedMount.shadow, 'resume').dispatchEvent({
    type: 'click', isTrusted: true, preventDefault() {}, stopPropagation() {},
  });
  assert.equal(resumed, 1);
});

test('host: closed shadow, rr-block class, stable id; style uses textContent not innerHTML', () => {
  const {api, shadow, doc} = mount(STATES.NEEDS_CONSENT);
  assert.equal(api.host.id, bannerHostId());
  assert.equal(api.host.getAttribute('class'), 'rr-block');
  assert.equal(shadow.mode, 'closed');
  assert.equal(doc.getElementById(bannerHostId()), api.host);
  const style = styleEl(shadow);
  assert.ok(style.textContent.includes(':focus-visible'));
  assert.equal('innerHTML' in style && style.innerHTML !== style.textContent, false);
  api.destroy();
  assert.equal(doc.getElementById(bannerHostId()), null);
});

test('mutation fence: aria-live assertive cannot silently fall back to polite', () => {
  const source = readFileSync(join(here, '../src/recorder/banner.mjs'), 'utf8');
  assert.match(source, /aria-live['"],\s*['"]assertive['"]/);
  assert.equal(/aria-live['"],\s*['"]polite['"]/.test(source), false);
  const {shadow} = mount(STATES.RECORDING);
  assert.equal(statusEl(shadow).getAttribute('aria-live'), 'assertive');
});

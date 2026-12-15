import {record as defaultRrwebRecord} from 'rrweb';
import {describeAction, frameOffset} from './describe.mjs';
import {nearestInteractiveAncestor} from './interactive.mjs';
import {isPasswordField, storedActionValue} from './mask.mjs';
import {mayCapture} from './session.mjs';
import {bannerHostId} from './banner.mjs';

function viewport(win) {
  try { return [win.top.innerWidth, win.top.innerHeight]; }
  catch { return [win.innerWidth, win.innerHeight]; }
}

function detectTop(win) {
  try { return win.top === win; }
  catch { return true; }
}

/** rrweb options for watch-mode. Exported so tests can pin masking fields. */
export function buildRrwebOptions(emit) {
  return {
    emit,
    maskAllInputs: true,
    maskInputFn: () => '*'.repeat(8),
    maskTextSelector: '[contenteditable]:not([contenteditable="false" i])',
    inlineStylesheet: false,
    recordCanvas: false,
    sampling: {mousemove: false, scroll: 150, input: 'last'},
    slimDOMOptions: {script: true, comment: true, headFavicon: true, headWhitespace: true},
    blockClass: 'rr-block',
  };
}

/**
 * Content-script capture controller. Emits only when session.capturing is true.
 * Watch only: listens for trusted user events; never synthesizes clicks or fills.
 */
export function createCaptureController({
  window: win,
  session,
  send,
  isTop = detectTop(win),
  record = defaultRrwebRecord,
} = {}) {
  let stopRrweb = null;
  let flushTimer = null;
  let rrBuffer = [];
  const pendingInput = new Map();
  let listening = false;
  const hostId = bannerHostId();

  function emitAction(action) {
    if (!mayCapture(session)) return;
    send({t: 'act', a: action});
  }

  function flushInputs() {
    if (!mayCapture(session)) {
      pendingInput.clear();
      return;
    }
    for (const [el] of pendingInput) {
      if (isPasswordField(el)) continue;
      const type = el.tagName === 'SELECT' ? 'select' : 'type';
      const raw = type === 'select'
        ? (el.selectedOptions?.[0]?.text || '').trim()
        : (el.isContentEditable ? (el.innerText || '').trim() : el.value);
      const {target, a11y} = describeAction(el, win);
      emitAction({
        type,
        target,
        a11y,
        value: storedActionValue(type, el, raw),
        ts: Date.now(),
        viewport: viewport(win),
      });
    }
    pendingInput.clear();
  }

  function onClick(ev) {
    if (!ev.isTrusted || !mayCapture(session)) return;
    // Banner host (closed shadow retargets to the host).
    if (ev.target?.id === hostId || ev.target?.closest?.(`#${hostId}`)) return;
    const el = nearestInteractiveAncestor(ev.target);
    if (el.tagName === 'SELECT'
        || (el.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit'].includes((el.type || '').toLowerCase()))
        || el.tagName === 'TEXTAREA'
        || el.isContentEditable) return;
    flushInputs();
    const off = frameOffset(win);
    const {target, a11y} = describeAction(el, win);
    emitAction({
      type: 'click',
      target,
      a11y,
      coordinates: {x: Math.round(ev.clientX + off.x), y: Math.round(ev.clientY + off.y)},
      value: null,
      ts: Date.now(),
      viewport: viewport(win),
    });
  }

  function onInput(ev) {
    if (!mayCapture(session)) return;
    const el = ev.target;
    if (!el || el.nodeType !== 1) return;
    if (isPasswordField(el)) return;
    if (el.isContentEditable) {
      pendingInput.set(el, true);
      return;
    }
    if (el.tagName === 'SELECT') {
      pendingInput.set(el, true);
      flushInputs();
      return;
    }
    if ('value' in el && el.type !== 'checkbox' && el.type !== 'radio') pendingInput.set(el, true);
  }

  function onChange(ev) {
    if (!mayCapture(session)) return;
    const el = ev.target;
    if (el?.tagName === 'SELECT' && !pendingInput.has(el)) {
      pendingInput.set(el, true);
      flushInputs();
    }
  }

  function onFocusOut() {
    if (!mayCapture(session)) {
      pendingInput.clear();
      return;
    }
    flushInputs();
  }

  function onKeyDown(ev) {
    if (!ev.isTrusted || !mayCapture(session)) return;
    if (ev.key !== 'Enter' && ev.key !== 'Escape' && ev.key !== 'Tab') return;
    if (isPasswordField(ev.target)) return;
    const el = nearestInteractiveAncestor(ev.target);
    if (isPasswordField(el)) return;
    flushInputs();
    const {target, a11y} = describeAction(el, win);
    emitAction({
      type: 'key',
      target,
      a11y,
      value: ev.key,
      ts: Date.now(),
      viewport: viewport(win),
    });
  }

  function startRrweb() {
    if (!isTop || stopRrweb) return;
    rrBuffer = [];
    stopRrweb = record(buildRrwebOptions(event => {
      if (!mayCapture(session)) return;
      rrBuffer.push(event);
    })) || (() => {});
    flushTimer = win.setInterval(() => {
      if (!mayCapture(session)) {
        rrBuffer = [];
        return;
      }
      if (rrBuffer.length) {
        send({t: 'rr', events: rrBuffer});
        rrBuffer = [];
      }
    }, 400);
  }

  function stopRrwebCapture() {
    if (flushTimer != null) {
      win.clearInterval(flushTimer);
      flushTimer = null;
    }
    if (stopRrweb) {
      try { stopRrweb(); } catch { /* already stopped */ }
      stopRrweb = null;
    }
    rrBuffer = [];
  }

  function bindListeners() {
    if (listening) return;
    const doc = win.document;
    doc.addEventListener('click', onClick, true);
    doc.addEventListener('input', onInput, true);
    doc.addEventListener('change', onChange, true);
    doc.addEventListener('focusout', onFocusOut, true);
    doc.addEventListener('keydown', onKeyDown, true);
    listening = true;
  }

  function unbindListeners() {
    if (!listening) return;
    const doc = win.document;
    doc.removeEventListener('click', onClick, true);
    doc.removeEventListener('input', onInput, true);
    doc.removeEventListener('change', onChange, true);
    doc.removeEventListener('focusout', onFocusOut, true);
    doc.removeEventListener('keydown', onKeyDown, true);
    listening = false;
    pendingInput.clear();
  }

  return {
    sync() {
      if (mayCapture(session)) {
        bindListeners();
        startRrweb();
      } else {
        unbindListeners();
        stopRrwebCapture();
        pendingInput.clear();
      }
    },
    stop() {
      unbindListeners();
      stopRrwebCapture();
      pendingInput.clear();
    },
  };
}

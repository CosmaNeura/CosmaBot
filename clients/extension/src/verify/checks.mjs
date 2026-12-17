/** Before/after step verification (v8 §9.2). Read-only — no clicks, fills, or events. */

import {computePatientGuardToken} from '../chart/patient-guard.mjs';
import {pageShapeHash} from './hash.mjs';
import {buildReceipt} from './receipt.mjs';

/**
 * @typedef {{
 *   stepKind: 'fill'|'select'|'button',
 *   expectedPageShapeHash: string,
 *   expectedPatientGuardToken: string,
 *   target?: {css?: string, id?: string, name?: string},
 *   expectedValue?: string|null,
 *   approvedValue?: string|null,
 *   selectedOption?: string|null,
 *   providerApproved?: boolean,
 *   priorPageShapeHash?: string|null,
 * }} VerifyRequest
 */

/**
 * Run before(step) checks. On failure returns stop-and-hand-over.
 * Retries at most once, and only when providerApproved is true.
 */
export function verifyBefore(doc, request) {
  return runWithRetry(doc, request, 'before', checkBefore);
}

/**
 * Run after(step) checks.
 */
export function verifyAfter(doc, request) {
  return runWithRetry(doc, request, 'after', checkAfter);
}

function runWithRetry(doc, request, phase, checker) {
  const first = checker(doc, request, 0);
  if (first.ok) return first;
  if (request.providerApproved === true) {
    const second = checker(doc, request, 1);
    const receipts = [...first.receipts, ...second.receipts];
    if (second.ok) {
      return {ok: true, stopAndHandOver: false, reason: second.reason, receipts};
    }
    return stopResult(receipts, second.receipts[second.receipts.length - 1]?.reason || first.reason);
  }
  return stopResult(first.receipts, first.reason);
}

function stopResult(receipts, reason) {
  return {
    ok: false,
    stopAndHandOver: true,
    reason,
    receipts,
  };
}

function checkBefore(doc, request, attempt) {
  const receipts = [];
  const guard = computePatientGuardToken(doc);
  const shape = pageShapeHash(doc);

  if (!guard.ok) {
    const receipt = buildReceipt({
      stepKind: request.stepKind,
      phase: 'before',
      ok: false,
      reason: `patient-guard:${guard.reason}`,
      pageShapeHash: shape,
      patientGuardHash: null,
      attempt,
    });
    receipts.push(receipt);
    return {ok: false, reason: receipt.reason, receipts};
  }

  if (guard.token !== request.expectedPatientGuardToken) {
    const receipt = buildReceipt({
      stepKind: request.stepKind,
      phase: 'before',
      ok: false,
      reason: 'patient-guard-mismatch',
      pageShapeHash: shape,
      patientGuardHash: guard.token,
      attempt,
    });
    receipts.push(receipt);
    return {ok: false, reason: receipt.reason, receipts};
  }

  if (shape !== request.expectedPageShapeHash) {
    const receipt = buildReceipt({
      stepKind: request.stepKind,
      phase: 'before',
      ok: false,
      reason: 'page-shape-mismatch',
      pageShapeHash: shape,
      patientGuardHash: guard.token,
      attempt,
    });
    receipts.push(receipt);
    return {ok: false, reason: receipt.reason, receipts};
  }

  if (modalOrErrorOpen(doc)) {
    const receipt = buildReceipt({
      stepKind: request.stepKind,
      phase: 'before',
      ok: false,
      reason: 'modal-or-error-open',
      pageShapeHash: shape,
      patientGuardHash: guard.token,
      attempt,
    });
    receipts.push(receipt);
    return {ok: false, reason: receipt.reason, receipts};
  }

  if (request.stepKind === 'fill' || request.stepKind === 'select' || request.target) {
    const field = findTarget(doc, request.target);
    if (!field) {
      const receipt = buildReceipt({
        stepKind: request.stepKind,
        phase: 'before',
        ok: false,
        reason: 'target-missing',
        pageShapeHash: shape,
        patientGuardHash: guard.token,
        attempt,
      });
      receipts.push(receipt);
      return {ok: false, reason: receipt.reason, receipts};
    }

    if (request.stepKind === 'select' && request.selectedOption != null) {
      if (!optionInList(field, request.selectedOption)) {
        const receipt = buildReceipt({
          stepKind: request.stepKind,
          phase: 'before',
          ok: false,
          reason: 'option-not-in-list',
          pageShapeHash: shape,
          patientGuardHash: guard.token,
          attempt,
        });
        receipts.push(receipt);
        return {ok: false, reason: receipt.reason, receipts};
      }
    }

    if (request.stepKind === 'fill' || (request.stepKind === 'select' && request.expectedValue !== undefined)) {
      const current = readFieldValue(field);
      const expected = request.expectedValue == null ? '' : String(request.expectedValue);
      const emptyOrExpected = current === '' || current === expected;
      if (!emptyOrExpected) {
        const receipt = buildReceipt({
          stepKind: request.stepKind,
          phase: 'before',
          ok: false,
          reason: 'target-unexpected-value',
          pageShapeHash: shape,
          patientGuardHash: guard.token,
          attempt,
        });
        receipts.push(receipt);
        return {ok: false, reason: receipt.reason, receipts};
      }
    }
  }

  const receipt = buildReceipt({
    stepKind: request.stepKind,
    phase: 'before',
    ok: true,
    reason: 'before-ok',
    pageShapeHash: shape,
    patientGuardHash: guard.token,
    attempt,
  });
  receipts.push(receipt);
  return {ok: true, stopAndHandOver: false, reason: 'before-ok', receipts};
}

function checkAfter(doc, request, attempt) {
  const receipts = [];
  const guard = computePatientGuardToken(doc);
  const shape = pageShapeHash(doc);

  if (!guard.ok || guard.token !== request.expectedPatientGuardToken) {
    const receipt = buildReceipt({
      stepKind: request.stepKind,
      phase: 'after',
      ok: false,
      reason: 'patient-guard-mismatch',
      pageShapeHash: shape,
      patientGuardHash: guard.ok ? guard.token : null,
      attempt,
    });
    receipts.push(receipt);
    return {ok: false, reason: receipt.reason, receipts};
  }

  if (validationErrorVisible(doc)) {
    const receipt = buildReceipt({
      stepKind: request.stepKind,
      phase: 'after',
      ok: false,
      reason: 'validation-error',
      pageShapeHash: shape,
      patientGuardHash: guard.token,
      attempt,
    });
    receipts.push(receipt);
    return {ok: false, reason: receipt.reason, receipts};
  }

  if (request.stepKind === 'fill') {
    const field = findTarget(doc, request.target);
    const current = readFieldValue(field);
    if (current !== String(request.approvedValue ?? '')) {
      const receipt = buildReceipt({
        stepKind: request.stepKind,
        phase: 'after',
        ok: false,
        reason: 'fill-readback-mismatch',
        pageShapeHash: shape,
        patientGuardHash: guard.token,
        attempt,
      });
      receipts.push(receipt);
      return {ok: false, reason: receipt.reason, receipts};
    }
  }

  if (request.stepKind === 'select') {
    const field = findTarget(doc, request.target);
    const wanted = request.selectedOption ?? request.approvedValue ?? '';
    // Match value or visible label, same as before(select) / optionInList.
    if (!selectOptionMatches(field, wanted)) {
      const receipt = buildReceipt({
        stepKind: request.stepKind,
        phase: 'after',
        ok: false,
        reason: 'select-readback-mismatch',
        pageShapeHash: shape,
        patientGuardHash: guard.token,
        attempt,
      });
      receipts.push(receipt);
      return {ok: false, reason: receipt.reason, receipts};
    }
  }

  if (request.stepKind === 'button') {
    const prior = request.priorPageShapeHash;
    if (prior != null && prior === shape) {
      const receipt = buildReceipt({
        stepKind: request.stepKind,
        phase: 'after',
        ok: false,
        reason: 'page-unchanged-after-button',
        pageShapeHash: shape,
        patientGuardHash: guard.token,
        attempt,
      });
      receipts.push(receipt);
      return {ok: false, reason: receipt.reason, receipts};
    }
  }

  const receipt = buildReceipt({
    stepKind: request.stepKind,
    phase: 'after',
    ok: true,
    reason: 'after-ok',
    pageShapeHash: shape,
    patientGuardHash: guard.token,
    attempt,
  });
  receipts.push(receipt);
  return {ok: true, stopAndHandOver: false, reason: 'after-ok', receipts};
}

export function findTarget(doc, target) {
  if (!target) return null;
  if (target.id) return doc.getElementById?.(target.id) || doc.querySelector?.(`#${target.id}`) || null;
  if (target.css) {
    try { return doc.querySelector?.(target.css) || null; } catch { return null; }
  }
  if (target.name) {
    return doc.querySelector?.(`[name="${target.name}"]`) || null;
  }
  return null;
}

export function readFieldValue(el) {
  if (!el) return '';
  if (el.tagName === 'SELECT') {
    const selected = selectedOption(el);
    if (!selected) return '';
    const value = String(selected.value ?? '').trim();
    if (value) return value;
    return String(selected.innerText || selected.textContent || '').trim();
  }
  if (el.value != null) return String(el.value);
  return String(el.innerText || el.textContent || '').trim();
}

function selectedOption(el) {
  if (!el || el.tagName !== 'SELECT') return null;
  const options = [...(el.children || [])].filter((c) => c.tagName === 'OPTION');
  return options.find((o) => o.selected) || options[el.selectedIndex] || options[0] || null;
}

/** True when `wanted` equals the option's value or its visible label. */
export function selectOptionMatches(el, wanted) {
  if (!el || el.tagName !== 'SELECT') return false;
  const want = String(wanted);
  const selected = selectedOption(el);
  if (!selected) return false;
  const value = String(selected.value ?? '').trim();
  const label = String(selected.innerText || selected.textContent || '').trim();
  return want === value || want === label;
}

function optionInList(el, option) {
  if (!el || el.tagName !== 'SELECT') return false;
  const want = String(option);
  return [...(el.children || [])].some((c) => {
    if (c.tagName !== 'OPTION') return false;
    const value = String(c.value ?? '').trim();
    const label = String(c.innerText || c.textContent || '').trim();
    return want === value || want === label;
  });
}

function modalOrErrorOpen(doc) {
  const modal = doc.querySelector?.('[role="dialog"], [aria-modal="true"], .modal.show, .modal[open]');
  if (modal) return true;
  return validationErrorVisible(doc);
}

function validationErrorVisible(doc) {
  const err = doc.querySelector?.(
    '[role="alert"], .error:not([hidden]), .validation-error, .is-invalid, [data-validation-error="true"]',
  );
  return Boolean(err);
}

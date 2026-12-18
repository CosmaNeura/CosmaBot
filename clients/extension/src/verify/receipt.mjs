/** Verification receipts: step kind, hashes, pass/fail reason only. */

/**
 * @param {{
 *   stepKind: string,
 *   phase: 'before'|'after',
 *   ok: boolean,
 *   reason: string,
 *   pageShapeHash?: string|null,
 *   patientGuardHash?: string|null,
 *   attempt?: number,
 * }} input
 */
export function buildReceipt(input) {
  return Object.freeze({
    stepKind: String(input.stepKind),
    phase: input.phase,
    ok: Boolean(input.ok),
    reason: String(input.reason),
    pageShapeHash: input.pageShapeHash || null,
    patientGuardHash: input.patientGuardHash || null,
    attempt: Number.isInteger(input.attempt) ? input.attempt : 0,
  });
}

/** Refuse receipts that accidentally include page text / values / names. */
export function assertReceiptSafe(receipt) {
  const json = JSON.stringify(receipt);
  const forbidden = ['innerText', 'innerHTML', 'textContent', 'screenshot', 'value:', 'DOB'];
  for (const key of forbidden) {
    if (json.includes(key)) {
      throw new Error(`receipt must not contain ${key}`);
    }
  }
  return true;
}

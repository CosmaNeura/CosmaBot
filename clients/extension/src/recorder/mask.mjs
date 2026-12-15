/** Never store password fields; mask free-text typed values. */

export function isPasswordField(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'password') return true;
  if (el.getAttribute?.('type')?.toLowerCase() === 'password') return true;
  return false;
}

/** Stored stand-in for typed text. Never echo the raw value. */
export function maskTypedValue(value) {
  if (value == null) return null;
  const text = String(value);
  if (!text.length) return '';
  return {masked: true, length: text.length};
}

export function storedActionValue(type, el, raw) {
  if (type === 'type') {
    if (isPasswordField(el)) return null;
    return maskTypedValue(raw);
  }
  if (type === 'select') {
    // Option labels are not free-typed secrets; keep the visible choice text.
    return raw == null ? null : String(raw).slice(0, 200);
  }
  return raw == null ? null : String(raw).slice(0, 200);
}

/**
 * True only when the extension build define is the boolean true.
 * A missing define (raw source import without esbuild) means pairing is off.
 */
export function isDesktopPairingEnabled() {
  return typeof __DESKTOP_PAIRING__ !== 'undefined' && __DESKTOP_PAIRING__ === true;
}

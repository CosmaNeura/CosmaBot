/**
 * Extension pairing gate.
 * Default OFF: host refuses every request except health/handshake
 * (docs/flight-plans/extension-and-desktop.md §4; desktop_extension_pairing_enabled).
 */
import {PAIRING_REQUIRED_KINDS} from './constants.mjs';

export class PairingError extends Error {
  constructor(code, detail) {
    super(detail);
    this.name = 'PairingError';
    this.code = code;
  }
}

/**
 * @param {{enabled?: boolean}} [options]
 */
export function createPairingState(options = {}) {
  let enabled = options.enabled === true;
  return {
    isEnabled() {
      return enabled;
    },
    setEnabled(next) {
      if (typeof next !== 'boolean') {
        throw new PairingError('bad_type', 'pairing enabled must be boolean');
      }
      enabled = next;
    },
    /**
     * Refuse pairing-required kinds when the flag is off.
     * Health and handshake always pass this gate.
     */
    assertAllows(kind) {
      if (typeof kind !== 'string') {
        throw new PairingError('bad_type', 'kind must be a string');
      }
      if (!PAIRING_REQUIRED_KINDS.includes(kind)) {
        return;
      }
      if (!enabled) {
        throw new PairingError(
          'pairing_disabled',
          'native-messaging pairing is off; request refused',
        );
      }
    },
  };
}

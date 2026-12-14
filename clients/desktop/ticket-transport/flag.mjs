/**
 * Pairing/transport gate. Default OFF per flight-plan section 4
 * (desktop_extension_pairing_enabled). Callers must pass enabled:true explicitly.
 */
import {FLAG_DEFAULT, FLAG_NAME} from './constants.mjs';

export class TransportFlagError extends Error {
  constructor(code, detail) {
    super(detail);
    this.name = 'TransportFlagError';
    this.code = code;
    this.detail = detail;
  }
}

/**
 * @param {{enabled?: boolean}} [options]
 */
export function createTransportFlag(options = {}) {
  let enabled = options.enabled === true;
  return {
    name: FLAG_NAME,
    defaultEnabled: FLAG_DEFAULT,
    isEnabled() {
      return enabled;
    },
    setEnabled(next) {
      if (typeof next !== 'boolean') {
        throw new TransportFlagError('bad_type', 'enabled must be boolean');
      }
      enabled = next;
    },
    assertEnabled() {
      if (!enabled) {
        throw new TransportFlagError(
          'transport_disabled',
          `${FLAG_NAME} is off; ticket transport refused`,
        );
      }
    },
  };
}

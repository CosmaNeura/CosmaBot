/** Pure watch-mode session state. Nothing records until consent; pause stops all capture. */

export const STATES = Object.freeze({
  NEEDS_CONSENT: 'needs_consent',
  RECORDING: 'recording',
  PAUSED: 'paused',
});

export function createSession(initial = STATES.NEEDS_CONSENT) {
  let state = initial;
  return {
    get state() { return state; },
    get capturing() { return state === STATES.RECORDING; },
    acceptConsent() {
      if (state !== STATES.NEEDS_CONSENT) return state;
      state = STATES.RECORDING;
      return state;
    },
    pause() {
      if (state !== STATES.RECORDING) return state;
      state = STATES.PAUSED;
      return state;
    },
    resume() {
      if (state !== STATES.PAUSED) return state;
      state = STATES.RECORDING;
      return state;
    },
    /** Apply a remote state from the worker (multi-frame sync). */
    sync(next) {
      if (!Object.values(STATES).includes(next)) return state;
      state = next;
      return state;
    },
    snapshot() {
      return {state, capturing: state === STATES.RECORDING};
    },
  };
}

export function mayCapture(session) {
  return session?.capturing === true;
}

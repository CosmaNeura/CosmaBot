/**
 * Reply to the worker, or sticky-kill the executor if the port is gone.
 * Must call kill (never reset) on postMessage failure — pairing-off and laptop.
 */
export function replyOrKill(port, messageId, result, executor) {
  try {
    port.postMessage({id: messageId, result});
  } catch {
    executor.kill();
  }
}

/** The fixture can dry-run or consume a scoped grant. It has no approval authority. */
export function createFixtureProtocol({observe, script, check, executor, capturing}) {
  let dryRun = null;
  let generation = 0;
  function invalidate() {
    dryRun = null;
    generation++;
  }

  async function handle(message) {
    if (message.command === 'pause' || message.command === 'kill') {
      invalidate();
      executor[message.command]();
      return null;
    }
    // Worker timed out or gave up: clear form in-progress without killing the session.
    if (message.command === 'reset') {
      invalidate();
      executor.reset?.();
      return null;
    }
    if (message.command === 'observe') {
      if (capturing()) return null;
      invalidate();
      const current = generation;
      const observation = observe();
      const lesson = await script();
      if (current !== generation || capturing()) return null;
      const {draft} = message;
      if (!draft) return {...observation, script_digest: lesson?.digest ?? null};
      const digest = draft.scriptDigest ?? null;
      if (digest && lesson?.digest !== digest) return null;
      const intent = {document: observation.document, encounter: observation.encounter,
        button: null, fields: draft.fields, script_digest: digest};
      if (!check(intent)) return null;
      if (digest) {
        dryRun = {revisionId: draft.revisionId, payloadHash: draft.payloadHash, lesson};
      }
      return {...observation, script_digest: digest};
    }
    if (message.command !== 'run' || capturing()) return 'failed';
    const {grant, revisionId, payloadHash} = message;
    const proof = dryRun;
    invalidate();
    if (grant.intent.script_digest && (
      proof?.revisionId !== revisionId || proof.payloadHash !== payloadHash ||
      proof.lesson.digest !== grant.intent.script_digest
    )) return 'failed';
    return executor.run(grant, grant.intent.script_digest ? proof.lesson.steps : null);
  }
  return {handle, invalidate};
}

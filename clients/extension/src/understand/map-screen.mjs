import {patientBinding} from '../guard/patient-binding.mjs';
import {createStubEmbedder} from '../recipes/embedder.mjs';
import {observeControls, sameControls} from './controls.mjs';
import {retrieveRecipes, structuralControls} from './retrieve.mjs';

const KINDS = new Set(['visit_note', 'lab_order', 'message', 'prescription_proposal']);
const CONFIDENCE = 0.9;
const PAGE_READ_VERSION = 1;
const MAX_PAGE_SLOTS = 32;
const WORK_REF = /^[a-f0-9]{32}$/;
const SLOT = /^slot_[a-z][a-z0-9_]{0,54}$/;
const REFUSED = Object.freeze({ok: false, reason: 'screen_mapping_refused'});

function exactKeys(value, keys) {
  return value != null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function confident(reply) {
  return Number.isFinite(reply.confidence) && reply.confidence >= CONFIDENCE && reply.confidence <= 1;
}

function validateAssignments(reply, slots, controls) {
  if (!exactKeys(reply, ['confidence', 'assignments']) || !confident(reply) ||
      !Array.isArray(reply.assignments) || reply.assignments.length !== slots.length) return null;
  const remaining = new Set(slots);
  const unused = new Map(controls.map((control, index) => [`field_${index}`, control.element]));
  const targets = [];
  for (const entry of reply.assignments) {
    if (!exactKeys(entry, ['slot', 'field']) ||
        !remaining.delete(entry.slot) || !unused.has(entry.field)) return null;
    targets.push({slot: entry.slot, element: unused.get(entry.field)});
    unused.delete(entry.field);
  }
  return targets;
}

async function beforeDeadline(call, signal) {
  signal.throwIfAborted();
  let onAbort;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, {once: true});
      }),
      call(),
    ]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function shapeHash(kind, descriptions) {
  const bytes = new TextEncoder().encode(JSON.stringify([kind, structuralControls(descriptions)]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Synthetic pipeline entry point. readIdentity must be an independent, synchronous DOM
 * observation, returning a verified patient/visit and the owning chart element as scope,
 * or null for ambiguous or unavailable charts. model(task, data, {signal}) is the injected on-device classification/mapping/veto port. Only handoff is
 * serializable for the producer. The DOM targets belong to this document and stay local.
 */
export async function mapScreen({
  document, readIdentity, expectedIdentity, workRef, slots, store, model,
  embedder, signal,
}) {
  try {
    const deadline = AbortSignal.timeout(15_000);
    const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
    abort.throwIfAborted();
    if (typeof workRef !== 'string' || !WORK_REF.test(workRef)) return REFUSED;
    const expected = patientBinding(expectedIdentity);
    const identity = readIdentity(document);
    if (!expected || patientBinding(identity) !== expected) return REFUSED;
    // Take the independently observed IDs by value before the model starts.
    const {patient_id, visit_id, scope} = identity;
    if (scope?.nodeType !== 1 || scope.ownerDocument !== document || !scope.isConnected) return REFUSED;
    if (!Array.isArray(slots) || !slots.length || slots.length > MAX_PAGE_SLOTS) return REFUSED;
    const draftSlots = Array.from(slots);
    if (new Set(draftSlots).size !== draftSlots.length ||
        !draftSlots.every(slot => typeof slot === 'string' && SLOT.test(slot))) return REFUSED;
    const url = document.URL;
    const controls = observeControls(scope);
    if (!controls?.length || !document.defaultView || document.defaultView.document !== document) return REFUSED;
    const descriptions = controls.map(({description}, index) => ({id: `field_${index}`, ...description}));
    const infer = (task, input) => beforeDeadline(() => model(task, structuredClone(input), {signal: abort}), abort);

    const classification = await infer('classify', {controls: descriptions, kinds: [...KINDS]});
    if (!exactKeys(classification, ['kind', 'confidence']) ||
        !KINDS.has(classification.kind) || !confident(classification)) return REFUSED;
    const kind = classification.kind;
    const recipes = await beforeDeadline(() => retrieveRecipes({
      store, embedder: embedder ?? createStubEmbedder(), kind, controls: descriptions, signal: abort,
    }), abort);
    const reply = await infer('map', {kind, controls: descriptions, slots: draftSlots, recipes});
    const targets = validateAssignments(reply, draftSlots, controls);
    if (!targets) return REFUSED;
    const guard = await infer('guard', {kind, controls: descriptions, assignments: reply.assignments});
    if (!exactKeys(guard, ['verdict', 'confidence']) || guard.verdict !== 'clear' || !confident(guard)) {
      return REFUSED;
    }

    const tree_shape_hash = await shapeHash(kind, descriptions);
    abort.throwIfAborted();
    if (document.defaultView?.document !== document || document.URL !== url) return REFUSED;
    const current = readIdentity(document);
    if (current?.scope !== scope || !scope.isConnected ||
        patientBinding(current) !== expected ||
        !sameControls(controls, observeControls(scope))) return REFUSED;
    return {
      ok: true,
      handoff: {
        version: PAGE_READ_VERSION,
        work_ref: workRef,
        page_read: {patient_id, visit_id, screen_kind: kind, tree_shape_hash},
        slots: [...draftSlots],
      },
      targets,
    };
  } catch {
    return REFUSED;
  }
}

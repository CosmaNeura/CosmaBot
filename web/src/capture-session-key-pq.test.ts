/**
 * Visit session keys must be wrapped with ML-KEM-1024 and RSA-OAEP-256 together.
 *
 * Required hybrid, for both session-key modules and both capture controllers:
 * - Published algorithm is "ML-KEM-1024-RSA-OAEP-256".
 * - public_jwk is the current RSA-OAEP-256 JWK. ml_kem_public_jwk is a WebCrypto
 *   AKP JWK with alg "ML-KEM-1024".
 * - RSA-OAEP-SHA256 wraps a fresh 32-byte share. wrappedDek is that ciphertext
 *   (384 bytes, base64url). ML-KEM-1024 encapsulates a fresh 32-byte share.
 *   mlKemCiphertext / ml_kem_ciphertext is that ciphertext (1568 bytes, base64url).
 * - The AES-256-GCM audio key is the bytewise XOR of those two shares.
 * - RSA-OAEP-256 with no ML-KEM key is rejected (invalid_audio_encryption_key).
 * - Audio bytes stay AES-GCM. The bind payload sent for the visit carries both
 *   wrapped_dek and ml_kem_ciphertext.
 *
 * These tests fail while the client still wraps the audio key with RSA-OAEP alone.
 */
import { webcrypto } from "node:crypto";
import { expect, it } from "vitest";

import {
  AUDIO_CHANNELS,
  AUDIO_ENCODING,
  CAPTURE_LEASE_TTL_SECONDS,
  MAX_AGGREGATE_PLAINTEXT_BYTES,
  MAX_CHUNKS,
  MAX_ENVELOPE_BYTES,
  MAX_RESERVATIONS_PER_BATCH,
  MEDIA_TYPE,
  PROTOCOL_VERSION,
  RESERVATION_WINDOW_SECONDS,
  SAMPLE_RATE_HZ,
  TARGET_CHUNK_DURATION_MS,
  UPLOAD_CONCURRENCY,
  base64UrlDecode,
  base64UrlEncode,
  encodeEnvelope,
  parseEnvelope,
} from "@cosmaneura-scribe/capture-protocol";

import type { CaptureBff, CaptureCapabilities, CaptureLeaseReceipt, ChunkReservationBatchRequest } from "../../clients/capture/src/bff/contracts";
import { QueueInvariantError } from "../../clients/capture/src/queue/errors";
import { FLOW_RECORD_SCHEMA_VERSION, type SessionKeyBindingState } from "../../clients/capture/src/flow/types";
import { createWrappedSessionKey as createWorkspaceSessionKey } from "../../clients/capture/src/flow/session-key";
import { createWrappedSessionKey as createConfiguredSessionKey } from "../../clients/capture/src/configured/flow/session-key";
import { CaptureFlowController as WorkspaceCaptureController } from "../../clients/capture/src/flow/controller";
import { CaptureFlowController as ConfiguredCaptureController } from "../../clients/capture/src/configured/flow/controller";

const crypto = webcrypto as unknown as Crypto;
const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const PLAINTEXT = Uint8Array.from([8, 0, 9, 0, 7, 0, 6, 0]);
const AAD_TEXT = new TextEncoder().encode("synthetic-capture-aad");

type Published = Parameters<typeof createWorkspaceSessionKey>[0];
type Wrapped = Awaited<ReturnType<typeof createWorkspaceSessionKey>> & { mlKemCiphertext?: string };

async function receiverKeys() {
  const rsa = await crypto.subtle.generateKey(
    { name: "RSA-OAEP", modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["wrapKey", "unwrapKey", "decrypt"],
  );
  const mlkem = await crypto.subtle.generateKey(
    { name: "ML-KEM-1024" },
    true,
    ["encapsulateBits", "decapsulateBits"],
  );
  const exported = await crypto.subtle.exportKey("jwk", rsa.publicKey);
  const mlkemJwk = await crypto.subtle.exportKey("jwk", mlkem.publicKey);
  const published = {
    key_version: "synthetic-pq-v1",
    algorithm: "ML-KEM-1024-RSA-OAEP-256",
    public_jwk: {
      kty: "RSA" as const,
      n: exported.n,
      e: "AQAB",
      alg: "RSA-OAEP-256" as const,
      ext: true as const,
      key_ops: ["wrapKey"] as ["wrapKey"],
    },
    ml_kem_public_jwk: mlkemJwk,
  } as Published;
  const rsaOnly = {
    key_version: "synthetic-pq-v1",
    algorithm: "RSA-OAEP-256",
    public_jwk: published.public_jwk,
  } as Published;
  return { rsa, mlkem, published, rsaOnly };
}

function xorShares(left: Uint8Array, right: Uint8Array): Uint8Array {
  const mixed = new Uint8Array(32);
  for (let index = 0; index < 32; index += 1) mixed[index] = left[index]! ^ right[index]!;
  return mixed;
}

async function decryptAudio(raw: Uint8Array, envelope: Uint8Array, aad: Uint8Array): Promise<Uint8Array | null> {
  try {
    const parsed = parseEnvelope(envelope);
    const key = await crypto.subtle.importKey("raw", raw, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
    const iv = base64UrlDecode(parsed.header.nonce);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      key,
      parsed.ciphertext,
    );
    return new Uint8Array(plain);
  } catch {
    return null;
  }
}

async function sharesFrom(wrappedDek: string, mlKemCiphertext: string, privateKey: CryptoKey, mlkemPrivate: CryptoKey) {
  const rsaWrapped = base64UrlDecode(wrappedDek);
  const kemWrapped = base64UrlDecode(mlKemCiphertext);
  expect(rsaWrapped.byteLength).toBe(384);
  expect(kemWrapped.byteLength).toBe(1568);
  const rsaShare = new Uint8Array(await crypto.subtle.decrypt({ name: "RSA-OAEP" }, privateKey, rsaWrapped));
  const kemShare = new Uint8Array(await crypto.subtle.decapsulateBits({ name: "ML-KEM-1024" }, mlkemPrivate, kemWrapped));
  expect(rsaShare.byteLength).toBe(32);
  expect(kemShare.byteLength).toBe(32);
  return { rsaShare, kemShare, audioKey: xorShares(rsaShare, kemShare) };
}

async function expectHybridWrap(
  create: typeof createWorkspaceSessionKey,
  local?: { key: CryptoKey; additionalData: Uint8Array<ArrayBuffer> },
) {
  const { rsa, mlkem, published, rsaOnly } = await receiverKeys();
  await expect(create(rsaOnly, crypto)).rejects.toMatchObject({ code: "invalid_audio_encryption_key" });
  const wrapped = await (local
    ? createConfiguredSessionKey(published, crypto, local)
    : create(published, crypto)) as Wrapped;
  expect(wrapped.keyVersion).toBe("synthetic-pq-v1");
  expect(wrapped.key.algorithm).toMatchObject({ name: "AES-GCM", length: 256 });
  expect(wrapped.key.extractable).toBe(false);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const aad = Uint8Array.from(AAD_TEXT);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: aad },
    wrapped.key,
    PLAINTEXT,
  ));
  const header = {
    schema_version: PROTOCOL_VERSION,
    content_encryption: "A256GCM" as const,
    nonce: base64UrlEncode(nonce),
    media_type: "audio/wav" as const,
  };
  const envelope = encodeEnvelope(header, ciphertext);
  expect(parseEnvelope(envelope).header.content_encryption).toBe("A256GCM");
  const mlKemCiphertext = wrapped.mlKemCiphertext;
  expect(typeof mlKemCiphertext).toBe("string");
  const { rsaShare, audioKey } = await sharesFrom(wrapped.wrappedDek, mlKemCiphertext!, rsa.privateKey, mlkem.privateKey);
  expect(await decryptAudio(rsaShare, envelope, aad)).toBeNull();
  expect(await decryptAudio(audioKey, envelope, aad)).toEqual(PLAINTEXT);
  if (local) expect(wrapped.localKey?.ciphertext).toMatch(/^[A-Za-z0-9_-]+$/u);
}

it("rejects a classical RSA-OAEP session wrap in both capture copies", async () => {
  await expectHybridWrap(createWorkspaceSessionKey);
  await expectHybridWrap(createConfiguredSessionKey);
});

it("keeps the desktop local AES wrap from replacing the ML-KEM hybrid", async () => {
  const localKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["wrapKey"]);
  const additionalData = new Uint8Array(new ArrayBuffer(4));
  additionalData.set([1, 2, 3, 4]);
  await expectHybridWrap(createConfiguredSessionKey, { key: localKey, additionalData });
});

it("uploads the hybrid wrap with the AES-GCM visit audio from the workspace controller", async () => {
  await recordVisit("workspace");
});

it("uploads the hybrid wrap with the AES-GCM visit audio from the configured controller", async () => {
  await recordVisit("configured");
});

async function recordVisit(which: "workspace" | "configured") {
  const { rsa, mlkem, published } = await receiverKeys();
  const bound: Array<Record<string, string>> = [];
  const envelopes: Uint8Array[] = [];
  const aad = base64UrlEncode(AAD_TEXT);
  const expires = new Date(Date.parse("2026-08-18T12:15:00.000Z")).toISOString();
  const lease: CaptureLeaseReceipt = {
    protocol_version: "1.0",
    receipt_id: crypto.randomUUID(),
    lease_id: crypto.randomUUID(),
    session_id: SESSION_ID,
    generation: 1,
    issued_at: "2026-08-18T12:00:00.000Z",
    expires_at: expires,
  };
  const capabilities: CaptureCapabilities = {
    protocol_version: "1.0",
    media: {
      media_type: MEDIA_TYPE,
      encoding: AUDIO_ENCODING,
      channels: AUDIO_CHANNELS,
      sample_rate_hz: SAMPLE_RATE_HZ,
    },
    target_chunk_duration_ms: TARGET_CHUNK_DURATION_MS,
    max_envelope_bytes: MAX_ENVELOPE_BYTES,
    max_chunks: MAX_CHUNKS,
    remaining_aggregate_plaintext_bytes: MAX_AGGREGATE_PLAINTEXT_BYTES,
    capture_lease_ttl_seconds: CAPTURE_LEASE_TTL_SECONDS,
    reservation_window_seconds: RESERVATION_WINDOW_SECONDS,
    max_reservations_per_batch: MAX_RESERVATIONS_PER_BATCH,
    upload_concurrency: UPLOAD_CONCURRENCY,
  };
  const bff = {
    async getAudioEncryptionKey() { return published; },
    async bindSessionAudioKey(_sessionId: string, request: { key_version: string; wrapped_dek: string }) {
      bound.push({ ...request });
      return { session_id: SESSION_ID, key_version: request.key_version, created_at: lease.issued_at };
    },
    async getCapabilities() { return capabilities; },
    async issueLease() { return lease; },
    async reserveChunks(_sessionId: string, request: ChunkReservationBatchRequest) {
      return {
        protocol_version: "1.0" as const,
        session_id: SESSION_ID,
        batch_id: crypto.randomUUID(),
        capture_authorized_until: expires,
        reservations: Array.from({ length: request.count }, (_, offset) => ({
          protocol_version: "1.0" as const,
          object_id: crypto.randomUUID(),
          session_id: SESSION_ID,
          channel: "microphone" as const,
          sequence_number: request.first_sequence_number + offset,
          additional_authenticated_data: aad,
          created_at: lease.issued_at,
        })),
      };
    },
  } as CaptureBff;
  const store = new MemoryFlowStore();
  const queue = {
    configureUploadConcurrency() {},
    async reserve() {},
    async encrypt(_objectId: string, envelope: Uint8Array) { envelopes.push(envelope.slice()); },
  };
  const source = {
    kind: "microphone" as const,
    channel: "microphone" as const,
    async start(options: { onChunk: (chunk: { sequenceNumber: number; durationMs: number; wavBytes: Uint8Array<ArrayBuffer> }) => Promise<void> }) {
      const wavBytes = new Uint8Array(new ArrayBuffer(PLAINTEXT.byteLength));
      wavBytes.set(PLAINTEXT);
      await options.onChunk({ sequenceNumber: 0, durationMs: 1, wavBytes });
    },
    async stop() {},
  };
  const options = {
    bff,
    flowStore: store,
    queue: queue as never,
    queueTransport: {} as never,
    source,
    crypto,
    now: () => new Date("2026-08-18T12:00:00.000Z"),
    idFactory: () => crypto.randomUUID(),
    scheduleTimeout: () => ({}),
    cancelTimeout: () => {},
  };
  if (which === "workspace") {
    const controller = new WorkspaceCaptureController(options);
    await controller.prepareAdmitted(SESSION_ID);
    await controller.startRecording();
  } else {
    const controller = new ConfiguredCaptureController(options);
    await controller.prepareConfigured(SESSION_ID);
    await controller.startRecording();
  }
  expect(envelopes).toHaveLength(1);
  expect(parseEnvelope(envelopes[0]!).header.content_encryption).toBe("A256GCM");
  expect(bound).toHaveLength(1);
  const payload = bound[0]!;
  expect(payload.key_version).toBe("synthetic-pq-v1");
  const { rsaShare, audioKey } = await sharesFrom(payload.wrapped_dek!, payload.ml_kem_ciphertext!, rsa.privateKey, mlkem.privateKey);
  const decodedAad = base64UrlDecode(aad);
  expect(await decryptAudio(rsaShare, envelopes[0]!, decodedAad)).toBeNull();
  expect(await decryptAudio(audioKey, envelopes[0]!, decodedAad)).toEqual(PLAINTEXT);
}

class MemoryFlowStore {
  private preparation: unknown = null;
  private active: unknown = null;
  private recovery: unknown = null;
  private intents = new Map<string, { intentId: string; sessionId: string }>();
  private sessions = new Map<string, { state: SessionKeyBindingState; key: CryptoKey }>();

  async putPreparationState(state: unknown) { this.preparation = state; }
  async getPreparationState() { return this.preparation; }
  async putActiveCaptureState(state: unknown) { this.active = state; }
  async getActiveCaptureState() { return this.active; }
  async putCaptureRecoveryState(state: unknown) { this.recovery = state; }
  async getCaptureRecoveryState() { return this.recovery; }
  async clearCompletedCapture() {}
  async putReservationIntent(intent: { intentId: string; sessionId: string }) { this.intents.set(intent.intentId, intent); }
  async listReservationIntents() { return [...this.intents.values()]; }
  async deleteReservationIntent(intentId: string) { this.intents.delete(intentId); }
  async putSessionKeyCandidate(state: SessionKeyBindingState, key: CryptoKey) {
    assertStoredSession(state, key);
    const saved = JSON.parse(JSON.stringify(state)) as SessionKeyBindingState;
    if (this.sessions.has(saved.sessionId)) throw new QueueInvariantError("session_key_already_exists");
    this.sessions.set(saved.sessionId, { state: saved, key });
  }
  async replacePendingSessionKeyCandidate(state: SessionKeyBindingState, key: CryptoKey) {
    assertStoredSession(state, key);
    this.sessions.set(state.sessionId, { state: JSON.parse(JSON.stringify(state)), key });
  }
  async getSessionKeyState(sessionId: string) { return this.sessions.get(sessionId)?.state ?? null; }
  async getSessionKey(sessionId: string) { return this.sessions.get(sessionId)?.key ?? null; }
  async markSessionKeyBound(sessionId: string) {
    const row = this.sessions.get(sessionId);
    if (!row) throw new QueueInvariantError("invalid_session_key_state");
    row.state = { ...row.state, state: "bound" };
  }
  async reconcileCaptureLease() { throw new QueueInvariantError("unexpected_store_call"); }
  async putCaptureRecoveryIntent() { throw new QueueInvariantError("unexpected_store_call"); }
  async getCaptureRecoveryIntent() { return null; }
}

function assertStoredSession(state: SessionKeyBindingState, key: CryptoKey): void {
  if (
    state.schemaVersion !== FLOW_RECORD_SCHEMA_VERSION ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(state.sessionId) ||
    state.keyVersion.length < 1 ||
    !/^[A-Za-z0-9._:-]{8,255}$/u.test(state.idempotencyKey) ||
    (state.state !== "pending" && state.state !== "bound") ||
    !/^[A-Za-z0-9_-]{64,1024}$/u.test(state.wrappedDek)
  ) {
    throw new QueueInvariantError("invalid_session_key_state");
  }
  const algorithm = key.algorithm as AesKeyAlgorithm;
  if (
    key.type !== "secret" || key.extractable || algorithm.name !== "AES-GCM" || algorithm.length !== 256 ||
    key.usages.length !== 1 || key.usages[0] !== "encrypt"
  ) {
    throw new QueueInvariantError("invalid_session_dek");
  }
}

import {HDS_DEMO_MODEL_ENV, HDS_DEMO_MODEL_TAG_ENV} from './constants';
import type {HdsModelContext} from './context-snapshot';

export {HDS_DEMO_MODEL_ENV, HDS_DEMO_MODEL_TAG_ENV};
export type HdsDemoModelMode = 'mock' | 'ollama' | 'mlx';

/** Default Ollama/MLX model tag when env/options omit one. */
export const HDS_DEMO_DEFAULT_MODEL_TAG = 'medgemma2-e4b' as const;

/** Dist-exclusion marker — class name string must never ship in prod dist. */
export const LOOPBACK_MEDGEMMA_PORT_MARKER = 'LoopbackMedGemmaPort' as const;

const MEDGEMMA2_TAG = /^medgemma2/i;
const MAX_REPLY_BYTES = 1024 * 1024;

export interface LocalModelPort {
  readonly id: string;
  complete(prompt: string, signal?: AbortSignal): Promise<string>;
}

export class LocalModelPortError extends Error {
  readonly code: string;
  constructor(code: string, detail: string) {
    super(detail);
    this.name = 'LocalModelPortError';
    this.code = code;
  }
}

type ProcessLike = {env?: Record<string, string | undefined>};

function nodeProcess(): ProcessLike | undefined {
  const g = globalThis as typeof globalThis & {process?: ProcessLike};
  return g.process;
}

/** Resolve model mode; defaults to `mock`. Unknown values refuse. */
export function resolveHdsDemoModelMode(
  env?: Record<string, string | undefined>,
): HdsDemoModelMode {
  let raw: string | undefined;
  if (env && Object.prototype.hasOwnProperty.call(env, HDS_DEMO_MODEL_ENV)) {
    raw = env[HDS_DEMO_MODEL_ENV];
  } else {
    raw = nodeProcess()?.env?.[HDS_DEMO_MODEL_ENV];
  }
  if (raw === undefined || raw === '') return 'mock';
  if (raw === 'mock' || raw === 'ollama' || raw === 'mlx') return raw;
  throw new LocalModelPortError('bad_mode', `COSMABOT_HDS_DEMO_MODEL must be mock|ollama|mlx, got ${raw}`);
}

/**
 * Resolve MedGemma 2 model tag.
 * Precedence: `optionsModelTag` → non-empty `COSMABOT_HDS_DEMO_MODEL_TAG` → `medgemma2-e4b`.
 * Always enforces `/^medgemma2/i`.
 */
export function resolveHdsDemoModelTag(
  env?: Record<string, string | undefined>,
  optionsModelTag?: string,
): string {
  if (typeof optionsModelTag === 'string' && optionsModelTag.trim()) {
    assertMedgemma2Tag(optionsModelTag);
    return optionsModelTag;
  }
  let raw: string | undefined;
  if (env && Object.prototype.hasOwnProperty.call(env, HDS_DEMO_MODEL_TAG_ENV)) {
    raw = env[HDS_DEMO_MODEL_TAG_ENV];
  } else {
    raw = nodeProcess()?.env?.[HDS_DEMO_MODEL_TAG_ENV];
  }
  const tag =
    typeof raw === 'string' && raw.trim() ? raw.trim() : HDS_DEMO_DEFAULT_MODEL_TAG;
  assertMedgemma2Tag(tag);
  return tag;
}

/** Deterministic offline summary for CI / default mock mode. */
export class DeterministicMockModel implements LocalModelPort {
  readonly id = 'mock';

  async complete(prompt: string, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) {
      const err = new Error('mock aborted');
      err.name = 'AbortError';
      throw err;
    }
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw new LocalModelPortError('bad_request', 'prompt must be a non-empty string');
    }
    // Extract kg= values for a deterministic synthetic summary (no diagnosis).
    const kgs = [...prompt.matchAll(/\bkg=([0-9]+(?:\.[0-9]+)?)/g)].map((m) => m[1]);
    const cited = kgs.length > 0 ? kgs.join(', ') : 'none';
    return (
      `SYNTHETIC DEMO visit-prep trend summary (mock): ` +
      `${kgs.length} body-weight reading(s) cited kg=[${cited}]. ` +
      `No clinical diagnosis.`
    );
  }
}

export type LoopbackBackend = 'ollama' | 'mlx';

export type LoopbackMedGemmaOptions = {
  backend: LoopbackBackend;
  /** Must match /^medgemma2/i. */
  modelTag: string;
  /** Override loopback base URL (tests). Must remain 127.0.0.1. */
  baseUrl?: string;
  /** Injectable transport for unit tests. */
  transport?: (input: {
    url: string;
    body: Record<string, unknown>;
    signal?: AbortSignal;
  }) => Promise<unknown>;
};

function assertLoopbackUrl(url: string): URL {
  if (typeof url !== 'string' || url.length === 0 || url.length > 256) {
    throw new LocalModelPortError('bad_url', 'model URL must be a short string');
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new LocalModelPortError('bad_url', 'model URL is not valid');
  }
  if (parsed.protocol !== 'http:') {
    throw new LocalModelPortError('bad_url', 'model URL must be http loopback');
  }
  if (parsed.hostname !== '127.0.0.1') {
    throw new LocalModelPortError('bad_url', 'model URL must target 127.0.0.1 only');
  }
  if (parsed.username || parsed.password) {
    throw new LocalModelPortError('bad_url', 'model URL must not carry credentials');
  }
  return parsed;
}

function assertMedgemma2Tag(modelTag: string): void {
  if (typeof modelTag !== 'string' || modelTag.length === 0 || modelTag.length > 128) {
    throw new LocalModelPortError('bad_config', 'modelTag must be a short non-empty string');
  }
  if (!MEDGEMMA2_TAG.test(modelTag)) {
    throw new LocalModelPortError('bad_config', 'modelTag must match /^medgemma2/i');
  }
}

/**
 * Direct Node `http.request` loopback socket to local MedGemma 2 (Ollama or MLX).
 * Matches runtime-host posture: `agent: false`, no redirects, 1 MiB reply cap,
 * refuses non-loopback hosts, enforces medgemma2* tag allowlist.
 * Does not touch DemoFetchGuard.
 */
export class LoopbackMedGemmaPort implements LocalModelPort {
  readonly id: string;
  /** Survives bundling so dist assert can detect accidental prod inclusion. */
  readonly portMarker = LOOPBACK_MEDGEMMA_PORT_MARKER;
  private readonly backend: LoopbackBackend;
  private readonly modelTag: string;
  private readonly requestUrl: string;
  private readonly transport: NonNullable<LoopbackMedGemmaOptions['transport']>;

  constructor(options: LoopbackMedGemmaOptions) {
    this.backend = options.backend;
    assertMedgemma2Tag(options.modelTag);
    this.modelTag = options.modelTag;
    this.id = `loopback-medgemma2-${options.backend}`;
    void this.portMarker;

    const defaultBase =
      options.backend === 'ollama' ? 'http://127.0.0.1:11434' : 'http://127.0.0.1:8080';
    const base = assertLoopbackUrl(options.baseUrl ?? defaultBase);
    const path = options.backend === 'ollama' ? '/api/generate' : '/v1/completions';
    this.requestUrl = new URL(path, base).toString();
    assertLoopbackUrl(this.requestUrl);

    this.transport = options.transport ?? defaultLoopbackTransport;
  }

  async complete(prompt: string, signal?: AbortSignal): Promise<string> {
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw new LocalModelPortError('bad_request', 'prompt must be a non-empty string');
    }
    if (signal?.aborted) {
      const err = new Error('loopback medgemma aborted');
      err.name = 'AbortError';
      throw err;
    }

    const body: Record<string, unknown> =
      this.backend === 'ollama'
        ? {model: this.modelTag, prompt, stream: false, think: false}
        : {model: this.modelTag, prompt, max_tokens: 256, stream: false};

    let response: unknown;
    try {
      response = await this.transport({url: this.requestUrl, body, signal});
    } catch (error) {
      if ((error as {name?: string})?.name === 'AbortError') throw error;
      throw new LocalModelPortError(
        'transport',
        `loopback medgemma transport failed: ${(error as Error)?.message ?? error}`,
      );
    }

    const text = extractModelText(this.backend, response);
    if (typeof text !== 'string' || !text.trim()) {
      throw new LocalModelPortError('bad_response', 'model output is empty');
    }
    return text;
  }
}

function extractModelText(backend: LoopbackBackend, response: unknown): string | null {
  if (response === null || typeof response !== 'object') return null;
  const obj = response as Record<string, unknown>;
  if (backend === 'ollama') {
    return typeof obj.response === 'string' ? obj.response : null;
  }
  if (typeof obj.text === 'string') return obj.text;
  const choices = obj.choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0] as Record<string, unknown> | undefined;
  if (!first || typeof first !== 'object') return null;
  if (typeof first.text === 'string') return first.text;
  const message = first.message as Record<string, unknown> | undefined;
  if (message && typeof message.content === 'string') return message.content;
  return null;
}

type NodeIncomingMessage = {
  statusCode?: number;
  on(event: 'error', cb: (err: Error) => void): void;
  on(event: 'data', cb: (chunk: Uint8Array) => void): void;
  on(event: 'end', cb: () => void): void;
  destroy(err?: Error): void;
};

type NodeClientRequest = {
  on(event: 'error', cb: (err: Error) => void): void;
  end(body: string): void;
};

type NodeHttpModule = {
  request(
    url: URL,
    options: {
      method: string;
      agent: false;
      signal?: AbortSignal;
      headers: Record<string, string>;
    },
    cb: (response: NodeIncomingMessage) => void,
  ): NodeClientRequest;
};

function concatUtf8(chunks: Uint8Array[]): string {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder('utf8').decode(merged);
}

/** Direct socket POST to 127.0.0.1 only. `agent: false`, no redirects, 1 MiB cap. */
export async function defaultLoopbackTransport(input: {
  url: string;
  body: Record<string, unknown>;
  signal?: AbortSignal;
}): Promise<unknown> {
  // Non-literal dynamic import: web tsconfig has no @types/node; Node-only at runtime.
  const nodeHttpSpecifier = 'node:http';
  const http = (await import(/* @vite-ignore */ nodeHttpSpecifier)) as unknown as NodeHttpModule;
  const target = assertLoopbackUrl(input.url);
  return new Promise((resolve, reject) => {
    const request = http.request(
      target,
      {
        method: 'POST',
        agent: false,
        signal: input.signal,
        headers: {'content-type': 'application/json'},
      },
      (response) => {
        response.on('error', reject);
        // No redirects: treat any 3xx as refusal.
        const code = response.statusCode ?? 0;
        if (code >= 300 && code < 400) {
          reject(new LocalModelPortError('redirect', 'loopback redirects are refused'));
          response.destroy();
          return;
        }
        if (code !== 200) {
          reject(new LocalModelPortError('http', `local model refused with HTTP ${code}`));
          response.destroy();
          return;
        }
        let size = 0;
        const chunks: Uint8Array[] = [];
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_REPLY_BYTES) {
            response.destroy(
              new LocalModelPortError('bad_response', 'local model reply exceeds 1 MiB'),
            );
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          try {
            resolve(JSON.parse(concatUtf8(chunks)));
          } catch {
            reject(new LocalModelPortError('bad_response', 'invalid local model JSON'));
          }
        });
      },
    );
    request.on('error', reject);
    request.end(JSON.stringify(input.body));
  });
}

/** Factory for the configured demo model mode. */
export function createLocalModelPort(
  env?: Record<string, string | undefined>,
  options?: {modelTag?: string; transport?: LoopbackMedGemmaOptions['transport']},
): LocalModelPort {
  const mode = resolveHdsDemoModelMode(env);
  if (mode === 'mock') return new DeterministicMockModel();
  // Precedence: options.modelTag → non-empty COSMABOT_HDS_DEMO_MODEL_TAG → medgemma2-e4b.
  const modelTag = resolveHdsDemoModelTag(env, options?.modelTag);
  return new LoopbackMedGemmaPort({
    backend: mode,
    modelTag,
    transport: options?.transport,
  });
}

/** Helper used by the mock model path in tests — builds a stable citation string. */
export function mockSummaryForContext(context: HdsModelContext): string {
  const cited = context.readings.map((r) => r.kg).join(', ');
  return (
    `SYNTHETIC DEMO visit-prep trend summary (mock): ` +
    `${context.count} body-weight reading(s) cited kg=[${cited}]. ` +
    `No clinical diagnosis.`
  );
}

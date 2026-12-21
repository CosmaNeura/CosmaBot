// @vitest-environment node
import {describe, expect, it, vi} from 'vitest';
import {
  DeterministicMockModel,
  LoopbackMedGemmaPort,
  LocalModelPortError,
  createLocalModelPort,
  resolveHdsDemoModelMode,
  resolveHdsDemoModelTag,
} from './local-model-port';

describe('resolveHdsDemoModelMode', () => {
  it('defaults to mock', () => {
    expect(resolveHdsDemoModelMode({})).toBe('mock');
  });

  it('accepts mock|ollama|mlx exactly', () => {
    expect(resolveHdsDemoModelMode({COSMABOT_HDS_DEMO_MODEL: 'mock'})).toBe('mock');
    expect(resolveHdsDemoModelMode({COSMABOT_HDS_DEMO_MODEL: 'ollama'})).toBe('ollama');
    expect(resolveHdsDemoModelMode({COSMABOT_HDS_DEMO_MODEL: 'mlx'})).toBe('mlx');
  });

  it('refuses unknown modes (mutation: deleted allowlist)', () => {
    expect(() => resolveHdsDemoModelMode({COSMABOT_HDS_DEMO_MODEL: 'openai'})).toThrow(
      /mock\|ollama\|mlx/,
    );
  });
});

describe('DeterministicMockModel', () => {
  it('returns a deterministic synthetic summary citing kg values', async () => {
    const model = new DeterministicMockModel();
    const a = await model.complete('SYNTHETIC\nkg=70.1\nkg=71.2');
    const b = await model.complete('SYNTHETIC\nkg=70.1\nkg=71.2');
    expect(a).toBe(b);
    expect(a).toMatch(/SYNTHETIC DEMO/);
    expect(a).toContain('70.1');
    expect(a).toContain('71.2');
    expect(a).toMatch(/No clinical diagnosis/i);
    expect(model.id).toBe('mock');
  });

  it('honors AbortSignal', async () => {
    const model = new DeterministicMockModel();
    const c = new AbortController();
    c.abort();
    await expect(model.complete('kg=1', c.signal)).rejects.toMatchObject({name: 'AbortError'});
  });
});

describe('LoopbackMedGemmaPort', () => {
  it('refuses non-loopback base URLs (mutation: deleted host check)', () => {
    expect(
      () =>
        new LoopbackMedGemmaPort({
          backend: 'ollama',
          modelTag: 'medgemma2-e4b',
          baseUrl: 'http://example.com:11434',
        }),
    ).toThrow(/127\.0\.0\.1/);
    expect(
      () =>
        new LoopbackMedGemmaPort({
          backend: 'ollama',
          modelTag: 'medgemma2-e4b',
          baseUrl: 'http://localhost:11434',
        }),
    ).toThrow(/127\.0\.0\.1/);
  });

  it('refuses non-medgemma2 model tags (mutation: deleted tag allowlist)', () => {
    expect(
      () =>
        new LoopbackMedGemmaPort({
          backend: 'ollama',
          modelTag: 'llama3',
        }),
    ).toThrow(/medgemma2/i);
    expect(
      () =>
        new LoopbackMedGemmaPort({
          backend: 'mlx',
          modelTag: 'qwen2.5',
        }),
    ).toThrow(/medgemma2/i);
  });

  it('accepts medgemma2* tags and posts to ollama generate path via transport', async () => {
    const transport = vi.fn(async () => ({response: ' SYNTHETIC trend ok '}));
    const port = new LoopbackMedGemmaPort({
      backend: 'ollama',
      modelTag: 'medgemma2-e4b',
      transport,
    });
    const text = await port.complete('prompt body');
    expect(text).toBe(' SYNTHETIC trend ok ');
    expect(transport).toHaveBeenCalledOnce();
    const arg = transport.mock.calls[0] as unknown as [
      {url: string; body: {model: string; stream: boolean}},
    ];
    expect(arg[0].url).toBe('http://127.0.0.1:11434/api/generate');
    expect(arg[0].body.model).toBe('medgemma2-e4b');
    expect(arg[0].body.stream).toBe(false);
  });

  it('posts to mlx /v1/completions and extracts choices text', async () => {
    const transport = vi.fn(async () => ({
      choices: [{text: 'mlx synthetic summary'}],
    }));
    const port = new LoopbackMedGemmaPort({
      backend: 'mlx',
      modelTag: 'MedGemma2-E4B',
      transport,
    });
    const text = await port.complete('prompt');
    expect(text).toBe('mlx synthetic summary');
    const arg = transport.mock.calls[0] as unknown as [{url: string}];
    expect(arg[0].url).toBe('http://127.0.0.1:8080/v1/completions');
  });

  it('refuses empty / whitespace-only model output (mutation: deleted empty check)', async () => {
    const empty = new LoopbackMedGemmaPort({
      backend: 'ollama',
      modelTag: 'medgemma2-e4b',
      transport: async () => ({response: '   '}),
    });
    await expect(empty.complete('p')).rejects.toThrow(LocalModelPortError);
    await expect(empty.complete('p')).rejects.toThrow(/empty/);
  });

  it('honors AbortSignal before transport', async () => {
    const transport = vi.fn(async () => ({response: 'x'}));
    const port = new LoopbackMedGemmaPort({
      backend: 'ollama',
      modelTag: 'medgemma2-e4b',
      transport,
    });
    const c = new AbortController();
    c.abort();
    await expect(port.complete('p', c.signal)).rejects.toMatchObject({name: 'AbortError'});
    expect(transport).not.toHaveBeenCalled();
  });

  it('createLocalModelPort selects mock by default and ollama when requested', () => {
    expect(createLocalModelPort({}).id).toBe('mock');
    expect(
      createLocalModelPort(
        {COSMABOT_HDS_DEMO_MODEL: 'ollama'},
        {modelTag: 'medgemma2-e4b', transport: async () => ({response: 'x'})},
      ).id,
    ).toMatch(/loopback-medgemma2-ollama/);
  });

  it('COSMABOT_HDS_DEMO_MODEL_TAG=medgemma2:26b is accepted and sent as model', async () => {
    const transport = vi.fn(async () => ({response: 'ok'}));
    const port = createLocalModelPort(
      {
        COSMABOT_HDS_DEMO_MODEL: 'ollama',
        COSMABOT_HDS_DEMO_MODEL_TAG: 'medgemma2:26b',
      },
      {transport},
    );
    await port.complete('prompt');
    const arg = transport.mock.calls[0] as unknown as [
      {body: {model: string}},
    ];
    expect(arg[0].body.model).toBe('medgemma2:26b');
  });

  it('COSMABOT_HDS_DEMO_MODEL_TAG=gemma4:e4b-it-qat is refused (mutation: deleted medgemma2 gate)', () => {
    expect(() =>
      createLocalModelPort({
        COSMABOT_HDS_DEMO_MODEL: 'ollama',
        COSMABOT_HDS_DEMO_MODEL_TAG: 'gemma4:e4b-it-qat',
      }),
    ).toThrow(LocalModelPortError);
    expect(() =>
      createLocalModelPort({
        COSMABOT_HDS_DEMO_MODEL: 'ollama',
        COSMABOT_HDS_DEMO_MODEL_TAG: 'gemma4:e4b-it-qat',
      }),
    ).toThrow(/bad_config|medgemma2/i);
    expect(() => resolveHdsDemoModelTag({COSMABOT_HDS_DEMO_MODEL_TAG: 'gemma4:e4b-it-qat'})).toThrow(
      LocalModelPortError,
    );
  });

  it('unset / empty COSMABOT_HDS_DEMO_MODEL_TAG falls back to medgemma2-e4b', async () => {
    expect(resolveHdsDemoModelTag({})).toBe('medgemma2-e4b');
    expect(resolveHdsDemoModelTag({COSMABOT_HDS_DEMO_MODEL_TAG: ''})).toBe('medgemma2-e4b');
    expect(resolveHdsDemoModelTag({COSMABOT_HDS_DEMO_MODEL_TAG: '   '})).toBe('medgemma2-e4b');
    const transport = vi.fn(async () => ({choices: [{text: 'ok'}]}));
    const port = createLocalModelPort(
      {COSMABOT_HDS_DEMO_MODEL: 'mlx', COSMABOT_HDS_DEMO_MODEL_TAG: ''},
      {transport},
    );
    await port.complete('prompt');
    const arg = transport.mock.calls[0] as unknown as [{body: {model: string}}];
    expect(arg[0].body.model).toBe('medgemma2-e4b');
  });
});

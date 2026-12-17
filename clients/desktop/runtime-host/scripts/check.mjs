#!/usr/bin/env node
/**
 * Local lint / typecheck / build gate for the runtime host.
 * Plain ESM — no separate TS project. Syntax-checks every module, validates
 * the loopback manifest, and refuses Qwen weight references in source.
 */
import {readFile, readdir} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {dirname, join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv[2] ?? '--build';

const SOURCE_EXTENSIONS = new Set(['.mjs', '.json']);

async function listFiles(dir) {
  const entries = await readdir(dir, {withFileTypes: true});
  const files = [];
  for (const entry of entries) {
    if (entry.name === 'node_modules') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFiles(path)));
      continue;
    }
    const ext = entry.name.slice(entry.name.lastIndexOf('.'));
    if (SOURCE_EXTENSIONS.has(ext)) files.push(path);
  }
  return files;
}

async function lintAndTypecheck() {
  const files = await listFiles(root);
  const mjs = files.filter((path) => path.endsWith('.mjs'));
  for (const path of mjs) {
    const result = spawnSync(process.execPath, ['--check', path], {encoding: 'utf8'});
    if (result.status !== 0) {
      process.stderr.write(result.stderr || result.stdout || `check failed: ${path}\n`);
      process.exit(result.status ?? 1);
    }
  }

  for (const path of mjs) {
    const text = await readFile(path, 'utf8');
    const rel = relative(root, path);
    // Hard refuse Qwen weight pulls/names. Refusal strings and proving tests may mention the token.
    if (!/qwen/i.test(text)) continue;
    const allowedMention =
      /qwen-based model tags are refused/.test(text) ||
      rel.endsWith('providers.test.mjs') ||
      rel.endsWith('scripts/check.mjs') ||
      rel === 'scripts/check.mjs';
    if (!allowedMention) {
      throw new Error(`unexpected qwen reference in ${rel}`);
    }
  }

  // Structural “typecheck”: required exports exist and pairing defaults off.
  const {createRuntimeHost} = await import(join(root, 'host.mjs'));
  const {PROTOCOL_VERSION} = await import(join(root, 'constants.mjs'));
  const {parseRequest, SchemaError} = await import(join(root, 'schema.mjs'));
  const {createStubModelProvider} = await import(join(root, 'providers/stub.mjs'));
  const {createOllamaProvider} = await import(join(root, 'providers/ollama.mjs'));
  const {createMlxProvider} = await import(join(root, 'providers/mlx.mjs'));

  assert.equal(typeof PROTOCOL_VERSION, 'number');
  assert.equal(typeof parseRequest, 'function');
  assert.equal(typeof SchemaError, 'function');
  assert.equal(typeof createStubModelProvider, 'function');
  assert.equal(typeof createOllamaProvider, 'function');
  assert.equal(typeof createMlxProvider, 'function');

  const host = createRuntimeHost();
  assert.equal(host.pairing.isEnabled(), false);
  const health = await host.handle({
    version: PROTOCOL_VERSION,
    id: 'check-health-1',
    kind: 'health',
    payload: {},
  });
  assert.equal(health.ok, true);
  assert.equal(health.result.pairingEnabled, false);
}

async function build() {
  await lintAndTypecheck();
  const manifestPath = join(
    root,
    'test-fixtures',
    'native-messaging-host.loopback.json',
  );
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(manifest.name, 'com.cosmasos.desktop.runtime_host.loopback');
  assert.equal(manifest.type, 'stdio');
  assert.ok(Array.isArray(manifest.allowed_origins));
  assert.equal(manifest.allowed_origins.length, 1);
  assert.match(manifest.allowed_origins[0], /^chrome-extension:\/\/[a-p]{32}\/$/);
  assert.match(manifest.description, /loopback|test/i);
  // Manifest must stay a loopback/test artifact, not a shipped registration name.
  assert.doesNotMatch(manifest.name, /production/);
  assert.match(manifest.name, /\.loopback$/);
  process.stdout.write('runtime-host check ok\n');
}

if (mode === '--lint' || mode === '--typecheck') {
  await lintAndTypecheck();
  process.stdout.write(`runtime-host ${mode.slice(2)} ok\n`);
} else {
  await build();
}

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync, readFileSync, statSync, existsSync} from 'node:fs';
import {dirname, join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const NEW_DIRS = ['src/chart', 'src/verify', 'src/edits', 'src/recipes'];

const FORBIDDEN = [
  /\bXMLHttpRequest\b/,
  /\bWebSocket\b/,
  /\bsendNativeMessage\b/,
  /\bchrome\.runtime\.sendNativeMessage\b/,
  /\bnavigator\.sendBeacon\b/,
  /\bimport\s*\(\s*['"]node:https['"]/,
  /\bimport\s*\(\s*['"]node:http['"]/,
  /\bfrom\s+['"]node:https['"]/,
  /\bfrom\s+['"]node:http['"]/,
  /\bfrom\s+['"]node:net['"]/,
];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) walk(path, out);
    else if (name.endsWith('.mjs') || name.endsWith('.js')) out.push(path);
  }
  return out;
}

test('CB-05/CB-02 modules have no XHR/WebSocket/sendNativeMessage/network imports', () => {
  const files = NEW_DIRS.flatMap((dir) => walk(join(ROOT, dir)));
  assert.ok(files.length > 0, 'expected chart/verify/edits/recipes source files');
  const hits = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const rel = relative(ROOT, file);
    for (const re of FORBIDDEN) {
      if (re.test(text)) hits.push(`${rel} matches ${re}`);
    }
    // fetch is forbidden except the local sql-wasm.wasm loader.
    if (/\bfetch\s*\(/.test(text) && !rel.endsWith('src/recipes/sqljs-loader.mjs')) {
      hits.push(`${rel} calls fetch`);
    }
  }
  assert.deepEqual(hits, []);
});

test('sqljs-loader fetches only the local extension sql-wasm.wasm URL', () => {
  const text = readFileSync(join(ROOT, 'src/recipes/sqljs-loader.mjs'), 'utf8');
  assert.match(text, /runtime\.getURL\(['"]sql-wasm\.wasm['"]\)/);
  assert.match(text, /must resolve to a local extension URL/);
  assert.match(text, /\^https\?:/i);
  assert.equal(text.includes('cdn'), false);
  assert.equal(text.includes('http://'), false);
  assert.equal(text.includes('https://'), false);
});

test('manifest CSP allows wasm-unsafe-eval only beside self; hosts stay loopback', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8'));
  const csp = manifest.content_security_policy.extension_pages;
  assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'/);
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /frame-src 'none'/);
  assert.match(csp, /form-action 'none'/);
  assert.match(csp, /base-uri 'none'/);
  assert.equal(/\bunsafe-eval\b/.test(csp.replace(/'wasm-unsafe-eval'/g, '')), false);
  assert.equal(csp.includes('unsafe-inline'), false);
  assert.equal(/wasm-src|https:\/\/|http:\/\/(?!127\.0\.0\.1)/.test(csp), false);
  // #462 added nativeMessaging for the Mac watch custody host; CB-02/05 add none.
  assert.deepEqual(manifest.permissions, [
    'sidePanel',
    'storage',
    'clipboardWrite',
    'nativeMessaging',
  ]);
  assert.deepEqual(manifest.host_permissions, [
    'http://127.0.0.1:8765/*',
    'http://127.0.0.1:8766/*',
    'http://localhost:8765/*',
    'http://openemr/*',
  ]);
  assert.ok(!manifest.host_permissions.includes('<all_urls>'));
  assert.ok(!manifest.permissions.includes('debugger'));
  assert.ok(!manifest.permissions.includes('tabs'));
});

test('build copies local sql-wasm.wasm into dist with zero remote wasm URLs', () => {
  const buildSrc = readFileSync(join(ROOT, 'build.mjs'), 'utf8');
  assert.match(buildSrc, /node_modules\/sql\.js\/dist\/sql-wasm\.wasm/);
  assert.match(buildSrc, /dist\/sql-wasm\.wasm/);
  assert.equal(buildSrc.includes('https://'), false);
  assert.ok(existsSync(join(ROOT, 'node_modules/sql.js/dist/sql-wasm.wasm')));

  const built = spawnSync(process.execPath, ['build.mjs', '--unconfigured'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(built.status, 0, built.stderr || built.stdout);
  assert.ok(existsSync(join(ROOT, 'dist/sql-wasm.wasm')), 'dist/sql-wasm.wasm must exist after build');
  const distManifest = JSON.parse(readFileSync(join(ROOT, 'dist/manifest.json'), 'utf8'));
  assert.match(
    distManifest.content_security_policy.extension_pages,
    /script-src 'self' 'wasm-unsafe-eval'/,
  );
  const audit = JSON.parse(readFileSync(join(ROOT, 'dist/bundle-audit.json'), 'utf8'));
  assert.equal(audit.bundled, true);
  assert.deepEqual(audit.externalImports, []);
});

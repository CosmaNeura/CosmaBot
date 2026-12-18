import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync, readFileSync, statSync} from 'node:fs';
import {dirname, join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const NEW_DIRS = ['src/chart', 'src/verify', 'src/edits'];

const FORBIDDEN = [
  /\bfetch\s*\(/,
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

test('CB-05 new modules have no fetch/XHR/WebSocket/sendNativeMessage/network imports', () => {
  const files = NEW_DIRS.flatMap((dir) => walk(join(ROOT, dir)));
  assert.ok(files.length > 0, 'expected new CB-05 source files');
  const hits = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const re of FORBIDDEN) {
      if (re.test(text)) hits.push(`${relative(ROOT, file)} matches ${re}`);
    }
  }
  assert.deepEqual(hits, []);
});

test('manifest host permissions stay loopback/test only; no new permissions in this PR scope', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8'));
  // #462 added nativeMessaging for the Mac watch custody host; CB-05 adds none.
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

/** Gate E0 finding D: fixture page text goes to the Box API, so its address must stay on this machine. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {assertBoxApi, assertBuiltBoxApi} from '../loopback.mjs';
import {WATCH_HOST_PERMISSIONS} from '../src/recorder/constants.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = path => readFileSync(join(ROOT, path), 'utf8');
const profile = JSON.parse(read('local-profile.json'));
const origin = profile.apiOrigin;
const refused = {message: /gate E0 re-test/};
const hosted = 'https://api.example.invalid';

test('the shipped Box API address is numeric loopback and every copy of it agrees', () => {
  assert.equal(assertBoxApi(origin), origin);
  const manifest = JSON.parse(read('manifest.json'));
  assert.ok(manifest.host_permissions.includes(`${origin}/*`));
  assert.ok(WATCH_HOST_PERMISSIONS.includes(`${origin}/*`));
  assert.match(manifest.content_security_policy.extension_pages, new RegExp(`connect-src ${origin};`));
});

test('only http on 127.0.0.1 with a real port is accepted', () => {
  for (const good of ['http://127.0.0.1:1', 'http://127.0.0.1:8766', 'http://127.0.0.1:65535']) assert.equal(assertBoxApi(good), good);
  for (const bad of [
    undefined, null, '', 8766, [origin], hosted, 'http://api.example.invalid:8766', 'https://127.0.0.1:8766',
    'http://localhost:8766', 'http://[::1]:8766', 'http://0.0.0.0:8766', 'http://10.0.0.5:8766', 'http://192.168.1.5:8766',
    'http://127.0.0.2:8766', 'http://127.1:8766', 'http://0x7f.0.0.1:8766', 'http://2130706433:8766',
    'http://127.0.0.1', 'http://127.0.0.1:0', 'http://127.0.0.1:65536', 'http://127.0.0.1:08766',
    'http://127.0.0.1:8766/', 'http://127.0.0.1:8766@example.invalid', 'http://127.0.0.1:8766.example.invalid',
    'http://127.0.0.1.example.invalid:8766', 'http://user@127.0.0.1:8766', ' http://127.0.0.1:8766', 'http://127.0.0.1:8766\n',
    'HTTP://127.0.0.1:8766', 'http://127a0b0c1:8766',
  ]) assert.throws(() => assertBoxApi(bad), refused, String(bad));
});

const manifestWith = connect => ({content_security_policy: {extension_pages: `default-src 'self'; ${connect}; base-uri 'none'`}});
const built = change => ({origin, issuer: null, manifest: manifestWith(`connect-src ${origin}`),
  bundles: {'worker.js': `a={apiOrigin:"${origin}"}`, 'panel.js': 'no address'}, ...change});

test('the built output is refused when any compiled address or allowed host differs', () => {
  const issuer = 'https://invented-extension.clerk.accounts.dev';
  assertBuiltBoxApi(built());
  assertBuiltBoxApi(built({issuer, manifest: manifestWith(`connect-src ${origin} ${issuer}`)}));
  for (const change of [
    {origin: hosted, bundles: {'worker.js': `a={apiOrigin:"${hosted}"}`}, manifest: manifestWith(`connect-src ${hosted}`)},
    {bundles: {'worker.js': `a={apiOrigin:"${hosted}"}`}},
    {bundles: {'worker.js': `a={apiOrigin:"${origin}"};b={apiOrigin:'${hosted}'}`}},
    {bundles: {'worker.js': `a={apiOrigin:"${origin}"}`, 'panel.js': `b={"apiOrigin": \`${hosted}\`}`}},
    {bundles: {'worker.js': 'address missing'}},
    {bundles: {'panel.js': `a={apiOrigin:"${origin}"}`}},
    {manifest: manifestWith(`connect-src ${origin} ${hosted}`)},
    {manifest: manifestWith(`connect-src ${hosted}`)},
    {manifest: manifestWith('connect-src *')},
    {manifest: manifestWith("img-src 'self'")},
    {manifest: manifestWith(`connect-src ${origin}; connect-src *`)},
    {issuer},
    {manifest: manifestWith(`connect-src ${origin} ${issuer}`)},
  ]) assert.throws(() => assertBuiltBoxApi(built(change)), refused, JSON.stringify(change));
});

function buildCopy(change, env = {}) {
  const copy = mkdtempSync(join(tmpdir(), 'cosmabot-loopback-'));
  try {
    cpSync(ROOT, copy, {recursive: true, filter: source => !/[\\/](?:node_modules|dist)$/.test(source)});
    symlinkSync(join(ROOT, 'node_modules'), join(copy, 'node_modules'), 'dir');
    change(copy);
    const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('COSMABOT_EXTENSION_')));
    const args = ['build.mjs', ...(Object.keys(env).length ? [] : ['--unconfigured'])];
    const result = spawnSync(process.execPath, args, {cwd: copy, env: {...clean, ...env}, encoding: 'utf8'});
    let manifest = null;
    try { manifest = JSON.parse(readFileSync(join(copy, 'dist/manifest.json'), 'utf8')); } catch { /* Build refused. */ }
    return {...result, manifest, bundled: existsSync(join(copy, 'dist/worker.js'))};
  } finally { rmSync(copy, {recursive: true, force: true}); }
}
const edit = (file, from, to) => copy => {
  const text = readFileSync(join(copy, file), 'utf8');
  assert.ok(text.includes(from));
  writeFileSync(join(copy, file), text.replace(from, to));
};

test('the real build passes as shipped, with and without a development sign-in host', () => {
  const plain = buildCopy(() => {});
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(plain.manifest);
  const issuer = 'https://invented-extension.clerk.accounts.dev';
  const signedIn = buildCopy(() => {}, {
    COSMABOT_EXTENSION_CLERK_PUBLISHABLE_KEY: ['pk', 'test', Buffer.from('invented-extension.clerk.accounts.dev$').toString('base64')].join('_'),
    COSMABOT_EXTENSION_CLERK_ISSUER: issuer, COSMABOT_EXTENSION_CLERK_ORGANIZATION_ID: 'org_invented'});
  assert.equal(signedIn.status, 0, signedIn.stderr);
  assert.match(signedIn.manifest.content_security_policy.extension_pages, new RegExp(`connect-src ${origin} ${issuer};`));
});

test('the real build refuses a hosted address in the profile, the source or the manifest', () => {
  assert.equal(buildCopy(edit('local-profile.json', origin, hosted)).bundled, false, 'refused before anything is built');
  for (const change of [
    edit('local-profile.json', origin, hosted),
    edit('src/worker-core.mjs', "import profile from '../local-profile.json' with {type: 'json'};", `const profile = {apiOrigin: '${hosted}'};`),
    edit('manifest.json', `connect-src ${origin}`, `connect-src ${origin} ${hosted}`),
  ]) {
    const result = buildCopy(change);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /gate E0 re-test/);
    assert.equal(result.manifest, null);
  }
});

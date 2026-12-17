import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn, execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readFile, readdir, stat, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {openMacRawSession} from '../src/recorder/raw-port.mjs';
import profile from '../local-profile.json' with {type: 'json'};

function fakeEvent() {
  let callback;
  return {addListener(fn) { callback = fn; }, fire(value) { callback(value); }};
}
test('Mac port accepts only native acknowledgements and drops outstanding work on loss', async () => {
  const messages = [];
  const port = {onMessage: fakeEvent(), onDisconnect: fakeEvent(), postMessage: m => messages.push(m), disconnect() {}};
  const runtime = {connectNative(name) { assert.equal(name, 'com.cosmasos.watch_raw'); return port; }};
  let losses = 0;
  const session = openMacRawSession(runtime, 123, () => losses++);
  assert.deepEqual(messages, [{op: 'open', expiresAt: 123}]);
  port.onMessage.fire({ok: true});
  await session.ready;
  const append = session.append('act', {type: 'focus'});
  const drain = session.drain();
  assert.deepEqual(messages.slice(1), [{op: 'append', kind: 'act', data: {type: 'focus'}}, {op: 'drain'}]);
  port.onMessage.fire({ok: true});
  await append;
  port.onDisconnect.fire();
  await assert.rejects(drain);
  await assert.rejects(session.drain());
  assert.equal(losses, 1);
});

test('Mac host enforces encrypted custody, idle expiry, crash cleanup and origin checks',
  {skip: process.platform !== 'darwin'}, async t => {
    const temp = await mkdtemp(join(tmpdir(), 'watch-custody-'));
    t.after(() => rm(temp, {recursive: true, force: true}));
    const binary = join(temp, 'watch-raw');
    const root = join(temp, 'records');
    const env = {...process.env, WATCH_CUSTODY_TEST_ROOT: root};
    execFileSync('xcrun', ['swiftc', '-D', 'WATCH_CUSTODY_TEST',
      fileURLToPath(new URL('../../desktop/watch-raw/main.swift', import.meta.url)), '-o', binary]);
    function start(origin = profile.extensionOrigin + '/') {
      const child = spawn(binary, [origin], {env, stdio: ['pipe', 'pipe', 'pipe']});
      const exit = once(child, 'exit');
      const frames = [];
      let bytes = Buffer.alloc(0);
      child.stdout.on('data', part => {
        bytes = Buffer.concat([bytes, part]);
        while (bytes.length >= 4 && bytes.length >= 4 + bytes.readUInt32LE()) {
          const length = bytes.readUInt32LE();
          frames.push(JSON.parse(bytes.subarray(4, 4 + length)));
          bytes = bytes.subarray(4 + length);
        }
      });
      t.after(() => child.kill());
      return {child, exit, async request(msg) {
        const body = Buffer.from(JSON.stringify(msg));
        const prefix = Buffer.alloc(4);
        prefix.writeUInt32LE(body.length);
        child.stdin.write(Buffer.concat([prefix, body]));
        for (let i = 0; i < 500 && !frames.length; i++) await delay(10);
        assert.ok(frames.length, 'expected native response');
        return frames.shift();
      }};
    }
    const open = (host, ms = 60000) => host.request({op: 'open', expiresAt: Date.now() + ms});
    const append = host => host.request({op: 'append', kind: 'rr', data: [{text: 'INVENTED-RAW-MARKER'}]});
    assert.equal((await start('chrome-extension://unexpected/').exit)[0], 1);
    const invalid = start();
    assert.equal((await open(invalid, 1000000)).ok, false);
    await invalid.exit;
    const first = start();
    assert.equal((await open(first)).ok, true);
    assert.equal((await append(first)).ok, true);
    const [name] = await readdir(root);
    const path = join(root, name);
    const ciphertext = await readFile(path);
    assert.ok(ciphertext.length > 32);
    assert.equal(ciphertext.includes('INVENTED-RAW-MARKER'), false);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    // A concurrent sweep preserves a live host's locked file.
    execFileSync(binary, ['--sweep'], {env});
    assert.deepEqual(await first.request({op: 'drain'}),
      {ok: true, data: {rr: [{text: 'INVENTED-RAW-MARKER'}], acts: []}});
    assert.equal((await stat(path)).size, 0);
    assert.deepEqual((await first.request({op: 'drain'})).data, {rr: [], acts: []});
    assert.equal((await append(first)).ok, true);
    const changed = await readFile(path);
    changed[changed.length - 1] ^= 1;
    await writeFile(path, changed);
    assert.equal((await first.request({op: 'drain'})).ok, false);
    await first.exit;
    assert.deepEqual(await readdir(root), []);
    const expiring = start();
    assert.equal((await open(expiring, 1100)).ok, true);
    assert.equal((await append(expiring)).ok, true);
    await expiring.exit;
    assert.deepEqual(await readdir(root), []);
    const missingKey = start();
    assert.equal((await open(missingKey)).ok, true);
    const [account] = await readdir(root);
    execFileSync('/usr/bin/security', ['delete-generic-password', '-s', 'com.cosmasos.watch-raw.v1', '-a', account], {stdio: 'pipe'});
    assert.equal((await append(missingKey)).ok, false);
    await missingKey.exit;
    assert.deepEqual(await readdir(root), []);
    const orphan = start();
    assert.equal((await open(orphan)).ok, true);
    assert.equal((await append(orphan)).ok, true);
    orphan.child.kill('SIGKILL');
    await orphan.exit;
    execFileSync(binary, ['--sweep'], {env});
    assert.deepEqual(await readdir(root), []);
  });

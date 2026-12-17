import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {PROTOCOL_VERSION} from './constants.mjs';
import {createRuntimeHost} from './host.mjs';
import {createStubModelProvider} from './providers/stub.mjs';

const root = dirname(fileURLToPath(import.meta.url));

function request(partial) {
  return {
    version: PROTOCOL_VERSION,
    id: 'req-1',
    kind: 'health',
    payload: {},
    ...partial,
  };
}

test('pairing defaults off and refuses model.infer while allowing health and handshake', async () => {
  const host = createRuntimeHost({provider: createStubModelProvider()});
  assert.equal(host.pairing.isEnabled(), false);

  const health = await host.handle(request({id: 'h1', kind: 'health', payload: {}}));
  assert.equal(health.ok, true);
  assert.equal(health.kind, 'health');
  assert.equal(health.result.pairingEnabled, false);

  const handshake = await host.handle(
    request({
      id: 'hs1',
      kind: 'handshake',
      payload: {client: {name: 'loopback-extension', version: '0.0.1'}},
    }),
  );
  assert.equal(handshake.ok, true);
  assert.equal(handshake.kind, 'handshake');
  assert.equal(handshake.result.pairingEnabled, false);

  const refused = await host.handle(
    request({id: 'm1', kind: 'model.infer', payload: {prompt: 'synthetic prompt'}}),
  );
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'pairing_disabled');

  // Mutation kill: if the pairing gate were deleted, model.infer would succeed.
  assert.notEqual(refused.ok, true);
  assert.notEqual(refused.kind, 'model.infer');
});

test('stub model round trip succeeds only when pairing is enabled', async () => {
  const host = createRuntimeHost({
    pairingEnabled: true,
    provider: createStubModelProvider({text: 'synthetic-stub-inference-ok'}),
  });
  assert.equal(host.pairing.isEnabled(), true);

  const response = await host.handle(
    request({
      id: 'm2',
      kind: 'model.infer',
      payload: {prompt: 'Invented staff help about the open appointment list.'},
    }),
  );
  assert.equal(response.ok, true);
  assert.equal(response.kind, 'model.infer');
  assert.equal(response.result.text, 'synthetic-stub-inference-ok');
  assert.equal(response.result.provider, 'stub');

  host.pairing.setEnabled(false);
  const refused = await host.handle(
    request({id: 'm3', kind: 'model.infer', payload: {prompt: 'should refuse'}}),
  );
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'pairing_disabled');
});

test('loopback native-messaging manifest is test-only and names the host', async () => {
  const raw = await readFile(
    join(root, 'test-fixtures', 'native-messaging-host.loopback.json'),
    'utf8',
  );
  const manifest = JSON.parse(raw);
  assert.equal(manifest.name, 'com.cosmasos.desktop.runtime_host.loopback');
  assert.equal(manifest.type, 'stdio');
  assert.match(manifest.description, /loopback|test/i);
  assert.equal(manifest.allowed_origins.length, 1);
  assert.match(manifest.allowed_origins[0], /^chrome-extension:\/\/[a-p]{32}\/$/);
  // Must not claim a live/production registration surface.
  assert.doesNotMatch(raw, /production live users/i);
});

test('paired non-stub model receives only action kinds from validated recipes', async () => {
  const calls = [];
  const provider = {id: 'mlx', async complete({prompt}) {
    calls.push(JSON.parse(prompt));
    return {text: 'ok', provider: 'mlx'};
  }};
  const host = createRuntimeHost({pairingEnabled: true, provider, readMemory: () => ({rssBytes: 1, swapUsedBytes: 0})});
  const infer = prompt => host.handle(request({kind: 'model.infer', payload: {prompt}}));
  assert.equal((await infer('INVENTED-FREE-TEXT')).error.code, 'bad_request');
  assert.equal((await infer('{"actions":[{"kind":"INVENTED"}]}')).error.code, 'bad_request');
  assert.deepEqual(calls, []);
  const recipe = {
    trigger: {kind: 'user_action', start_screen: 0},
    screens: [{url_pattern: '/find', title: 'INVENTED-TITLE', landmarks: []}],
    actions: [{kind: 'click', screen: 0, target: {role: null, name: 'INVENTED-NAME',
      nearest_interactive: {role: null, name: null, tag: null}, locator: {css: null, tag: null}}}],
    outcome: {end_screen: 0, success: true, signal: 'unknown'},
  };
  assert.equal((await infer(JSON.stringify(recipe))).ok, true);
  assert.deepEqual(calls, [{actions: ['click']}]);
});

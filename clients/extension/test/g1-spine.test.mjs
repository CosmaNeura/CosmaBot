/**
 * Gate G1 spine on synthetic fixtures: a CB-01 watch dump fixture -> CB-02
 * recipe and SQLite store -> the CB-03 host (spawned entry over real stdio, and
 * an in-process session over the same framing). CB-04 is checked beside the
 * chain here; the product wiring of recipe -> host -> ticket is proven in
 * wired-spine.test.mjs.
 * Invented OpenEMR-style data only. No model weights, no traffic beyond this
 * host. Evidence for docs/cosmabot/g1-spine-verdict.md.
 */
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {connect} from 'node:net';
import {networkInterfaces} from 'node:os';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {buildTypingSession, PAGE_PHI_SECRETS, TYPED_SECRETS} from './fixtures/openemr-watch-session.mjs';
import {initSqlJs, wasmBinary} from './sqljs.mjs';
import {
  createMemoryPersist, createStubEmbedder, ingestWatchSession, openRecipeStore,
} from '../src/recipes/index.mjs';
import {PROTOCOL_VERSION} from '../../desktop/runtime-host/constants.mjs';
import {createRuntimeHost} from '../../desktop/runtime-host/host.mjs';
import {encodeFrame, tryDecodeFrame} from '../../desktop/runtime-host/native-messaging/framing.mjs';
import {createStdioSession} from '../../desktop/runtime-host/native-messaging/session.mjs';
import {startFakeTicketLoopbackServer} from '../../desktop/ticket-transport/fake-loopback.mjs';
import {createTicketTransportClient} from '../../desktop/ticket-transport/transport.mjs';

const entry = fileURLToPath(new URL('../../desktop/runtime-host/entry.mjs', import.meta.url));
const CANARIES = [...TYPED_SECRETS, ...PAGE_PHI_SECRETS];

function decodeAll(buffer) {
  const messages = [];
  for (let next; (next = tryDecodeFrame(buffer)); buffer = next.rest) messages.push(JSON.parse(next.body));
  assert.equal(buffer.byteLength, 0);
  return messages;
}

const frame = (id, kind, payload) => encodeFrame({version: PROTOCOL_VERSION, id, kind, payload});

function assertNoCanary(text, where) {
  for (const canary of CANARIES) assert.equal(text.includes(canary), false, `${canary} in ${where}`);
}

/** CB-01 dump fixture -> CB-02 stored recipe, read back from SQLite bytes. */
async function storedRecipe(t) {
  const persist = createMemoryPersist();
  const store = await openRecipeStore({initSqlJs, wasmBinary, persist});
  t.after(() => store.close());
  const dump = buildTypingSession();
  assert.ok(JSON.stringify(dump).includes(TYPED_SECRETS[0]), 'fixture must carry the typed canary');
  const result = await ingestWatchSession({dump, store, embedder: createStubEmbedder()});
  assert.equal(result.stored, true);
  const reopened = await openRecipeStore({initSqlJs, wasmBinary, persist});
  t.after(() => reopened.close());
  const rows = await reopened.list();
  assert.equal(rows.length, 1);
  assertNoCanary(JSON.stringify(rows[0].recipe), 'stored recipe');
  return rows[0].recipe;
}

/** This machine's own non-loopback IPv4 addresses (no traffic leaves the host). */
function ownExternalAddresses() {
  return Object.values(networkInterfaces()).flat()
    .filter(entry => entry && entry.family === 'IPv4' && !entry.internal)
    .map(entry => entry.address);
}

/** Resolves 'refused' or 'connected' for a TCP connect to address:port. */
function probe(address, port) {
  return new Promise(resolve => {
    const socket = connect({host: address, port});
    socket.setTimeout(2_000, () => { socket.destroy(); resolve('timeout'); });
    socket.once('connect', () => { socket.destroy(); resolve('connected'); });
    socket.once('error', error => resolve(error.code === 'ECONNREFUSED' ? 'refused' : error.code));
  });
}

async function runEntry(input) {
  const child = spawn(process.execPath, [entry], {stdio: ['pipe', 'pipe', 'inherit']});
  const chunks = [];
  child.stdout.on('data', chunk => chunks.push(chunk));
  child.stdin.end(input);
  const [code] = await once(child, 'close');
  return {code, replies: decodeAll(Buffer.concat(chunks))};
}

test('G1 spine: the shipped host entry starts unpaired, so inference is refused before any prompt is read', async t => {
  const recipe = await storedRecipe(t);
  const {code, replies} = await runEntry(Buffer.concat([
    frame('g1-health', 'health', {}),
    frame('g1-infer', 'model.infer', {prompt: JSON.stringify(recipe)}),
  ]));
  assert.equal(code, 0);
  const health = replies.find(({id}) => id === 'g1-health');
  assert.equal(health.ok, true);
  assert.deepEqual(
    {pairingEnabled: health.result.pairingEnabled, provider: health.result.provider},
    {pairingEnabled: false, provider: 'stub'},
  );
  const infer = replies.find(({id}) => id === 'g1-infer');
  assert.equal(infer.ok, false);
  assert.equal(infer.error.code, 'pairing_disabled');
});

test('G1 spine: a paired non-stub provider receives only action kinds from the stored recipe', async t => {
  const recipe = await storedRecipe(t);
  const prompts = [];
  const provider = {
    id: 'synthetic-local',
    async complete({prompt}) {
      prompts.push(prompt);
      return {text: 'synthetic-mapping-ok', provider: 'synthetic-local'};
    },
  };
  const frames = [];
  const session = createStdioSession({
    host: createRuntimeHost({
      pairingEnabled: true,
      provider,
      readMemory: () => ({rssBytes: 1, swapUsedBytes: 0}),
    }),
    write: chunk => frames.push(chunk),
  });
  const freeForm = `Summarize the chart for ${PAGE_PHI_SECRETS[0]}: ${TYPED_SECRETS[0]}`;
  session.push(Buffer.concat([
    frame('g1-recipe', 'model.infer', {prompt: JSON.stringify(recipe)}),
    frame('g1-free-form', 'model.infer', {prompt: freeForm}),
  ]));
  await session.settled();
  const replies = decodeAll(Buffer.concat(frames));

  const mapped = replies.find(({id}) => id === 'g1-recipe');
  assert.equal(mapped.ok, true);
  assert.deepEqual(mapped.result, {text: 'synthetic-mapping-ok', provider: 'synthetic-local'});
  const refused = replies.find(({id}) => id === 'g1-free-form');
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'bad_request');

  // Exactly one prompt crossed, and it is the closed-enum action list only.
  assert.deepEqual(prompts, [JSON.stringify({actions: recipe.actions.map(action => action.kind)})]);
  assert.ok(recipe.actions.length > 0);
  assertNoCanary(prompts.join('\n'), 'provider prompt');
  assertNoCanary(JSON.stringify(replies), 'host replies');
});

test('G1 spine: the laptop answers a fake ticket over loopback only, and is off unless enabled', async t => {
  const server = await startFakeTicketLoopbackServer();
  t.after(() => server.close());
  assert.match(server.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  // The fake must listen on loopback only: this host's own LAN address is refused.
  assert.equal(await probe('127.0.0.1', server.port), 'connected');
  const external = ownExternalAddresses();
  assert.ok(external.length > 0, 'need a non-loopback IPv4 interface to check the bind address');
  for (const address of external) assert.equal(await probe(address, server.port), 'refused', address);

  const off = createTicketTransportClient({baseUrl: server.baseUrl});
  await assert.rejects(
    off.requestTicket({ticketId: 'synth-ticket-g1-off', idempotencyKey: 'synth-idem-g1-off'}),
    {code: 'transport_disabled'},
  );
  assert.throws(
    () => createTicketTransportClient({baseUrl: 'http://cloud.example.invalid:8080', enabled: true}),
    {code: 'not_loopback'},
  );

  const client = createTicketTransportClient({baseUrl: server.baseUrl, enabled: true});
  const ticket = await client.requestTicket({
    ticketId: 'synth-ticket-openemr-lab-001',
    idempotencyKey: 'synth-idem-g1-request',
  });
  assert.equal(ticket.ticket_id, 'synth-ticket-openemr-lab-001');
  assert.equal(ticket.fields.slot_lab_test, 'Invented CMP Panel');
  const ack = await client.acknowledgeTicket({
    ticketId: ticket.ticket_id,
    idempotencyKey: 'synth-idem-g1-ack',
    deliverIdempotencyKey: ticket.idempotency_key,
  });
  assert.equal(ack.status, 'recorded');
  assert.deepEqual(server.source.recorded_acks().map(({ticket_id}) => ticket_id), [ticket.ticket_id]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {PROTOCOL_VERSION} from './constants.mjs';
import {createRuntimeHost, ProposeFillPrompt} from './host.mjs';
import {createPairingState} from './pairing.mjs';
import {createMlxProvider} from './providers/mlx.mjs';
import {createOllamaProvider} from './providers/ollama.mjs';
import {ProviderError} from './providers/provider.mjs';
import {createStubModelProvider} from './providers/stub.mjs';
import {RECIPE_PROMPT} from './test-fixtures/recipe-prompt.mjs';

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
  // A kept title or label is page text: schema-valid, but not the stored #462 shape.
  assert.equal((await infer(JSON.stringify(recipe))).error.code, 'bad_request');
  assert.deepEqual(calls, []);
  recipe.screens[0].title = '';
  recipe.actions[0].target.name = null;
  assert.equal((await infer(JSON.stringify(recipe))).ok, true);
  assert.deepEqual(calls, [{actions: ['click']}]);
});

test('unexpected errors never relay their text; known errors keep their code', async () => {
  const failing = (error) =>
    createRuntimeHost({
      pairingEnabled: true,
      readMemory: () => ({rssBytes: 1, swapUsedBytes: 0}),
      provider: {
        id: 'failing',
        complete: async () => {
          throw error;
        },
      },
    }).handle(request({kind: 'model.infer', payload: {prompt: RECIPE_PROMPT}}));

  const unknown = await failing(new Error('synthetic prompt text at /synthetic/path'));
  assert.deepEqual(unknown.error, {code: 'internal', message: 'request failed'});
  const known = await failing(new ProviderError('http', 'local model HTTP 500'));
  assert.deepEqual(known.error, {code: 'http', message: 'local model HTTP 500'});
});

const quiet = {pairingEnabled: true, readMemory: () => ({rssBytes: 1, swapUsedBytes: 0})};
const infer = {kind: 'model.infer', payload: {prompt: RECIPE_PROMPT}};

/** Provider that ignores its signal and returns only when released. */
function stubbornProvider() {
  const started = Promise.withResolvers();
  const released = Promise.withResolvers();
  return {
    started: started.promise,
    release: released.resolve,
    provider: {
      id: 'stubborn',
      async complete() {
        started.resolve();
        await released.promise;
        return {text: 'should-not-surface'};
      },
    },
  };
}

test('pairing accepts only real booleans', () => {
  for (const value of ['true', 1, {}, null]) {
    const host = createRuntimeHost({pairingEnabled: value});
    assert.equal(host.pairing.isEnabled(), false);
    assert.throws(() => host.pairing.setEnabled(value), {code: 'bad_type'});
    assert.equal(createPairingState({enabled: value}).isEnabled(), false);
  }
  assert.throws(() => createPairingState().assertAllows(undefined), {code: 'bad_type'});
});

test('turning pairing off revokes a running job, even if pairing comes back on', async () => {
  const job = stubbornProvider();
  const host = createRuntimeHost({...quiet, provider: job.provider});
  const reply = host.handle(request(infer));
  await job.started;
  host.pairing.setEnabled(false);
  host.pairing.setEnabled(true);
  job.release();
  assert.equal((await reply).error.code, 'pairing_disabled');
  assert.equal((await host.handle(request(infer))).ok, true);
});

test('closing the host revokes running jobs and refuses new ones', async () => {
  const job = stubbornProvider();
  const host = createRuntimeHost({...quiet, provider: job.provider});
  const reply = host.handle(request(infer));
  await job.started;
  host.close();
  job.release();
  assert.equal((await reply).error.code, 'closed');
  assert.equal((await host.handle(request(infer))).error.code, 'closed');
});

test('a provider without text is refused, not reported as success', async () => {
  for (const result of [{}, null, undefined, {text: 5}]) {
    const host = createRuntimeHost({...quiet, provider: {id: 'empty', complete: async () => result}});
    assert.equal((await host.handle(request(infer))).error.code, 'bad_response');
  }
});

test('adapter failures do not relay prompt text or paths', async () => {
  for (const create of [createOllamaProvider, createMlxProvider]) {
    const provider = create({
      transport: async () => {
        throw new Error('synthetic prompt at /synthetic/path');
      },
    });
    const {error} = await createRuntimeHost({...quiet, provider}).handle(request(infer));
    assert.deepEqual(error, {code: 'transport', message: `${provider.id} transport failed`});
  }
});

test('turning pairing off in the same tick as a request revokes it', async () => {
  const host = createRuntimeHost(quiet);
  const reply = host.handle(request(infer));
  host.pairing.setEnabled(false);
  assert.equal((await reply).error.code, 'pairing_disabled');
});

test('host refuses an invalid model provider at creation', () => {
  for (const provider of [{}, 'stub', {id: '', complete() {}}, {id: 'x'}, {complete() {}}]) {
    assert.throws(() => createRuntimeHost({provider}), {code: 'bad_provider'});
  }
});

test('host passes its poll interval to the watchdog', () => {
  assert.throws(() => createRuntimeHost({pollIntervalMs: 0}), {code: 'bad_config'});
});

test('every provider but the stub is behind the recipe filter', async () => {
  for (const id of ['ollama', 'mlx', 'unknown', 'STUB']) {
    const prompts = [];
    const provider = {
      id,
      async complete({prompt}) {
        prompts.push(prompt);
        return {text: 'ok'};
      },
    };
    const host = createRuntimeHost({...quiet, provider});
    const free = await host.handle(request({kind: 'model.infer', payload: {prompt: 'INVENTED-FREE-TEXT'}}));
    assert.equal(free.error.code, 'bad_request', id);
    assert.equal((await host.handle(request(infer))).ok, true, id);
    assert.deepEqual(prompts, ['{"actions":["click"]}'], id);
  }
});

test('host applies its message size limit', async () => {
  const host = createRuntimeHost({maxMessageBytes: 120});
  assert.equal((await host.handle(request({}))).ok, true);
  const large = await host.handle(request({kind: 'model.infer', payload: {prompt: 'x'.repeat(120)}}));
  assert.equal(large.error.code, 'oversize');
});

const proposeFillPayload = {
  actions: ['click', 'input'],
  fields: ['Subject', 'Category'],
  draft: {
    slot_subject: ['Invented follow-up'],
    slot_category: ['review', 'practice'],
  },
};

test('pairing off refuses model.propose_fill', async () => {
  const host = createRuntimeHost({provider: createStubModelProvider()});
  const refused = await host.handle(
    request({id: 'pf1', kind: 'model.propose_fill', payload: proposeFillPayload}),
  );
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'pairing_disabled');
});

test('model.propose_fill returns model text and never adds a ticket', async () => {
  const prompts = [];
  const formats = [];
  const temperatures = [];
  const provider = {
    id: 'synthetic-local',
    async complete({prompt, format, temperature}) {
      prompts.push(prompt);
      formats.push(format);
      temperatures.push(temperature);
      return {text: '{"slot_subject":"Invented follow-up","slot_category":"review"}', provider: 'synthetic-local'};
    },
  };
  const ticketCalls = [];
  const ticketId = 'synth-ticket-openemr-lab-001';
  const host = createRuntimeHost({
    ...quiet,
    provider,
    ticket: {
      transport: {
        async requestTicket(input) {
          ticketCalls.push(['request', input.ticketId, input.idempotencyKey]);
          return {
            message_type: 'ticket.deliver',
            ticket_id: ticketId,
            idempotency_key: input.idempotencyKey,
          };
        },
        async acknowledgeTicket(input) {
          ticketCalls.push(['ack', input.ticketId, input.idempotencyKey]);
          return {
            message_type: 'ticket.result',
            ticket_id: ticketId,
            status: 'recorded',
          };
        },
      },
      ticketId,
    },
  });

  const response = await host.handle(
    request({id: 'recipe-propose-1', kind: 'model.propose_fill', payload: proposeFillPayload}),
  );
  assert.equal(response.ok, true);
  assert.equal(response.kind, 'model.propose_fill');
  assert.equal(response.result.text, '{"slot_subject":"Invented follow-up","slot_category":"review"}');
  assert.equal(response.result.provider, 'synthetic-local');
  assert.equal(Object.hasOwn(response.result, 'ticket'), false);
  assert.deepEqual(ticketCalls, []);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /slot_subject/);
  assert.match(prompts[0], /Invented follow-up/);
  assert.match(prompts[0], /slot_subject must be one of/);
  assert.match(prompts[0], /slot_category must be one of/);
  assert.doesNotMatch(prompts[0], /num_predict/);
  assert.doesNotMatch(prompts[0], /max_tokens/);
  assert.deepEqual(formats[0], {
    type: 'object',
    properties: {
      slot_subject: {type: 'string', enum: ['Invented follow-up']},
      slot_category: {type: 'string', enum: ['review', 'practice']},
    },
    required: ['slot_subject', 'slot_category'],
    additionalProperties: false,
  });
  assert.equal(Object.hasOwn(formats[0].properties.slot_subject, 'enum'), true);
  assert.equal(temperatures[0], 0);

  // Ticket model.infer records a ticket without a second free-form generation.
  // Reply keeps text as '' so callers that require the field still parse it.
  const inferReply = await host.handle(
    request({id: 'recipe-infer-01', kind: 'model.infer', payload: {prompt: RECIPE_PROMPT}}),
  );
  assert.equal(inferReply.ok, true);
  assert.equal(inferReply.kind, 'model.infer');
  assert.equal(inferReply.result.text, '');
  assert.equal(inferReply.result.provider, 'synthetic-local');
  assert.deepEqual(inferReply.result.ticket, {ticket_id: ticketId, status: 'recorded'});
  assert.deepEqual(ticketCalls, [
    ['request', ticketId, 'rt-req:recipe-infer-01'],
    ['ack', ticketId, 'rt-ack:recipe-infer-01'],
  ]);
  // Exactly one model call for the whole propose + ticket run: the proposal.
  assert.equal(prompts.length, 1);
  assert.equal(formats.length, 1);
  assert.equal(temperatures.length, 1);
});

test('proposal plus ticketed model.infer calls the provider exactly once', async () => {
  let inferCalls = 0;
  const provider = {
    id: 'synthetic-local',
    async complete({prompt, format, temperature}) {
      inferCalls += 1;
      assert.equal(typeof prompt, 'string');
      assert.notEqual(format, undefined);
      assert.equal(temperature, 0);
      return {
        text: '{"slot_subject":"Invented follow-up","slot_category":"review"}',
        provider: 'synthetic-local',
      };
    },
  };
  const ticketId = 'synth-ticket-openemr-lab-001';
  const host = createRuntimeHost({
    ...quiet,
    provider,
    ticket: {
      transport: {
        async requestTicket(input) {
          return {
            message_type: 'ticket.deliver',
            ticket_id: ticketId,
            idempotency_key: input.idempotencyKey,
          };
        },
        async acknowledgeTicket() {
          return {
            message_type: 'ticket.result',
            ticket_id: ticketId,
            status: 'recorded',
          };
        },
      },
      ticketId,
    },
  });

  const propose = await host.handle(
    request({id: 'count-propose-1', kind: 'model.propose_fill', payload: proposeFillPayload}),
  );
  assert.equal(propose.ok, true);
  assert.equal(inferCalls, 1);

  const ticketed = await host.handle(
    request({id: 'count-ticket-01', kind: 'model.infer', payload: {prompt: RECIPE_PROMPT}}),
  );
  assert.equal(ticketed.ok, true);
  assert.equal(ticketed.result.text, '');
  assert.deepEqual(ticketed.result.ticket, {ticket_id: ticketId, status: 'recorded'});
  // Mutation kill: if the ticket path called complete again, inferCalls would be 2.
  assert.equal(inferCalls, 1);
});

test('ticket hand-off refuses the stub provider (bad_config)', () => {
  const ticketId = 'synth-ticket-openemr-lab-001';
  const transport = {
    async requestTicket() {
      assert.fail('stub must never request a ticket');
    },
    async acknowledgeTicket() {
      assert.fail('stub must never acknowledge a ticket');
    },
  };
  assert.throws(
    () => createRuntimeHost({
      pairingEnabled: true,
      provider: createStubModelProvider(),
      ticket: {transport, ticketId},
    }),
    {code: 'bad_config'},
  );
});

test('ticketed model.infer refuses a request id that cannot key a ticket', async () => {
  let inferCalls = 0;
  const provider = {
    id: 'synthetic-local',
    async complete() {
      inferCalls += 1;
      return {text: 'should-not-run', provider: 'synthetic-local'};
    },
  };
  const ticketId = 'synth-ticket-openemr-lab-001';
  const ticketCalls = [];
  const host = createRuntimeHost({
    ...quiet,
    provider,
    ticket: {
      transport: {
        async requestTicket(input) {
          ticketCalls.push(input);
          return {
            message_type: 'ticket.deliver',
            ticket_id: ticketId,
            idempotency_key: input.idempotencyKey,
          };
        },
        async acknowledgeTicket() {
          return {
            message_type: 'ticket.result',
            ticket_id: ticketId,
            status: 'recorded',
          };
        },
      },
      ticketId,
    },
  });
  const reply = await host.handle(
    request({id: 'dotted.request.id', kind: 'model.infer', payload: {prompt: RECIPE_PROMPT}}),
  );
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, 'bad_request');
  assert.equal(inferCalls, 0);
  assert.deepEqual(ticketCalls, []);
});

test('non-ticket model.infer still runs free-form generation unchanged', async () => {
  const prompts = [];
  const provider = {
    id: 'synthetic-local',
    async complete({prompt, format, temperature}) {
      prompts.push({prompt, format, temperature});
      return {text: 'synthetic-free-form-ok', provider: 'synthetic-local'};
    },
  };
  const host = createRuntimeHost({...quiet, provider});
  const reply = await host.handle(
    request({id: 'free-infer-01', kind: 'model.infer', payload: {prompt: RECIPE_PROMPT}}),
  );
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.result, {text: 'synthetic-free-form-ok', provider: 'synthetic-local'});
  assert.equal(Object.hasOwn(reply.result, 'ticket'), false);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].prompt, '{"actions":["click"]}');
  assert.equal(prompts[0].format, undefined);
  assert.equal(prompts[0].temperature, undefined);
});

test('watchdog mid-ticket abort uses jobSignal: no ack when memory trips between request and ack', async () => {
  // L2: readMemory trips after requestTicket starts and before acknowledgeTicket.
  // Mutation kill: swapping jobSignal for the relay `signal` at host.mjs:136-139
  // leaves requestTicket's signal un-aborted by the watchdog, so the race below
  // returns a deliver and acknowledgeTicket runs — ackCalls would be > 0.
  const ticketId = 'synth-ticket-openemr-lab-001';
  const requestSeen = Promise.withResolvers();
  let requestSignal = null;
  let ackCalls = 0;
  const host = createRuntimeHost({
    pairingEnabled: true,
    maxInFlight: 2,
    requestTimeoutMs: 5_000,
    maxRssBytes: 10_000,
    maxSwapGrowthBytes: 40,
    pollIntervalMs: 5,
    readMemory() {
      // Quiet until requestTicket has the job signal; then grow swap past the limit.
      if (requestSignal === null) return {rssBytes: 10, swapUsedBytes: 100};
      return {rssBytes: 10, swapUsedBytes: 200};
    },
    provider: {
      id: 'synthetic-local',
      async complete() {
        assert.fail('ticketed model.infer must not call the provider');
      },
    },
    ticket: {
      transport: {
        async requestTicket({signal}) {
          requestSignal = signal;
          requestSeen.resolve();
          await Promise.race([
            new Promise((resolve) => {
              if (signal?.aborted) {
                resolve();
                return;
              }
              signal.addEventListener('abort', () => resolve(), {once: true});
            }),
            new Promise((resolve) => setTimeout(resolve, 200)),
          ]);
          if (signal?.aborted) {
            const error = signal.reason ?? new Error('ticket request aborted');
            error.name = error.name || 'AbortError';
            throw error;
          }
          return {
            message_type: 'ticket.deliver',
            ticket_id: ticketId,
            idempotency_key: 'rt-req:watch-ticket-01',
          };
        },
        async acknowledgeTicket() {
          ackCalls += 1;
          return {
            message_type: 'ticket.result',
            ticket_id: ticketId,
            status: 'recorded',
          };
        },
      },
      ticketId,
    },
  });

  const responsePromise = host.handle(
    request({id: 'watch-ticket-01', kind: 'model.infer', payload: {prompt: RECIPE_PROMPT}}),
  );
  await requestSeen.promise;
  const response = await responsePromise;
  assert.equal(response.ok, false);
  assert.equal(response.error.code, 'swap_growth');
  assert.equal(ackCalls, 0);
  assert.equal(requestSignal?.aborted, true);
});

test('ProposeFillPrompt formatSchema enums match the allowed draft and carry no output cap', () => {
  const schema = ProposeFillPrompt.formatSchema(proposeFillPayload);
  assert.deepEqual(schema.properties.slot_subject.enum, ['Invented follow-up']);
  assert.deepEqual(schema.properties.slot_category.enum, ['review', 'practice']);
  const encoded = JSON.stringify(schema);
  assert.equal(encoded.includes('num_predict'), false);
  assert.equal(encoded.includes('max_tokens'), false);
  const prompt = ProposeFillPrompt.build(proposeFillPayload);
  assert.match(prompt, /slot_subject must be one of: \["Invented follow-up"\]/);
  assert.match(prompt, /slot_category must be one of: \["review","practice"\]/);
});

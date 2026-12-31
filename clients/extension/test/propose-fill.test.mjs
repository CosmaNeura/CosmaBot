/**
 * CB-PROTO-1: strict laptop propose-fill answer check and local approval path.
 * Invented form and synthetic draft only. No Clerk, no /workspace/synthetic-fill.
 */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {attachApprovalPanel, startLaptopProposalPanelRefresh} from '../src/approval/panel.mjs';
import {createFillWorker, FillRpcLog, LAPTOP_FILL_RPC_TIMEOUT_MS} from '../src/approval/worker.mjs';
import {isDesktopPairingEnabled} from '../src/desktop-pairing.mjs';
import {
  ProposeFillAnswer,
  SYNTHETIC_FILL_DRAFT,
  createProposeFillRelay,
  isProposeFillReply,
} from '../src/recipes/propose-fill.mjs';
import {isTicketedReply} from '../src/recipes/host-relay.mjs';
import {parseHtml} from './dom-mock.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const GOOD = '{"slot_subject":"Invented follow-up","slot_category":"review"}';
const GOOD_PRACTICE = '{"slot_subject":"Invented follow-up","slot_category":"practice"}';

test('good answer: both fields, allowed values', () => {
  for (const text of [GOOD, GOOD_PRACTICE, `  ${GOOD}\n`]) {
    const parsed = ProposeFillAnswer.parse(text);
    assert.equal(parsed.ok, true, text);
    assert.equal(parsed.values.slot_subject, 'Invented follow-up');
    assert.ok(SYNTHETIC_FILL_DRAFT.slot_category.includes(parsed.values.slot_category));
  }
});

test('bad answer: not JSON or extra text around the JSON is No proposal', () => {
  for (const text of [
    '',
    '   ',
    null,
    undefined,
    'not json',
    `${GOOD} trailing`,
    `leading ${GOOD}`,
    `\`\`\`json\n${GOOD}\n\`\`\``,
    '{"slot_subject":"Invented follow-up"}',
  ]) {
    assert.equal(ProposeFillAnswer.parse(text).ok, false, String(text));
  }
});

test('unknown field is refused', () => {
  assert.equal(ProposeFillAnswer.parse(JSON.stringify({
    slot_subject: 'Invented follow-up',
    slot_category: 'review',
    slot_notes: 'extra',
  })).ok, false);
  assert.equal(ProposeFillAnswer.parse(JSON.stringify({
    Subject: 'Invented follow-up',
    Category: 'review',
  })).ok, false);
});

test('value not in the draft, including Category other than review or practice', () => {
  assert.equal(ProposeFillAnswer.parse(JSON.stringify({
    slot_subject: 'Invented follow-up',
    slot_category: 'urgent',
  })).ok, false);
  assert.equal(ProposeFillAnswer.parse(JSON.stringify({
    slot_subject: 'Other subject',
    slot_category: 'review',
  })).ok, false);
  assert.equal(ProposeFillAnswer.allowsEdit('slot_category', 'urgent'), false);
  assert.equal(ProposeFillAnswer.allowsEdit('slot_category', 'review'), true);
});

test('propose-fill reply shape never counts as a ticketed reply', () => {
  const propose = {
    version: 1,
    id: 'recipe-id-01',
    ok: true,
    kind: 'model.propose_fill',
    result: {text: GOOD, provider: 'synthetic-local'},
  };
  assert.equal(isProposeFillReply(propose, 'recipe-id-01'), true);
  assert.equal(isTicketedReply(propose, 'recipe-id-01'), false);
  const ticketed = {
    version: 1,
    id: 'recipe-id-01',
    ok: true,
    kind: 'model.infer',
    result: {
      text: 'ok',
      provider: 'synthetic-local',
      ticket: {ticket_id: 't', status: 'recorded'},
    },
  };
  assert.equal(isTicketedReply(ticketed, 'recipe-id-01'), true);
  assert.equal(isProposeFillReply(ticketed, 'recipe-id-01'), false);
});

function mockElement() {
  const handlers = {};
  return {
    handlers, children: [], hidden: false, disabled: false, textContent: '',
    addEventListener(name, listener) { handlers[name] = listener; },
    append(...children) { this.children.push(...children); },
    replaceChildren() { this.children.length = 0; },
    setAttribute() {},
    querySelector() { return this.children.find((child) => child.tagName === 'input') ?? null; },
  };
}

test('panel shows a good proposal and laptop open button text', async () => {
  const controls = Object.fromEntries(
    ['open', 'approve', 'edit', 'save', 'reject', 'retry', 'pause', 'takeover', 'kill']
      .map((fill) => [fill, {...mockElement(), dataset: {fill}}]),
  );
  const fields = mockElement();
  const status = mockElement();
  const section = {
    hidden: true,
    querySelector: (selector) => (selector === '#fill-fields' ? fields : status),
    querySelectorAll: () => Object.values(controls),
  };
  const draft = {
    revisionId: 'laptop-rev-1',
    payloadHash: 'laptop-hash-1',
    path: 'laptop',
    fields: [
      {target: 'Subject', before: '', after: 'Invented follow-up', source: 'Laptop model'},
      {target: 'Category', before: '', after: 'review', source: 'Laptop model'},
    ],
  };
  const refresh = attachApprovalPanel(
    {querySelector: () => section, createElement: (tag) => ({...mockElement(), tagName: tag})},
    async (message) => {
      if (message.action === 'probe') return {state: 'ready', draft, path: 'laptop'};
      return {state: 'refused', path: 'laptop'};
    },
  );
  await refresh();
  assert.equal(section.hidden, false);
  assert.equal(status.textContent, 'Review the proposed fill.');
  assert.equal(controls.open.textContent, 'Open the form to fill');
  assert.equal(controls.approve.hidden, false);
  assert.equal(fields.children.length, 2);
});

test('panel shows No proposal for a refused answer and does not offer approve', async () => {
  const controls = Object.fromEntries(
    ['open', 'approve', 'edit', 'save', 'reject', 'retry', 'pause', 'takeover', 'kill']
      .map((fill) => [fill, {...mockElement(), dataset: {fill}}]),
  );
  const fields = mockElement();
  const status = mockElement();
  const section = {
    hidden: true,
    querySelector: (selector) => (selector === '#fill-fields' ? fields : status),
    querySelectorAll: () => Object.values(controls),
  };
  const refresh = attachApprovalPanel(
    {querySelector: () => section, createElement: mockElement},
    async () => ({state: 'no_proposal', draft: null, path: 'laptop'}),
  );
  await refresh();
  assert.equal(status.textContent, 'No proposal');
  assert.equal(controls.approve.hidden, true);
  assert.equal(fields.children.length, 0);
});

function laptopWorkerHarness({
  modelAfter = null,
  runResult = 'succeeded',
  runDelayMs = 0,
  observeBeforeDelayMs = 0,
  observeAfterDelayMs = 0,
  neverReplyTo = null,
  rpcTimeout = 50,
  fillRpcTimeout = 50,
  logLines = null,
  api = async () => assert.fail('laptop path must not call /workspace/synthetic-fill'),
} = {}) {
  const sender = {panel: true};
  const values = {};
  const commands = [];
  let reply;
  let subject = '';
  let category = '';
  let afterFill = false;
  const observation = () => ({
    document: 'a'.repeat(32),
    encounter: {patient_id: '92001', visit_id: '91001', encounter_id: 'synth-fill-encounter'},
    before: {slot_subject: subject, slot_category: category},
    script_digest: null,
  });
  const worker = createFillWorker({
    extensionOrigin: 'chrome-extension://invented',
    extensionId: 'invented',
    laptopPath: true,
    rpcTimeout,
    fillRpcTimeout,
    log: logLines ? (line) => logLines.push(line) : undefined,
    allowedPanel: (candidate) => candidate?.panel === true,
    tabs: {create: async () => ({id: 17}), update: async () => {}},
    storage: {
      get: async () => values,
      set: async (data) => Object.assign(values, data),
      remove: async (key) => { delete values[key]; },
    },
    api,
  });
  const respond = (message, result, delayMs = 0) => {
    const send = () => reply({id: message.id, result});
    if (delayMs > 0) setTimeout(send, delayMs);
    else send();
  };
  const port = {
    name: 'synthetic-fill-fixture',
    sender: {
      id: 'invented',
      url: 'chrome-extension://invented/fill-fixture.html',
      frameId: 0,
      tab: {id: 17},
    },
    onMessage: {addListener: (listener) => { reply = listener; }},
    onDisconnect: {addListener() {}},
    postMessage(message) {
      commands.push(message.command);
      if (message.command === 'observe') {
        // neverReplyTo observe: silence post-fill read-back only (pre-fill still answers).
        if (neverReplyTo?.has('observe') && afterFill) return;
        // observeBeforeDelayMs slows only the first pre-fill observe (no draft).
        // The draft-check observe stays fast so a short rpcTimeout refuse is isolated.
        let delay = 0;
        if (afterFill) delay = observeAfterDelayMs;
        else if (!message.draft) delay = observeBeforeDelayMs;
        respond(message, observation(), delay);
        return;
      }
      if (message.command === 'run') {
        if (neverReplyTo?.has('run')) return;
        const apply = () => {
          if (runResult === 'succeeded') {
            const intentFields = message.grant.intent.fields;
            subject = modelAfter?.slot_subject ?? intentFields.find((f) => f.slot === 'slot_subject').after;
            category = modelAfter?.slot_category ?? intentFields.find((f) => f.slot === 'slot_category').after;
            afterFill = true;
          }
          reply({id: message.id, result: runResult});
        };
        if (runDelayMs > 0) setTimeout(apply, runDelayMs);
        else apply();
        return;
      }
      if (message.command === 'pause' || message.command === 'kill') {
        /* no reply id */
      }
    },
  };
  return {worker, port, sender, commands, values, getFields: () => ({subject, category})};
}

test('laptop path: good proposal shown, approve fills, read-back match', async () => {
  const h = laptopWorkerHarness();
  assert.equal((await h.worker.request({action: 'probe'}, h.sender)).state, 'available');
  assert.equal((await h.worker.request({action: 'open'}, h.sender)).state, 'fixture_open');
  h.worker.connect(h.port);
  await h.worker.acceptLaptopProposal({
    state: 'ok',
    values: {slot_subject: 'Invented follow-up', slot_category: 'review'},
  });
  const ready = await h.worker.request({action: 'probe'}, h.sender);
  assert.equal(ready.state, 'ready');
  assert.equal(ready.path, 'laptop');
  assert.equal(ready.draft.fields[0].after, 'Invented follow-up');
  assert.equal(ready.draft.fields[1].after, 'review');
  const approved = await h.worker.request({
    action: 'approve',
    revisionId: ready.draft.revisionId,
    payloadHash: ready.draft.payloadHash,
  }, h.sender);
  assert.equal(approved.state, 'matched');
  assert.equal(approved.path, 'laptop');
  assert.equal(h.getFields().subject, 'Invented follow-up');
  assert.equal(h.getFields().category, 'review');
  assert.ok(h.commands.includes('run'));
});

test('laptop path: read-back mismatch says Does not match', async () => {
  const h = laptopWorkerHarness({
    modelAfter: {slot_subject: 'Invented follow-up', slot_category: 'practice'},
  });
  await h.worker.request({action: 'open'}, h.sender);
  h.worker.connect(h.port);
  await h.worker.acceptLaptopProposal({
    state: 'ok',
    values: {slot_subject: 'Invented follow-up', slot_category: 'review'},
  });
  const ready = await h.worker.request({action: 'probe'}, h.sender);
  const approved = await h.worker.request({
    action: 'approve',
    revisionId: ready.draft.revisionId,
    payloadHash: ready.draft.payloadHash,
  }, h.sender);
  assert.equal(approved.state, 'mismatch');
  assert.equal(approved.draft.fields[1].after, 'practice');
});

test('laptop path: bad proposal is No proposal and fills nothing', async () => {
  const h = laptopWorkerHarness();
  await h.worker.request({action: 'open'}, h.sender);
  h.worker.connect(h.port);
  await h.worker.acceptLaptopProposal({state: 'no_proposal'});
  const probed = await h.worker.request({action: 'probe'}, h.sender);
  assert.equal(probed.state, 'no_proposal');
  assert.equal(probed.draft, null);
  assert.equal(h.getFields().subject, '');
  assert.ok(!h.commands.includes('run'));
});

test('laptop path never falls back to the fixed local-server proposal', async () => {
  let apiCalls = 0;
  const h = laptopWorkerHarness({
    api: async () => {
      apiCalls += 1;
      return {
        state: 'ready',
        draft: {
          revisionId: 'server-rev',
          payloadHash: 'server-hash',
          fields: [
            {slot: 'slot_subject', target: 'Subject', before: '', after: 'Invented follow-up', source: 'Invented proposal'},
            {slot: 'slot_category', target: 'Category', before: '', after: 'review', source: 'Invented proposal'},
          ],
        },
      };
    },
  });
  await h.worker.acceptLaptopProposal({state: 'host_error'});
  const probed = await h.worker.request({action: 'probe'}, h.sender);
  assert.equal(probed.state, 'no_proposal');
  assert.equal(apiCalls, 0);
  await h.worker.request({action: 'open'}, h.sender);
  assert.equal(apiCalls, 0);
});

test('laptop path: kill during a pending proposal clears the draft', async () => {
  const h = laptopWorkerHarness();
  const killed = await h.worker.request({action: 'kill'}, h.sender);
  assert.equal(killed.state, 'killed');
  await h.worker.acceptLaptopProposal({
    state: 'ok',
    values: {slot_subject: 'Invented follow-up', slot_category: 'review'},
  });
  const probed = await h.worker.request({action: 'probe'}, h.sender);
  assert.equal(probed.state, 'killed');
  assert.equal(probed.draft, null);
});

test('laptop path: pause during proposal clears the draft', async () => {
  const h = laptopWorkerHarness();
  await h.worker.acceptLaptopProposal({
    state: 'ok',
    values: {slot_subject: 'Invented follow-up', slot_category: 'review'},
  });
  assert.equal((await h.worker.request({action: 'probe'}, h.sender)).state, 'ready');
  assert.equal((await h.worker.request({action: 'pause'}, h.sender)).state, 'paused');
  assert.equal((await h.worker.request({action: 'probe'}, h.sender)).draft, null);
});

test('laptop path: pause or take over holds through halted and ok proposals', async () => {
  for (const action of ['pause', 'takeover']) {
    const h = laptopWorkerHarness();
    const held = action === 'pause' ? 'paused' : 'manual';
    assert.equal((await h.worker.request({action}, h.sender)).state, held);
    assert.equal(h.worker.halted(), true);
    await h.worker.acceptLaptopProposal({state: 'halted'});
    assert.equal((await h.worker.request({action: 'probe'}, h.sender)).state, held);
    assert.equal(h.worker.halted(), true);
    await h.worker.acceptLaptopProposal({
      state: 'ok',
      values: {slot_subject: 'Invented follow-up', slot_category: 'review'},
    });
    const probed = await h.worker.request({action: 'probe'}, h.sender);
    assert.equal(probed.state, held, action);
    assert.equal(probed.draft, null, action);
    assert.equal(h.worker.halted(), true, action);
  }
});

test('laptop path: opening the form restores ready so Approve fills after a refused approve', async () => {
  const h = laptopWorkerHarness();
  await h.worker.acceptLaptopProposal({
    state: 'ok',
    values: {slot_subject: 'Invented follow-up', slot_category: 'review'},
  });
  const beforeOpen = await h.worker.request({action: 'probe'}, h.sender);
  assert.equal(beforeOpen.state, 'ready');
  const refused = await h.worker.request({
    action: 'approve',
    revisionId: beforeOpen.draft.revisionId,
    payloadHash: beforeOpen.draft.payloadHash,
  }, h.sender);
  assert.equal(refused.state, 'refused');
  const opened = await h.worker.request({action: 'open'}, h.sender);
  assert.equal(opened.state, 'ready');
  h.worker.connect(h.port);
  const ready = await h.worker.request({action: 'probe'}, h.sender);
  assert.equal(ready.state, 'ready');
  const approved = await h.worker.request({
    action: 'approve',
    revisionId: ready.draft.revisionId,
    payloadHash: ready.draft.payloadHash,
  }, h.sender);
  assert.equal(approved.state, 'matched');
  assert.equal(h.getFields().subject, 'Invented follow-up');
});

test('laptop path: edit outside the draft list refuses and fills nothing', async () => {
  const h = laptopWorkerHarness();
  await h.worker.request({action: 'open'}, h.sender);
  h.worker.connect(h.port);
  await h.worker.acceptLaptopProposal({
    state: 'ok',
    values: {slot_subject: 'Invented follow-up', slot_category: 'review'},
  });
  const ready = await h.worker.request({action: 'probe'}, h.sender);
  const edited = await h.worker.request({
    action: 'save',
    revisionId: ready.draft.revisionId,
    payloadHash: ready.draft.payloadHash,
    values: ['Invented follow-up', 'urgent'],
  }, h.sender);
  assert.equal(edited.state, 'refused');
  assert.equal(edited.draft, null);
  assert.ok(!h.commands.includes('run'));
});

test('pairing off: propose-fill relay is disabled', async () => {
  const runtime = {connectNative() { assert.fail('must not connect'); }};
  const relay = createProposeFillRelay({
    runtime,
    enabled: false,
    isHalted: () => false,
  });
  assert.deepEqual(await relay.sendProposal({}, 'recipe01'), {state: 'disabled'});
});

test('pairing off: panel load does not probe or listen for laptop proposals', () => {
  let probes = 0;
  let listeners = 0;
  const refresh = () => { probes += 1; };
  const storage = {
    session: {
      onChanged: {
        addListener() { listeners += 1; },
      },
    },
  };
  assert.equal(startLaptopProposalPanelRefresh(refresh, storage, false), false);
  assert.equal(startLaptopProposalPanelRefresh(refresh, storage, undefined), false);
  assert.equal(probes, 0);
  assert.equal(listeners, 0);
  assert.equal(startLaptopProposalPanelRefresh(refresh, storage, true), true);
  assert.equal(probes, 1);
  assert.equal(listeners, 1);
});

test('importing panel.mjs without the desktop pairing define does not throw or arm laptop refresh', async () => {
  assert.equal(isDesktopPairingEnabled(), false);
  // Same minimal shell the web flow-check uses: no fill-approval section, so
  // attachApprovalPanel is a no-op and only the pairing gate is under test.
  const shell = [
    '<p id="status" role="status"></p><pre id="prep"></pre><button id="copy"></button>',
    '<form id="signin"></form><input id="identifier"><input id="password">',
    '<button id="connect"></button><button id="read"></button><button id="signout"></button>',
  ].join('');
  const doc = parseHtml(`<body>${shell}</body>`);
  const ensureListener = (el) => {
    if (el && !el.addEventListener) {
      el.addEventListener = () => {};
      el.removeEventListener = () => {};
    }
    for (const child of el?.children || []) ensureListener(child);
  };
  ensureListener(doc.body || doc);
  for (const id of ['signin', 'connect', 'read', 'signout', 'copy']) {
    ensureListener(doc.querySelector(`#${id}`));
  }
  const previousDocument = globalThis.document;
  const previousChrome = globalThis.chrome;
  const messages = [];
  let listeners = 0;
  globalThis.document = doc;
  globalThis.chrome = {
    runtime: {
      sendMessage: async (message) => {
        messages.push(message);
        // Hold connect/recipes so only the sync load path is under test.
        if (message?.type === 'connect' || message?.type === 'recipes-status') {
          return new Promise(() => {});
        }
        return {state: 'disabled'};
      },
    },
    storage: {
      session: {
        onChanged: {
          addListener() { listeners += 1; },
        },
      },
    },
  };
  try {
    await assert.doesNotReject(() => import('../src/panel.mjs'));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(listeners, 0);
    assert.equal(messages.some((message) => message?.type === 'synthetic-fill' || message?.action === 'probe'), false);
    assert.equal(messages.some((message) => message?.type === 'connect'), true);
  } finally {
    globalThis.document = previousDocument;
    globalThis.chrome = previousChrome;
  }
});

test('identical proposals both refresh the panel to show Approve', async () => {
  const controls = Object.fromEntries(
    ['open', 'approve', 'edit', 'save', 'reject', 'retry', 'pause', 'takeover', 'kill']
      .map((fill) => [fill, {...mockElement(), dataset: {fill}}]),
  );
  const fields = mockElement();
  const status = mockElement();
  const section = {
    hidden: true,
    querySelector: (selector) => (selector === '#fill-fields' ? fields : status),
    querySelectorAll: () => Object.values(controls),
  };
  const draft = {
    revisionId: 'laptop-rev-1',
    payloadHash: 'laptop-hash-1',
    path: 'laptop',
    fields: [
      {target: 'Subject', before: '', after: 'Invented follow-up', source: 'Laptop model'},
      {target: 'Category', before: '', after: 'review', source: 'Laptop model'},
    ],
  };
  let probes = 0;
  const refresh = attachApprovalPanel(
    {querySelector: () => section, createElement: (tag) => ({...mockElement(), tagName: tag})},
    async () => {
      probes += 1;
      return {state: 'ready', draft, path: 'laptop'};
    },
  );
  let onChanged;
  const storage = {
    session: {
      onChanged: {
        addListener(listener) { onChanged = listener; },
      },
    },
  };
  assert.equal(startLaptopProposalPanelRefresh(refresh, storage, true), true);
  await Promise.resolve();
  const first = {state: 'ok', values: {slot_subject: 'Invented follow-up', slot_category: 'review'}, runId: 1};
  const second = {...first, runId: 2};
  onChanged({syntheticFillLaptopProposal: {newValue: first}});
  await Promise.resolve();
  assert.equal(status.textContent, 'Review the proposed fill.');
  assert.equal(controls.approve.hidden, false);
  section.hidden = true;
  status.textContent = '';
  controls.approve.hidden = true;
  onChanged({syntheticFillLaptopProposal: {newValue: second}});
  await Promise.resolve();
  assert.equal(status.textContent, 'Review the proposed fill.');
  assert.equal(controls.approve.hidden, false);
  assert.equal(section.hidden, false);
  assert.ok(probes >= 3);
  assert.notEqual(first.runId, second.runId);
});

test('CB-PROTO-2: slow form reply (~5s) still ends Filled as approved', async () => {
  assert.ok(LAPTOP_FILL_RPC_TIMEOUT_MS > 5000);
  const h = laptopWorkerHarness({
    runDelayMs: 5000,
    fillRpcTimeout: LAPTOP_FILL_RPC_TIMEOUT_MS,
    rpcTimeout: 50,
  });
  await h.worker.request({action: 'open'}, h.sender);
  h.worker.connect(h.port);
  await h.worker.acceptLaptopProposal({
    state: 'ok',
    values: {slot_subject: 'Invented follow-up', slot_category: 'review'},
  });
  const ready = await h.worker.request({action: 'probe'}, h.sender);
  const started = Date.now();
  const approved = await h.worker.request({
    action: 'approve',
    revisionId: ready.draft.revisionId,
    payloadHash: ready.draft.payloadHash,
  }, h.sender);
  const elapsed = Date.now() - started;
  assert.equal(approved.state, 'matched');
  assert.ok(elapsed >= 4500, `expected ~5s fill wait, got ${elapsed}ms`);
  assert.ok(elapsed < LAPTOP_FILL_RPC_TIMEOUT_MS, `bounded by fillRpcTimeout, got ${elapsed}ms`);
  assert.equal(h.getFields().subject, 'Invented follow-up');
});

test('CB-PROTO-2: form that never replies ends interrupted within the fill bound', async () => {
  const fillRpcTimeout = 80;
  const logLines = [];
  const h = laptopWorkerHarness({
    neverReplyTo: new Set(['run']),
    fillRpcTimeout,
    rpcTimeout: 50,
    logLines,
  });
  await h.worker.request({action: 'open'}, h.sender);
  h.worker.connect(h.port);
  await h.worker.acceptLaptopProposal({
    state: 'ok',
    values: {slot_subject: 'Invented follow-up', slot_category: 'review'},
  });
  const ready = await h.worker.request({action: 'probe'}, h.sender);
  const started = Date.now();
  const approved = await h.worker.request({
    action: 'approve',
    revisionId: ready.draft.revisionId,
    payloadHash: ready.draft.payloadHash,
  }, h.sender);
  const elapsed = Date.now() - started;
  assert.equal(approved.state, 'unknown');
  assert.ok(elapsed >= fillRpcTimeout - 20, `waited for fill bound, got ${elapsed}ms`);
  assert.ok(elapsed < fillRpcTimeout + 200, `settled within bound, got ${elapsed}ms`);
  assert.equal(h.getFields().subject, '');
  const requestLog = logLines.find((line) => line.event === 'fill_rpc_request' && line.step === 'fill_run');
  const timeoutLog = logLines.find((line) => line.event === 'fill_rpc_timeout' && line.step === 'fill_run');
  assert.ok(requestLog);
  assert.ok(timeoutLog);
  assert.equal(requestLog.requestId, timeoutLog.requestId);
  assert.equal(typeof timeoutLog.elapsedMs, 'number');
  assert.equal(JSON.stringify(logLines).includes('Invented follow-up'), false);
  assert.equal(FillRpcLog.write('x', {requestId: 1}, () => {}).event, 'x');
});

test('CB-PROTO-2: mismatched read-back is still refused after the longer fill wait', async () => {
  const h = laptopWorkerHarness({
    modelAfter: {slot_subject: 'Invented follow-up', slot_category: 'practice'},
    fillRpcTimeout: 200,
    rpcTimeout: 50,
  });
  await h.worker.request({action: 'open'}, h.sender);
  h.worker.connect(h.port);
  await h.worker.acceptLaptopProposal({
    state: 'ok',
    values: {slot_subject: 'Invented follow-up', slot_category: 'review'},
  });
  const ready = await h.worker.request({action: 'probe'}, h.sender);
  const approved = await h.worker.request({
    action: 'approve',
    revisionId: ready.draft.revisionId,
    payloadHash: ready.draft.payloadHash,
  }, h.sender);
  assert.equal(approved.state, 'mismatch');
  assert.notEqual(approved.state, 'matched');
});

test('CB-PROTO-2: read-back slower than rpcTimeout but under fillRpcTimeout ends matched', async () => {
  // Mutation: put fill_readback back on rpcTimeout → this test fails (unknown, not matched).
  const rpcTimeout = 80;
  const fillRpcTimeout = 400;
  const h = laptopWorkerHarness({
    observeAfterDelayMs: 200,
    rpcTimeout,
    fillRpcTimeout,
  });
  await h.worker.request({action: 'open'}, h.sender);
  h.worker.connect(h.port);
  await h.worker.acceptLaptopProposal({
    state: 'ok',
    values: {slot_subject: 'Invented follow-up', slot_category: 'review'},
  });
  const ready = await h.worker.request({action: 'probe'}, h.sender);
  const started = Date.now();
  const approved = await h.worker.request({
    action: 'approve',
    revisionId: ready.draft.revisionId,
    payloadHash: ready.draft.payloadHash,
  }, h.sender);
  const elapsed = Date.now() - started;
  assert.equal(approved.state, 'matched');
  assert.ok(elapsed >= 180, `waited for slow read-back, got ${elapsed}ms`);
  assert.ok(elapsed < fillRpcTimeout, `under fillRpcTimeout, got ${elapsed}ms`);
  assert.equal(h.getFields().subject, 'Invented follow-up');
});

test('CB-PROTO-2: silent read-back ends unknown with fill_rpc_timeout for fill_readback', async () => {
  // Mutation: silent read-back ending anything but unknown → this test fails.
  const fillRpcTimeout = 80;
  const logLines = [];
  const h = laptopWorkerHarness({
    neverReplyTo: new Set(['observe']),
    fillRpcTimeout,
    rpcTimeout: 50,
    logLines,
  });
  await h.worker.request({action: 'open'}, h.sender);
  h.worker.connect(h.port);
  await h.worker.acceptLaptopProposal({
    state: 'ok',
    values: {slot_subject: 'Invented follow-up', slot_category: 'review'},
  });
  const ready = await h.worker.request({action: 'probe'}, h.sender);
  const approved = await h.worker.request({
    action: 'approve',
    revisionId: ready.draft.revisionId,
    payloadHash: ready.draft.payloadHash,
  }, h.sender);
  assert.equal(approved.state, 'unknown');
  const requestLog = logLines.find((line) => line.event === 'fill_rpc_request' && line.step === 'fill_readback');
  const timeoutLog = logLines.find((line) => line.event === 'fill_rpc_timeout' && line.step === 'fill_readback');
  assert.ok(requestLog);
  assert.ok(timeoutLog);
  assert.equal(requestLog.requestId, timeoutLog.requestId);
  assert.equal(typeof timeoutLog.elapsedMs, 'number');
  assert.equal(JSON.stringify(logLines).includes('Invented follow-up'), false);
});

test('CB-PROTO-2: pre-fill observe slower than rpcTimeout is refused at the short bound', async () => {
  // Mutation: move pre-fill observe onto fillRpcTimeout → approve would match; this fails.
  const rpcTimeout = 80;
  const fillRpcTimeout = 400;
  const h = laptopWorkerHarness({
    observeBeforeDelayMs: 200,
    rpcTimeout,
    fillRpcTimeout,
  });
  await h.worker.request({action: 'open'}, h.sender);
  h.worker.connect(h.port);
  await h.worker.acceptLaptopProposal({
    state: 'ok',
    values: {slot_subject: 'Invented follow-up', slot_category: 'review'},
  });
  const ready = await h.worker.request({action: 'probe'}, h.sender);
  const started = Date.now();
  const approved = await h.worker.request({
    action: 'approve',
    revisionId: ready.draft.revisionId,
    payloadHash: ready.draft.payloadHash,
  }, h.sender);
  const elapsed = Date.now() - started;
  assert.notEqual(approved.state, 'matched');
  assert.equal(h.getFields().subject, '');
  assert.ok(elapsed >= rpcTimeout - 20, `waited for rpcTimeout, got ${elapsed}ms`);
  assert.ok(elapsed < fillRpcTimeout - 50, `must not wait fillRpcTimeout, got ${elapsed}ms`);
});

test('panel shows Filled as approved and Does not match', async () => {
  const controls = Object.fromEntries(
    ['open', 'approve', 'edit', 'save', 'reject', 'retry', 'pause', 'takeover', 'kill']
      .map((fill) => [fill, {...mockElement(), dataset: {fill}}]),
  );
  const fields = mockElement();
  const status = mockElement();
  const section = {
    hidden: true,
    querySelector: (selector) => (selector === '#fill-fields' ? fields : status),
    querySelectorAll: () => Object.values(controls),
  };
  let next = {state: 'matched', draft: null, path: 'laptop'};
  const refresh = attachApprovalPanel(
    {querySelector: () => section, createElement: mockElement},
    async () => next,
  );
  await refresh();
  assert.equal(status.textContent, 'Filled as approved');
  next = {state: 'mismatch', draft: null, path: 'laptop'};
  await refresh();
  assert.equal(status.textContent, 'Does not match');
});

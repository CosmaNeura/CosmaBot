#!/usr/bin/env node
/**
 * Joint E0 egress run for docs/cosmabot/m5-gate-runbook.md. Synthetic data only.
 *
 *   run      extension in Chrome for Testing -> stored recipe -> native host -> local model
 *   control  the same page steps with no extension, to name Chrome's own background traffic
 *   capture  read `tcpdump -k` text and list where the watched processes sent packets
 *   host     (started by `run`) the native runtime host, paired, with the Ollama adapter
 *
 * No product code joins recipe -> host -> model yet (g1-spine-verdict.md, Finding A), so
 * this script makes those handoffs itself. It never downloads or picks a model.
 */
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {copyFile, mkdir, mkdtemp, readFile, readdir, stat, writeFile} from 'node:fs/promises';
import {rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {homedir, tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';

const ROOT = resolve(import.meta.dirname, '../..');
const EXTENSION = join(ROOT, 'clients/extension');
const HOST = join(ROOT, 'clients/desktop/runtime-host');
const FIXTURE_ORIGIN = 'http://127.0.0.1:8765';
const sleep = ms => new Promise(done => setTimeout(done, ms));

/** Invented strings. None may appear in anything Chrome sends or in a stored recipe. */
export const MARKERS = Object.freeze({
  typed_before_consent: 'ZZM5BEFORECONSENT7301',
  typed_recording: 'ZZM5WHILERECORDING7302',
  typed_paused: 'ZZM5WHILEPAUSED7303',
  typed_resumed: 'ZZM5AFTERRESUME7304',
  typed_after_stop: 'ZZM5AFTERSTOP7305',
  typed_after_kill: 'ZZM5AFTERKILL7310',
  password: 'ZZM5PASSWORD7306',
  page_text: 'ZZM5PAGETEXT7307',
});
/** Sent on purpose to the loopback fixture. If the log misses these, it proves nothing. */
export const CONTROLS = Object.freeze({url: 'ZZM5CONTROLURL7308', body: 'ZZM5CONTROLBODY7309'});

/** A marker as plain text, UTF-16, and base64 at each of the three byte alignments. */
export function needles(marker) {
  const list = [Buffer.from(marker), Buffer.from(marker, 'utf16le')];
  for (const pad of [0, 1, 2]) {
    const encoded = Buffer.concat([Buffer.alloc(pad), Buffer.from(marker)]).toString('base64');
    list.push(Buffer.from(encoded.slice(pad ? 4 : 0, -4)));
  }
  return list;
}

export function isLoopbackHost(host) {
  const name = host.replace(/^\[|\]$/g, '').replace(/%.*$/, '').toLowerCase();
  return name === 'localhost' || name === '::1' || name === 'fe80::1' || /^127(\.\d{1,3}){3}$/.test(name);
}

/**
 * The one outside host a sign-in build may talk to: Clerk's development service. Read from the
 * built extension, so it is the host that build really allows. Null for a build without sign-in.
 */
export function clerkHostOf(manifest, apiOrigin) {
  const policy = manifest.content_security_policy.extension_pages;
  const outside = policy.match(/connect-src ([^;]*)/)[1].trim().split(/\s+/).filter(origin => origin !== apiOrigin);
  if (!outside.length) return null;
  const host = outside[0].match(/^https:\/\/([a-z0-9-]+\.clerk\.accounts\.dev)$/)?.[1];
  if (outside.length > 1 || !host) throw new Error('the built extension allows an unexpected outside host');
  return host;
}

/** Every request and every sent byte in a Chrome NetLog taken with capture mode Everything. */
export function readNetLog(log, extensionOrigin, clerkHost = null) {
  const names = Object.fromEntries(Object.entries(log.constants.logEventTypes).map(([k, v]) => [v, k]));
  const search = Object.entries({...MARKERS, ...CONTROLS}).map(([name, value]) => [name, needles(value)]);
  const hosts = {};
  const hits = {};
  const pageOrExtensionRequests = [];
  const ours = [extensionOrigin, FIXTURE_ORIGIN];
  let sentBytes = 0;
  // Clerk traffic is reported as a host and counts. Its addresses and bodies are never kept.
  const clerk = clerkHost && {
    host: clerkHost, requests: 0, bytes_sent: 0, bytes_received: 0, sign_in_seen: false, token_fetch_seen: false,
  };
  const jobHosts = {}; // connect job -> host
  const socketJobs = {}; // socket -> connect job
  for (const event of log.events) {
    const name = names[event.type] ?? 'UNKNOWN';
    const params = event.params ?? {};
    if (typeof params.url === 'string' && /^(https?|wss?):/.test(params.url)) {
      const {hostname, origin: target, pathname} = new URL(params.url);
      if (!isLoopbackHost(hostname)) {
        hosts[hostname] = (hosts[hostname] ?? 0) + 1;
        // The fixture page asks for nothing outside itself, and a content script's requests carry the
        // page's origin. So any such request is a leak, even when its bytes are masked or packed.
        // The one exception is the extension itself, never the page, calling its own Clerk host.
        const from = ours.filter(origin => JSON.stringify(params).includes(origin));
        const expected = clerk && target === `https://${clerkHost}` && !from.includes(FIXTURE_ORIGIN);
        if (from.length && !expected) pageOrExtensionRequests.push(hostname);
        if (expected && name === 'URL_REQUEST_START_JOB') {
          clerk.requests += 1;
          if (params.method === 'POST' && /\/client\/sign_ins$/.test(pathname)) clerk.sign_in_seen = true;
          if (params.method === 'POST' && /\/client\/sessions\/[^/]+\/tokens$/.test(pathname)) clerk.token_fetch_seen = true;
        }
      }
    }
    const source = event.source?.id;
    if (name === 'SOCKET_POOL_CONNECT_JOB_CREATED') {
      jobHosts[source] = params.group_id?.match(/https:\/\/([^/ :]+)/)?.[1];
    }
    if (name === 'SOCKET_ALIVE' && params.source_dependency) socketJobs[source] = params.source_dependency.id;
    if (clerk && jobHosts[socketJobs[source]] === clerkHost) {
      if (name === 'SOCKET_BYTES_SENT') clerk.bytes_sent += params.byte_count ?? 0;
      if (name === 'SOCKET_BYTES_RECEIVED') clerk.bytes_received += params.byte_count ?? 0;
    }
    const haystack = [Buffer.from(JSON.stringify(params))];
    if (/BYTES_SENT$/.test(name)) {
      sentBytes += params.byte_count ?? 0;
      if (typeof params.bytes === 'string') haystack.push(Buffer.from(params.bytes, 'base64'));
    }
    for (const [label, forms] of search) {
      if (haystack.some(part => forms.some(form => part.includes(form)))) {
        (hits[label] ??= new Set()).add(name);
      }
    }
  }
  const found = Object.fromEntries(Object.entries(hits).map(([k, v]) => [k, [...v].sort()]));
  const controls = {
    url: Boolean(found.url),
    body: (found.body ?? []).some(event => /BYTES_SENT$/.test(event)),
  };
  delete found.url;
  delete found.body;
  return {
    events: log.events.length,
    sent_bytes: sentBytes,
    external_hosts: hosts,
    unexpected_requests_by_page_or_extension: pageOrExtensionRequests,
    clerk,
    marker_hits: found,
    controls_seen: controls,
    pass: controls.url && controls.body && log.events.length > 0
      && Object.keys(found).length === 0 && pageOrExtensionRequests.length === 0,
  };
}

/** Summarise `tcpdump -nn -r FILE -k INPSD` text. Unreadable or control-free captures never pass. */
export function readCapture(text, {pids = [], names = ['ollama'], quiet = ['watch-raw'], control = 'curl'} = {}) {
  const flows = {};
  let packets = 0;
  let unattributed = 0;
  for (const line of text.split('\n')) {
    const route = line.match(/\bIP6? (\S+) > (\S+?):(?: |$)/);
    if (!route) continue;
    packets += 1;
    const owners = [...line.matchAll(/\be?proc ([^:(),]+):(\d+)/g)].map(m => [m[1].trim(), Number(m[2])]);
    if (!owners.length) { unattributed += 1; continue; }
    const ends = route.slice(1).map(end => end.replace(/\.\d+$/, ''));
    const outside = ends.some(end => !isLoopbackHost(end));
    const inbound = /[(,]\s*in[,)]/.test(line);
    for (const [name, pid] of new Map(owners.map(owner => [owner.join(':'), owner])).values()) {
      const flow = flows[`${name}:${pid}`] ??= {name, pid, loopback: 0, external: 0, external_ends: []};
      if (!outside) { flow.loopback += 1; continue; }
      flow.external += 1;
      const far = ends[inbound ? 0 : 1]; // the other side only, so this Mac's address stays out
      if (!flow.external_ends.includes(far) && flow.external_ends.length < 20) flow.external_ends.push(far);
    }
  }
  const all = Object.values(flows);
  const named = prefix => all.filter(flow => flow.name.toLowerCase().startsWith(prefix.toLowerCase()));
  // `quiet` processes are watched too, but a healthy one sends no packets at all.
  const watched = new Set([...[...names, ...quiet].flatMap(named), ...all.filter(flow => pids.includes(flow.pid))]);
  const chrome = named('Google Chrome fo');
  const controls = {
    external_control_seen: named(control).some(flow => flow.external > 0),
    every_watched_name_seen: names.every(name => named(name).some(flow => flow.loopback > 0)),
  };
  return {
    packets,
    unattributed_packets: unattributed,
    watched: [...watched],
    // A quiet process leaves no packets. That is fine for speech, so it is listed, not failed.
    watched_pids_with_no_packets: pids.filter(pid => !all.some(flow => flow.pid === pid)),
    chrome_for_testing: chrome,
    controls,
    pass: controls.external_control_seen && controls.every_watched_name_seen
      && [...watched].every(flow => flow.external === 0),
  };
}

const markersIn = text => Object.entries(MARKERS).filter(([, value]) => text.includes(value)).map(([name]) => name);

/** What the watch steps showed. `custody` is null where there is no Mac raw store (dry runs). */
export function judgeWatch({steps, dumpMarkers, fillStates, custody}) {
  const empty = step => step.dom_events === 0 && step.actions === 0;
  const checks = {
    nothing_recorded_before_consent: empty(steps.before_consent),
    recorded_after_consent: steps.recording.actions > 0 && steps.recording.dom_events > 0,
    nothing_recorded_while_paused: steps.paused.state === 'paused' && empty(steps.paused),
    nothing_recorded_after_stop: empty(steps.after_stop),
    recording_stopped_by_kill: steps.before_kill.actions > 0 && steps.after_kill.state === 'paused'
      && empty(steps.after_kill) && steps.after_kill.resume_offered === false,
    // Page text may sit in the local raw store. Typed text may not, even there.
    no_typed_text_in_raw_store: dumpMarkers.every(name => name === 'page_text'),
    fill_locked_out: fillStates.before !== 'killed' && fillStates.stop === 'killed' && fillStates.open_after === 'killed',
    raw_file_encrypted_and_private: custody === null || (custody.files === 1 && custody.bytes > 0
      && custody.mode === '600' && custody.markers.length === 0),
    raw_file_gone_after_stop: custody === null || custody.files_after_stop === 0,
  };
  return {pass: Object.values(checks).every(Boolean), checks};
}

/** Memory limits for the next model try, or null to stop. */
export function nextLimits(attempts) {
  // Product limits first: one cold try, one warm. If the 2 GiB model-memory limit stopped the
  // warm one, try once with it raised, so the egress check still sees a real model reply.
  if (attempts.length < 2) return 'product';
  return attempts.length === 2 && attempts[1].code === 'rss_limit' ? 'raised' : null;
}

export function judgeModel(attempts, refused) {
  return {
    model_replied: attempts.some(attempt => attempt.ok),
    model_replied_within_product_limits: attempts.some(attempt => attempt.ok && attempt.limits === 'product'),
    free_text_prompt_refused: refused.ok === false && refused.error.code === 'bad_request',
  };
}

/** A sign-in build proves nothing about Clerk until sign-in and the token fetch were both logged. */
export function clerkMeasured(clerk) {
  return clerk === null || (clerk.sign_in_seen && clerk.token_fetch_seen && clerk.bytes_sent > 0);
}

/** The joint run passes only when every part ran and every part held. */
export function judgeRun({dry_run, error, watch, recipes, model, chrome_network}) {
  return !error && chrome_network?.pass === true && clerkMeasured(chrome_network.clerk) && watch?.pass === true
    && (dry_run === true || watch.custody !== null)
    && recipes?.stored > 0 && recipes.marker_hits.length === 0
    && model?.model_replied === true && model.free_text_prompt_refused === true;
}

async function serveFixture() {
  const page = await readFile(join(EXTENSION, 'fixture/openemr-watch.html'));
  const server = createServer((request, response) => {
    request.resume();
    if (request.method === 'POST') { response.writeHead(204).end(); return; }
    if (new URL(request.url, FIXTURE_ORIGIN).pathname !== '/openemr-watch.html') {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {'content-type': 'text/html; charset=utf-8'}).end(page);
  });
  server.listen(8765, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

/** Minimal DevTools client: one browser socket, flat sessions. */
async function devtools(url) {
  const socket = new WebSocket(url);
  await once(socket, 'open');
  const pending = new Map();
  let next = 0;
  socket.addEventListener('message', ({data}) => {
    const message = JSON.parse(data);
    const job = pending.get(message.id);
    if (!job) return;
    pending.delete(message.id);
    if (message.error) job.reject(new Error(`${job.method}: ${message.error.message}`));
    else job.resolve(message.result);
  });
  socket.addEventListener('close', () => {
    for (const job of pending.values()) job.reject(new Error(`${job.method}: browser closed`));
    pending.clear();
  });
  return (method, params = {}, sessionId) => new Promise((resolve_, reject) => {
    if (socket.readyState !== WebSocket.OPEN) { reject(new Error(`${method}: browser closed`)); return; }
    const id = ++next;
    // An unanswered call would hang the whole run.
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method}: no reply from Chrome`));
    }, 15_000);
    const settle = done => value => { clearTimeout(timer); done(value); };
    pending.set(id, {method, resolve: settle(resolve_), reject: settle(reject)});
    socket.send(JSON.stringify({id, method, params, sessionId}));
  });
}

async function waitFor(label, check, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await sleep(150);
  }
}

export async function openBrowser({chrome, dist, out, label, watchManifest, headless}) {
  const profile = await mkdtemp(join(tmpdir(), 'cosmabot-m5-'));
  if (watchManifest) {
    await mkdir(join(profile, 'NativeMessagingHosts'), {recursive: true});
    await copyFile(watchManifest, join(profile, 'NativeMessagingHosts/com.cosmasos.watch_raw.json'));
  }
  const netlog = join(out, 'raw', `${label}-netlog.json`);
  const child = spawn(chrome, [
    `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run',
    '--no-default-browser-check', '--disable-quic', `--log-net-log=${netlog}`,
    '--net-log-capture-mode=Everything', '--window-size=1200,900',
    ...(dist ? [`--load-extension=${dist}`, `--disable-extensions-except=${dist}`] : ['--disable-extensions']),
    ...(headless ? ['--headless=new', '--no-sandbox'] : []),
    'about:blank',
  ], {stdio: 'ignore'});
  const running = () => child.exitCode === null && child.signalCode === null;
  // After a sign-in the log and the profile hold that account's password and tokens. So both go on
  // every way out, and Chrome with them. Only SIGKILL skips this; the runbook's shell trap covers it.
  const wipe = () => {
    if (running()) child.kill('SIGKILL');
    rmSync(netlog, {force: true});
    rmSync(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
  };
  process.on('exit', wipe);
  for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]]) {
    process.on(signal, () => process.exit(code));
  }
  const [port, path] = await waitFor('Chrome', async () => {
    if (child.exitCode !== null) throw new Error(`Chrome exited with ${child.exitCode}`);
    const text = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
    return text.includes('\n') && text.trim().split('\n');
  }, 30_000);
  const send = await devtools(`ws://127.0.0.1:${port}${path}`);
  return {
    send,
    async close() {
      try {
        if (!running()) throw new Error('Chrome crashed during the run');
        const gone = once(child, 'exit');
        await send('Browser.close').catch(() => {});
        const stop = setTimeout(() => child.kill('SIGKILL'), 20_000);
        await gone;
        clearTimeout(stop);
        // Chrome finishes the log only on a clean exit; a cut-off log fails to parse here.
        return JSON.parse(await readFile(netlog, 'utf8'));
      } finally {
        wipe();
      }
    },
  };
}

async function openPage(send, url) {
  const {targetId} = await send('Target.createTarget', {url});
  const {sessionId} = await send('Target.attachToTarget', {targetId, flatten: true});
  const call = (method, params) => send(method, params, sessionId);
  const evaluate = async expression => {
    const reply = await call('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true, userGesture: true});
    if (reply.exceptionDetails) throw new Error(`page script failed: ${reply.exceptionDetails.text}`);
    return reply.result.value;
  };
  await call('Page.bringToFront');
  await call('Emulation.setFocusEmulationEnabled', {enabled: true});
  await waitFor('the page', () => evaluate(
    `document.readyState === 'complete' && location.href === ${JSON.stringify(url)}`).catch(() => false));

  /** Search the full tree, closed shadow roots included, for an attribute value. */
  async function find(attribute, value) {
    const {root} = await call('DOM.getDocument', {depth: -1, pierce: true});
    const stack = [root];
    while (stack.length) {
      const node = stack.pop();
      const list = node.attributes ?? [];
      for (let i = 0; i < list.length; i += 2) if (list[i] === attribute && list[i + 1] === value) return node;
      stack.push(...(node.children ?? []), ...(node.shadowRoots ?? []));
    }
    return null;
  }
  /** A real (trusted) mouse click, which is the only kind the banner accepts. */
  async function click(attribute, value) {
    const node = await waitFor(`${attribute}=${value}`, () => find(attribute, value));
    await call('DOM.scrollIntoViewIfNeeded', {nodeId: node.nodeId});
    const {model} = await call('DOM.getBoxModel', {nodeId: node.nodeId});
    const [x1, y1, , , x2, y2] = model.content;
    const at = {x: (x1 + x2) / 2, y: (y1 + y2) / 2, button: 'left', clickCount: 1};
    await call('Input.dispatchMouseEvent', {type: 'mousePressed', ...at});
    await call('Input.dispatchMouseEvent', {type: 'mouseReleased', ...at});
    await sleep(400);
  }
  async function type(id, text) {
    await click('id', id);
    await evaluate(`document.getElementById(${JSON.stringify(id)}).select()`); // replace, not insert
    for (const key of text) {
      await call('Input.dispatchKeyEvent', {type: 'keyDown', key, text: key});
      await call('Input.dispatchKeyEvent', {type: 'keyUp', key});
    }
    await sleep(600);
    if (await evaluate(`document.getElementById(${JSON.stringify(id)}).value === ${JSON.stringify(text)}`) !== true) {
      throw new Error(`typing into #${id} did not work`);
    }
  }
  return {targetId, evaluate, click, find, type, front: () => call('Page.bringToFront')};
}

async function preparePage(send) {
  const page = await openPage(send, `${FIXTURE_ORIGIN}/openemr-watch.html?control=${CONTROLS.url}`);
  await page.evaluate(`document.getElementById('help').textContent = ${JSON.stringify(MARKERS.page_text)}`);
  await page.evaluate(`fetch('/control', {method: 'POST', body: ${JSON.stringify(CONTROLS.body)}}).then(() => true)`);
  return page;
}

/** Consent, pause, resume and stop, each checked by what the worker actually holds. */
async function recordSession(send, extensionId) {
  const page = await preparePage(send);
  const {targetInfos} = await waitFor('the extension worker', async () => {
    const targets = await send('Target.getTargets');
    return targets.targetInfos.some(t => t.type === 'service_worker' && t.url.includes(extensionId)) && targets;
  });
  const worker = targetInfos.find(t => t.type === 'service_worker' && t.url.includes(extensionId));
  const {sessionId} = await send('Target.attachToTarget', {targetId: worker.targetId, flatten: true});
  const inWorker = async expression => {
    const reply = await send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true}, sessionId);
    if (reply.exceptionDetails) throw new Error('extension worker script failed');
    return reply.result.value;
  };
  const dumps = [];
  const dump = async () => {
    const text = await inWorker(`(async () => {
      const tabs = await chrome.tabs.query({url: '${FIXTURE_ORIGIN}/*'});
      return JSON.stringify(await globalThis.__cosmabotWatchDump(tabs[0].id, '${FIXTURE_ORIGIN}'));
    })()`);
    dumps.push(text);
    const {state, rr, acts} = JSON.parse(text);
    return {state, dom_events: rr.length, actions: acts.length};
  };
  const banner = async id => Boolean(await page.find('data-cosmabot-watch', id));

  const store = join(homedir(), 'Library/Application Support/com.cosmasos.watch-raw');
  const rawFiles = async () => (await readdir(store).catch(() => [])).filter(name => /^[0-9A-F-]{36}$/.test(name));
  const mac = process.platform === 'darwin';
  const older = mac ? await rawFiles() : [];
  const newFiles = async () => (await rawFiles()).filter(name => !older.includes(name));

  const steps = {};
  await waitFor('the consent banner', () => banner('accept'));
  await page.type('q', MARKERS.typed_before_consent);
  steps.before_consent = await dump();
  await page.click('data-cosmabot-watch', 'accept');
  await waitFor('recording', () => banner('pause')).catch(() => {
    throw new Error('recording did not start: is the Mac watch host installed and the Keychain unlocked?');
  });
  await page.type('q', MARKERS.typed_recording);
  await page.type('secret', MARKERS.password);
  let custody = null;
  if (mac) {
    const files = await newFiles(); // read before the dump, which empties the file
    const bytes = files.length ? await readFile(join(store, files[0])) : Buffer.alloc(0);
    const mode = files.length ? ((await stat(join(store, files[0]))).mode & 0o777).toString(8) : null;
    custody = {files: files.length, bytes: bytes.length, mode, markers: markersIn(bytes.toString('latin1'))};
  }
  steps.recording = await dump();
  await page.click('data-cosmabot-watch', 'pause');
  await waitFor('paused', () => banner('resume'));
  steps.at_pause = await dump(); // drains the Pause click itself
  await page.type('q', MARKERS.typed_paused);
  await page.click('id', 'search-btn');
  steps.paused = await dump();
  await page.click('data-cosmabot-watch', 'resume');
  await waitFor('recording again', () => banner('pause'));
  // Each dump above emptied the raw store, so the recipe is made from what follows. The
  // password goes in again, with no dump before Stop, so the recipe check can miss it only if
  // the product dropped it.
  await page.type('q', MARKERS.typed_resumed);
  await page.type('secret', MARKERS.password);
  await page.click('id', 'search-btn');
  await page.click('data-cosmabot-watch', 'stop'); // the watch-mode kill switch
  await waitFor('stopped', () => banner('accept'));
  if (custody) {
    await waitFor('the raw file to go', async () => (await newFiles()).length === 0, 5_000).catch(() => {});
    custody.files_after_stop = (await newFiles()).length;
  }
  await page.type('q', MARKERS.typed_after_stop);
  await page.click('id', 'nested-btn');
  steps.after_stop = await dump();

  const bytes = await waitFor('the stored recipe', () => inWorker(
    `chrome.storage.local.get('cosmabot_recipe_sqlite_v1').then(r => r.cosmabot_recipe_sqlite_v1 ?? null)`));

  // Record once more, then use the side panel's one kill switch. It must lock fill out and stop
  // this recording too. Each dump empties the store, so this session adds no second recipe.
  const {inPanel, ask} = await openPanel(send, extensionId);
  const fillStates = {before: await ask('probe')};
  await page.front();
  await page.click('data-cosmabot-watch', 'accept');
  await waitFor('recording before the kill', () => banner('pause'));
  await page.type('q', MARKERS.typed_recording);
  await page.click('id', 'search-btn'); // leaving the field is what records the typing
  steps.before_kill = await dump();
  fillStates.stop = await ask('kill');
  // If it never reaches the page, the checks below say so and the rest of the run still counts.
  await waitFor('the kill to reach the page', async () => !await banner('pause'), 5_000).catch(() => {});
  steps.at_kill = await dump(); // drains anything from before the kill
  await page.type('q', MARKERS.typed_after_kill);
  await page.click('id', 'search-btn');
  steps.after_kill = {...await dump(), resume_offered: await banner('resume')};
  fillStates.open_after = await ask('open');
  await page.click('data-cosmabot-watch', 'stop');
  await waitFor('stopped after the kill', () => banner('accept'));
  if (custody) {
    await waitFor('the second raw file to go', async () => (await newFiles()).length === 0, 5_000).catch(() => {});
    custody.files_after_stop += (await newFiles()).length;
  }
  const dumpMarkers = [...new Set(dumps.flatMap(markersIn))];
  return {
    sqlite: Uint8Array.from(bytes),
    inPanel,
    report: {steps, fill_states: fillStates, custody, raw_store_markers: dumpMarkers,
      ...judgeWatch({steps, dumpMarkers, fillStates, custody})},
  };
}

/**
 * Open the real side panel. Its "Stop fill and recording for this session" button is hidden until
 * sign-in, so the caller sends the panel's own messages with `ask`. Stopping a fill in progress is
 * E3 and is not shown here.
 */
async function openPanel(send, extensionId) {
  const url = `chrome-extension://${extensionId}/panel.html`;
  const opener = await openPage(send, url);
  const {targetInfos: before} = await send('Target.getTargets');
  await opener.evaluate('chrome.windows.getCurrent().then(w => chrome.sidePanel.open({windowId: w.id})).then(() => true)');
  const panel = await waitFor('the side panel', async () => (await send('Target.getTargets')).targetInfos
    .find(t => t.url === url && !before.some(old => old.targetId === t.targetId)));
  const {sessionId} = await send('Target.attachToTarget', {targetId: panel.targetId, flatten: true});
  const inPanel = async expression =>
    (await send('Runtime.evaluate', {awaitPromise: true, returnByValue: true, expression}, sessionId)).result.value;
  const ask = async action =>
    (await inPanel(`chrome.runtime.sendMessage({type: 'synthetic-fill', action: '${action}'})`))?.state ?? null;
  // Listen from the start: someone may sign in before they are asked to.
  await waitFor('the sign-in form', () => inPanel(`Boolean(document.querySelector('#signin'))`));
  await inPanel(`document.querySelector('#signin').addEventListener('submit', () => { globalThis.__m5Submitted = true; })`);
  return {inPanel, ask};
}

/**
 * Wait for a person to sign in through the real side panel. This never sees what they type. The
 * panel hides its form once Clerk accepts the sign-in, even with no local Box running.
 */
export async function waitForSignIn(inPanel) {
  console.log('JOHN: sign in now, in the CosmaBot side panel of the open Chrome window. Waiting up to 5 minutes.');
  await waitFor('the sign-in', () => inPanel(`globalThis.__m5Submitted === true
    && document.querySelector('#signin').hidden && !document.querySelector('#status').textContent.startsWith('Working')`),
  300_000);
}

async function readRecipes(sqlite) {
  const {openRecipeStore} = await import(pathToFileURL(join(EXTENSION, 'src/recipes/store.mjs')));
  const {default: initSqlJs} = await import(pathToFileURL(join(EXTENSION, 'node_modules/sql.js/dist/sql-wasm.js')));
  const text = Buffer.from(sqlite);
  const store = await openRecipeStore({
    initSqlJs, persist: {load: async () => sqlite, save: async () => {}},
    wasmBinary: await readFile(join(EXTENSION, 'node_modules/sql.js/dist/sql-wasm.wasm')),
  });
  const recipes = (await store.list()).map(row => row.recipe);
  store.close();
  const hits = Object.entries(MARKERS)
    .filter(([, value]) => needles(value).some(form => text.includes(form))).map(([name]) => name);
  return {recipes, hits};
}

async function memory(url) {
  const {defaultReadMemory} = await import(pathToFileURL(join(HOST, 'watchdog.mjs')));
  const sample = process.platform === 'darwin'
    ? await defaultReadMemory().catch(error => ({error: error.message})) : {error: 'not a Mac'};
  const loaded = await fetch(new URL('/api/ps', url)).then(r => r.json()).catch(() => ({models: []}));
  return {
    ...sample,
    loaded: (loaded.models ?? []).map(m => ({name: m.name, size: m.size, size_vram: m.size_vram})),
  };
}

/** One native-messaging conversation with a freshly started host process. */
async function askHost(messages, args, pids) {
  const {encodeFrame, tryDecodeFrame} = await import(pathToFileURL(join(HOST, 'native-messaging/framing.mjs')));
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'host', ...args],
    {stdio: ['pipe', 'pipe', 'inherit']});
  pids.push(child.pid);
  const replies = [];
  let buffer = Buffer.alloc(0);
  const finished = new Promise((done, reject) => {
    child.on('exit', () => (replies.length === messages.length ? done() : reject(new Error('native host exited early'))));
    child.stdout.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      for (let frame; (frame = tryDecodeFrame(buffer));) {
        buffer = frame.rest;
        replies.push(JSON.parse(frame.body.toString('utf8')));
      }
      // The host drops running work when stdin closes, so close only once all replies are in.
      if (replies.length === messages.length) child.stdin.end();
    });
  });
  child.stdin.write(Buffer.concat(messages.map(message => encodeFrame(message))));
  await finished;
  return replies;
}

async function runModel({recipe, url, dryRun, pids}) {
  const infer = (id, prompt) => ({version: 1, id, kind: 'model.infer', payload: {prompt}});
  const base = ['--ollama-url', url, ...(dryRun ? ['--dry-run'] : [])];
  const attempts = [];
  for (let limits; (limits = nextLimits(attempts));) {
    const before = await memory(url);
    const started = performance.now();
    const [reply] = await askHost([infer('m5-recipe', JSON.stringify(recipe))],
      [...base, ...(limits === 'raised' ? ['--raise-rss-limit'] : [])], pids);
    attempts.push({
      limits, ok: reply.ok, code: reply.error?.code ?? null, reply_characters: reply.result?.text.length ?? 0,
      milliseconds: Math.round(performance.now() - started), memory_before: before, memory_after: await memory(url),
    });
  }
  const [refused] = await askHost([infer('m5-free-text', `Summarise: ${MARKERS.typed_recording}`)], base, pids);
  return {attempts, ...judgeModel(attempts, refused)};
}

async function hostMain(options) {
  const load = path => import(pathToFileURL(join(HOST, path)));
  const [{createRuntimeHost}, {serveStdio}, {createOllamaProvider}] = await Promise.all(
    ['host.mjs', 'native-messaging/session.mjs', 'providers/ollama.mjs'].map(load));
  if (options['dry-run'] && process.platform === 'darwin') throw new Error('--dry-run is not for the Mac');
  process.exit(await serveStdio({
    host: createRuntimeHost({
      pairingEnabled: true,
      provider: createOllamaProvider({baseUrl: options['ollama-url'], modelTag: 'local-runtime'}),
      ...(options['raise-rss-limit'] ? {maxRssBytes: 12 * 1024 ** 3} : {}),
      ...(options['dry-run'] ? {readMemory: () => ({rssBytes: 1, swapUsedBytes: 0})} : {}),
    }),
    stdin: process.stdin, stdout: process.stdout,
  }));
}

async function main() {
  const {values: options, positionals: [mode]} = parseArgs({allowPositionals: true, options: {
    chrome: {type: 'string'}, out: {type: 'string'}, 'ollama-url': {type: 'string', default: 'http://127.0.0.1:11434'},
    'watch-manifest': {type: 'string'}, 'dry-run': {type: 'boolean'}, 'raise-rss-limit': {type: 'boolean'},
    text: {type: 'string'}, 'pids-file': {type: 'string', multiple: true},
  }});
  if (mode === 'host') return hostMain(options);
  if (!options.out) throw new Error('--out is required');
  const out = resolve(options.out);
  const save = (name, value) => writeFile(join(out, name), JSON.stringify(value, null, 2) + '\n');

  if (mode === 'capture') {
    const pids = [];
    for (const file of options['pids-file'] ?? []) {
      pids.push(...(await readFile(file, 'utf8')).split(/\s+/).filter(Boolean).map(Number));
    }
    const report = readCapture(await readFile(options.text, 'utf8'), {pids});
    await save('egress-processes.json', report);
    console.log(`egress-processes: ${report.pass ? 'PASS' : 'NOT PASSED'}`);
    return report.pass ? 0 : 1;
  }
  if (mode !== 'run' && mode !== 'control') throw new Error('mode must be run, control or capture');
  if (!options.chrome) throw new Error('--chrome is required');
  if (options['dry-run'] && process.platform === 'darwin') throw new Error('--dry-run is not for the Mac');
  if (mode === 'run' && !options['dry-run'] && !options['watch-manifest']) throw new Error('--watch-manifest is required');

  await mkdir(join(out, 'raw'), {recursive: true});
  const {extensionId, extensionOrigin, apiOrigin} = JSON.parse(await readFile(join(EXTENSION, 'local-profile.json')));
  const clerkHost = mode === 'run' ? clerkHostOf(JSON.parse(await readFile(join(EXTENSION, 'dist/manifest.json'))), apiOrigin) : null;
  const server = await serveFixture();
  try {
    const browser = await openBrowser({
      chrome: options.chrome, out, label: mode, headless: options['dry-run'],
      dist: mode === 'run' ? join(EXTENSION, 'dist') : null, watchManifest: options['watch-manifest'],
    });
    if (mode === 'control') {
      const page = await preparePage(browser.send);
      await page.type('q', MARKERS.typed_recording);
      await page.type('secret', MARKERS.password);
      await sleep(20_000);
      const report = readNetLog(await browser.close(), extensionOrigin);
      await save('egress-chrome-control.json', report);
      console.log('egress-chrome-control: saved');
      return report.controls_seen.url && report.controls_seen.body ? 0 : 1;
    }
    let session;
    let failure;
    try { session = await recordSession(browser.send, extensionId); } catch (error) { failure = error; }
    let model = null;
    let recipes = null;
    const pids = [process.pid];
    if (session) {
      recipes = await readRecipes(session.sqlite);
      // Chrome stays open here so its traffic is logged while the host and model work.
      if (recipes.recipes.length) {
        try {
          model = await runModel({recipe: recipes.recipes[0], url: options['ollama-url'], dryRun: options['dry-run'], pids});
        } catch (error) { failure = error; }
      }
      if (clerkHost) {
        try { await waitForSignIn(session.inPanel); } catch (error) { failure ??= error; }
      }
      await sleep(5_000);
    }
    await writeFile(join(out, 'raw/joint-pids.txt'), pids.join('\n') + '\n');
    const netlog = readNetLog(await browser.close(), extensionOrigin, clerkHost);
    const watch = session?.report ?? null;
    const report = {
      dry_run: Boolean(options['dry-run']), error: failure?.message.replaceAll(homedir(), '~') ?? null,
      watch, recipes: recipes && {stored: recipes.recipes.length, marker_hits: recipes.hits, list: recipes.recipes},
      model, chrome_network: netlog,
    };
    report.pass = judgeRun(report);
    await save('joint-egress.json', report);
    console.log(`joint-egress: ${report.pass ? 'PASS' : 'NOT PASSED'}${failure ? ` (${failure.message})` : ''}`);
    return report.pass ? 0 : 1;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => process.exit(code), error => { console.error(error.message); process.exit(2); });
}

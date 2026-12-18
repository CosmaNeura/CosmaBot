import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer, request as httpRequest} from 'node:http';
import test from 'node:test';
import {connectorApiRoute, CONNECTOR_HEADERS} from './connector-api-routes.mjs';
import {fetchLocalAuthenticatedWorkspace} from './local-auth-http.mjs';
import {permittedAuthenticatedApiPath, proxyAuthenticatedWorkspaceRequest as proxy} from './workspace-auth-proxy.mjs';

const id = '00000000-0000-4000-8000-000000000001';
const header = 'X-Cosmas-Google-Calendar';
const messagePath = '/connections/google/calendar-summaries';
const reviewPath = `/workspaces/${id}/google-calendar/review`;
const paths = [messagePath, reviewPath];
const tick = () => new Promise(resolve => setImmediate(resolve));
const sized = n => '"' + 'x'.repeat(n - 2) + '"';

function auth() {
  let state = {phase:'ready', revision:id, identity:{userId:'invented', sessionId:'invented', organizationId:'invented'}};
  const listeners = new Set();
  let tokens = 0, states = 0;
  return {getState:async() => {states++; return state;}, snapshot:() => state,
    getToken:async() => {tokens++; return 'invented.local.token';}, counts:() => ({tokens, states}),
    subscribe:fn => {listeners.add(fn); return () => listeners.delete(fn);},
    revoke() {state = {phase:'signedOut', revision:id, identity:null}; for (const fn of listeners) fn(state);}};
}
function request(path = messagePath, {headers = {}, body = '{}', method = 'POST'} = {}) {
  return new Request('app://cosmas/api' + path, {method,
    headers:{'Content-Type':'application/json', 'X-Cosmas-Desktop-Session':id, [header]:'1', ...headers},
    ...(method === 'POST' ? {body, duplex:'half'} : {})});
}
function response(body = '{}', status = 200, headers = {}) {
  return new Response(body, {status, headers:{'Content-Type':'application/json', 'Cache-Control':'no-store', ...headers}});
}

test('Google calendar routes have one negotiated family and exact bounded plans', () => {
  assert.equal(CONNECTOR_HEADERS.filter(value => value === header).length, 1);
  for (const path of paths) {
    assert.deepEqual(connectorApiRoute(path, 'POST'), {header, input:4096,
      output:path === reviewPath ? 12000000 : 131072, seconds:50, strictResponse:true, errorOutput:2048});
    assert.equal(permittedAuthenticatedApiPath('app://cosmas/api' + path, 'POST'), path);
  }
});

test('calendar routes reject wrong verbs, queries, normalization and selected vendor endpoints', () => {
  for (const path of paths) {
    for (const method of ['GET','PUT','PATCH','DELETE','HEAD','OPTIONS','post']) {
      assert.equal(connectorApiRoute(path, method), null);
    }
    for (const suffix of ['?','?event_id=other','?endpoint=https://outside.invalid','/','/send','/attachments']) {
      assert.equal(connectorApiRoute(path + suffix, 'POST'), null);
      assert.equal(permittedAuthenticatedApiPath('app://cosmas/api' + path + suffix, 'POST'), null);
    }
    for (const url of ['https://outside.invalid' + path, 'app://outside/api' + path,
      'app://name:secret@cosmas/api' + path, 'app://cosmas/api' + path + '#fragment',
      'app://cosmas/api' + path.replace('/google', '/extra/../google'),
      'app://cosmas/api' + path.replace('google', '%67oogle')]) {
      assert.equal(permittedAuthenticatedApiPath(url, 'POST'), null, url);
    }
  }
  assert.equal(connectorApiRoute('/workspaces/not-a-uuid/google-calendar/review', 'POST'), null);
  assert.equal(connectorApiRoute('https://gmail.googleapis.com/gmail/v1/users/me/messages', 'POST'), null);
});

test('only the exact calendar contract is admitted before native credentials', async () => {
  for (const path of paths) {
    for (const value of [null, '', '0', '2', '1, 1']) {
      const req = request(path), session = auth();
      if (value === null) req.headers.delete(header); else req.headers.set(header, value);
      assert.equal((await proxy(req, session, () => assert.fail('unnegotiated dispatch'))).status, 426);
      assert.deepEqual(session.counts(), {tokens:0, states:0});
    }
    for (const other of CONNECTOR_HEADERS.filter(value => value !== header)) {
      const session = auth();
      assert.equal((await proxy(request(path, {headers:{[other]:'1'}}), session,
        () => assert.fail('mixed connector family'))).status, 426);
      assert.deepEqual(session.counts(), {tokens:0, states:0});
    }
  }
  assert.equal((await proxy(request('/provider-team'), auth(), () => assert.fail('misplaced family'))).status, 426);
});

test('calendar proxy preserves exact bytes and strips renderer-selected identity and upstream cookies', async () => {
  for (const path of paths) {
    const body = ' {"invented":"selected calendar command"} ';
    let calls = 0;
    const result = await proxy(request(path, {body, headers:{'X-Renderer-Endpoint':'https://outside.invalid'}}), auth(),
      async (url, options) => {
        calls++;
        assert.equal(url, 'http://127.0.0.1:8046' + path);
        assert.equal(options.method, 'POST');
        assert.equal(options.headers[header], '1');
        assert.equal(options.headers.Authorization, 'Bearer invented.local.token');
        assert.equal(options.headers['X-Cosmas-Google-Connection'], undefined);
        assert.equal(options.headers['X-Cosmas-Desktop-Session'], undefined);
        assert.equal(options.headers['X-Renderer-Endpoint'], undefined);
        assert.deepEqual(options.body, new TextEncoder().encode(body));
        assert.equal(options.redirect, 'error');
        assert.equal(options.credentials, 'omit');
        return response('{}', 200, {'Set-Cookie':'invented=private'});
      });
    assert.equal(result.status, 200); assert.equal(calls, 1);
    assert.equal(result.headers.get('set-cookie'), null);
    assert.equal(result.headers.get('cache-control'), 'no-store');
  }
});

test('calendar request cap and malformed JSON refuse dispatch before native tokens', async () => {
  for (const path of paths) {
    let calls = 0;
    assert.equal((await proxy(request(path, {body:sized(4096)}), auth(), async () => {calls++; return response();})).status, 200);
    assert.equal(calls, 1);
    for (const body of [sized(4097), '{']) {
      const session = auth();
      assert.equal((await proxy(request(path, {body}), session, () => assert.fail('invalid body'))).status, 503);
      assert.equal(session.counts().tokens, 0);
    }
  }
});

test('calendar result and error responses are bounded before private bytes are disclosed', async () => {
  for (const path of paths) {
    const maximum = path === reviewPath ? 12000000 : 131072;
    const exact = await proxy(request(path), auth(), async () => response(sized(maximum)));
    assert.equal(exact.status, 200); assert.equal((await exact.arrayBuffer()).byteLength, maximum);
    assert.equal((await proxy(request(path), auth(), async () => response(sized(maximum + 1)))).status, 503);
    assert.equal((await proxy(request(path), auth(), async () => response(sized(2048), 409))).status, 409);
    assert.equal((await proxy(request(path), auth(), async () => response(sized(2049), 409))).status, 503);
    for (const headers of [{'Content-Type':'text/html'}, {'Cache-Control':'public'}, {'Content-Encoding':'identity'}, {'Content-Length':'0002'}]) {
      assert.equal((await proxy(request(path), auth(), async () => response('{}', 200, headers))).status, 502);
    }
  }
});

test('calendar proxy refuses renderer credentials and binary or artifact write authority', async () => {
  for (const forbidden of ['Authorization','X-Box-Id','X-Actor-Principal-Id','Cookie','Content-Encoding']) {
    const session = auth();
    assert.equal((await proxy(request(messagePath, {headers:{[forbidden]:'invented'}}), session,
      () => assert.fail('renderer credential'))).status, 401);
    assert.deepEqual(session.counts(), {tokens:0, states:0});
  }
  assert.equal((await proxy(request(messagePath, {headers:{'Content-Type':'application/pdf'}}), auth(), () => assert.fail('binary'))).status, 400);
  assert.equal((await proxy(request(reviewPath, {headers:{'X-Cosmas-Artifact-Write-Key':'invented-key'}}), auth(), () => assert.fail('artifact'))).status, 400);
});

test('calendar sign-out during a private response cancels disclosure with no retry', async () => {
  const session = auth(); let cancelled = 0, calls = 0;
  const pending = proxy(request(messagePath), session, async () => {calls++; return response(new ReadableStream({
    pull() {return new Promise(() => {});}, cancel() {cancelled++;}}));});
  await tick(); session.revoke();
  assert.equal((await pending).status, 401); assert.equal(calls, 1); assert.equal(cancelled, 1);
});

test('calendar 50-second budget fences a late credential and forbids later dispatch', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const session = auth(); let release, calls = 0;
  session.getToken = () => new Promise(resolve => {release = resolve;});
  const pending = proxy(request(messagePath), session, async () => {calls++; return response();});
  await tick(); t.mock.timers.tick(50000);
  assert.equal((await pending).status, 504); release('invented.local.token'); await tick();
  assert.equal(calls, 0);
});

const refused = '{"detail":"Desktop workspace request unavailable"}';
function countedChunks(chunkSize, count) {
  let index = 0, pulled = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (index >= count) { controller.close(); return; }
      index += 1;
      pulled += chunkSize;
      controller.enqueue(new Uint8Array(chunkSize));
    },
  }, {highWaterMark: 1});
  return {body, pulled: () => pulled};
}
function localTransport(port) {
  return (url, options) => fetchLocalAuthenticatedWorkspace(url, options, (address, callback) => {
    assert.equal(address.host, '127.0.0.1');
    assert.equal(address.port, 8046);
    return httpRequest({...address, port}, callback);
  });
}
async function throughUpstream(reply, path) {
  const server = createServer((incoming, outgoing) => reply(incoming, outgoing));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  try {
    const result = await proxy(request(path), auth(), localTransport(port));
    return {status: result.status, text: await result.text()};
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

test('google calendar posts over 4096 bytes never reach the session bearer', async () => {
  const payload = '"' + 'a'.repeat(8192) + '"';
  assert.equal(Buffer.byteLength(payload), 8194);
  for (const path of paths) {
    const session = auth();
    let calls = 0, forwarded = 0, bearer = false;
    const result = await proxy(request(path, {body: payload}), session, async (_url, options) => {
      calls++;
      forwarded = options.body?.byteLength ?? -1;
      bearer = typeof options.headers.Authorization === 'string' && options.headers.Authorization.startsWith('Bearer ');
      return response('{"ok":true}');
    });
    assert.equal(result.status, 503);
    assert.equal(await result.text(), refused);
    assert.equal(calls, 0, `dispatched ${forwarded} bytes bearer=${bearer}`);
    assert.equal(session.counts().tokens, 0);
    // One extra queued chunk can be pulled before cancellation. The rest must not be read.
    const counted = countedChunks(1024, 20);
    let streamed = 0;
    const limited = await proxy(request(path, {body: counted.body}), auth(), async () => { streamed++; return response(); });
    assert.equal(limited.status, 503);
    assert.equal(streamed, 0);
    assert.ok(counted.pulled() > 4096 && counted.pulled() <= 4096 + 2048, String(counted.pulled()));
  }
});

test('content-encoded google calendar responses stay a generic failure', async () => {
  const marker = 'encoded-calendar-payload';
  for (const path of paths) {
    const result = await throughUpstream((_incoming, outgoing) => {
      outgoing.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Encoding': 'gzip'});
      outgoing.end(marker);
    }, path);
    assert.equal(result.status, 502);
    assert.equal(result.text, refused);
    assert.equal(result.text.includes(marker), false);
  }
});

test('google calendar error bodies above 2048 bytes stay a generic failure', async () => {
  const marker = 'calendar-error-marker';
  const payload = JSON.stringify(marker + 'e'.repeat(2900));
  assert.ok(Buffer.byteLength(payload) > 2048 && Buffer.byteLength(payload) <= 4096);
  for (const path of paths) {
    const allowed = await proxy(request(path), auth(), async () => response(sized(2048), 422));
    assert.equal(allowed.status, 422);
    assert.equal(await allowed.text(), sized(2048));
    const result = await throughUpstream((_incoming, outgoing) => {
      outgoing.writeHead(422, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
      outgoing.end(payload);
    }, path);
    assert.ok(result.status === 502 || result.status === 503, String(result.status));
    assert.equal(result.text, refused);
    assert.equal(result.text.includes(marker), false);
  }
});

test('google calendar success bodies follow the summaries and review output caps', async () => {
  const summary = await proxy(request(messagePath), auth(), async () => response(sized(131072)));
  assert.equal(summary.status, 200);
  assert.equal((await summary.arrayBuffer()).byteLength, 131072);
  assert.equal((await proxy(request(messagePath), auth(), async () => response(sized(131073)))).status, 503);
  const review = await proxy(request(reviewPath), auth(), async () => response(sized(131073)));
  assert.equal(review.status, 200);
  assert.equal((await review.arrayBuffer()).byteLength, 131073);
});

test('google calendar bearer read stays open through 30 seconds and fails closed at 50', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  for (const path of paths) {
    const session = auth();
    let release, calls = 0, settled = false;
    session.getToken = () => new Promise(resolve => { release = resolve; });
    const pending = proxy(request(path), session, async () => { calls++; return response(); })
      .then(result => { settled = true; return result; });
    await tick();
    t.mock.timers.tick(30000);
    await tick();
    assert.equal(settled, false);
    t.mock.timers.tick(20000);
    const result = await pending;
    assert.equal(result.status, 504);
    assert.equal(await result.text(), refused);
    release('invented.local.token');
    await tick();
    assert.equal(calls, 0);
  }
});

import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {createChartMatcher} from './match.mjs';
import {loopbackProposal} from './proposal.mjs';

const input = {heard: 'Belvadar', candidates: ['Belvador']};

async function serve(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

test('posts only permitted fields to the local endpoint', async (t) => {
  let observed;
  const port = await serve(t, async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    observed = [request.method, request.url, JSON.parse(body)];
    response.end(JSON.stringify('Belvador'));
  });
  const propose = loopbackProposal({port, hostname: 'remote.example', path: '/other'});
  const result = await propose({...input, visitId: 'hidden', date: 'hidden', text: 'hidden', patientGuardToken: 'hidden'});
  assert.equal(result, 'Belvador');
  assert.deepEqual(observed, ['POST', '/chart-match', input]);
});

test('refuses invalid ports or requests before touching the loopback server', async (t) => {
  for (const port of [0, -1, 1.5, 65536, '80', undefined]) assert.throws(() => loopbackProposal({port}), /Invalid/);
  let requests = 0;
  const port = await serve(t, (_, response) => { requests += 1; response.end(); });
  const propose = loopbackProposal({port});
  for (const invalid of [
    {heard: '', candidates: ['Belvador']}, {heard: 'term', candidates: []},
    {heard: 'term', candidates: Array(9).fill('Name')},
    {heard: 'term', candidates: ['']}, {...input, heard: 'a'.repeat(5000)},
  ]) assert.equal(await propose(invalid), null);
  assert.equal(requests, 0);
});

test('fails closed on redirects, invalid response, oversized response, and absolute deadline', async (t) => {
  let redirectFollowed = false;
  let mode = 'redirect';
  const port = await serve(t, (request, response) => {
    if (request.url === '/elsewhere') redirectFollowed = true;
    if (mode === 'redirect') {
      response.writeHead(302, {Location: '/elsewhere'}).end('"Belvador"');
    } else if (mode === 'invalid') {
      response.end('not JSON');
    } else if (mode === 'wrong') {
      response.end('"Caldemer"');
    } else if (mode === 'big') {
      response.end(' '.repeat(4096) + '"Belvador"');
    } else {
      const timer = setInterval(() => response.write(' '), 100);
      response.on('close', () => clearInterval(timer));
    }
  });
  const propose = loopbackProposal({port});
  for (mode of ['redirect', 'invalid', 'wrong', 'big', 'slow']) assert.equal(await propose(input), null);
  assert.equal(redirectFollowed, false);
});

test('checks binding before provider calls and only records agreement on a verified candidate', async () => {
  for (const candidate of ['Belvador', 'Caldemer', new Error('unavailable'), undefined]) {
    const requests = [];
    const matcher = createChartMatcher({propose: candidate === undefined ? undefined : async (request) => {
      requests.push(request);
      if (candidate instanceof Error) throw candidate;
      return candidate;
    }});
    const context = {visitId: 'v1', patientGuardToken: 'token'};
    const section = {state: 'not-found'};
    matcher.capture({...context, snapshot: {allergies: section, problems: section, vitals: section, lastNote: section,
      meds: {state: 'found', items: [{name: 'Belvador', dose: '10 mg', status: 'active', route: null, frequency: null}]}}});
    const turns = [{id: '1', speaker: 'patient', text: 'I take Belvadar.'}];
    await assert.rejects(matcher.reconcile(context, {visitId: 'wrong', turns}), /Invalid visit/);
    assert.deepEqual(requests, []);
    const result = await matcher.reconcile(context, {visitId: 'v1', turns});
    assert.deepEqual(requests, candidate === undefined ? [] : [input]);
    assert.equal(result.mentions[0].providerAgreement, candidate === 'Belvador' ? 'Belvador' : undefined);
    assert.equal(result.mentions[0].requiresReview, true);
    assert.equal(result.medications[0].dose, '10 mg');
  }
});

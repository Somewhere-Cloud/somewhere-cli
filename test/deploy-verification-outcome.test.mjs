// : optional checks cannot erase a confirmed live deploy.
// Real CLI transport against loopback only; no account, browser or deploy on the platform.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const live = {
  project_id: 'proj_verify_outcome', version: 73,
  release_id: 'rel_live_73', active_release_id: 'rel_live_73',
  files: 1, has_functions: false, url: 'https://verify-outcome.somewhere.cloud',
  reference_check: { status: 'pending' }, warnings: ['existing advisory'],
};
async function fixture({ mode = 'failed', json = true, flow, temporary = false } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'sw-deploy-check-outcome-'));
  const dir = join(scratch, 'source');
  const configDir = join(scratch, 'config');
  mkdirSync(dir); mkdirSync(configDir);
  const config = { token: 'smt_synthetic_outcome', user: { email: 'synthetic@example.test', username: 'synthetic' },
    ...(temporary ? { temporary: true, claim_url: 'https://somewhere.cloud/claim/synthetic' } : {}) };
  writeFileSync(join(configDir, 'config.json'), JSON.stringify(config));
  const initial = { project_id: live.project_id, name: 'verification-outcome', subdomain: 'verify-outcome',
    source_base: { project_id: live.project_id, release_id: 'rel_before', at: '2026-10-24T00:00:00.000Z' } };
  writeFileSync(join(dir, '.somewhere.json'), JSON.stringify(initial));
  writeFileSync(join(dir, 'index.html'), '<html><body>synthetic</body></html>');
  if (flow === 'invalid') writeFileSync(join(dir, 'flow.json'), '{');
  const requests = [];
  let attemptId;
  const attemptIds = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requests.push(`${req.method} ${req.url}`);
      const send = (data, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (req.url.startsWith('/v1/deploy/status?') && (mode.startsWith('control-') || mode === 'retry-then-control')) {
        const query = new URL(req.url, 'http://localhost').searchParams;
        if (!attemptId || query.get('deploy_attempt_id') !== attemptId) return send({ ok: true, data: { deployment_outcome: 'pending' } });
        if (mode === 'control-unverified') return send({ ok: true, data: { ...live, deployment_outcome: 'unverified' } });
        return send({ ok: true, data: mode === 'control-live' || mode === 'retry-then-control'
          ? { ...live, deployment_outcome: 'live', verified: true } : { deployment_outcome: 'not_live' } });
      }
      if (req.method === 'GET') return send({ ok: true, data: { ...live, notices: [] } });
      if (req.url === '/v1/deploy') {
        attemptId = JSON.parse(body).deploy_attempt_id;
        attemptIds.push(attemptId);
        if (mode.startsWith('retry-then-') && attemptIds.length === 1) {
          return send({ ok: false, error: 'RELEASE_PREVERIFY_UNAVAILABLE', message: 'Retryable fixture.', retry: true, retry_after_ms: 0 }, 503);
        }
        if (mode.startsWith('control-') || mode === 'retry-then-control') return send({ ok: false, error: 'CONTROL_UNAVAILABLE', message: 'The control service did not answer.', retry: false }, 502);
        if (mode === 'unknown' || mode === 'retry-then-unknown') { req.socket.destroy(); return; }
        if (mode === 'prelive') return send({ ok: false, error: 'BUILD_FAILED', message: 'Synthetic compile failure.', retry: false }, 400);
        return send({ ok: true, data: live });
      }
      if (req.url === '/v1/browser/test') {
        if (mode === 'transport') { req.socket.destroy(); return; }
        if (mode === 'malformed') return send({ ok: true, data: { dialogs: { private: 'PRIVATE_DIAGNOSTIC_SENTINEL' } } });
        return send({ ok: true, data: { steps: [], console: [], errors: [], requests: [], duration_ms: 1,
          ...(mode === 'passed' || mode === 'control-live' || mode === 'retry-then-control' ? { screenshots: ['https://example.test/synthetic.png'] } : {}) } });
      }
      // Old temporary sessions may check claim state; they must never mint.
      return send({ ok: false, error: 'NOT_FOUND', message: 'Synthetic fixture.' }, 404);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const args = ['deploy', '--verify', ...(flow ? [flow === 'missing' ? 'missing.json' : 'flow.json'] : []), ...(json ? ['--json'] : [])];
  let result;
  try {
    result = await new Promise(resolve => {
      const child = spawn(process.execPath, [join(root, 'dist/index.js'), ...args], { cwd: dir, env: {
        ...process.env, SOMEWHERE_CONFIG_DIR: configDir,
        SOMEWHERE_API_URL: `http://127.0.0.1:${server.address().port}/v1`, CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1',
      } });
      let stdout = '', stderr = '';
      child.stdout.on('data', c => stdout += c); child.stderr.on('data', c => stderr += c);
      child.on('close', status => resolve({ status, stdout, stderr }));
    });
  } finally { await new Promise(resolve => server.close(resolve)); }
  return { ...result, requests, attemptIds, initial, state: JSON.parse(readFileSync(join(dir, '.somewhere.json'), 'utf8')),
    account: JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')) };
}
for (const flow of ['missing', 'invalid']) test(`invalid local ${flow} flow is rejected before any HTTP mutation`, async () => {
  const result = await fixture({ flow });
  assert.equal(result.status, 1); assert.deepEqual(result.requests, []);
  assert.deepEqual(result.state, result.initial);
  assert.equal(JSON.parse(result.stdout).error, 'CLI_ERROR');
});
for (const mode of ['failed', 'transport', 'malformed']) for (const json of [false, true]) {
  test(`live deploy plus ${mode} verification preserves outcome and anchor (${json ? 'JSON' : 'text'})`, async () => {
    const result = await fixture({ mode, json });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(result.requests.filter(r => r === 'POST /v1/deploy').length, 1);
    assert.equal(result.state.source_base.release_id, live.release_id);
    assert.equal(result.state.last_deploy.last_deployed_version, live.version);
    assert.equal(result.state.last_deploy.release_id, live.release_id);
    assert.doesNotMatch(result.stdout + result.stderr, /Deploy failed|PRIVATE_DIAGNOSTIC_SENTINEL|--force|run `somewhere deploy`/);
    if (json) {
      const output = JSON.parse(result.stdout);
      for (const [key, value] of Object.entries(live)) assert.deepEqual(output[key], value, key);
      assert.equal(output.deployment_outcome, 'live');
      if (mode === 'malformed') assert.deepEqual(Object.keys(output.verification_error).sort(), ['code', 'message']);
      else assert.equal(output.verification.passed, false);
      if (mode === 'transport') assert.equal(output.verification.transport_errors.length, 2);
      assert.match(output.next_steps.join('\n'), /somewhere status --project <PROJECT>/);
      assert.match(output.next_steps.join('\n'), /somewhere verify --project <PROJECT>/);
    } else {
      assert.match(result.stdout, /Live at https:\/\/verify-outcome.somewhere.cloud/);
      assert.match(result.stderr, /The deploy is live, but verification/);
      assert.match(result.stdout, /somewhere verify --project <PROJECT>/);
    }
  });
}
test('pre-publication refusal never updates the local release anchor', async () => {
  const result = await fixture({ mode: 'prelive' });
  assert.equal(result.status, 1); assert.deepEqual(result.state, result.initial);
  assert.deepEqual(result.requests.filter(r => r.startsWith('POST') && r !== 'POST /v1/deploy/prestart'), ['POST /v1/deploy']);
  assert.equal(result.requests.filter(r => r === 'POST /v1/deploy/prestart').length, 1, 'one prestart');
  const output = JSON.parse(result.stdout);
  assert.equal(output.error, 'BUILD_FAILED'); assert.equal(output.retry, false);
  assert.equal(output.deployment_outcome, undefined);
});
test('existing temporary session keeps claim fields and ownership while failed check saves its source base', async () => {
  const result = await fixture({ temporary: true });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.claim_url, 'https://somewhere.cloud/claim/synthetic');
  assert.equal(output.version, live.version); assert.equal(output.deployment_outcome, 'live');
  assert.equal(result.state.source_base.release_id, live.release_id);
  assert.equal(result.state.last_deploy, undefined, 'temporary sessions retain their existing deploy-state policy');
  assert.equal(result.account.token, 'smt_synthetic_outcome'); assert.equal(result.account.temporary, true);
  assert.equal(result.requests.some(r => /POST \/v1\/auth\/temp$|POST \/v1\/projects$/.test(r)), false, result.requests.join('\n'));
});

test('unknown deployment transport outcome never saves or claims a live release', async () => {
  const result = await fixture({ mode: 'unknown' });
  assert.equal(result.status, 1); assert.deepEqual(result.state, result.initial);
  const output = JSON.parse(result.stdout);
  assert.equal(output.error, 'NETWORK_ERROR'); assert.equal(output.deployment_outcome, 'unknown'); // never 'live'
  assert.equal(result.requests.some(r => r === 'POST /v1/browser/test'), false);
});
/** Run a command exactly as the CLI printed it, through a shell, and return the request it made. */
async function runPrinted(command) {
  const configDir = mkdtempSync(join(tmpdir(), 'sw-printed-command-'));
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ token: 'smt_synthetic_outcome' }));
  let request;
  const server = createServer((req, res) => {
    if (req.url.startsWith('/v1/deploy')) request = { method: req.method, url: req.url };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: { deployment_outcome: 'pending' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    return await new Promise(resolve => {
      const child = spawn('sh', ['-c', `somewhere() { "$NODE" "$CLI" "$@"; }; ${command}`], { cwd: configDir, env: {
        ...process.env, NODE: process.execPath, CLI: join(root, 'dist/index.js'), SOMEWHERE_CONFIG_DIR: configDir,
        SOMEWHERE_API_URL: `http://127.0.0.1:${server.address().port}/v1`, CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1',
      } });
      let stderr = '';
      child.stderr.on('data', c => stderr += c);
      child.on('close', status => resolve({ status, stderr, request }));
    });
  } finally { await new Promise(resolve => server.close(resolve)); }
}
for (const mode of ['unknown', 'retry-then-unknown']) for (const json of [false, true]) {
  test(`${mode}: the exact unanswered attempt is reported with a read-only check (${json ? 'JSON' : 'text'})`, async () => {
    const result = await fixture({ mode, json });
    assert.equal(result.status, 1);
    assert.equal(result.attemptIds.length, mode === 'unknown' ? 1 : 2);
    const id = result.attemptIds.at(-1);
    const command = `somewhere api GET '/deploy/status?project_id=${live.project_id}&deploy_attempt_id=${id}'`;
    const message = json ? JSON.parse(result.stdout).message : result.stderr;
    assert.ok(message.includes(command), message);
    assert.ok(message.includes(`deploy attempt ${id}`), message);
    if (json) {
      assert.equal(JSON.parse(result.stdout).deploy_attempt_id, id);
      assert.deepEqual(JSON.parse(result.stdout).next_steps, [command]);
    }
    // The printed command runs as printed and reads exactly this attempt.
    const checked = await runPrinted(command);
    assert.equal(checked.status, 0, checked.stderr);
    assert.deepEqual(checked.request, { method: 'GET', url: `/v1/deploy/status?project_id=${live.project_id}&deploy_attempt_id=${id}` });
    if (result.attemptIds.length > 1) assert.ok(!message.includes(result.attemptIds[0]), 'the refused first attempt is not named');
  });
}
for (const json of [false, true]) test(`passing verification keeps its success exit (${json ? 'JSON' : 'text'})`, async () => {
  const result = await fixture({ mode: 'passed', json });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.state.source_base.release_id, live.release_id);
  assert.equal(result.state.last_deploy.last_deployed_version, live.version);
  if (json) {
    const output = JSON.parse(result.stdout);
    assert.equal(output.verification.passed, true); assert.equal(output.deployment_outcome, 'live');
    assert.equal(output.next_steps, undefined); assert.equal(output.verification_error, undefined);
  } else assert.doesNotMatch(result.stdout + result.stderr, /The deploy is live, but verification/);
});

test('a lost control response is recovered by exact attempt and updates both local anchors', async () => {
  const result = await fixture({ mode: 'control-live' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.requests.filter(r => r === 'POST /v1/deploy').length, 1);
  assert.equal(JSON.parse(result.stdout).active_release_id, live.release_id);
  assert.equal(result.state.source_base.release_id, live.release_id);
  assert.equal(result.state.last_deploy.last_deployed_version, live.version);
});
test('a settled non-live attempt leaves the local anchor alone', async () => {
  const result = await fixture({ mode: 'control-not-live' });
  assert.equal(result.status, 1);
  assert.deepEqual(result.state, result.initial);
  assert.equal(result.requests.filter(r => r === 'POST /v1/deploy').length, 1);
  const output = JSON.parse(result.stdout);
  assert.equal(output.error, 'DEPLOY_NOT_LIVE');
  assert.equal(output.data.deploy_attempt_id, result.attemptIds[0]);
});

test('a recovered unverified release exits nonzero and preserves the original base', async () => {
  const result = await fixture({ mode: 'control-unverified' });
  assert.equal(result.status, 1);
  assert.deepEqual(result.state, result.initial);
  assert.equal(result.attemptIds.length, 1);
  const output = JSON.parse(result.stdout);
  assert.equal(output.error, 'DEPLOY_UNVERIFIED');
  assert.equal(output.deployment_outcome, 'unverified');
  assert.equal(output.base_recorded, false);
  assert.equal(output.deploy_attempt_id, result.attemptIds[0]);
  assert.equal(output.active_release_id, live.release_id);
  assert.match(output.next_steps[0], /status --project proj_verify_outcome/);
});

test('a confirmed refusal creates a new publish identity and a lost retry polls that new identity', async () => {
  const result = await fixture({ mode: 'retry-then-control' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.attemptIds.length, 2);
  assert.notEqual(result.attemptIds[0], result.attemptIds[1]);
  assert.equal(result.requests.filter(r => r.includes('deploy_attempt_id=')).length, 1);
  assert.ok(result.requests.some(r => r.includes(`deploy_attempt_id=${result.attemptIds[1]}`)));
  assert.equal(result.state.source_base.release_id, live.release_id);
});

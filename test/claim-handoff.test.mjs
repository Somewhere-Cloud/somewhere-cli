import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'sw-claim-handoff-'));
process.env.HOME = home;
process.env.SOMEWHERE_CONFIG_DIR = `${home}/.somewhere`;
const configDir = join(home, '.somewhere');
mkdirSync(configDir, { recursive: true });
const configPath = join(configDir, 'config.json');
const tempSidecarPath = join(configDir, 'temp-session.json');
let exchangeMode = 'ready';
let ackOk = true;
let exchangeGate;
let exchangeStarted;
let ackGate;
let ackStarted;
let calls = [];
let delivered;
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const parsed = body ? JSON.parse(body) : {};
  calls.push({ url: req.url, body: parsed, auth: req.headers.authorization });
  res.setHeader('content-type', 'application/json');
  if (req.url === '/v1/auth/temp-handoff/exchange') {
    exchangeStarted?.();
    if (exchangeGate) await exchangeGate;
    if (exchangeMode === 'expired') {
      res.statusCode = 410;
      return res.end(JSON.stringify({ ok: false, error: 'CLAIM_CLI_HANDOFF_EXPIRED', message: 'Run `somewhere login` in this directory. Keep the existing project link and do not redeploy.' }));
    }
    if (exchangeMode === 'account-refused') {
      res.statusCode = 403;
      return res.end(JSON.stringify({ ok: false, error: 'CLAIM_CLI_ACCOUNT_SCOPE_FORBIDDEN' }));
    }
    return res.end(JSON.stringify({ ok: true, data: delivered }));
  }
  if (req.url === '/v1/auth/temp-handoff/register') {
    res.statusCode = 201;
    return res.end(JSON.stringify({ ok: true, data: { handoff_id: 'cch_registered', expires_at: '2026-09-18T00:00:00.000Z' } }));
  }
  if (req.url === '/v1/auth/temp-handoff/ack') {
    ackStarted?.();
    if (ackGate) await ackGate;
    if (!ackOk) {
      res.statusCode = 503;
      return res.end(JSON.stringify({ ok: false, error: 'TEMPORARY' }));
    }
    return res.end(JSON.stringify({ ok: true, data: { acknowledged: true } }));
  }
  res.statusCode = 404;
  res.end(JSON.stringify({ ok: false }));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
process.env.SOMEWHERE_API_URL = `http://127.0.0.1:${server.address().port}/v1`;
const { recoverClaimHandoff, ensureClaimHandoff } = await import('../dist/lib/claim-handoff.js?' + Date.now());

function writeConfig(config) { writeFileSync(configPath, JSON.stringify(config)); }
function readConfig() { return JSON.parse(readFileSync(configPath, 'utf8')); }
function encrypted(verifier, handoffId, projectId, { account = false, aadAccount = account, grant = {} } = {}) {
  const payload = {
    token: 'smt_project_bound', refresh_token: 'smtr_project_bound', expires_at: '2026-09-18T00:00:00.000Z',
    email: 'owner@example.com', project_id: projectId, scope: account ? null : { projects: [projectId] },
    ...(account ? { approved_scope: 'account' } : {}), session_id: 'key-1',
    ...grant,
  };
  const key = createHash('sha256').update(`claim-cli-handoff:v1:${verifier}`).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${handoffId}:${projectId}${aadAccount ? ':account' : ''}`));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final(), cipher.getAuthTag()]);
  return {
    status: 'ready', project_id: projectId, ...(account ? { approved_scope: 'account' } : {}),
    ciphertext: ciphertext.toString('base64'), iv: iv.toString('base64'),
  };
}

const projectId = '11111111-1111-4111-8111-111111111111';
const verifier = randomBytes(32).toString('base64url');
const handoffId = 'cch_fixture';
delivered = encrypted(verifier, handoffId, projectId);

test('same-project continuation saves permanent credential before acknowledgement', async () => {
  calls = [];
  ackOk = true;
  writeConfig({ token: 'smt_temp', user: { email: 'temporary', username: '' }, temporary: true, claim_handoff: { project_id: projectId, verifier, handoff_id: handoffId } });
  const result = await recoverClaimHandoff();
  assert.equal(result.kind, 'recovered');
  assert.match(result.message, /work on the saved app.*somewhere login.*for account access/);
  const config = readConfig();
  assert.equal(config.token, 'smt_project_bound');
  assert.equal(config.temporary, undefined);
  assert.equal(config.claim_handoff_ack, undefined);
  assert.deepEqual(calls.map((c) => c.url), ['/v1/auth/temp-handoff/exchange', '/v1/auth/temp-handoff/ack']);
});

test('lost acknowledgement keeps installed credential and retries only ACK', async () => {
  calls = [];
  ackOk = false;
  writeConfig({ token: 'smt_temp', user: { email: 'temporary', username: '' }, temporary: true, claim_handoff: { project_id: projectId, verifier, handoff_id: handoffId } });
  assert.equal((await recoverClaimHandoff()).kind, 'recovered');
  assert.equal(readConfig().token, 'smt_project_bound');
  assert.ok(readConfig().claim_handoff_ack);
  ackOk = true;
  calls = [];
  assert.equal((await recoverClaimHandoff()).kind, 'none');
  assert.deepEqual(calls.map((c) => c.url), ['/v1/auth/temp-handoff/ack']);
  assert.equal(readConfig().claim_handoff_ack, undefined);
});

test('expired handoff gives manual guidance without unlinking or replacing temp config', async () => {
  exchangeMode = 'expired';
  writeConfig({ token: 'smt_temp_original', user: { email: 'temporary', username: '' }, temporary: true, claim_handoff: { project_id: projectId, verifier, handoff_id: handoffId } });
  const result = await recoverClaimHandoff();
  assert.equal(result.kind, 'manual');
  assert.match(result.message, /somewhere login/);
  assert.match(result.message, /Keep the existing project link/);
  assert.equal(readConfig().token, 'smt_temp_original');
  exchangeMode = 'ready';
});

test('expired handoff of an expired temporary session is a note, not a blocker; only that record is dropped', async () => {
  exchangeMode = 'expired';
  const expiredAt = '2026-10-14T18:00:00.000Z';
  writeConfig({ token: 'smt_temp_expired', user: { email: '', username: '' }, temporary: true, temp_expires_at: expiredAt, claim_url: 'https://somewhere.cloud/claim/x', claim_handoff: { project_id: projectId, verifier, handoff_id: handoffId } });
  const result = await recoverClaimHandoff();
  assert.equal(result.kind, 'stale');
  assert.match(result.message, new RegExp(`expired at ${expiredAt}`));
  assert.match(result.message, /somewhere login/);
  const config = readConfig();
  assert.equal(config.claim_handoff, undefined);
  assert.equal(config.token, 'smt_temp_expired');
  assert.equal(config.temp_expires_at, expiredAt);
  calls = [];
  assert.equal((await recoverClaimHandoff()).kind, 'none');
  assert.deepEqual(calls, [], 'the dropped record is never exchanged again');
  exchangeMode = 'ready';
});

test('permanent login and --temporary sidecar are never overwritten by handoff recovery', async () => {
  calls = [];
  writeConfig({ token: 'smt_permanent', user: { email: 'permanent@example.com', username: '' } });
  writeFileSync(tempSidecarPath, JSON.stringify({ token: 'smt_temp_sidecar', project: { project_id: projectId, name: 'Temp', subdomain: 'temp' } }));
  assert.equal((await recoverClaimHandoff()).kind, 'none');
  assert.equal(readConfig().token, 'smt_permanent');
  assert.equal(JSON.parse(readFileSync(tempSidecarPath, 'utf8')).token, 'smt_temp_sidecar');
  assert.deepEqual(calls, []);
});

test('exchange response cannot overwrite a newer permanent login', async () => {
  calls = [];
  let releaseExchange;
  exchangeGate = new Promise((resolve) => { releaseExchange = resolve; });
  const started = new Promise((resolve) => { exchangeStarted = resolve; });
  writeConfig({ token: 'smt_temp_racing', user: { email: 'temporary', username: '' }, temporary: true, claim_handoff: { project_id: projectId, verifier, handoff_id: handoffId } });
  const recovery = recoverClaimHandoff();
  await started;
  writeConfig({ token: 'smt_new_permanent', refresh_token: 'smtr_new_permanent', user: { email: 'new@example.com', username: '' } });
  releaseExchange();
  assert.equal((await recovery).kind, 'none');
  assert.equal(readConfig().token, 'smt_new_permanent');
  assert.equal(readConfig().refresh_token, 'smtr_new_permanent');
  assert.deepEqual(calls.map((call) => call.url), ['/v1/auth/temp-handoff/exchange']);
  exchangeGate = undefined;
  exchangeStarted = undefined;
});

test('acknowledgement cleanup cannot overwrite a newer permanent login', async () => {
  calls = [];
  let releaseAck;
  ackGate = new Promise((resolve) => { releaseAck = resolve; });
  const started = new Promise((resolve) => { ackStarted = resolve; });
  writeConfig({
    token: 'smt_delivered_old',
    refresh_token: 'smtr_delivered_old',
    user: { email: 'old@example.com', username: '' },
    claim_handoff_ack: { handoff_id: handoffId, verifier },
  });
  const recovery = recoverClaimHandoff();
  await started;
  writeConfig({ token: 'smt_newer_login', refresh_token: 'smtr_newer_login', user: { email: 'newer@example.com', username: '' } });
  releaseAck();
  assert.equal((await recovery).kind, 'none');
  assert.equal(readConfig().token, 'smt_newer_login');
  assert.equal(readConfig().refresh_token, 'smtr_newer_login');
  assert.equal(readConfig().claim_handoff_ack, undefined);
  assert.deepEqual(calls.map((call) => call.url), ['/v1/auth/temp-handoff/ack']);
  ackGate = undefined;
  ackStarted = undefined;
});

test('fresh exchange acknowledgement cannot overwrite a login made after installation', async () => {
  calls = [];
  let releaseAck;
  ackGate = new Promise((resolve) => { releaseAck = resolve; });
  const started = new Promise((resolve) => { ackStarted = resolve; });
  writeConfig({ token: 'smt_temp_before_ack', user: { email: 'temporary', username: '' }, temporary: true, claim_handoff: { project_id: projectId, verifier, handoff_id: handoffId } });
  const recovery = recoverClaimHandoff();
  await started;
  assert.equal(readConfig().token, 'smt_project_bound', 'delivered credential installed before ACK');
  writeConfig({ token: 'smt_login_during_ack', refresh_token: 'smtr_login_during_ack', user: { email: 'during-ack@example.com', username: '' } });
  releaseAck();
  assert.equal((await recovery).kind, 'recovered');
  assert.equal(readConfig().token, 'smt_login_during_ack');
  assert.equal(readConfig().refresh_token, 'smtr_login_during_ack');
  assert.deepEqual(calls.map((call) => call.url), [
    '/v1/auth/temp-handoff/exchange',
    '/v1/auth/temp-handoff/ack',
  ]);
  ackGate = undefined;
  ackStarted = undefined;
});

test('registration advertises claim agent support and leaves access to browser consent', async () => {
  calls = [];
  writeConfig({ token: 'smt_temp_register', user: { email: 'temporary', username: '' }, temporary: true });
  const state = await ensureClaimHandoff(projectId);
  assert.equal(state.handoff_id, 'cch_registered');
  const register = calls.find((call) => call.url === '/v1/auth/temp-handoff/register');
  assert.equal(register.body.project_id, projectId);
  assert.deepEqual(register.body.capabilities, ['claim_project_agent_v1']);
  assert.equal('cli_scope' in register.body, false);
  assert.equal('verifier' in register.body, false, 'only the verifier hash leaves the machine');
  assert.match(register.body.verifier_hash, /^[a-f0-9]{64}$/);
});

test('account approval or refusal leaves temporary state intact and directs the user to login', async () => {
  const original = { token: 'smt_temp', user: { email: 'temporary', username: '' }, temporary: true, claim_handoff: { project_id: projectId, verifier, handoff_id: handoffId } };
  try {
    delivered = encrypted(verifier, handoffId, projectId, { account: true });
    writeConfig(original);
    for (const mode of ['ready', 'account-refused']) {
      exchangeMode = mode;
      calls = [];
      const result = await recoverClaimHandoff();
      assert.equal(result.kind, 'manual');
      assert.match(result.message, /somewhere login.*account owner to approve/);
      assert.deepEqual(readConfig(), original);
      assert.deepEqual(calls.map((call) => call.url), ['/v1/auth/temp-handoff/exchange']);
    }
  } finally {
    delivered = encrypted(verifier, handoffId, projectId);
    exchangeMode = 'ready';
  }
});

test('a project envelope cannot install account credentials', async () => {
  delivered = { ...encrypted(verifier, handoffId, projectId, { account: true, aadAccount: false }), approved_scope: 'project' };
  writeConfig({ token: 'smt_temp_relabel', user: { email: 'temporary', username: '' }, temporary: true, claim_handoff: { project_id: projectId, verifier, handoff_id: handoffId } });
  await assert.rejects(() => recoverClaimHandoff(), /did not match the approved project/);
  assert.equal(readConfig().token, 'smt_temp_relabel');
  delivered = encrypted(verifier, handoffId, projectId);
});

test('both browser grants install a claim bearer without refresh or a cached app list', async () => {
  const otherApp = '22222222-2222-4222-8222-222222222222';
  try {
    for (const [access, sentence] of [
      ['new_projects', 'Connected. You can work on the saved apps and create new apps in this account.'],
      ['all_projects', 'Connected. You can work on the apps already in this account and create new ones.'],
    ]) {
      delivered = encrypted(verifier, handoffId, projectId, { grant: {
        credential_kind: 'project_agent', refresh_token: null, claim_access: access,
        approved_scope: 'project', scope: { projects: [projectId, otherApp] },
      } });
      writeConfig({ token: 'smt_temp', temporary: true, claim_handoff: { project_id: projectId, verifier, handoff_id: handoffId } });
      calls = [];
      assert.deepEqual(await recoverClaimHandoff(), { kind: 'recovered', message: sentence });
      const installed = readConfig();
      assert.equal(installed.claim_access, access);
      assert.equal(installed.token, 'smt_project_bound');
      assert.equal(installed.refresh_token, undefined);
      assert.equal(installed.access_expires_at, undefined);
      assert.equal(installed.scope, undefined);
      assert.equal(installed.claim_handoff_ack, undefined);
      assert.deepEqual(calls.map(call => call.url), ['/v1/auth/temp-handoff/exchange', '/v1/auth/temp-handoff/ack']);
    }
  } finally { delivered = encrypted(verifier, handoffId, projectId); }
});

test('the testing library recovers a claimed credential before its first call (tsk_4d01dbaa)', async () => {
  // A claim revokes the temporary key; npm test run before any CLI command must still call as the claimed app.
  calls = [];
  ackOk = true;
  exchangeMode = 'ready';
  writeConfig({ token: 'smt_temp', user: { email: 'temporary', username: '' }, temporary: true, claim_handoff: { project_id: projectId, verifier, handoff_id: handoffId } });
  const app = join(home, 'linked-app');
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, '.somewhere.json'), JSON.stringify({ project_id: projectId }));
  const { openTestApp } = await import('../dist/testing.js?' + Date.now());
  // The fixture server answers the app's target read with 404; the call it received is what matters.
  await assert.rejects(openTestApp({ projectDir: app }));
  assert.deepEqual(calls.slice(0, 2).map((call) => call.url), ['/v1/auth/temp-handoff/exchange', '/v1/auth/temp-handoff/ack']);
  const first = calls[2];
  assert.ok(first, 'openTestApp made its first platform call');
  assert.equal(first.auth?.replace(/^Bearer /, ''), 'smt_project_bound', 'and made it with the claimed credential, not the revoked temporary one');
  assert.equal(readConfig().token, 'smt_project_bound');
});

test.after(async () => { await new Promise((resolve) => server.close(resolve)); });

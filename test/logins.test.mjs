import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `somewhere logins`, the unused-login and limited-login refusals, and what `somewhere login` prints once approved.
// Real CLI, loopback stub of the platform; no account, no stored login.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const distIndex = join(repoRoot, 'dist', 'index.js');

const EXPIRED = 'This login was not used for 10 days and has expired. Run `somewhere login` to sign in again; in a chat, call auth_cli_pair.';
const LIMITED = 'This login is limited to one app, and this request is not about one of them. To do this, sign in for all your apps: run `somewhere login` and choose All apps.';

let routes = {};
const requests = [];
const server = createServer((req, res) => {
  let text = '';
  req.on('data', (c) => (text += c));
  req.on('end', () => {
    const key = `${req.method} ${req.url.split('?')[0]}`;
    requests.push({ key, auth: req.headers.authorization, body: text ? JSON.parse(text) : null });
    const route = routes[key];
    const answer = typeof route === 'function' ? route(req) : route ?? { status: 404, body: { ok: false, error: 'NOT_FOUND', message: 'No such route.' } };
    res.statusCode = answer.status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(answer.body));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const apiUrl = `http://127.0.0.1:${server.address().port}/v1`;
test.after(() => server.close());

let lastConfigDir;
function configDir(config) {
  const home = mkdtempSync(join(tmpdir(), 'sw-logins-'));
  const dir = join(home, '.somewhere');
  mkdirSync(dir, { recursive: true });
  if (config) writeFileSync(join(dir, 'config.json'), JSON.stringify(config), { mode: 0o600 });
  return { home, dir };
}

function run(args, config = { token: 'smt_fixture', refresh_token: 'smtr_x', user: { email: 'fixture@example.invalid', username: '' } }, extraEnv = {}) {
  const { home, dir } = configDir(config);
  lastConfigDir = dir;
  requests.length = 0;
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [distIndex, ...args], {
      cwd: home,
      env: {
        ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1', SOMEWHERE_API_URL: apiUrl, SOMEWHERE_CONFIG_DIR: dir,
        SOMEWHERE_NO_BROWSER: '1', SOMEWHERE_NO_UPDATE_CHECK: '1', CI: '1', NO_PROXY: '127.0.0.1', ...extraEnv,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

const SESSIONS = [
  { id: 'key_this', label: 'laptop', status: 'active', current: true, scope: null, last_used_at: '2026-12-10T09:12:00.000Z',
    idle_days: 10, stops_working_at: '2026-12-20T09:12:00.000Z' },
  { id: 'key_ci', label: 'build-box', status: 'active', current: false, scope: { projects: ['p1', 'p2'] }, last_used_at: null,
    idle_days: 0, stops_working_at: null },
  { id: 'key_one', label: 'pair', status: 'active', current: false, scope: { projects: ['p1'] }, last_used_at: '2026-12-09T08:00:00.000Z',
    idle_days: 1, stops_working_at: '2026-12-10T08:00:00.000Z' },
  // An answer from before the platform sent the expiry fields.
  { id: 'key_old', label: 'old-vm', status: 'active', current: false, scope: null, last_used_at: null },
  { id: 'key_gone', label: 'stolen', status: 'revoked', current: false, scope: null, last_used_at: null, revoked_at: '2026-12-08T10:00:00.000Z' },
];

test('logins lists each login: name, reach, last use, expiry, and which one is this terminal', async () => {
  routes = { 'GET /v1/keys/sessions': { status: 200, body: { ok: true, data: { sessions: SESSIONS } } } };
  const r = await run(['logins']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(requests.map((q) => q.key), ['GET /v1/keys/sessions']);
  const out = r.stdout;
  assert.match(out, /laptop \(this terminal\)\n\s+id key_this · all apps · last used 2026-12-10 09:12 UTC · expires if unused by 2026-12-20 09:12 UTC/);
  assert.match(out, /build-box\n\s+id key_ci · only the 2 apps it was given · never used · never expires/);
  assert.match(out, /pair\n\s+id key_one · only the 1 app it was given · last used 2026-12-09 08:00 UTC · expires if unused by 2026-12-10 08:00 UTC/);
  assert.match(out, /old-vm\n\s+id key_old · all apps · never used\n/, 'no expiry text when the platform sent none');
  assert.match(out, /stolen\n\s+id key_gone · all apps · never used · signed out 2026-12-08 10:00 UTC/);
  assert.match(out, /logins revoke <id>/);
  assert.match(out, /logins revoke --others/);
});

test('server times read as ISO or as zoneless database text', async () => {
  const { formatServerTime } = await import(join(repoRoot, 'dist', 'commands', 'logins.js'));
  assert.equal(formatServerTime('2026-12-10T09:12:00.000Z'), '2026-12-10 09:12 UTC');
  assert.equal(formatServerTime('2026-12-10 09:12:00'), '2026-12-10 09:12 UTC');
  assert.equal(formatServerTime('soon'), 'soon');
});

test('logins --json prints the list the platform sent', async () => {
  routes = { 'GET /v1/keys/sessions': { status: 200, body: { ok: true, data: { sessions: SESSIONS } } } };
  const r = await run(['logins', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { logins: SESSIONS });
});

test('a login limited to some apps gets the platform sentence, in text and in --json', async () => {
  routes = { 'GET /v1/keys/sessions': { status: 403, body: { ok: false, error: 'LOGIN_SCOPE_FORBIDDEN', message: LIMITED } } };
  const text = await run(['logins']);
  assert.equal(text.status, 1);
  assert.ok(text.stderr.includes(LIMITED), text.stderr);
  const json = await run(['logins', '--json']);
  assert.equal(json.status, 1);
  const out = JSON.parse(json.stdout);
  assert.equal(out.error, 'LOGIN_SCOPE_FORBIDDEN');
  assert.equal(out.message, LIMITED);
});

test('logins revoke <id> signs one login out; --others signs out all but this terminal', async () => {
  routes = {
    'DELETE /v1/keys/sessions/key_ci': { status: 200, body: { ok: true, data: { revoked: true, id: 'key_ci', current: false } } },
    'DELETE /v1/keys/sessions/key_this': { status: 200, body: { ok: true, data: { revoked: true, id: 'key_this', current: true } } },
    'POST /v1/keys/sessions/revoke-others': { status: 200, body: { ok: true, data: { revoked: 3, kept: 'key_this' } } },
  };
  const one = await run(['logins', 'revoke', 'key_ci']);
  assert.equal(one.status, 0, one.stderr);
  assert.deepEqual(requests.map((q) => q.key), ['DELETE /v1/keys/sessions/key_ci']);
  assert.match(one.stdout, /Signed out login key_ci\. Its next request is refused\./);
  assert.doesNotMatch(one.stdout, /this terminal/);

  const own = await run(['logins', 'revoke', 'key_this']);
  assert.match(own.stdout, /That was this terminal's login\. Run `somewhere login` to sign in again\./);

  const others = await run(['logins', 'revoke', '--others']);
  assert.equal(others.status, 0, others.stderr);
  assert.deepEqual(requests.map((q) => q.key), ['POST /v1/keys/sessions/revoke-others']);
  assert.match(others.stdout, /Signed out 3 other logins\. This terminal stays signed in\./);

  const json = await run(['logins', 'revoke', '--others', '--json']);
  assert.deepEqual(JSON.parse(json.stdout), { revoked: 3, kept: 'key_this' });
});

test('logins revoke needs exactly one of <id> and --others, and sends nothing otherwise', async () => {
  routes = {};
  for (const args of [['logins', 'revoke'], ['logins', 'revoke', 'key_ci', '--others']]) {
    const r = await run(args);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Name one login or pass --others/);
    assert.deepEqual(requests, []);
  }
});

test('an API call refused as unused prints the platform sentence and is not retried or refreshed', async () => {
  routes = {
    'GET /v1/keys/sessions': { status: 401, body: { ok: false, error: 'INVALID_API_KEY', code: 'LOGIN_EXPIRED_UNUSED', message: EXPIRED } },
  };
  const text = await run(['logins']);
  assert.equal(text.status, 1);
  assert.ok(text.stderr.includes(EXPIRED), text.stderr);
  assert.deepEqual(requests.map((q) => q.key), ['GET /v1/keys/sessions']);
  const json = await run(['logins', '--json']);
  const out = JSON.parse(json.stdout);
  assert.equal(out.error, 'LOGIN_EXPIRED_UNUSED');
  assert.equal(out.message, EXPIRED);
});

test('a refresh refused as unused prints the platform sentence and the request is not retried', async () => {
  routes = {
    'GET /v1/keys/sessions': { status: 401, body: { ok: false, error: 'API_KEY_EXPIRED', message: 'API key expired.' } },
    'POST /v1/keys/cli-pair/refresh': { status: 401, body: { ok: false, error: 'LOGIN_EXPIRED_UNUSED', message: EXPIRED } },
  };
  const r = await run(['logins', '--json']);
  assert.equal(r.status, 1);
  assert.deepEqual(requests.map((q) => q.key), ['GET /v1/keys/sessions', 'POST /v1/keys/cli-pair/refresh']);
  const out = JSON.parse(r.stdout);
  assert.equal(out.error, 'LOGIN_EXPIRED_UNUSED');
  assert.equal(out.message, EXPIRED);
  assert.doesNotMatch(r.stdout + r.stderr, /refresh token/i);
});

test('whoami adds the expiry to the session line only when the platform sends it', async () => {
  const whoami = (session) => ({
    'GET /v1/auth/whoami': { status: 200, body: { ok: true, data: {
      user: { email: 'fixture@example.invalid', name: null, username: null, effective_tier: 'free' }, stats: {}, session,
    } } },
    'GET /v1/pricing': { status: 200, body: { ok: true, data: { tiers: [] } } },
  });
  routes = whoami({ id: 'key_this', label: 'laptop', expires_at: null, scope: null, idle_days: 10, stops_working_at: '2026-12-20T09:12:00.000Z' });
  const withExpiry = await run(['whoami']);
  assert.match(withExpiry.stdout, /session laptop · access: all projects · expires if unused by 2026-12-20 09:12 UTC/);
  routes = whoami({ id: 'key_this', label: 'laptop', expires_at: null, scope: { projects: ['p1'] }, idle_days: 0, stops_working_at: null });
  const never = await run(['whoami']);
  assert.match(never.stdout, /session laptop · access: 1 project only \(p1\).* · never expires/);
  routes = whoami({ id: 'key_this', label: 'laptop', expires_at: null, scope: null });
  const without = await run(['whoami']);
  assert.match(without.stdout, /session laptop · access: all projects\n/);
  assert.ok(!requests.some((q) => q.key === 'GET /v1/keys/sessions'), 'whoami makes no extra call for the expiry');
});

function deviceRoutes(approved) {
  return {
    'POST /v1/auth/device-code': (req) => ({ status: 200, body: { ok: true, data: {
      code: 'ABCD-EFGH', approval_url: 'https://fixture.invalid/app/pair', verifier_bound: true, expires_in: 600,
    } } }),
    'POST /v1/auth/device-code/status': { status: 200, body: { ok: true, data: {
      status: 'approved', token: 'smt_new', refresh_token: 'smtr_n', email: 'fixture@example.invalid', scope: null, ...approved,
    } } },
  };
}

test('login prints the name and expiry the approval page chose', async () => {
  routes = deviceRoutes({ name: 'laptop', idle_days: 30 });
  const chosen = await run(['login'], null);
  assert.equal(chosen.status, 0, chosen.stderr);
  assert.match(chosen.stdout, /Name: laptop/);
  assert.match(chosen.stdout, /Expires: when unused for 30 days/);
  assert.doesNotMatch(chosen.stdout, /smt_new|smtr_n/);

  routes = deviceRoutes({ name: null, idle_days: 0 });
  const never = await run(['login'], null);
  assert.match(never.stdout, /Device: /);
  assert.match(never.stdout, /Expires: never/);

  routes = deviceRoutes({ idle_days: 1 });
  const oneDay = await run(['login'], null);
  assert.match(oneDay.stdout, /Expires: when unused for 1 day\n/);

  // An older platform sends neither field: no expiry line, nothing breaks.
  routes = deviceRoutes({});
  const older = await run(['login'], null);
  assert.equal(older.status, 0, older.stderr);
  assert.match(older.stdout, /Device: /);
  assert.doesNotMatch(older.stdout, /Expires:/);
});

test('login help no longer carries the 90-day sentence and points at logins', async () => {
  routes = {};
  const r = await run(['login', '--help'], null);
  assert.doesNotMatch(r.stdout, /90 days/);
  assert.match(r.stdout, /somewhere logins` lists your logins/);
});

const paired = { token: 'smt_paired', user: { email: 'fixture@example.invalid', username: '' } };

test('logout with no refresh token on disk ends the login with its own key and an empty body', async () => {
  routes = { 'POST /v1/auth/cli-logout': { status: 200, body: { ok: true, data: { logged_out: true } } } };
  const r = await run(['logout'], paired);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(requests.map((q) => [q.key, q.auth, q.body]), [['POST /v1/auth/cli-logout', 'Bearer smt_paired', {}]]);
  assert.match(r.stdout, /session was revoked on the server/);
  assert.equal(existsSync(join(lastConfigDir, 'config.json')), false);
});

test('logout with a hand-made key says the key still works and how to revoke it', async () => {
  routes = { 'POST /v1/auth/cli-logout': { status: 401, body: { ok: false, error: 'INVALID_REFRESH_TOKEN', message: 'Refresh token is invalid or unavailable.' } } };
  const r = await run(['logout'], paired);
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout + r.stderr;
  assert.match(out, /ended no login for this key: it is a hand-made key/);
  assert.match(out, /api DELETE \/v1\/keys\/<id>/);
  assert.match(out, /Logged out locally/);
  assert.equal(existsSync(join(lastConfigDir, 'config.json')), false);
});

test('auth set saves a key limited to some apps: the account profile is refused, whoami names the person', async () => {
  routes = {
    'GET /v1/auth/platform-me': { status: 403, body: { ok: false, error: 'LOGIN_SCOPE_FORBIDDEN', message: LIMITED } },
    'GET /v1/auth/whoami': { status: 200, body: { ok: true, data: {
      user: { email: 'fixture@example.invalid', username: null }, session: { id: 'key_p', scope: { projects: ['p1'] } },
    } } },
  };
  const r = await run(['auth', 'set'], null, { SOMEWHERE_TOKEN: 'smt_limited' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(requests.map((q) => q.key), ['GET /v1/auth/platform-me', 'GET /v1/auth/whoami']);
  const saved = JSON.parse(readFileSync(join(lastConfigDir, 'config.json'), 'utf8'));
  assert.equal(saved.token, 'smt_limited');
  assert.equal(saved.user.email, 'fixture@example.invalid');
  assert.equal(saved.temporary, undefined);
});

test('an account-wide command on a limited login shows the platform sentence as is', async () => {
  routes = { 'GET /v1/github/app/installations': { status: 403, body: { ok: false, error: 'LOGIN_SCOPE_FORBIDDEN', message: LIMITED } },
    'GET /v1/projects/p1': { status: 200, body: { ok: true, data: { id: 'p1', name: 'one' } } } };
  const r = await run(['git', 'connect', 'owner/repo', '--project', 'p1', '--json']);
  assert.equal(r.status, 1);
  const out = JSON.parse(r.stdout);
  assert.equal(out.error, 'LOGIN_SCOPE_FORBIDDEN');
  assert.equal(out.message, LIMITED);
});

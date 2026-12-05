import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertJsonFields } from './json-fields.mjs';

// tsks 668f0ce2 / b05cf814: `somewhere test-users` prepares preverified signed-in test users as
// standard Playwright storageState files, reads a fresh verification code, and cleans up only
// what this folder created. Offline against a stub of the existing platform APIs.
const distIndex = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');
const DEV_KEY = 'smt_developer_secret_key';
const ORIGIN = 'https://tu-app.somewhere.site';

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (iat, exp, sub) => `${b64({ alg: 'HS256' })}.${b64({ sub, iat, exp })}.sig_${sub}`;

const api = { calls: [], live: new Map(), failCreateAt: null, createCount: 0, messages: [], listFails: false };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  let raw = ''; for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : undefined;
  api.calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, auth: req.headers.authorization });
  res.setHeader('Content-Type', 'application/json');
  const send = (status, value) => { res.statusCode = status; res.end(JSON.stringify(value)); };
  const p = url.pathname;
  if (req.method === 'GET' && p.endsWith('/db/access-map')) {
    if (api.waitForOrigin && !api.originSeen) {
      await Promise.race([
        new Promise(resolve => { api.originArrived = resolve; }),
        new Promise(resolve => setTimeout(resolve, 1_000)),
      ]);
      if (!api.originSeen) return send(503, { ok: false, error: 'UNAVAILABLE', message: 'Origin was not requested concurrently.' });
    }
    assert.equal(url.searchParams.get('project_id'), 'proj_tu');
    return send(200, { ok: true, data: { browser_data: { contract_digest: 'a'.repeat(64) } } });
  }
  if (req.method === 'GET' && p.endsWith('/projects/proj_tu/urls')) {
    api.originSeen = true;
    api.originArrived?.();
    return send(200, { ok: true, data: { prod_fallback: ORIGIN } });
  }
  if (req.method === 'GET' && /\/projects\/(proj_tu|tu-app)$/.test(p)) return send(200, { ok: true, data: { id: 'proj_tu', subdomain: 'tu-app' } });
  if (req.method === 'POST' && p.endsWith('/auth/test-users')) {
    api.createCount += 1;
    if (api.failCreateAt === api.createCount) return send(409, { ok: false, error: 'TEST_USERS_CAP_REACHED', message: 'This project already has 25 live test identities.' });
    const iat = 1_800_000_000 + api.createCount;
    const identities = Array.from({ length: body.count }, (_, i) => {
      const id = `u_${api.createCount}_${i}`;
      api.live.set(id, body.role);
      return { user: { id, email: `t-${body.label}-${id}@tu-app.test.somewhere.site`, role: body.role, email_verified: true, test: true, created_at: iat },
        access_token: jwt(iat, iat + 60, id), refresh_token: `rt_${id}_secret`, session_token: `st_${id}`, expires_in: 60, session_ttl_seconds: 3600 };
    });
    return send(201, { ok: true, data: { identities } });
  }
  if (req.method === 'GET' && p.endsWith('/auth/test-users')) {
    if (api.listFails) return send(503, { ok: false, error: 'UNAVAILABLE', message: 'later' });
    return send(200, { ok: true, data: { identities: [...api.live.keys()].map((id) => ({ id, test: true })) } });
  }
  if (req.method === 'DELETE' && p.endsWith('/auth/test-users')) {
    const ids = (body.ids ?? []).filter(id => !api.keepOnDelete?.includes(id));
    for (const id of ids) api.live.delete(id);
    return send(200, { ok: true, data: { deleted: ids.length, ids } });
  }
  if (req.method === 'GET' && p.endsWith('/email/test-inbox')) return send(200, { ok: true, data: { address: url.searchParams.get('address'), messages: api.messages } });
  send(404, { ok: false, error: 'NOT_FOUND', message: req.url });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const apiUrl = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

function run(args, cwd, configDir) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [distIndex, 'test-users', ...args], { cwd, env: { ...process.env, NO_COLOR: '1', SOMEWHERE_API_URL: apiUrl, SOMEWHERE_CONFIG_DIR: configDir } });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    child.on('close', (status) => resolve({ status, out }));
  });
}

function fixture({ linked = 'proj_tu' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sw-test-users-'));
  const configDir = join(root, 'config');
  const app = join(root, 'app');
  mkdirSync(configDir); mkdirSync(app);
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ token: DEV_KEY, user: { email: 'd@e.f', username: 'd' } }));
  if (linked) writeFileSync(join(app, '.somewhere.json'), JSON.stringify({ project_id: linked }));
  return { app, configDir };
}
const reset = () => { api.calls = []; api.live = new Map(); api.failCreateAt = null; api.createCount = 0; api.messages = []; api.listFails = false; api.keepOnDelete = undefined; api.waitForOrigin = false; api.originSeen = false; api.originArrived = undefined; };
const mode = (path) => statSync(path).mode & 0o777;
const allStateText = (app) => readdirSync(join(app, '.somewhere', 'test')).map((f) => readFileSync(join(app, '.somewhere', 'test', f), 'utf8')).join('\n');

test('prepare writes one private Playwright storageState per actor with the hosted-verify seed and server expiry', async () => {
  reset();
  const { app, configDir } = fixture();
  const r = await run(['prepare', 'alice', 'bob:admin'], app, configDir);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /Data contract digest: a{64}/);
  const dir = join(app, '.somewhere', 'test');
  assert.equal(mode(dir), 0o700);
  for (const f of ['alice.state.json', 'bob.state.json', 'manifest.json']) assert.equal(mode(join(dir, f)), 0o600, f);
  assert.match(readFileSync(join(app, '.gitignore'), 'utf8'), /^\.somewhere\/test\/$/m);

  const state = JSON.parse(readFileSync(join(dir, 'alice.state.json'), 'utf8'));
  const [access, refresh] = state.cookies;
  assert.deepEqual([access.name, refresh.name], ['__Host-token', '__Host-sw_refresh_token']);
  for (const c of state.cookies) assert.deepEqual([c.domain, c.path, c.httpOnly, c.secure, c.sameSite], ['tu-app.somewhere.site', '/', true, true, 'Lax']);
  assert.equal(access.expires, 1_800_000_001 + 3600, 'access cookie lives for the session, so an expired token is still presented for refresh');
  assert.equal(JSON.parse(Buffer.from(access.value.split('.')[1], 'base64url')).exp, 1_800_000_001 + 60, 'the access token keeps its own expiry');
  assert.equal(refresh.expires, 1_800_000_001 + 3600, 'refresh cookie expires with the server session (iat + session_ttl_seconds)');
  assert.equal(state.origins[0].origin, ORIGIN);
  const ls = Object.fromEntries(state.origins[0].localStorage.map((e) => [e.name, e.value]));
  assert.deepEqual(Object.keys(ls).sort(), ['sw_access_token', 'sw_auth', 'sw_auth_user']);
  const auth = JSON.parse(ls.sw_auth);
  assert.equal(auth.access_token, access.value);
  assert.equal(auth.token, access.value);
  assert.equal(auth.refresh_token, refresh.value);
  assert.equal(auth.expires_at, (1_800_000_001 + 60) * 1000);

  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.status, 'prepared');
  assert.deepEqual(manifest.actors.map((a) => [a.name, a.role]), [['alice', 'user'], ['bob', 'admin']]);
  assert.match(manifest.retained_note, /App rows, files and stored test mail .* are kept/);
  assert.doesNotMatch(JSON.stringify(manifest), /eyJ|rt_|st_|access_token|refresh_token/, 'manifest holds no token');
  assert.doesNotMatch(r.out, /eyJ|rt_u_|st_u_|sig_u_/, 'stdout holds no token');
  assert.ok(!allStateText(app).includes(DEV_KEY), 'the developer key is never written to state');
  const creates = api.calls.filter((c) => c.method === 'POST');
  assert.deepEqual(creates.map((c) => [c.body.role, c.body.count, c.body.include_tokens]), [['user', 1, true], ['admin', 1, true]]);
});

test('prepare overlaps the origin and access-map reads before creating users', async () => {
  reset();
  api.waitForOrigin = true;
  const { app, configDir } = fixture();
  const r = await run(['prepare', 'alice', '--json'], app, configDir);
  assert.equal(r.status, 0, r.out);
  assertJsonFields('somewhere test-users prepare --json', JSON.parse(r.out));
  const routes = api.calls.map(c => [c.method, c.path]);
  const create = routes.findIndex(([method, path]) => method === 'POST' && path.endsWith('/auth/test-users'));
  assert.equal(create, 3);
  assert.ok(routes.slice(0, create).some(([, path]) => path.endsWith('/urls')));
  assert.ok(routes.slice(0, create).some(([, path]) => path.endsWith('/access-map')));
});

test('prepare refuses an unlinked folder, another project, and any non-production origin, before creating anyone', async () => {
  reset();
  const unlinked = fixture({ linked: null });
  assert.equal((await run(['prepare', 'alice'], unlinked.app, unlinked.configDir)).status, 1);
  const other = fixture({ linked: 'proj_other' });
  const mismatch = await run(['prepare', 'alice', '--project', 'proj_tu'], other.app, other.configDir);
  assert.match(mismatch.out, /PROJECT_FOLDER_MISMATCH/);
  const { app, configDir } = fixture();
  const preview = await run(['prepare', 'alice', '--origin', 'https://tu-app-draft.somewhere.site'], app, configDir);
  assert.equal(preview.status, 1);
  assert.match(preview.out, /UNSUPPORTED_ORIGIN/);
  assert.equal(api.calls.filter((c) => c.method === 'POST').length, 0, 'no identity created');
  assert.ok(!existsSync(join(app, '.somewhere', 'test')), 'no state written');
});

test('a partly failed prepare records the identities that were created, and a second prepare waits for cleanup', async () => {
  reset();
  api.failCreateAt = 2;
  const { app, configDir } = fixture();
  const r = await run(['prepare', 'alice', 'bob:admin'], app, configDir);
  assert.equal(r.status, 1);
  assert.match(r.out, /TEST_USERS_CAP_REACHED/);
  const manifest = JSON.parse(readFileSync(join(app, '.somewhere', 'test', 'manifest.json'), 'utf8'));
  assert.equal(manifest.status, 'partial');
  assert.deepEqual(manifest.actors.map((a) => a.name), ['alice']);
  const again = await run(['prepare', 'carol'], app, configDir);
  assert.match(again.out, /TEST_USERS_NOT_CLEANED/);
});

test('inbox returns only mail newer than the checkpoint, and reveals the magic link only on explicit request', async () => {
  reset();
  const { app, configDir } = fixture();
  const address = 'signup-abc@tu-app.test.somewhere.site';
  const checkpoint = Date.parse('2026-10-21T20:00:00Z');
  api.messages = [
    { id: 'old', to: address, subject: 'Old', verification_code: '111111', magic_link: 'https://tu-app.somewhere.site/v?t=OLDSECRET', created_at: '2026-10-21T19:59:00Z' },
    { id: 'other', to: 'someone@tu-app.test.somewhere.site', subject: 'Other', verification_code: '999999', magic_link: null, created_at: '2026-10-21T20:05:00Z' },
  ];
  const stale = await run(['inbox', address, '--since', String(checkpoint)], app, configDir);
  assert.equal(stale.status, 1);
  assert.match(stale.out, /TEST_INBOX_NO_NEW_MESSAGE/);
  assert.doesNotMatch(stale.out, /111111|999999/, 'a stale or foreign code is never returned');

  api.messages.push({ id: 'new', to: address, subject: 'Verify', verification_code: '424242', magic_link: 'https://tu-app.somewhere.site/v?t=NEWSECRET', created_at: '2026-10-21T20:01:00Z' });
  const text = await run(['inbox', address, '--since', String(checkpoint)], app, configDir);
  assert.equal(text.status, 0, text.out);
  assert.match(text.out, /verification_code: 424242/);
  assert.doesNotMatch(text.out, /NEWSECRET/);
  const json = JSON.parse((await run(['inbox', address, '--since', '2026-10-21T20:00:00Z', '--json'], app, configDir)).out);
  assertJsonFields('somewhere test-users inbox --json', json);
  assert.equal(json.message.verification_code, '424242');
  assert.equal(json.message.magic_link_present, true);
  assert.equal(json.message.magic_link, undefined);
  const withLink = JSON.parse((await run(['inbox', address, '--since', String(checkpoint), '--json', '--include-link'], app, configDir)).out);
  assert.equal(withLink.message.magic_link, 'https://tu-app.somewhere.site/v?t=NEWSECRET');
  const file = await run(['inbox', address, '--since', String(checkpoint), '--link-out', 'verify-link.txt'], app, configDir);
  assert.doesNotMatch(file.out, /NEWSECRET/);
  assert.equal(mode(join(app, '.somewhere', 'test', 'verify-link.txt')), 0o600);
  assert.equal((await run(['inbox', address, '--since', String(checkpoint), '--link-out', '../escape.txt'], app, configDir)).status, 1);
  const wait = api.calls.filter((c) => c.path.endsWith('/email/test-inbox')).at(-1);
  assert.equal(wait.query.address, address);
});

test('inbox without --since reads the last 10 minutes', async () => {
  reset();
  const { app, configDir } = fixture();
  const address = 'signup-def@tu-app.test.somewhere.site';
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  api.messages = [{ id: 'old', to: address, subject: 'Old', verification_code: '111111', magic_link: null, created_at: ago(11) }];
  const none = await run(['inbox', address], app, configDir);
  assert.equal(none.status, 1);
  assert.match(none.out, /TEST_INBOX_NO_NEW_MESSAGE/);
  assert.doesNotMatch(none.out, /111111/, 'mail older than 10 minutes is not returned');
  api.messages.push({ id: 'new', to: address, subject: 'Verify', verification_code: '525252', magic_link: null, created_at: ago(2) });
  const json = JSON.parse((await run(['inbox', address, '--json'], app, configDir)).out);
  assert.equal(json.message.verification_code, '525252');
  assert.ok(Date.now() - json.since >= 10 * 60_000 - 5_000 && Date.now() - json.since <= 10 * 60_000 + 5_000, 'since defaults to 10 minutes ago');
});

test('inbox lists every message after the checkpoint, newest first, so a later invitation does not hide the sign-up code', async () => {
  reset();
  const { app, configDir } = fixture();
  const address = 'invited-abc@tu-app.test.somewhere.site';
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  api.messages = [
    { id: 'signup', to: address, subject: 'Verify your email', verification_code: '616161', magic_link: null, created_at: ago(3) },
    { id: 'invite', to: address, subject: 'You are invited to Team', verification_code: null, magic_link: 'https://tu-app.somewhere.site/i?t=INV', created_at: ago(1) },
  ];
  const json = JSON.parse((await run(['inbox', address, '--json'], app, configDir)).out);
  assert.deepEqual(json.messages.map((m) => m.id), ['invite', 'signup']);
  assert.equal(json.message.id, 'invite', 'message stays the newest');
  assert.equal(json.messages[1].verification_code, '616161');
  assert.equal(json.messages[0].magic_link, undefined, 'links stay out without --include-link');
  const plain = await run(['inbox', address], app, configDir);
  assert.equal(plain.status, 0);
  assert.match(plain.out, /You are invited to Team[\s\S]*Verify your email[\s\S]*616161/);
});

test('address gives a fresh test-domain mailbox and the time to read from, without creating anyone', async () => {
  reset();
  const { app, configDir } = fixture();
  const out = JSON.parse((await run(['address', '--name', 'invitee', '--json'], app, configDir)).out);
  assert.match(out.address, /^invitee-[0-9a-f]{12}@tu-app\.test\.somewhere\.site$/);
  assertJsonFields('somewhere test-users address --json', out);
  assert.ok(Number.isInteger(out.since));
  assert.equal(out.since_iso, new Date(out.since).toISOString());
  assert.equal('checkpoint' in out, false);
  assert.equal(api.calls.filter((c) => c.path.endsWith('/auth/test-users')).length, 0);
});

test('cleanup deletes only the recorded ids, trusts their complete receipt and keeps app data', async () => {
  reset();
  const { app, configDir } = fixture();
  assert.equal((await run(['prepare', 'alice', 'bob'], app, configDir)).status, 0);
  api.live.set('someone_else', 'user'); // a test user this folder did not create
  const r = await run(['cleanup', '--json'], app, configDir);
  assert.equal(r.status, 0, r.out);
  const receipt = JSON.parse(r.out);
  assertJsonFields('somewhere test-users cleanup --json', receipt);
  const delIndex = api.calls.findIndex(c => c.method === 'DELETE');
  const del = api.calls[delIndex];
  assert.equal(api.calls.slice(delIndex + 1).some(c => c.method === 'GET' && c.path.endsWith('/auth/test-users')), false);
  assert.deepEqual(del.body, { project_id: 'proj_tu', ids: ['u_1_0', 'u_1_1'] }, 'only recorded ids, never all:true');
  assert.deepEqual(receipt.identities.removed, ['u_1_0', 'u_1_1']);
  assert.deepEqual([receipt.identities.remaining, receipt.identities.unknown], [[], []]);
  assert.match(receipt.app_data_files_and_test_mail, /^retained: .*kept/);
  assert.deepEqual(receipt.local_state.removed.sort(), ['alice.state.json', 'bob.state.json']);
  assert.ok(api.live.has('someone_else'), 'another identity is untouched');
  const dir = join(app, '.somewhere', 'test');
  assert.ok(!existsSync(join(dir, 'manifest.json')));
  assert.equal(mode(join(dir, 'cleanup-receipt.json')), 0o600);
});

test('cleanup that cannot confirm removal keeps the manifest and the state, and exits non-zero', async () => {
  reset();
  const { app, configDir } = fixture();
  assert.equal((await run(['prepare', 'alice', 'bob'], app, configDir)).status, 0);
  api.keepOnDelete = ['u_1_1'];
  const r = await run(['cleanup', '--json'], app, configDir);
  assert.equal(r.status, 1);
  const receipt = JSON.parse(r.out);
  assert.deepEqual([receipt.identities.removed, receipt.identities.remaining], [['u_1_0'], ['u_1_1']]);
  const manifest = JSON.parse(readFileSync(join(app, '.somewhere', 'test', 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.actors.map((a) => a.user_id), ['u_1_1']);
  assert.ok(existsSync(join(app, '.somewhere', 'test', 'bob.state.json')), 'state kept for the identity still live');
  api.listFails = true;
  const unknown = JSON.parse((await run(['cleanup', '--json'], app, configDir)).out);
  assert.deepEqual(unknown.identities.unknown, ['u_1_1'], 'an unconfirmed readback is unknown, not removed');
});

test('a manifest whose state file points outside .somewhere/test is refused and nothing is deleted', async () => {
  reset();
  const { app, configDir } = fixture();
  assert.equal((await run(['prepare', 'alice'], app, configDir)).status, 0);
  const outside = join(app, 'precious.txt');
  writeFileSync(outside, 'keep me');
  const path = join(app, '.somewhere', 'test', 'manifest.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  manifest.actors[0].state_file = '../../precious.txt';
  writeFileSync(path, JSON.stringify(manifest));
  const r = await run(['cleanup'], app, configDir);
  assert.equal(r.status, 1);
  assert.match(r.out, /MANIFEST_INVALID/);
  assert.equal(readFileSync(outside, 'utf8'), 'keep me', 'the file outside the state dir is untouched');
  assert.equal(api.calls.filter((c) => c.method === 'DELETE').length, 0, 'no identity deleted from a refused manifest');
  manifest.actors[0].state_file = 'alice.state.json';
  manifest.actors[0].name = '../alice';
  writeFileSync(path, JSON.stringify(manifest));
  assert.match((await run(['cleanup'], app, configDir)).out, /MANIFEST_INVALID/);
  assert.match((await run(['inbox', '../alice', '--since', '0'], app, configDir)).out, /MANIFEST_INVALID/);
});


// Feature builds, Dec 1: a crashed run left rotated, unsaved sessions, and getting working users back took a
// cleanup then a prepare (33 minutes across builders). The refusal names the one-step command, and --replace does it.
test('a second prepare names --replace, and prepare --replace removes the recorded users and prepares new ones in one step', async () => {
  reset();
  const { app, configDir } = fixture();
  assert.equal((await run(['prepare', 'alice', 'bob:admin'], app, configDir)).status, 0);
  const refused = await run(['prepare', 'alice', 'bob:admin'], app, configDir);
  assert.equal(refused.status, 1);
  assert.match(refused.out, /replace them in one step: `somewhere test-users prepare alice bob:admin --replace`/);
  const r = await run(['prepare', 'alice', 'bob:admin', '--replace'], app, configDir);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /Removed 2 recorded test user\(s\).*app data is kept/);
  const del = api.calls.find((c) => c.method === 'DELETE');
  assert.deepEqual(del.body, { project_id: 'proj_tu', ids: ['u_1_0', 'u_2_0'] }, 'only the recorded ids');
  const manifest = JSON.parse(readFileSync(join(app, '.somewhere', 'test', 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.actors.map((a) => [a.name, a.role]), [['alice', 'user'], ['bob', 'admin']]);
  assert.ok(manifest.actors.every((a) => api.live.has(a.user_id)), 'the new users are live');
  assert.ok(!api.live.has('u_1_0') && !api.live.has('u_2_0'), 'the old users are gone');
});

test('prepare --replace that cannot remove a recorded user prepares nobody', async () => {
  reset();
  const { app, configDir } = fixture();
  assert.equal((await run(['prepare', 'alice'], app, configDir)).status, 0);
  api.keepOnDelete = ['u_1_0'];
  const r = await run(['prepare', 'alice', '--replace'], app, configDir);
  assert.equal(r.status, 1);
  assert.match(r.out, /could not be removed.*none were replaced/);
  assert.equal(api.createCount, 1, 'no new user was created');
});

test('prepare JSON lists the actor IDs recorded in the manifest', async () => {
  reset();
  const { app, configDir } = fixture();
  const r = await run(['prepare', 'alice', 'bob', '--json'], app, configDir);
  assert.equal(r.status, 0, r.out);
  const { actors, manifest } = JSON.parse(r.out);
  assert.deepEqual(actors, [{ name: 'alice', user_id: 'u_1_0' }, { name: 'bob', user_id: 'u_1_1' }]);
  assert.deepEqual(actors, manifest.actors.map(({ name, user_id }) => ({ name, user_id })));
});

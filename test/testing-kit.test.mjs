import assert from 'node:assert/strict';
import test from 'node:test';
import { dataFilterFindings } from '../dist/lib/source-lint.js';
import { Results, callerOf, openTestApp } from '../dist/lib/testing-app.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UserSession } from '../dist/testing.js';

test('data-filter rule names operators the app data endpoint refuses, and only those', () => {
  const browser = "import { data } from 'somewhere:data';\nconst a = await data.tasks.list({ where: { id: { in: ids } } as any });\nconst b = await data.tasks.list({ where: { team_id: 't' } });";
  const variable = "import { data } from 'somewhere:data';\nconst where: Record<string, unknown> = { due: { gte: '2026' } };\nawait data.tasks.list({ where } as never);";
  const testFile = "import { openTestApp } from '@somewhere-cloud/cli/testing';\nawait a.data('tasks', { operation: 'list', where: { 'status': { 'ne': 'x' } } });";
  const server = "export default sw.endpoint({ handler: async (_, sw) => sw.db.from('tasks', { where: { id: { in: ids } } }) });";
  const found = dataFilterFindings({ 'src/a.ts': browser, 'src/b.ts': variable, 'tests/c.mjs': testFile, 'api/d.ts': server, 'src/e.d.ts': browser });
  assert.deepEqual(found.map(f => [f.file, f.line, f.rule]), [['src/a.ts', 2, 'somewhere/data-filter'], ['src/b.ts', 3, 'somewhere/data-filter'], ['tests/c.mjs', 2, 'somewhere/data-filter']]);
  assert.match(found[0].message, /where\.id uses \{ in: … \}.*DATA_INPUT_INVALID/);
  assert.match(found[1].message, /where\.due uses \{ gte/);
});

test('an unlinked folder names the folder and the command that links it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'unlinked-app-'));
  await assert.rejects(openTestApp({ projectDir: dir }), (e) => {
    assert.match(e.message, /No linked Somewhere app in .*unlinked-app-/);
    assert.match(e.message, /init --link --project <name-or-id>/);
    return true;
  });
});

test('checks report PASS and FAIL lines without throwing', (t) => {
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  const results = new Results();
  const reply = { status: 403, ok: false, body: { error: 'NO' }, text: '{"error":"NO"}', requestId: 'r1' };
  assert.deepEqual(results.expect(reply, [403, 404], 'refused'), { error: 'NO' });
  results.expect(reply, 200, 'allowed');
  results.check('plain', true);
  assert.deepEqual([results.passed, results.failed], [2, 1]);
  assert.equal(lines[0], 'PASS refused');
  assert.equal(lines[1], 'FAIL allowed — expected 200, got 403 (request r1) NO');
});

test('caller methods send JSON and read the reply', async (t) => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    seen.push([options.method, url.pathname, options.body ?? null]);
    return new Response(JSON.stringify({ ok: true }), { status: 201, headers: { 'x-request-id': 'req-1' } });
  });
  const caller = callerOf(new UserSession('https://fixture.test'));
  const reply = await caller.post('/api/tasks', { title: 'x' });
  assert.deepEqual([reply.status, reply.body, reply.requestId], [201, { ok: true }, 'req-1']);
  await caller.get('/api/tasks');
  await caller.delete('/api/tasks/1');
  assert.deepEqual(seen, [['POST', '/api/tasks', '{"title":"x"}'], ['GET', '/api/tasks', null], ['DELETE', '/api/tasks/1', null]]);
});

test('a test user makes the browser groups calls through /__sw/data with the linked contract', async (t) => {
  const origin = 'https://fixture.test';
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    seen.push({ path: url.pathname, origin: options.headers.get('Origin'), body });
    if (body.groups === 'leave') return Response.json({ error: 'LAST_OWNER', message: 'last owner' }, { status: 409 });
    return Response.json({ data: { op: body.groups } });
  });
  let writes = 0;
  const target = { projectId: 'fixture', origin, contractDigest: 'c'.repeat(64) };
  const groups = callerOf(new UserSession(origin, { target }), () => { writes++; }).groups;
  const created = await groups.create({ name: 'Crew' });
  assert.deepEqual([created.status, created.body], [200, { data: { op: 'create' } }]);
  await groups.list();
  await groups.get('grp_1');
  await groups.members('grp_1', { limit: 5 });
  await groups.invite('grp_1', { email: 'b@example.test', role: 'member' });
  await groups.invitations('grp_1');
  await groups.revokeInvitation('inv_12345678');
  await groups.remove('grp_1', 'u2');
  await groups.setRole('grp_1', 'u2', 'admin');
  const left = await groups.leave('grp_1');
  // A refusal is a reply with the platform's status and code, not a throw.
  assert.deepEqual([left.status, left.ok, left.body.error], [409, false, 'LAST_OWNER']);
  const contract = target.contractDigest;
  assert.deepEqual(seen.map(({ body }) => body), [
    { name: 'Crew', contract, groups: 'create' },
    { contract, groups: 'list' },
    { group_id: 'grp_1', contract, groups: 'get' },
    { group_id: 'grp_1', limit: 5, contract, groups: 'members' },
    { group_id: 'grp_1', email: 'b@example.test', role: 'member', contract, groups: 'invite' },
    { group_id: 'grp_1', contract, groups: 'invitations' },
    { invite_id: 'inv_12345678', contract, groups: 'revoke_invitation' },
    { group_id: 'grp_1', user_id: 'u2', contract, groups: 'remove' },
    { group_id: 'grp_1', user_id: 'u2', role: 'admin', contract, groups: 'set_role' },
    { group_id: 'grp_1', contract, groups: 'leave' },
  ]);
  assert.ok(seen.every((call) => call.path === '/__sw/data' && call.origin === origin));
  // create, invite, revokeInvitation, remove and setRole succeeded; reads and the refused leave are not writes.
  assert.equal(writes, 5);
});

// tsk_3eb1d72a: a multipart upload, a file or a CSV string goes as it is; plain values stay JSON.
test('a test user sends FormData, Blob, binary and string bodies as they are, and anything else as JSON', async (t) => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    seen.push({ path: url.pathname, type: options.headers.get('Content-Type'), origin: options.headers.get('Origin'), body: options.body });
    return Response.json({ ok: true });
  });
  const caller = callerOf(new UserSession('https://fixture.test'));
  const form = new FormData();
  form.set('file', new Blob(['a,b\n1,2\n'], { type: 'text/csv' }), 'rows.csv');
  const blob = new Blob(['a,b\n1,2\n'], { type: 'text/csv' });
  const bytes = new Uint8Array([1, 2, 3]);
  await caller.post('/api/import', form);
  await caller.put('/api/import', blob);
  await caller.patch('/api/import', bytes);
  await caller.post('/api/import', 'a,b\n1,2\n');
  await caller.post('/api/tasks', { title: 'x' });
  assert.equal(seen[0].body, form);
  assert.equal(seen[1].body, blob);
  assert.equal(seen[2].body, bytes);
  assert.equal(seen[3].body, 'a,b\n1,2\n');
  assert.deepEqual(seen.slice(0, 4).map((s) => s.type), [null, null, null, null], 'fetch sets the content type of a body sent as it is');
  assert.deepEqual([seen[4].type, seen[4].body], ['application/json', '{"title":"x"}']);
  assert.ok(seen.every((s) => s.origin === 'https://fixture.test'), 'every write carries the app Origin');
});

// tsk_59628232: a page opened as a test user this run made gets its own session, so the page's refresh never spends
// the refresh token the script's own calls hold.
test('a page gets its own session for a test user, falls back only where the platform has no such call', async () => {
  const { pageSessionFor, REFRESH_COOKIE } = await import('../dist/lib/test-identities.js');
  const { CliApiError } = await import('../dist/lib/client.js');
  const calls = [];
  const issued = { user: { id: 'u1', email: 't-x@app.test.somewhere.site' }, access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 900, session_ttl_seconds: 3600 };
  const ok = { call: async (...args) => { calls.push(args); return issued; } };
  const state = await pageSessionFor(ok, 'proj', 'https://app.example.test', 'u1');
  assert.deepEqual(calls, [['POST', '/auth/test-users/session', { project_id: 'proj', user_id: 'u1' }]]);
  assert.equal(state.cookies.find((c) => c.name === REFRESH_COOKIE)?.value, 'refresh-2', 'the page holds the new refresh token');
  const older = { call: async () => { throw new CliApiError('NOT_FOUND', 'No route', 404); } };
  assert.equal(await pageSessionFor(older, 'proj', 'https://app.example.test', 'u1'), null, 'a platform without the call: share as before');
  const refused = { call: async () => { throw new CliApiError('NOT_A_TEST_IDENTITY', 'No live test user of this project has that id.', 404); } };
  await assert.rejects(pageSessionFor(refused, 'proj', 'https://app.example.test', 'u1'), /No live test user/);
  const broken = { call: async () => { throw new CliApiError('INTERNAL_ERROR', 'boom', 500); } };
  await assert.rejects(pageSessionFor(broken, 'proj', 'https://app.example.test', 'u1'), /boom/);
});

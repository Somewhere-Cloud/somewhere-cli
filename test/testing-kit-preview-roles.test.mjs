// openTestApp in a preview run gives test users roles the preview declares (tsk_b1f59aa0), through the preview
// tool alone, against a stubbed preview (no network). The stub answers user creation as the platform does since
// somewhere-tech#3848: every role must be one the preview declares, or no user is made.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const testing = fileURLToPath(new URL('../dist/testing.js', import.meta.url));
const PROJECT = '11111111-2222-4333-8444-555555555555';
const DRAFT = 'draft_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CREDENTIAL = 'pvt_stub_credential';

async function preview() {
  const seen = [];
  const users = new Map();
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://stub');
    const body = raw ? JSON.parse(raw) : {};
    seen.push({ method: req.method, path: url.pathname, body, auth: req.headers.authorization ?? null });
    const answer = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(status < 300 ? { ok: true, data } : { ok: false, ...data })); };
    if (url.pathname === '/api/auth/login' && req.method === 'POST') return answer(200, { user: { email: body.email } });
    const tool = req.headers.authorization === ['Bearer', CREDENTIAL].join(' ');
    if (!tool || !url.pathname.startsWith('/v1/preview-tools/')) return answer(500, { error: 'PRODUCTION_CALL', message: 'a preview run made a non-preview call' });
    const path = url.pathname.slice('/v1/preview-tools'.length);
    if (path === '/target') return answer(200, { project_id: PROJECT, preview_session_id: DRAFT, preview_id: 'rel_candidate', origin: base, contract_digest: null });
    if (path === '/browser-session' && req.method === 'POST') return answer(201, { session_id: 'bs_1', preview_id: 'rel_candidate', expires_at: Date.now() + 3600_000, cookie: { name: 'sw_preview', value: 'pv-cookie' } });
    if (path.startsWith('/browser-session/') && req.method === 'DELETE') return answer(200, { ended: true });
    if (path === '/users' && req.method === 'POST') {
      const undeclared = (body.roles ?? []).filter((role) => role !== 'staff');
      if (undeclared.length) return answer(400, { error: 'ROLE_UNKNOWN', message: `This preview's db/schema.ts declares no app role ${undeclared.map((r) => `"${r}"`).join(', ')}. Declared: staff. No user was created.` });
      const id = `pvu_${users.size + 1}`;
      users.set(id, body.roles ?? []);
      return answer(201, { preview_session_id: DRAFT, user: { id, email: `preview-${users.size}@stub.test.somewhere.site` }, password: `Pv-pass-${id}`, roles: body.roles ?? [] });
    }
    if (path.startsWith('/users/') && req.method === 'DELETE') { users.delete(decodeURIComponent(path.slice('/users/'.length))); return answer(200, { deleted: true }); }
    answer(404, { error: 'NOT_FOUND', message: path });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, seen, users, close: () => new Promise((resolve) => server.close(resolve)) };
}

function run(base, script) {
  const root = mkdtempSync(join(tmpdir(), 'kit-preview-roles-'));
  const config = join(root, 'config'); mkdirSync(join(config, 'previews'), { recursive: true });
  // A developer login is present; a preview run must never use it.
  writeFileSync(join(config, 'config.json'), JSON.stringify({ token: 'smt_stub_token' }));
  writeFileSync(join(config, 'previews', `${PROJECT}__${DRAFT}.json`), JSON.stringify({ project_id: PROJECT, preview_session_id: DRAFT, credential: CREDENTIAL }));
  writeFileSync(join(root, '.somewhere.json'), JSON.stringify({ project_id: PROJECT }));
  mkdirSync(join(root, '.somewhere'));
  writeFileSync(join(root, '.somewhere', 'preview.json'), JSON.stringify({ project_id: PROJECT, preview_session_id: DRAFT, preview_id: 'rel_candidate', files: {} }));
  const env = { PATH: process.env.PATH, HOME: root, SOMEWHERE_CONFIG_DIR: config, SOMEWHERE_API_URL: `${base}/v1`, SOMEWHERE_RUNNER_URL: base,
    SOMEWHERE_NO_UPDATE_CHECK: '1', NPM_CONFIG_PREFIX: join(root, 'npm-global'), SOMEWHERE_TEST_PREVIEW: '1' };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `import { openTestApp } from ${JSON.stringify(testing)};\n${script}`], { cwd: root, env });
    let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
}

test('a preview run gives test users the roles the preview declares, through the preview tool only', async () => {
  const stub = await preview();
  try {
    const { code, out } = await run(stub.base, `
      const app = await openTestApp();
      const { agent, customer } = await app.users({ agent: { roles: ['staff'] }, customer: {} });
      console.log('ROLES', JSON.stringify([agent.roles, customer.roles]));
      try { await app.users({ ghost: { roles: ['ghost'] } }); console.log('NO THROW'); } catch (error) { console.log('THROW', error.message); }
      try { await app.users('a', 'b', { c: { roles: ['staff'] } }); console.log('NO THROW'); } catch (error) { console.log('MIXED', error.message); }
      await app.done();
    `);
    assert.equal(code, 0, out);
    assert.match(out, /Testing the preview at/);
    assert.match(out, /ROLES \[\["staff"\],\[\]\]/);
    assert.match(out, /MIXED users\(\) takes names or one object, not both: /);
    assert.match(out, /THROW This preview's db\/schema\.ts declares no app role "ghost"\. Declared: staff\. No user was created\./);
    const creates = stub.seen.filter((r) => r.path === '/v1/preview-tools/users' && r.method === 'POST').map((r) => r.body);
    assert.deepEqual(creates, [{ roles: ['staff'] }, {}, { roles: ['ghost'] }], 'roles go with the create; a user without roles sends none');
    assert.equal(stub.users.size, 0, 'every user the run made is deleted');
    assert.deepEqual(stub.seen.filter((r) => r.auth === ['Bearer', 'smt_stub_token'].join(' ')), [], 'the developer login was never used');
  } finally { await stub.close(); }
});

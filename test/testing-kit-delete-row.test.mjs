// app.deleteRow and cleanup after an uncaught error, against a stubbed platform and runner (no network).
// Two builders (Dec 8) shipped delete routes to live apps only so their tests could clean up; one script died on
// an uncaught error before its cleanup ran.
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
const fixtureAccessPrefix = ['fixture', 'access', ''].join('-');

async function platform(rows) {
  const seen = [];
  const live = new Set();
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://stub');
    const body = raw ? JSON.parse(raw) : undefined;
    seen.push({ method: req.method, path: url.pathname, body });
    const answer = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(status < 300 ? { ok: true, data } : { ok: false, ...data })); };
    if (url.pathname === '/run' && req.method === 'POST') {
      const id = JSON.parse(body.args.id);
      const key = `${body.args.table}/${id}`;
      const changes = rows.delete(key) ? 1 : 0;
      return answer(200, { result: { changes }, logs: [] });
    }
    if (url.pathname === `/v1/projects/${PROJECT}/urls`) return answer(200, { prod_fallback: 'https://swtest-stub.somewhere.site' });
    if (url.pathname === '/v1/db/access-map') return answer(200, { release: { id: 'rel_1' }, browser_data: { contract_digest: 'd1' } });
    if (url.pathname === '/v1/auth/test-users' && req.method === 'POST') {
      const identities = Array.from({ length: body.count }, (_, i) => {
        const id = `00000000-0000-4000-8000-00000000000${live.size + i}`;
        return { user: { id, email: `t-${i}@swtest-stub.test.somewhere.site`, test: true }, access_token: fixtureAccessPrefix + id, refresh_token: ['fixture', 'refresh', id].join('-'), expires_in: 60, session_ttl_seconds: 3600 };
      });
      for (const identity of identities) live.add(identity.user.id);
      return answer(201, { identities });
    }
    if (url.pathname === '/v1/auth/test-users' && req.method === 'DELETE') { for (const id of body.ids) live.delete(id); return answer(200, { deleted: body.ids.length, ids: body.ids }); }
    if (url.pathname === '/v1/auth/test-users' && req.method === 'GET') return answer(200, { identities: [...live].map((id) => ({ id })) });
    answer(404, { error: 'NOT_FOUND', message: 'stub' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, seen, live, runs: () => seen.filter((r) => r.path === '/run'), close: () => new Promise((resolve) => server.close(resolve)) };
}

function run(base, script) {
  const root = mkdtempSync(join(tmpdir(), 'kit-delete-row-'));
  const config = join(root, 'config'); mkdirSync(config);
  writeFileSync(join(config, 'config.json'), JSON.stringify({ token: 'smt_stub_token' }));
  writeFileSync(join(root, '.somewhere.json'), JSON.stringify({ project_id: PROJECT }));
  const env = { PATH: process.env.PATH, HOME: root, SOMEWHERE_CONFIG_DIR: config, SOMEWHERE_API_URL: `${base}/v1`, SOMEWHERE_RUNNER_URL: base,
    SOMEWHERE_NO_UPDATE_CHECK: '1', NPM_CONFIG_PREFIX: join(root, 'npm-global') };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `import { openTestApp } from ${JSON.stringify(testing)};\n${script}`], { cwd: root, env });
    let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
}

test('deleteRow removes exactly one row by id through the runner, at once and inside onCleanup', async () => {
  const stub = await platform(new Set(['orders/o1', 'orders/o2', 'orders/7']));
  try {
    const { code, out } = await run(stub.base, `
      const app = await openTestApp();
      await app.users('a');
      await app.deleteRow('orders', 'o1');
      app.onCleanup('order o2', () => app.deleteRow('orders', 'o2'));
      app.onCleanup('order 7', () => app.deleteRow('orders', 7));
      await app.done();
    `);
    assert.equal(code, 0, out);
    assert.match(out, /Test users deleted/);
    const runs = stub.runs();
    assert.deepEqual(runs.map((r) => r.body.args), [{ table: 'orders', id: '"o1"' }, { table: 'orders', id: '7' }, { table: 'orders', id: '"o2"' }],
      'at once, then the cleanups, last registered first');
    for (const r of runs) {
      assert.equal(r.body.project_id, PROJECT);
      assert.match(r.body.code, /sw\.db\.server\.remove\(args\.table, \{ where: \{ id: JSON\.parse\(args\.id\) \} \}\)/);
    }
  } finally { await stub.close(); }
});

test('an id with no row says so plainly; an empty or missing id throws before any request', async () => {
  const stub = await platform(new Set());
  try {
    const { out } = await run(stub.base, `
      const app = await openTestApp();
      for (const [table, id] of [['orders', ''], ['orders', '  '], ['orders', undefined], ['', 'x'], ['orders', 'nope']]) {
        try { await app.deleteRow(table, id); console.log('NO THROW', table, id); } catch (error) { console.log('THROW', error.message); }
      }
      await app.done();
    `);
    assert.doesNotMatch(out, /NO THROW/);
    assert.match(out, /THROW app\.deleteRow needs the id of one row in orders\./);
    assert.match(out, /THROW app\.deleteRow needs a table name\./);
    assert.match(out, /THROW app\.deleteRow: no row in orders has id nope\./);
    assert.deepEqual(stub.runs().map((r) => r.body.args), [{ table: 'orders', id: '"nope"' }], 'only the well-formed call reached the runner');
  } finally { await stub.close(); }
});

test('a script that dies on an uncaught error still runs its cleanup and fails the run', async () => {
  const stub = await platform(new Set(['orders/o9']));
  try {
    const { code, out } = await run(stub.base, `
      const app = await openTestApp();
      await app.users('a');
      app.onCleanup('order o9', () => app.deleteRow('orders', 'o9'));
      throw new Error('the script broke');
    `);
    assert.equal(code, 1, out);
    assert.match(out, /FAIL test ran to the end — the script broke/);
    assert.match(out, /0 passed, 1 failed\. Test users deleted\./);
    assert.equal(stub.live.size, 0, 'test users were deleted');
    assert.deepEqual(stub.runs().map((r) => r.body.args), [{ table: 'orders', id: '"o9"' }], 'the registered cleanup ran');
  } finally { await stub.close(); }
});

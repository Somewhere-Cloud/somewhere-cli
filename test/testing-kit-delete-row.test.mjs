// app.deleteRow and cleanup after an uncaught error, against a stubbed platform (no network). The stub runner runs the
// script the kit actually submits, against an in-memory table whose id column need not be unique.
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
const DRAFT = 'draft_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

/** `rows`: [table, id] pairs; the same id may appear twice. */
async function platform(rows, refusals = []) {
  const table = rows.map(([name, id]) => ({ name, id }));
  const seen = [];
  const live = new Set();
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://stub');
    const body = raw ? JSON.parse(raw) : undefined;
    seen.push({ method: req.method, path: url.pathname, body, auth: req.headers.authorization ?? null });
    const answer = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(status < 300 ? { ok: true, data } : { ok: false, ...data })); };
    if (url.pathname === '/run' && req.method === 'POST') {
      const refusal = refusals.shift();
      if (refusal) return answer(429, refusal);
      const match = (name, where) => table.filter((row) => row.name === name && (where.id?.in ? where.id.in.includes(row.id) : row.id === where.id));
      const sw = { db: { server: {
        async from(name, { where, limit }) { return { data: match(name, where).slice(0, limit) }; },
        async count(name, { where }) { return { data: match(name, where).length }; },
        async remove(name, { where }) { const hit = match(name, where); for (const row of hit) table.splice(table.indexOf(row), 1); return { data: hit, count: hit.length, changes: hit.length }; },
      } } };
      const { default: submitted } = await import('data:text/javascript,' + encodeURIComponent(body.code));
      return answer(200, { result: await submitted(sw, body.args), logs: [] });
    }
    if (url.pathname === '/v1/preview-tools/browser-session' && req.method === 'POST') return answer(201, { session_id: 'bs_1', preview_id: 'rel_candidate', expires_at: Date.now() + 3600_000, cookie: { name: 'sw_preview', value: 'pv-cookie' } });
    if (url.pathname.startsWith('/v1/preview-tools/browser-session/') && req.method === 'DELETE') return answer(200, { ended: true });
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
  return { base, seen, live, table, runs: () => seen.filter((r) => r.path === '/run'), close: () => new Promise((resolve) => server.close(resolve)) };
}

function run(base, script, extraEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), 'kit-delete-row-'));
  const config = join(root, 'config'); mkdirSync(config);
  writeFileSync(join(config, 'config.json'), JSON.stringify({ token: 'smt_stub_token' }));
  writeFileSync(join(root, '.somewhere.json'), JSON.stringify({ project_id: PROJECT }));
  const env = { PATH: process.env.PATH, HOME: root, SOMEWHERE_CONFIG_DIR: config, SOMEWHERE_API_URL: `${base}/v1`, SOMEWHERE_RUNNER_URL: base,
    SOMEWHERE_NO_UPDATE_CHECK: '1', NPM_CONFIG_PREFIX: join(root, 'npm-global'), ...extraEnv };
  // A saved preview credential, as \`somewhere preview\` leaves it, for the preview tests below.
  mkdirSync(join(config, 'previews'));
  writeFileSync(join(config, 'previews', `${PROJECT}__${DRAFT}.json`), JSON.stringify({ project_id: PROJECT, preview_session_id: DRAFT, credential: 'pvt_stub_credential' }));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `import { openTestApp } from ${JSON.stringify(testing)};\n${script}`], { cwd: root, env });
    let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
}

test('deleteRow removes exactly one row by id through the runner, at once and inside onCleanup', async () => {
  const stub = await platform([['orders', 'o1'], ['orders', 'o2'], ['orders', 7], ['orders', 'keep']]);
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
    for (const r of runs) assert.equal(r.body.project_id, PROJECT);
    assert.deepEqual(stub.table, [{ name: 'orders', id: 'keep' }], 'exactly those three rows are gone');
  } finally { await stub.close(); }
});

test('cleanup retries only a pre-run refusal, once, before removing test users', async () => {
  const limit = { error: 'RATE_LIMITED', environment: 'live', retry: true, retry_after_ms: 1000 };
  for (const [responses, calls, kept] of [
    [[limit], 2, false], [[limit, limit], 2, true],
    [[{ ...limit, environment: undefined }], 1, true], [[{ ...limit, retry: false }], 1, true],
    [[{ ...limit, retry_after_ms: undefined }], 1, true],
  ]) {
    const stub = await platform([['plots', 7], ['plots', 8]], responses);
    try {
      const { code, out } = await run(stub.base, `
        const app = await openTestApp();
        await app.users('a');
        app.onCleanup('plot', () => app.deleteRow('plots', 7));
        await app.done();
      `);
      assert.equal(code, 0, out);
      assert.equal(/Could not confirm cleanup of plot \(/.test(out), kept, out);
      assert.equal(stub.runs().length, calls, out);
      assert.deepEqual(stub.runs()[0].body, stub.runs().at(-1).body);
      assert.ok(stub.seen.findIndex(r => r.method === 'DELETE') > stub.seen.indexOf(stub.runs().at(-1)));
      assert.deepEqual(stub.table.map(r => r.id), kept ? [7, 8] : [8]);
    } finally { await stub.close(); }
  }
});

test('deleteRows refuses an ambiguous group before touching the other IDs', async () => {
  const stub = await platform([['plots', 'a'], ['plots', 'b'], ['plots', 'b'], ['plots', 'c']]);
  try {
    const { code, out } = await run(stub.base, `
      const app = await openTestApp();
      for (const keys of [['a', 'b'], ['a', 'missing'], ['a', 'a'], [null]]) {
        try { await app.deleteRows('plots', keys); app.check('unsafe group accepted', false); } catch (err) { app.check('refused', /exactly one|distinct/.test(err.message)); }
      }
      await app.deleteRows('plots', ['a', 'c']);
      await app.done();
    `);
    assert.equal(code, 0, out);
    assert.equal(stub.runs().length, 3);
    assert.deepEqual(stub.table.map(row => row.id), ['b', 'b']);
  } finally { await stub.close(); }
});

test('an id with no row says so plainly; an empty or missing id throws before any request', async () => {
  const stub = await platform([]);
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
  const stub = await platform([['orders', 'o9']]);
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

test('two rows sharing an id: deleteRow refuses and both rows stay', async () => {
  const stub = await platform([['orders', 'dup'], ['orders', 'dup'], ['orders', 'other']]);
  try {
    const { out } = await run(stub.base, `
      const app = await openTestApp();
      try { await app.deleteRow('orders', 'dup'); console.log('NO THROW'); } catch (error) { console.log('THROW', error.message); }
      await app.done();
    `);
    assert.match(out, /THROW app\.deleteRow: 2 rows in orders have id dup, so deleteRow will not choose one\. Nothing was deleted\./, out);
    assert.equal(stub.table.length, 3, 'both rows sharing the id survive, and the other row too');
  } finally { await stub.close(); }
});

test('a run started as a preview opens the preview even with a developer login present: zero live calls', async () => {
  const stub = await platform([['orders', 'o1']]);
  const pinned = { projectId: PROJECT, origin: 'https://swtest-stub-dev.somewhere.site', host: 'swtest-stub-dev.somewhere.site', releaseId: 'rel_candidate', contractDigest: null, environment: 'preview', previewSessionId: DRAFT };
  try {
    // Playwright under somewhere test --preview: the runner pins the preview in SW_TEST_TARGET, with no script marker.
    const pw = await run(stub.base, `
      const app = await openTestApp();
      try { await app.deleteRow('orders', 'o1'); console.log('NO THROW'); } catch (error) { console.log('THROW', error.message); }
      try { await openTestApp({ preview: false }); console.log('OPENED LIVE'); } catch (error) { console.log('THROW', error.message); }
      await app.done();
    `, { SW_TEST_TARGET: JSON.stringify(pinned) });
    assert.match(pw.out, /Testing the preview at https:\/\/swtest-stub-dev\.somewhere\.site/, pw.out);
    assert.match(pw.out, /THROW app\.deleteRow works on the live app only/);
    assert.match(pw.out, /THROW This run was started with somewhere test --preview, so openTestApp\(\{ preview: false \}\) would test the live app/);
    // A script under somewhere test --preview: the marker alone, and the script asks for the live app.
    const script = await run(stub.base, `
      try { await openTestApp({ preview: false }); console.log('OPENED LIVE'); } catch (error) { console.log('THROW', error.message); }
    `, { SOMEWHERE_TEST_PREVIEW: '1' });
    assert.match(script.out, /THROW This run was started with somewhere test --preview/, script.out);
    assert.doesNotMatch(pw.out + script.out, /NO THROW|OPENED LIVE|Testing the live app/);
    assert.deepEqual(stub.runs(), [], 'no call reached the live runner');
    assert.deepEqual(stub.seen.filter((r) => r.auth === ['Bearer', 'smt_stub_token'].join(' ')).map((r) => r.path), [], 'the developer login was never used');
    assert.equal(stub.table.length, 1);
  } finally { await stub.close(); }
});

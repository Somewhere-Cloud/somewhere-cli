// app.deleteRow, app.deleteRows, app.updateRow and cleanup after an uncaught error, against a stubbed platform (no network): POST /v1/db/query
// over an in-memory table, and the access map that says which tables declare a unique id.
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

const column = (name, helper, unique = false) => ({ name, helper, unique });
/** What db/schema.ts declares: orders and plots by id(), codes by unique: true, pairs by a unique group; loose may repeat an id. */
const DECLARED = [
  { name: 'orders', columns: [column('id', 'id')], uniques: [] }, { name: 'plots', columns: [column('id', 'id')], uniques: [] },
  { name: 'codes', columns: [column('id', 'text', true)], uniques: [] }, { name: 'pairs', columns: [column('id', 'text')], uniques: [['id']] },
  { name: 'loose', columns: [column('key', 'id'), column('id', 'text')], uniques: [['id', 'key']] },
];
/** `rows`: [table, id] pairs; the same id may appear twice. `answers`: what POST /v1/db/query answers first, in order. */
async function platform(rows, { declared = DECLARED, answers = [] } = {}) {
  const table = rows.map(([name, id]) => ({ name, id }));
  const seen = [];
  const live = new Set();
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://stub');
    const body = raw ? JSON.parse(raw) : undefined;
    seen.push({ method: req.method, path: url.pathname, body, auth: req.headers.authorization ?? null });
    const answer = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(status < 300 ? { ok: true, data } : { ok: false, ...data })); };
    if (url.pathname === '/v1/db/query') {
      const next = answers.shift();
      if (next) return answer(next.status, next.data);
      assert.deepEqual(body.filters.map(({ column, op }) => [column, op]), [['id', 'in']]);
      const hit = table.filter((row) => row.name === body.table && body.filters[0].value.includes(row.id));
      if (body.update) { for (const row of hit) Object.assign(row, body.update); return answer(200, { data: [], error: null, count: hit.length, changes: hit.length, database_created: false }); }
      if (!body.delete) return answer(200, { data: hit.slice(0, body.limit).map(({ id }) => ({ id })), error: null, count: hit.length });
      for (const row of hit) table.splice(table.indexOf(row), 1);
      return answer(200, { data: [], error: null, count: hit.length, changes: hit.length, database_created: false });
    }
    if (url.pathname === '/v1/preview-tools/browser-session' && req.method === 'POST') return answer(201, { session_id: 'bs_1', preview_id: 'rel_candidate', expires_at: Date.now() + 3600_000, cookie: { name: 'sw_preview', value: 'pv-cookie' } });
    if (url.pathname.startsWith('/v1/preview-tools/browser-session/') && req.method === 'DELETE') return answer(200, { ended: true });
    if (url.pathname === `/v1/projects/${PROJECT}/urls`) return answer(200, { prod_fallback: 'https://swtest-stub.somewhere.site' });
    if (url.pathname === '/v1/db/access-map') return answer(200, { release: { id: 'rel_1' }, browser_data: { contract_digest: 'd1' }, ...(declared ? { app_description: { data: { declaration: { status: 'verified', value: { tables: declared } } } } } : {}) });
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
  return { base, seen, live, table, runs: () => seen.filter((r) => r.path === '/run'),
    /** Each data call in order: 'read', 'update' or 'delete', the table and the ids. */
    calls: () => seen.filter((r) => r.path === '/v1/db/query').map(({ body }) => [body.delete ? 'delete' : body.update ? 'update' : 'read', body.table, body.filters[0].value]), close: () => new Promise((resolve) => server.close(resolve)) };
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

test('deleteRow removes exactly one row by id in one call, at once and inside onCleanup', async () => {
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
    assert.deepEqual(stub.calls(), [['delete', 'orders', ['o1']], ['delete', 'orders', [7]], ['delete', 'orders', ['o2']]],
      'at once, then the cleanups, last registered first');
    for (const r of stub.seen.filter((r) => r.path === '/v1/db/query')) assert.equal(r.body.project_id, PROJECT);
    assert.deepEqual(stub.table, [{ name: 'orders', id: 'keep' }], 'exactly those three rows are gone');
    assert.deepEqual(stub.runs(), [], 'the code runner is not used');
  } finally { await stub.close(); }
});

/** Runs each `app.…` call and returns, per call, the error message or 'ok'. */
async function outcomes(stub, calls) {
  const { out } = await run(stub.base, `
    const app = await openTestApp();
    for (const call of [${calls.map((call) => `() => app.${call}`).join(', ')}]) {
      try { await call(); console.log('OUTCOME ok'); } catch (error) { console.log('OUTCOME ' + error.message); }
    }
    await app.done();
  `);
  return out.split('\n').filter((line) => line.startsWith('OUTCOME ')).map((line) => line.slice('OUTCOME '.length));
}

test('deleteRows: an id that matches no row fails the step, and the other rows are deleted', async () => {
  const stub = await platform(['a', 'b', 'c', 'd'].map((id) => ['plots', id]));
  try {
    assert.deepEqual(await outcomes(stub, [`deleteRows('plots', ['a', 'b'])`, `deleteRows('plots', ['c', 'gone'])`, `deleteRows('plots', ['gone', 'lost'])`]), [
      'ok',
      'app.deleteRows: 1 of 2 ids matched no row in plots. The other row was deleted.',
      'app.deleteRows: 2 of 2 ids matched no row in plots. Nothing was deleted.',
    ]);
    assert.deepEqual(stub.calls().map(([kind]) => kind), ['delete', 'delete', 'delete'], 'one call each');
    assert.deepEqual(stub.table.map((row) => row.id), ['d']);
  } finally { await stub.close(); }
});

test('an unknown id in clean-up is reported, and the run still removes its test users', async () => {
  const stub = await platform([['plots', 'a']]);
  try {
    const { out } = await run(stub.base, `
      const app = await openTestApp();
      await app.users('a');
      app.onCleanup('plots', () => app.deleteRows('plots', ['a', 'gone']));
      await app.done();
    `);
    assert.match(out, /Could not confirm cleanup of plots \(Error: app\.deleteRows: 1 of 2 ids matched no row in plots\. The other row was deleted\.\)/);
    assert.equal(stub.live.size, 0);
  } finally { await stub.close(); }
});

test('only a table that does not declare a unique id is read first; a shared id there stops the delete', async () => {
  const stub = await platform([['codes', 'x'], ['pairs', 'x'], ['loose', 'one'], ['loose', 'dup'], ['loose', 'dup'], ['loose', 'two']]);
  try {
    assert.deepEqual(await outcomes(stub, [`deleteRow('codes', 'x')`, `deleteRow('pairs', 'x')`, `deleteRow('loose', 'one')`, `deleteRow('loose', 'dup')`,
      // One unknown id and one shared id: as many rows as ids, and still refused.
      `deleteRows('loose', ['gone', 'dup'])`, `deleteRows('loose', ['two', 'gone'])`]), [
      'ok', 'ok', 'ok',
      'app.deleteRow: more than one row in loose has id dup. Nothing was deleted.',
      'app.deleteRows: more than one row in loose has one of these ids. Nothing was deleted.',
      'app.deleteRows: 1 of 2 ids matched no row in loose. The other row was deleted.',
    ]);
    assert.deepEqual(stub.calls().map(([kind, table]) => `${kind} ${table}`), ['delete codes', 'delete pairs', 'read loose', 'delete loose', 'read loose', 'read loose', 'read loose', 'delete loose']);
    assert.deepEqual(stub.table.map((row) => row.id), ['dup', 'dup']);
  } finally { await stub.close(); }
});

test('without a declaration to read, the id is treated as not unique', async () => {
  const stub = await platform([['orders', 'o1'], ['orders', 'dup'], ['orders', 'dup']], { declared: null });
  try {
    assert.deepEqual(await outcomes(stub, [`deleteRow('orders', 'o1')`, `deleteRow('orders', 'dup')`]),
      ['ok', 'app.deleteRow: more than one row in orders has id dup. Nothing was deleted.']);
    assert.deepEqual(stub.calls().map(([kind]) => kind), ['read', 'delete', 'read']);
  } finally { await stub.close(); }
});

test('more rows deleted than ids, no count in the answer, and a refusal each fail the step', async () => {
  const stub = await platform([], { answers: [{ status: 200, data: { changes: 2 } }, { status: 200, data: {} }, { status: 404, data: { error: 'TABLE_NOT_FOUND', message: 'No such table.' } }] });
  try {
    const [more, unsaid, refused] = await outcomes(stub, [`deleteRow('orders', 'x')`, `deleteRow('orders', 'x')`, `deleteRow('orders', 'x')`]);
    assert.equal(more, 'app.deleteRow: 2 rows were deleted from orders for 1 id, because rows there share an id.');
    assert.equal(unsaid, 'app.deleteRow: the answer did not say how many rows were deleted. Check orders before retrying.');
    assert.match(refused, /^app\.deleteRow: HTTP 404 TABLE_NOT_FOUND: No such table\./);
  } finally { await stub.close(); }
});

test('deleteRows deletes every id in the list, counts repeats once, and then says how many entries were not ids', async () => {
  const stub = await platform([['plots', 'a'], ['plots', 'b'], ['plots', 7], ['plots', 'c'], ['plots', 'keep']]);
  try {
    assert.deepEqual(await outcomes(stub, [`deleteRows('plots', ['a', undefined, null, 'b', '', NaN, {}])`, `deleteRows('plots', [7, 7])`,
      `deleteRows('plots', ['c', undefined, 'gone'])`, `deleteRows('plots', [undefined, null])`]), [
      'app.deleteRows: 5 of 7 entries were not ids. The other 2 rows were deleted.',
      'ok',
      'app.deleteRows: 1 of 3 entries were not ids, and 1 of 2 ids matched no row in plots. The other row was deleted.',
      'app.deleteRows: 2 of 2 entries were not ids. Nothing was deleted.',
    ]);
    assert.deepEqual(stub.calls(), [['delete', 'plots', ['a', 'b']], ['delete', 'plots', [7]], ['delete', 'plots', ['c', 'gone']]]);
    assert.deepEqual(stub.table.map((row) => row.id), ['keep']);
  } finally { await stub.close(); }
});

test('a list over 50 goes in groups of 50, one after another, and the counts are added up', async () => {
  const stub = await platform([...Array.from({ length: 119 }, (_, i) => ['plots', i]), ['plots', 'keep'],
    ...Array.from({ length: 50 }, (_, i) => ['loose', i]), ['loose', 'dup'], ['loose', 'dup']]);
  try {
    assert.deepEqual(await outcomes(stub, [`deleteRows('plots', [undefined, ...Array.from({ length: 120 }, (_, i) => i)])`,
      `deleteRows('loose', [...Array.from({ length: 50 }, (_, i) => i), 'dup'])`]), [
      'app.deleteRows: 1 of 121 entries were not ids, and 1 of 120 ids matched no row in plots. The other 119 rows were deleted.',
      'app.deleteRows: more than one row in loose has id dup. Only rows earlier in the list were deleted (50).',
    ]);
    assert.deepEqual(stub.calls().map(([kind, table, ids]) => `${kind} ${table} ${ids.length}`),
      ['delete plots 50', 'delete plots 50', 'delete plots 20', 'read loose 50', 'delete loose 50', 'read loose 1']);
    assert.deepEqual(stub.table.map((row) => row.id), ['keep', 'dup', 'dup']);
  } finally { await stub.close(); }
});

test('an id with no row says so plainly; an empty or missing id for deleteRow throws before any request', async () => {
  const stub = await platform([]);
  try {
    const said = await outcomes(stub, [`deleteRow('orders', '')`, `deleteRow('orders', '  ')`, `deleteRow('orders', undefined)`, `deleteRow('', 'x')`,
      `deleteRows('orders', 'a')`, `deleteRows('orders', [])`, `deleteRow('orders', 'nope')`]);
    assert.deepEqual(said, [...Array(3).fill('app.deleteRow needs the id of one row in orders.'), 'app.deleteRow needs a table name.',
      'Pass an array of test row IDs.', 'ok', 'app.deleteRow: no row in orders has id nope.']);
    assert.deepEqual(stub.calls(), [['delete', 'orders', ['nope']]], 'only the well-formed call was sent');
  } finally { await stub.close(); }
});

test('updateRow sets the given columns on exactly one row by id, in one call', async () => {
  const stub = await platform([['orders', 'o1'], ['orders', 7], ['orders', 'keep']]);
  try {
    assert.deepEqual(await outcomes(stub, [`updateRow('orders', 'o1', { ends_at: '2026-08-07T12:00:00Z' })`, `updateRow('orders', 7, { ends_at: 5, done: true })`]), ['ok', 'ok']);
    assert.deepEqual(stub.seen.filter((r) => r.path === '/v1/db/query').map((r) => r.body), [
      { project_id: PROJECT, table: 'orders', filters: [{ column: 'id', op: 'in', value: ['o1'] }], update: { ends_at: '2026-08-07T12:00:00Z' } },
      { project_id: PROJECT, table: 'orders', filters: [{ column: 'id', op: 'in', value: [7] }], update: { ends_at: 5, done: true } },
    ]);
    assert.deepEqual(stub.table, [{ name: 'orders', id: 'o1', ends_at: '2026-08-07T12:00:00Z' }, { name: 'orders', id: 7, ends_at: 5, done: true }, { name: 'orders', id: 'keep' }]);
  } finally { await stub.close(); }
});

test('updateRow: no such row, a shared id and bad arguments each fail the step and change nothing', async () => {
  const stub = await platform([['orders', 'o1'], ['loose', 'one'], ['loose', 'dup'], ['loose', 'dup']]);
  try {
    assert.deepEqual(await outcomes(stub, [`updateRow('orders', 'gone', { a: 1 })`, `updateRow('loose', 'dup', { a: 1 })`, `updateRow('loose', 'one', { a: 1 })`,
      `updateRow('', 'o1', { a: 1 })`, `updateRow('orders', undefined, { a: 1 })`, `updateRow('orders', 'o1')`]), [
      'app.updateRow: no row in orders has id gone.',
      'app.updateRow: more than one row in loose has id dup. Nothing was changed.',
      'ok',
      'app.updateRow needs a table name.',
      'app.updateRow needs the id of one row in orders.',
      'app.updateRow needs the columns to set in orders, as { column: value }.',
    ]);
    assert.deepEqual(stub.calls().map(([kind, table]) => `${kind} ${table}`), ['update orders', 'read loose', 'read loose', 'update loose']);
    assert.deepEqual(stub.table, [{ name: 'orders', id: 'o1' }, { name: 'loose', id: 'one', a: 1 }, { name: 'loose', id: 'dup' }, { name: 'loose', id: 'dup' }]);
  } finally { await stub.close(); }
});

test('updateRow passes on what the platform refuses: an owner column, an unknown column, a wrong value, an undeclared table', async () => {
  const refusals = [[409, 'OWNER_COLUMN_IMMUTABLE', 'This edit would change who owns rows of "orders".'], [400, 'UNKNOWN_COLUMN', 'unknown column "end_time" (in set).'],
    [400, 'TYPE_MISMATCH', 'the value for "ends_at" must be an ISO-8601 timestamp string.'], [404, 'TABLE_NOT_FOUND', '"order" is not a table declared in db/schema.ts.']];
  const stub = await platform([['orders', 'o1']], { answers: refusals.map(([status, error, message]) => ({ status, data: { error, message } })) });
  try {
    const said = await outcomes(stub, refusals.map(() => `updateRow('orders', 'o1', { a: 1 })`));
    for (const [i, [status, error, message]] of refusals.entries()) assert.ok(said[i].startsWith(`app.updateRow: HTTP ${status} ${error}: ${message}`), said[i]);
    assert.deepEqual(stub.table, [{ name: 'orders', id: 'o1' }]);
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
    assert.deepEqual(stub.calls(), [['delete', 'orders', ['o9']]], 'the registered cleanup ran');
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
      try { await app.updateRow('orders', 'o1', { a: 1 }); console.log('NO THROW'); } catch (error) { console.log('THROW', error.message); }
      try { await openTestApp({ preview: false }); console.log('OPENED LIVE'); } catch (error) { console.log('THROW', error.message); }
      await app.done();
    `, { SW_TEST_TARGET: JSON.stringify(pinned) });
    assert.match(pw.out, /Testing the preview at https:\/\/swtest-stub-dev\.somewhere\.site/, pw.out);
    assert.match(pw.out, /THROW app\.deleteRow works on the live app only/);
    assert.match(pw.out, /THROW app\.updateRow works on the live app only\. A preview's rows stay in the preview and go with it\./);
    assert.match(pw.out, /THROW This run was started with somewhere test --preview, so openTestApp\(\{ preview: false \}\) would test the live app/);
    // A script under somewhere test --preview: the marker alone, and the script asks for the live app.
    const script = await run(stub.base, `
      try { await openTestApp({ preview: false }); console.log('OPENED LIVE'); } catch (error) { console.log('THROW', error.message); }
    `, { SOMEWHERE_TEST_PREVIEW: '1' });
    assert.match(script.out, /THROW This run was started with somewhere test --preview/, script.out);
    assert.doesNotMatch(pw.out + script.out, /NO THROW|OPENED LIVE|Testing the live app/);
    assert.deepEqual([...stub.runs(), ...stub.calls()], [], 'no call reached the live app\'s rows');
    assert.deepEqual(stub.seen.filter((r) => r.auth === ['Bearer', 'smt_stub_token'].join(' ')).map((r) => r.path), [], 'the developer login was never used');
    assert.equal(stub.table.length, 1);
  } finally { await stub.close(); }
});

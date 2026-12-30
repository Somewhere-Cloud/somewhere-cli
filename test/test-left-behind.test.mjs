// The tests decide a run's result; what clean-up left is said beside it (tsk_d4db6fe0). Each case runs a real script
// the way `somewhere test` does (runScripts + describeScriptResults) against a stubbed live app or preview.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { describeScriptResults } = await import('../dist/lib/test-scripts.js');
const { readHandOver } = await import('../dist/lib/test-left-behind.js');
const { deleteRunTestUsers } = await import('../dist/lib/form-accounts.js');
const dist = (path) => JSON.stringify(new URL(`../dist/${path}`, import.meta.url).href);

const PROJECT = '11111111-2222-4333-8444-555555555555';
const DRAFT = 'draft_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CREDENTIAL = 'pvt_stub_credential';
const LAST_OWNER = { error: 'LAST_OWNER', message: 'Nothing was deleted: this account is the only owner of "Crew".' };

/** One server for the live platform, the code runner and the preview tools. `keep`: how it answers a test user's delete. */
async function platform(keep = null) {
  const users = new Set();
  const stub = { users, rowRuns: 0, keep };
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const path = new URL(req.url, 'http://stub').pathname;
    const body = raw ? JSON.parse(raw) : {};
    const answer = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(status < 300 ? { ok: true, data } : { ok: false, ...data })); };
    const refuse = () => { if (!stub.keep) return false; if (stub.keep === 'lost') res.destroy(); else answer(stub.keep.status, stub.keep.body); return true; };
    if (path === '/api/auth/login') return answer(200, { user: { email: body.email } });
    if (path === `/v1/projects/${PROJECT}/urls`) return answer(200, { prod_fallback: 'https://swtest-stub.somewhere.site' });
    if (path === '/v1/db/access-map') return answer(200, { release: { id: 'rel_1' }, browser_data: { contract_digest: 'd1' } });
    if (path === '/v1/auth/test-users') {
      if (req.method === 'GET') return answer(200, { identities: [...users].map((id) => ({ id })) });
      if (req.method === 'DELETE') { if (refuse()) return; for (const id of body.ids) users.delete(id); return answer(200, { deleted: body.ids.length, ids: body.ids }); }
      const identities = Array.from({ length: body.count }, (_, i) => {
        const id = `00000000-0000-4000-8000-00000000000${users.size + i}`;
        return { user: { id, email: `t-${i}@swtest-stub.test.somewhere.site`, test: true }, access_token: ['fixture', 'access', id].join('-'), refresh_token: ['fixture', 'refresh', id].join('-'), expires_in: 60, session_ttl_seconds: 3600 };
      });
      for (const { user } of identities) users.add(user.id);
      return answer(201, { identities });
    }
    if (path.startsWith('/v1/preview-tools/')) {
      const tool = path.slice('/v1/preview-tools'.length);
      if (tool === '/target') return answer(200, { project_id: PROJECT, preview_session_id: DRAFT, preview_id: 'rel_candidate', origin: base, contract_digest: null });
      if (tool === '/browser-session') return answer(201, { session_id: 'bs_1', preview_id: 'rel_candidate', expires_at: Date.now() + 3600_000, cookie: { name: 'sw_preview', value: 'pv-cookie' } });
      if (tool.startsWith('/browser-session/')) return answer(200, { ended: true });
      if (tool === '/users') {
        const id = `pvu_${users.size + 1}`; users.add(id);
        return answer(201, { preview_session_id: DRAFT, user: { id, email: `${id}@stub.test.somewhere.site` }, password: ['stub', id].join('-'), roles: [] });
      }
      if (tool.startsWith('/users/')) { if (refuse()) return; users.delete(decodeURIComponent(tool.slice('/users/'.length))); return answer(200, { deleted: true }); }
    }
    // Anything else is the code runner: a preview must never reach it for its rows.
    if (req.method === 'POST') stub.rowRuns++;
    answer(404, { error: 'NOT_FOUND', message: path });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return Object.assign(stub, { base, close: () => new Promise((resolve) => server.close(resolve)) });
}

/** Runs one script as `somewhere test` does: its result and the lines of the summary. */
async function runOne(stub, { preview = false, script }) {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'left-behind-'));
  const config = join(root, 'config'); mkdirSync(join(config, 'previews'), { recursive: true });
  mkdirSync(join(root, '.somewhere')); mkdirSync(join(root, 'tests'));
  writeFileSync(join(config, 'config.json'), JSON.stringify({ token: 'smt_stub_token' }));
  writeFileSync(join(config, 'previews', `${PROJECT}__${DRAFT}.json`), JSON.stringify({ project_id: PROJECT, preview_session_id: DRAFT, credential: CREDENTIAL }));
  writeFileSync(join(root, '.somewhere.json'), JSON.stringify({ project_id: PROJECT }));
  writeFileSync(join(root, '.somewhere', 'preview.json'), JSON.stringify({ project_id: PROJECT, preview_session_id: DRAFT, preview_id: 'rel_candidate', files: {} }));
  writeFileSync(join(root, 'tests', 'app.mjs'), script);
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: process.env.TMPDIR ?? tmpdir(), SOMEWHERE_CONFIG_DIR: config, SOMEWHERE_API_URL: `${stub.base}/v1`, SOMEWHERE_RUNNER_URL: stub.base,
    SOMEWHERE_NO_UPDATE_CHECK: '1', NPM_CONFIG_PREFIX: join(root, 'npm-global'), ...(preview ? { SOMEWHERE_TEST_PREVIEW: '1' } : {}) };
  // In a process of its own: runScripts prints what the script prints, and this process's stdout belongs to node:test.
  const driver = `import { writeFileSync } from 'node:fs';
import { runScripts } from ${dist('lib/test-scripts.js')};
writeFileSync('result.json', JSON.stringify(await runScripts(process.cwd(), ['tests/app.mjs'], [], process.env)));`;
  const said = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', driver], { cwd: root, env });
    let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    child.on('close', () => resolve(out));
  });
  const [result] = JSON.parse(readFileSync(join(root, 'result.json'), 'utf8'));
  return { root, result, said, lines: describeScriptResults([result]) };
}

const kit = (body) => `import { openTestApp } from ${dist('testing.js')};\nconst app = await openTestApp();\nawait app.users('ann');\n${body}\nawait app.done();\n`;
const PASS = `app.check('it works', true);`;
const FAIL = `app.check('it works', false);`;

for (const preview of [false, true]) {
  const where = preview ? 'preview' : 'live app';
  const goes = preview ? ' It goes with the preview.' : '';

  test(`openTestApp, ${where}: passed and clean is 0 with nothing left behind`, async () => {
    const stub = await platform();
    try {
      const { result, said, lines } = await runOne(stub, { preview, script: kit(PASS) });
      assert.equal(result.exitCode, 0, said);
      assert.match(said, /1 passed, 0 failed\. Test users deleted\.\n/);
      assert.deepEqual(lines, ['PASS tests/app.mjs', 'PASSED: 1 script']);
      assert.deepEqual(result.leftBehind, []);
      assert.equal(stub.users.size, 0);
    } finally { await stub.close(); }
  });

  test(`openTestApp, ${where}: passed with a user the platform kept is 0, and the summary says LEFT BEHIND`, async () => {
    const stub = await platform({ status: 409, body: LAST_OWNER });
    try {
      const { result, said, lines } = await runOne(stub, { preview, script: kit(PASS) });
      assert.equal(result.exitCode, 0, said);
      assert.match(said, /1 passed, 0 failed\. Could not confirm cleanup of test users? .*only owner of "Crew"/);
      assert.equal(lines.at(-2), 'PASSED: 1 script');
      assert.match(lines.at(-1), /^LEFT BEHIND: test users? \S+ \(.*only owner of "Crew"\.\)\./);
      assert.ok(lines.at(-1).endsWith(goes || ').'), lines.at(-1));
      if (!preview) assert.doesNotMatch(said + lines.join('\n'), /with the preview/, 'a live app never says a leftover goes away by itself');
      assert.deepEqual(result.leftBehind.map((item) => [item.unconfirmed, item.goesWithPreview]), [[false, preview]]);
    } finally { await stub.close(); }
  });

  test(`openTestApp, ${where}: a failed check with a leftover is 1, and both are said`, async () => {
    const stub = await platform({ status: 409, body: LAST_OWNER });
    try {
      const { result, said, lines } = await runOne(stub, { preview, script: kit(FAIL) });
      assert.equal(result.exitCode, 1, said);
      assert.match(said, /0 passed, 1 failed\. Could not confirm cleanup of/);
      assert.match(lines[0], /^FAIL tests\/app\.mjs: /);
      assert.ok(lines.includes('FAILED: 1 of 1 script'), lines.join('\n'));
      assert.ok(lines.some((line) => line.startsWith('LEFT BEHIND: ')), lines.join('\n'));
    } finally { await stub.close(); }
  });

  test(`openTestApp, ${where}: a delete whose answer was lost is unconfirmed, not LEFT BEHIND`, async () => {
    const stub = await platform('lost');
    try {
      const { result, said, lines } = await runOne(stub, { preview, script: kit(PASS) });
      assert.equal(result.exitCode, 0, said);
      assert.match(lines.at(-1), /^CLEAN-UP UNCONFIRMED: test users? /);
      assert.equal(lines.at(-1).endsWith(' Anything left goes with the preview.'), preview, lines.at(-1));
      assert.ok(!lines.some((line) => line.startsWith('LEFT BEHIND')));
      assert.deepEqual(result.leftBehind.map((item) => item.unconfirmed), [true]);
    } finally { await stub.close(); }
  });
}

test('preview rows: deleteRow and deleteRows in clean-up do nothing and leave nothing behind', async () => {
  const stub = await platform();
  try {
    const { result, said, lines } = await runOne(stub, { preview: true, script: kit(`${PASS}
app.onCleanup('notes', () => app.deleteRows('notes', ['n1', 'n2']));
app.onCleanup('task', () => app.deleteRow('tasks', 't1'));`) });
    assert.equal(result.exitCode, 0, said);
    assert.match(said, /1 passed, 0 failed\. Test users deleted\. Rows stay in the preview and go with it\.\n/);
    assert.deepEqual(lines, ['PASS tests/app.mjs', 'PASSED: 1 script']);
    assert.deepEqual(result.leftBehind, []);
    assert.equal(stub.rowRuns, 0, 'nothing was sent for the rows');
  } finally { await stub.close(); }
});

test('preview rows: in the body of a test both helpers still refuse, and bad arguments are refused in clean-up too', async () => {
  const stub = await platform();
  try {
    const { result, said } = await runOne(stub, { preview: true, script: kit(`
for (const [name, call] of [['one', () => app.deleteRow('tasks', 't1')], ['many', () => app.deleteRows('tasks', ['t1'])]]) {
  try { await call(); console.log('NO THROW', name); } catch (error) { console.log('THROW', name, error.message); }
}
app.onCleanup('no table', () => app.deleteRow('', 't1'));`) });
    assert.match(said, /THROW one app\.deleteRow works on the live app only\. A preview's rows stay in the preview and go with it\./);
    assert.match(said, /THROW many app\.deleteRows works on the live app only\./);
    assert.doesNotMatch(said, /NO THROW/);
    assert.match(said, /Could not confirm cleanup of no table \(Error: app\.deleteRow needs a table name\.\)/);
    assert.equal(result.leftBehind.length, 1);
    assert.equal(result.leftBehind[0].goesWithPreview, false, 'a test\'s own action may have made anything, anywhere');
    assert.equal(stub.rowRuns, 0);
  } finally { await stub.close(); }
});

test('app.cleanup() called directly still throws, and a later done() that succeeds leaves nothing behind', async () => {
  const stub = await platform();
  try {
    const { result, said } = await runOne(stub, { script: kit(`${PASS}
let calls = 0;
app.onCleanup('flaky step', async () => { if (++calls < 3) throw new Error('refused'); });
try { await app.cleanup(); console.log('NO THROW'); } catch (error) { console.log('THROW', error.message); }
await app.done();`) });
    assert.match(said, /THROW Could not confirm cleanup of flaky step \(Error: refused\)\./);
    assert.match(said, /1 passed, 0 failed\. Could not confirm cleanup of flaky step/);
    assert.match(said, /1 passed, 0 failed\. Test users deleted\./);
    assert.equal(result.exitCode, 0, said);
    assert.deepEqual(result.leftBehind, [], 'the newest done() replaces the earlier one');
  } finally { await stub.close(); }
});

test('two apps in one script: a failed check in the first is not hidden by the second', async () => {
  const stub = await platform();
  try {
    const { result, said } = await runOne(stub, { script: kit(`${FAIL}
await app.done();
const second = await openTestApp();
second.check('fine', true);
await second.done();`) });
    assert.equal(result.exitCode, 1, said);
  } finally { await stub.close(); }
});

test('a script that throws, or exits with its own code, still fails', async () => {
  const stub = await platform();
  try {
    assert.equal((await runOne(stub, { script: kit(`${PASS}\nthrow new Error('broken');`) })).result.ok, false);
    const own = await runOne(stub, { script: `${kit(PASS)}process.exit(2);\n` });
    assert.equal(own.result.exitCode, 2);
    assert.equal(own.lines.at(-2), 'FAILED: 1 of 1 script');
  } finally { await stub.close(); }
});

// openAppTest: finish() with sign-ups the script made, their deletion answered by the stub.
const signUps = ({ ok, answer }) => `import { AppTest } from ${dist('lib/app-test.js')};
import { productionControl } from ${dist('lib/test-control.js')};
const client = { call: async (method, path, body) => {
  if (path === '/auth/users/delete') { ${answer} }
  return { active_release_id: 'rel_1' };
} };
const app = new AppTest(process.cwd(), productionControl(client, { projectId: 'p-1', origin: 'https://app.test', host: 'app.test', releaseId: 'rel_1', contractDigest: 'd' }), process.cwd() + '/.somewhere/app-check.json');
app.host.attempts.push({ email: 'sw-1@example.com', record: process.cwd() + '/no-record.json', id: 'u-1', submitted: true, refused: false });
await app.check('it works', () => { if (!${ok}) throw new Error('it did not'); });
await app.finish();
`;
const DELETED = `return { results: body.ids.map((id) => ({ id, outcome: 'deleted' })) };`;
const KEPT = `return { results: body.ids.map((id) => ({ id, outcome: 'kept', groups: [{ id: 'grp_1', name: 'Crew' }] })) };`;
const LOST = `throw new Error('socket hang up');`;

for (const [name, setup, code, summary, left] of [
  ['passed and clean', { ok: true, answer: DELETED }, 0, 'PASSED: 1 check in 1 script', null],
  ['passed with a kept account', { ok: true, answer: KEPT }, 0, 'PASSED: 1 check in 1 script', /^LEFT BEHIND: sign-up account sw-1@example\.com \(it is the only owner of the team "Crew"/],
  ['failed with a kept account', { ok: false, answer: KEPT }, 1, 'FAILED: 1 of 1 check in 1 script', /^LEFT BEHIND: sign-up account sw-1@example\.com /],
  ['passed with a lost answer', { ok: true, answer: LOST }, 0, 'PASSED: 1 check in 1 script', /^CLEAN-UP UNCONFIRMED: sign-up account sw-1@example\.com \(.*socket hang up/],
]) {
  test(`openAppTest: ${name}`, async () => {
    const { root, result, said, lines } = await runOne({ base: 'http://127.0.0.1:1' }, { script: signUps(setup) });
    assert.equal(result.exitCode, code, said);
    assert.ok(lines.includes(summary), lines.join('\n'));
    const line = lines.find((text) => /^(?:LEFT BEHIND|CLEAN-UP UNCONFIRMED)/.test(text));
    if (left) assert.match(line ?? '', left); else assert.equal(line, undefined);
    assert.doesNotMatch(lines.join('\n'), /with the preview/);
    assert.deepEqual(result.checks.map((check) => check.name), ['it works'], 'clean-up is not a check');
    assert.deepEqual(JSON.parse(readFileSync(join(root, '.somewhere', 'app-check.json'), 'utf8')).leftBehind, result.leftBehind);
  });
}

test('a hand-over line that cannot be read is said, never dropped', () => {
  const path = join(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'hand-over-')), 'report.json');
  writeFileSync(path, `${JSON.stringify({ from: 'a', leftBehind: [] })}\n{"from":"b","leftBeh\n`);
  assert.deepEqual(readHandOver(path).leftBehind, [{ what: 'a clean-up whose report could not be read', unconfirmed: true, goesWithPreview: false }]);
  assert.deepEqual(readHandOver(`${path}.none`).leftBehind, []);
});

test('live test users: a delete that was sent but cannot be read back is unconfirmed', async () => {
  const result = await deleteRunTestUsers({ call: async (method) => {
    if (method === 'DELETE') return { deleted: 0, ids: [] };
    throw new Error('socket hang up');
  } }, PROJECT, ['u-1']);
  assert.deepEqual([result.deleted, result.remains, result.unconfirmed.length], [[], [], 1]);
  assert.match(result.unconfirmed[0], /^test users u-1 \(the delete was sent, but the list could not be read: .*socket hang up/);
});

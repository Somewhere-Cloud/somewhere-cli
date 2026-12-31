// somewhere test runs script files side by side: the CLI itself, real scripts, and the testing kit against a stubbed platform.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { describeTimes, SCRIPTS_AT_ONCE } = await import('../dist/lib/test-scripts.js');
const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const kit = fileURLToPath(new URL('../dist/testing.js', import.meta.url));
const PROJECT = '11111111-2222-4333-8444-555555555555';

/** A platform with room for `room` live test users, counted as the real one counts them: across every script. */
async function platform(room = 50) {
  const live = new Set();
  const mail = [];
  const seen = { peak: 0, refused: 0 };
  let made = 0;
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const path = new URL(req.url, 'http://stub').pathname;
    const body = raw ? JSON.parse(raw) : undefined;
    const answer = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(status < 300 ? { ok: true, data } : { ok: false, ...data })); };
    if (path === `/v1/projects/${PROJECT}/urls`) return answer(200, { prod_fallback: 'https://swtest-stub.somewhere.site' });
    if (path === '/v1/db/access-map') return answer(200, { release: { id: 'rel_1' }, browser_data: { contract_digest: 'd1' } });
    if (path === '/v1/auth/test-users' && req.method === 'POST') {
      if (live.size + body.count > room) { seen.refused++; return answer(409, { error: 'TEST_USERS_CAP_REACHED', message: `At most ${room} live test identities per project, and this request would exceed that, so nothing was created.` }); }
      const identities = Array.from({ length: body.count }, () => {
        const id = `00000000-0000-4000-8000-${String(made++).padStart(12, '0')}`;
        live.add(id);
        return { user: { id, email: `t-${id}@swtest-stub.test.somewhere.site`, test: true }, access_token: ['fixture', 'access', id].join('-'), refresh_token: ['fixture', 'refresh', id].join('-'), expires_in: 60, session_ttl_seconds: 3600 };
      });
      seen.peak = Math.max(seen.peak, live.size);
      return answer(201, { identities });
    }
    if (path === '/v1/auth/test-users' && req.method === 'DELETE') { for (const id of body.ids) live.delete(id); return answer(200, { deleted: body.ids.length, ids: body.ids }); }
    if (path === '/v1/auth/test-users') return answer(200, { identities: [...live].map((id) => ({ id })) });
    // The real route: the newest messages of one address, up to the limit asked for, with no sign that older ones exist.
    if (path === '/v1/email/test-inbox') {
      const query = new URL(req.url, 'http://stub').searchParams;
      const messages = mail.filter((m) => m.to === query.get('address')).reverse().slice(0, Number(query.get('limit')));
      return answer(200, { messages });
    }
    if (path === '/v1/stub/mail') {
      for (let i = 0; i < body.count; i++) mail.push({ id: `m${mail.length}`, to: body.to, subject: body.subject, created_at: new Date(Date.now() + mail.length).toISOString() });
      return answer(200, {});
    }
    answer(404, { error: 'NOT_FOUND', message: 'stub' });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return { base: `http://127.0.0.1:${server.address().port}`, live, seen, close: () => new Promise((done) => server.close(done)) };
}

function project(scripts) {
  const root = mkdtempSync(join(tmpdir(), 'sw-side-by-side-'));
  mkdirSync(join(root, 'tests')); mkdirSync(join(root, 'config')); mkdirSync(join(root, 'marks'));
  writeFileSync(join(root, '.somewhere.json'), JSON.stringify({ project_id: PROJECT }));
  writeFileSync(join(root, 'config', 'config.json'), JSON.stringify({ token: 'smt_stub' }));
  for (const [name, body] of Object.entries(scripts)) writeFileSync(join(root, 'tests', name), body);
  return root;
}

const somewhere = (root, args, base = 'http://127.0.0.1:1') => new Promise((done) => {
  const child = spawn(process.execPath, [cli, 'test', ...args], { cwd: root,
    env: { ...process.env, SOMEWHERE_CONFIG_DIR: join(root, 'config'), SOMEWHERE_API_URL: `${base}/v1`, CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1' } });
  let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', () => {});
  child.on('close', (code) => done({ code, out }));
});

// `meet(name, others)`: say this script got here, then wait up to `ms` for the others; true when they all came.
const MEET = `import { existsSync, writeFileSync } from 'node:fs';
const meet = async (name, others, ms = 10000) => { writeFileSync('marks/' + name, ''); const until = Date.now() + ms;
  while (Date.now() < until) { if (others.every((other) => existsSync('marks/' + other))) return true; await new Promise((r) => setTimeout(r, 20)); } return false; };
`;
const speaks = (me, other, ms) => `${MEET}console.log('${me} first line'); const met = await meet('${me}', ['${other}'], ${ms}); console.log('${me} met', met); console.error('${me} last line');\n`;

test('live scripts run side by side, each output whole, with every time and the total', async () => {
  const root = project({ 'a.mjs': speaks('a', 'b', 10_000), 'b.mjs': speaks('b', 'a', 10_000) });
  const { code, out } = await somewhere(root, ['tests']);
  assert.equal(code, 0, out);
  assert.equal(SCRIPTS_AT_ONCE, 4);
  assert.match(out, /^▶ tests\/a\.mjs started\n▶ tests\/b\.mjs started\n/);
  for (const name of ['a', 'b']) assert.match(out, new RegExp(`\\n▶ tests/${name}\\.mjs passed in \\d+\\.\\d s\\n${name} first line\\n${name} met true\\n`));
  assert.match(out, /PASSED: 2 scripts\nTime: \d+\.\d s for 2 scripts, up to 2 at once\n {2}tests\/[ab]\.mjs \d+\.\d s\n {2}tests\/[ab]\.mjs \d+\.\d s\n$/);
  assert.doesNotMatch(out, /side by side/, 'a passing run says nothing about shared data');
});

test('--workers 1 and --failed run one after another; a side-by-side failure says how', async () => {
  const scripts = { 'a.mjs': speaks('a', 'b', 300) + "process.exit(1);\n", 'b.mjs': speaks('b', 'c', 300) + "process.exit(1);\n", 'c.mjs': "console.log('c');\n" };
  const one = await somewhere(project(scripts), ['tests', '--workers', '1']);
  assert.match(one.out, /\n▶ tests\/a\.mjs\na first line\na met false\n\n▶ tests\/b\.mjs\nb first line\nb met false\n\n▶ tests\/c\.mjs\nc\n/);
  assert.match(one.out, /for 3 scripts, one after another/);
  assert.doesNotMatch(one.out, /side by side/);

  const root = project(scripts);
  const beside = await somewhere(root, ['tests']);
  assert.equal(beside.code, 1);
  assert.match(beside.out, /a met true/);
  assert.match(beside.out, /The scripts ran side by side\. If they change the same data in the app, add --workers 1 to run them one after another\.\n/);
  assert.match(beside.out, /then npx @somewhere-cloud\/cli test --failed to rerun each script that failed\./);
  const failed = await somewhere(root, ['--failed']);
  assert.match(failed.out, /\n▶ tests\/a\.mjs\na first line\n[\s\S]*\n▶ tests\/b\.mjs\nb first line\n[\s\S]*for 2 scripts, one after another/);
});

test('a script with no users and no clean-up, and one that stops before app.done(), answer the same side by side', async () => {
  const open = `import { openTestApp } from ${JSON.stringify(kit)};\nconst app = await openTestApp();\n`;
  const scripts = {
    'empty.mjs': `${open}app.check('the app opens', true);\nawait app.done();\n`,
    'no-done.mjs': `${open}app.check('before it stops', true);\nprocess.exit(3);\n`,
    'plain.mjs': "console.log('PASS plain');\n",
    'throws.mjs': `${open}await app.users('owner');\nthrow new Error('the page never came');\n`,
  };
  const answers = [];
  for (const workers of ['1', '4']) {
    const stub = await platform();
    try {
      const { code, out } = await somewhere(project(scripts), ['tests', '--workers', workers, '--json'], stub.base);
      const answer = JSON.parse(out.trim().split('\n').at(-1));
      assert.equal(stub.live.size, 0, 'the thrown script still deleted its user');
      answers.push({ code, passed: answer.passed, failed: answer.failed, scripts: answer.scripts.map(({ ms, times, ...result }) => ({ ...result, timed: Object.keys(times ?? {}) })) });
    } finally { await stub.close(); }
  }
  assert.deepEqual(answers[1], answers[0]);
  assert.deepEqual(answers[0].scripts.map(({ script, ok, exitCode }) => [script, ok, exitCode]),
    [['tests/empty.mjs', true, 0], ['tests/no-done.mjs', false, 3], ['tests/plain.mjs', true, 0], ['tests/throws.mjs', false, 1]]);
});

// Each holds two users and then wants a third: with room for four, neither script can go on while the other lives.
const grows = (me, other) => `${MEET}import { openTestApp } from ${JSON.stringify(kit)};
const app = await openTestApp();
try {
  await app.users(2);
  console.log('${me} beside', await meet('${me}', ['${other}'], 3000));
  await app.users(1);
  app.check('${me} has three users', true);
} catch (error) { app.check('${me} ran to the end', false, error); } finally { await app.done(); }
`;

test('scripts that only fit the live test user limit one at a time still pass side by side', async () => {
  const stub = await platform(4);
  try {
    const { code, out } = await somewhere(project({ 'a.mjs': grows('a', 'b'), 'b.mjs': grows('b', 'a') }), ['tests'], stub.base);
    assert.equal(code, 0, out);
    assert.ok(stub.seen.refused >= 1, 'the limit was met');
    assert.match(out, /▶ tests\/[ab]\.mjs found no room for its test users beside the other scripts\. It runs again when they have finished\.\n/);
    assert.match(out, /PASS a has three users/);
    assert.match(out, /PASS b has three users/);
    assert.doesNotMatch(out, /No room for/);
    assert.equal(out.match(/^Testing the live app at /gm).length, 1, 'which app is tested is said once');
    assert.equal(stub.live.size, 0);
  } finally { await stub.close(); }
});

test('a script that does not fit alone either fails with the limit and what to do', async () => {
  const stub = await platform(2);
  try {
    const { code, out } = await somewhere(project({ 'a.mjs': grows('a', 'a'), 'b.mjs': "console.log('PASS b');\n" }), ['tests'], stub.base);
    assert.equal(code, 1);
    assert.match(out, /FAIL a ran to the end — No room for 1 more test user: At most 2 live test identities per project/);
    assert.equal(stub.live.size, 0);
  } finally { await stub.close(); }
});

// Sends `count` messages to an address, waits for the script beside it, then reads the address.
const reads = (me, other, address, count) => `${MEET}import { openTestApp } from ${JSON.stringify(kit)};
const app = await openTestApp();
const to = ${address};
await fetch(process.env.SOMEWHERE_API_URL + '/stub/mail', { method: 'POST', body: JSON.stringify({ to, subject: '${me}', count: ${count} }) });
await meet('${me}', ['${other}']);
const mine = (await app.testInbox(to)).filter((message) => message.subject === '${me}');
console.log('${me} sees', mine.length, 'of its ${count}');
await app.done();
`;

test('a test inbox shared by two scripts says when it returns only the newest 20; an address of its own does not fill', async () => {
  const full = /The test inbox of \S+ returned only its newest 20 messages; older ones are left out\. Use a separate test user or app\.inboxAddress\(\) in each script\./g;
  for (const [address, lines] of [["'alerts@swtest-stub.test.somewhere.site'", 2], ["app.inboxAddress('alerts')", 0]]) {
    const stub = await platform();
    try {
      const { code, out } = await somewhere(project({ 'a.mjs': reads('a', 'b', address, 12), 'b.mjs': reads('b', 'a', address, 12) }), ['tests'], stub.base);
      assert.equal(code, 0, out);
      assert.equal((out.match(full) ?? []).length, lines, out);
      const seen = [...out.matchAll(/ sees (\d+) of its 12/g)].reduce((sum, [, n]) => sum + Number(n), 0);
      assert.equal(seen, lines ? 40 - 20 : 24, 'a shared address loses mail; separate ones do not');
    } finally { await stub.close(); }
  }
});

test('the times name what the kit measured, slowest script first', () => {
  const quick = { script: 'tests/quick.mjs', ok: true, exitCode: 0, ms: 900, reason: null };
  const slow = { script: 'tests/slow.mjs', ok: true, exitCode: 0, ms: 9000, reason: null, times: { users: 250, browser: 700, email: 1000, cleanUp: 5100, rowDeletes: 4400, rowDeleteCalls: 3 } };
  const words = 'users made in 0.3 s, browser started in 0.7 s, waiting for email 1.0 s, clean-up 5.1 s (4.4 s deleting rows, in 3 calls), the rest 1.9 s';
  assert.deepEqual(describeTimes([quick, slow], 9500, 2), ['Time: 9.5 s for 2 scripts, up to 2 at once', `  tests/slow.mjs 9.0 s: ${words}`, '  tests/quick.mjs 0.9 s']);
  assert.deepEqual(describeTimes([slow], 9500, 1), [`Time: 9.5 s. The script took 9.0 s: ${words}`]);
  assert.deepEqual(describeTimes([quick], 1000, 1), ['Time: 1.0 s']);
});

// openTestApp() cleanup against a stubbed platform (no network): done() tells the truth.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const testing = fileURLToPath(new URL('../dist/testing.js', import.meta.url));
const formAccounts = fileURLToPath(new URL('../dist/lib/form-accounts.js', import.meta.url));
const clientModule = fileURLToPath(new URL('../dist/lib/client.js', import.meta.url));
const PROJECT = '11111111-2222-4333-8444-555555555555';
const fixtureAccessPrefix = ['fixture', 'access', ''].join('-');

async function platform(handler) {
  const seen = [];
  const live = new Set();
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://stub');
    const body = raw ? JSON.parse(raw) : undefined;
    seen.push({ method: req.method, path: url.pathname, body });
    const answer = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(status < 300 ? { ok: true, data } : { ok: false, ...data })); };
    if (handler && await handler(req, url, body, res, answer, live)) return;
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
  return { base: `http://127.0.0.1:${server.address().port}`, seen, live, close: () => new Promise((resolve) => server.close(resolve)) };
}

function run(base, script, extraEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), 'kit-cleanup-'));
  const config = join(root, 'config'); mkdirSync(config);
  writeFileSync(join(config, 'config.json'), JSON.stringify({ token: 'smt_stub_token' }));
  writeFileSync(join(root, '.somewhere.json'), JSON.stringify({ project_id: PROJECT }));
  const env = { PATH: process.env.PATH, HOME: root, SOMEWHERE_CONFIG_DIR: config, SOMEWHERE_API_URL: `${base}/v1`, SOMEWHERE_NO_UPDATE_CHECK: '1', NPM_CONFIG_PREFIX: join(root, 'npm-global'), ...extraEnv };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `import { openTestApp } from ${JSON.stringify(testing)};\n${script}`], { cwd: root, env });
    let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
}

test('the signed-out helper names supported calls instead of throwing a TypeError', async () => {
  const stub = await platform();
  try {
    const { code, out } = await run(stub.base, `
      const app = await openTestApp();
      await app.signedOut.session.files('documents', { operation: 'list' });
    `);
    assert.equal(code, 1);
    assert.match(out, /Use app.signedOut.get\(path\) to check a file URL/);
    assert.match(out, /test user from app.users/);
    assert.doesNotMatch(out, /TypeError/);
    assert.ok(stub.seen.every(({ method }) => method === 'GET'));
  } finally { await stub.close(); }
});

test('a failed cleanup callback is named and does not fail the run; a second done() retries it', async () => {
  const stub = await platform();
  try {
    const { out } = await run(stub.base, `
      const app = await openTestApp();
      await app.users('a');
      let calls = 0;
      app.onCleanup('offline action', async () => { calls++; if (calls === 1) throw new Error('refused'); });
      await app.done(); console.log('EXIT1', process.exitCode);
      await app.done(); console.log('EXIT2', process.exitCode, 'CALLS', calls);
      await app.done(); console.log('EXIT3', process.exitCode, 'CALLS', calls);
      process.exitCode = 0;`);
    assert.match(out, /0 passed, 0 failed\. Could not confirm cleanup of offline action \(Error: refused\)\.\nEXIT1 0/);
    assert.match(out, /0 passed, 0 failed\. Test users deleted\.\nEXIT2 0 CALLS 2/);
    assert.match(out, /EXIT3 0 CALLS 2/, 'a confirmed step is not run again');
    assert.equal(stub.live.size, 0);
    assert.deepEqual(stub.seen.filter(call => call.path === '/v1/auth/test-users').map(call => call.method), ['POST', 'DELETE']);

    assert.deepEqual(stub.seen.find((call) => call.method === 'POST').body.sweep, false, 'creates never sweep other runs’ users');
  } finally { await stub.close(); }
});

test('onCleanup(action) runs with a default label, and a call with no action is refused at the call', async () => {
  const stub = await platform();
  try {
    const { out } = await run(stub.base, `
      const app = await openTestApp();
      await app.users('a');
      let calls = 0;
      app.onCleanup(async () => { calls++; });
      let refused = '';
      try { app.onCleanup('no action'); } catch (error) { refused = error.message; }
      app.onCleanup(async () => { throw new Error('refused'); });
      await app.done(); console.log('EXIT1', process.exitCode, 'CALLS', calls, refused);
      process.exitCode = 0;`);
    assert.match(out, /Could not confirm cleanup of an onCleanup action with no label \(Error: refused\)\.\nEXIT1 0 CALLS 1 Use app\.onCleanup\(action\) or app\.onCleanup\(label, action\)/);
    assert.doesNotMatch(out, /TypeError/);
  } finally { await stub.close(); }
});

test('a partial deletion receipt still checks which identities remain', async () => {
  const stub = await platform((req, url, body, res, answer, live) => {
    if (url.pathname !== '/v1/auth/test-users' || req.method !== 'DELETE') return false;
    const [first] = body.ids;
    live.delete(first);
    answer(200, { deleted: 1, ids: [first] });
    return true;
  });
  try {
    const { code, out } = await run(stub.base, `
      const app = await openTestApp();
      await app.users('a', 'b');
      await app.done();
    `);
    assert.equal(code, 0, out);
    assert.match(out, /Could not confirm cleanup of test user/);
    assert.doesNotMatch(out, /goes with the preview/, 'a live app promises nothing about the leftover');
    assert.equal(stub.live.size, 1);
    assert.deepEqual(stub.seen.filter(call => call.path === '/v1/auth/test-users').map(call => call.method), ['POST', 'DELETE', 'GET']);
  } finally { await stub.close(); }
});

test('a failed check exits 1 with the leftover still named, however often done() runs', async () => {
  const stub = await platform();
  try {
    const { out } = await run(stub.base, `
      const app = await openTestApp();
      await app.users('a');
      app.onCleanup('stuck action', async () => { throw new Error('refused'); });
      app.check('a failing check', false);
      await app.done(); console.log('EXIT1', process.exitCode);
      await app.done(); console.log('EXIT2', process.exitCode);
      process.exitCode = 0;`);
    assert.match(out, /EXIT1 1/);
    assert.match(out, /0 passed, 1 failed\. Could not confirm cleanup of stuck action \(Error: refused\)\.\nEXIT2 1/);
    assert.doesNotMatch(out, /Test users deleted/);
  } finally { await stub.close(); }
});

test('a create whose answer was lost leaves cleanup unconfirmed even though no id came back', async () => {
  const stub = await platform(async (req, url, body, res) => {
    if (url.pathname === '/v1/auth/test-users' && req.method === 'POST') { res.destroy(); return true; }
    return false;
  });
  try {
    const { out } = await run(stub.base, `
      const app = await openTestApp();
      try { await app.users('a'); } catch (error) { app.check('users made', false, error); }
      await app.done(); console.log('EXIT1', process.exitCode);
      await app.done(); console.log('EXIT2', process.exitCode);
      process.exitCode = 0;`);
    assert.match(out, /create request\(s\) whose answer was lost/);
    // The failed check decides the exit code; the lost create stays named each time.
    assert.match(out, /EXIT1 1/);
    assert.match(out, /EXIT2 1/);
    assert.doesNotMatch(out, /Test users deleted/);
  } finally { await stub.close(); }
});

test('a platform refusal of the create is not counted as unknown users', async () => {
  const stub = await platform(async (req, url, body, res, answer) => {
    if (url.pathname === '/v1/auth/test-users' && req.method === 'POST') { answer(409, { error: 'TEST_USERS_CAP_REACHED', message: 'At most 50 live test identities per project, and this request would exceed that, so nothing was created.' }); return true; }
    return false;
  });
  try {
    const { out } = await run(stub.base, `
      const app = await openTestApp();
      try { await app.users('a'); } catch (error) { app.check('users made', false, error); }
      await app.done(); console.log('EXIT', process.exitCode);
      process.exitCode = 0;`);
    assert.match(out, /FAIL users made — No room for 1 more test user: At most 50 live test identities per project, counted across all runs\. Let other runs finish/);
    assert.match(out, /0 passed, 1 failed\. Test users deleted\.\nEXIT 1/);
  } finally { await stub.close(); }
});

test('FAIL lines carry no raw body, issued token or cookie; { show: true } prints a scrubbed body', async () => {
  const stub = await platform();
  try {
    const { out } = await run(stub.base, `
      const app = await openTestApp();
      const { a } = await app.users('a');
      const reply = { status: 200, ok: true, requestId: 'req-9', text: '', body: { note: 'PRIVATE-RECORD', session_token: 'abc', link: 'https://x.example/reset/abcdef', who: ${JSON.stringify(fixtureAccessPrefix)} + a.id } };
      reply.text = JSON.stringify(reply.body);
      app.expect(reply, 403, 'refused');
      app.expect({ ...reply, status: 400, body: { error: 'BAD', message: 'Pick a title.' }, text: '{"error":"BAD"}' }, 200, 'typed error');
      app.expect(reply, 403, 'shown', { show: true });
      app.check('object detail', false, reply.body);
      app.check('error detail', false, new Error('token ' + ${JSON.stringify(fixtureAccessPrefix)} + a.id + ' leaked'));
      await app.done();
      process.exitCode = 0;`);
    const fail = (label) => out.split('\n').find((line) => line.startsWith(`FAIL ${label}`));
    assert.equal(fail('refused'), 'FAIL refused — expected 403, got 200 (request req-9)');
    assert.equal(fail('typed error'), 'FAIL typed error — expected 200, got 400 (request req-9) BAD: Pick a title.');
    assert.match(fail('shown'), /"note":"PRIVATE-RECORD","session_token":"\[hidden\]","link":"https:\/\/x\.example\/\[redacted-url\]","who":"\[redacted\]"/);
    assert.equal(fail('object detail'), 'FAIL object detail — details hidden; pass { show: true } to print them');
    assert.equal(fail('error detail'), 'FAIL error detail — token [redacted] leaked');
    assert.equal(out.match(/PRIVATE-RECORD/g).length, 1, 'only the explicit show prints the record');
    assert.ok(!out.includes(fixtureAccessPrefix), 'fixture access tokens stay redacted');
  } finally { await stub.close(); }
});

test('an account delete without teams, and one with only the teams they created, send their option', async () => {
  const stub = await platform(async (req, url, body, res, answer) => {
    if (url.pathname === '/v1/auth/users/delete') { answer(200, { deleted: body.ids, ids: body.ids }); return true; }
    return false;
  });
  try {
    const root = mkdtempSync(join(tmpdir(), 'kit-invitee-'));
    const config = join(root, 'config'); mkdirSync(config);
    writeFileSync(join(config, 'config.json'), JSON.stringify({ token: 'smt_stub_token' }));
    const script = `const { deleteAccounts } = await import(${JSON.stringify(formAccounts)}); const { ApiClient } = await import(${JSON.stringify(clientModule)});
      await deleteAccounts(new ApiClient('smt_stub_token'), '${PROJECT}', ['u1'], { groups: false });
      await deleteAccounts(new ApiClient('smt_stub_token'), '${PROJECT}', ['u2'], { groups: 'they_created' });`;
    await new Promise((resolve) => spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: root, env: { PATH: process.env.PATH, HOME: root, SOMEWHERE_CONFIG_DIR: config, SOMEWHERE_API_URL: `${stub.base}/v1` } }).on('close', resolve));
    const [call, created] = stub.seen.filter((entry) => entry.path === '/v1/auth/users/delete');
    assert.equal(call.body.delete_groups_only_they_belong_to, false);
    assert.deepEqual(call.body.ids, ['u1']);
    assert.deepEqual(created.body, { ids: ['u2'], delete_groups_they_created: true });
  } finally { await stub.close(); }
});

test('refuse() checks every user against every request in parallel, one line each, and done() names rows routes created', async () => {
  const app = createServer((req, res) => {
    const signedIn = (req.headers.cookie ?? '').includes(fixtureAccessPrefix);
    const [status, text] = req.url === '/api/notes/1' && req.method === 'GET' && signedIn ? [200, '{"secret":"PRIVATE"}']
      : req.url === '/api/leaky' ? [403, '{"error":"NO","note":"PRIVATE"}']
      : req.method === 'POST' && req.url === '/api/notes' ? [201, '{"id":"1"}']
      : [signedIn ? 404 : 401, '{"error":"NOPE"}'];
    res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(text);
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${app.address().port}`;
  const stub = await platform(async (req, url, body, res, answer) => {
    if (url.pathname === `/v1/projects/${PROJECT}/urls`) { answer(200, { prod_fallback: origin }); return true; }
    return false;
  });
  try {
    const { out } = await run(stub.base, `
      const app = await openTestApp();
      const { owner, outsider } = await app.users('owner', 'outsider');
      await owner.post('/api/notes', { title: 'x' });
      const ok = await app.refuse([outsider, app.signedOut], [['DELETE', '/api/notes/1'], ['PATCH', '/api/notes/1', { title: 'y' }]], { label: 'only the owner' });
      const bad = await app.refuse(outsider, [['GET', '/api/notes/1'], ['GET', '/api/leaky']], { lacks: 'PRIVATE', label: 'reads' });
      console.log('RESULT', ok, bad);
      app.check('live ' + app.origin + '/notes answers', true);
      await app.done();
      process.exitCode = 0;`);
    assert.match(out, /PASS only the owner: outsider DELETE \/api\/notes\/1/);
    assert.match(out, /PASS only the owner: signed out PATCH \/api\/notes\/1/);
    assert.equal(out.match(/PASS only the owner/g).length, 4);
    assert.match(out, /FAIL reads: outsider GET \/api\/notes\/1 — expected 401 or 403 or 404, got 200/);
    assert.match(out, /FAIL reads: outsider GET \/api\/leaky — answered 403 but contains lacks\[0\]/);
    assert.match(out, /RESULT true false/);
    assert.ok(out.includes(`PASS live ${origin}/notes answers`), 'a label naming the app\'s own address prints it unchanged');
    assert.doesNotMatch(out, /PRIVATE/);
    assert.match(out, /Test users deleted\. If your test did not delete them, rows your app's routes created stay in its tables: remove each with app\.deleteRow\(table, id\), at once or in app\.onCleanup\(\)\./);
  } finally { await stub.close(); await new Promise((resolve) => app.close(resolve)); }
});

test('a full cap says what to do, with this app’s own commands', async () => {
  const stub = await platform(async (req, url, body, res, answer) => {
    if (url.pathname === '/v1/auth/test-users' && req.method === 'POST') { answer(409, { error: 'TEST_USERS_CAP_REACHED', message: 'At most 7 live test identities per project, and this request would exceed that, so nothing was created.' }); return true; }
    return false;
  });
  try {
    const { out } = await run(stub.base, `
      const app = await openTestApp();
      try { await app.users('a'); } catch (error) { console.log('ERR', error.message); }
      await app.done(); process.exitCode = 0;`);
    assert.match(out, /ERR No room for 1 more test user: At most 7 live test identities per project, counted across all runs\. Let other runs finish, or use somewhere test --preview, whose users are not counted\. A leftover stops counting 24 hours after it was made\./);
    assert.match(out, new RegExp(`somewhere api DELETE /v1/auth/test-users -d '\\{"project_id":"${PROJECT}"`));
  } finally { await stub.close(); }
});

test('runJob({ scheduled }) makes this run\'s scheduled jobs due now: one call with the run\'s test users, the moved job IDs back', async () => {
  let call;
  const stub = await platform(async (req, url, body, res, answer) => {
    if (url.pathname === '/v1/jobs/run-now' && req.method === 'POST') {
      call = body;
      return answer(200, { moved: ['job_0123456789abcdef'], count: 1, skipped_users: 0, row_bound: 2 }), true;
    }
    return false;
  });
  try {
    const { code, out } = await run(stub.base, `
      const app = await openTestApp();
      const { owner } = await app.users('owner');
      const jobs = await app.runJob({ scheduled: '/api/jobs/remind' });
      console.log('jobs', JSON.stringify(jobs), owner.id);
      let refused = '';
      try { await app.runJob({ scheduled: 'https://elsewhere.example/api/x' }); } catch (error) { refused = error.message; }
      console.log('refused', refused);
      await app.done();
    `);
    assert.equal(code, 0, out);
    assert.match(out, /jobs \[\{"job_id":"job_0123456789abcdef"\}\] (\S+)/);
    const ownerId = out.match(/jobs \S+ (\S+)/)[1];
    assert.deepEqual(call, { project_id: PROJECT, handler: '/api/jobs/remind', user_ids: [ownerId] });
    assert.match(out, /2 row-bound job\(s\) of \/api\/jobs\/remind keep their time/);
    assert.match(out, /refused Choose a handler path in this app/);
    assert.equal(stub.seen.filter(({ path }) => path === '/v1/jobs/run-now').length, 1);
  } finally { await stub.close(); }
});

test('refuse() covers the data endpoint: an empty scoped read is the refusal, a contract mismatch never is, and a control proves there was something to refuse', async () => {
  const app = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const owner = (req.headers.cookie ?? '').includes('00000000-0000-4000-8000-000000000000');
    const signedIn = (req.headers.cookie ?? '').includes(fixtureAccessPrefix);
    let status = 200, text;
    if (req.url !== '/__sw/data') { status = 404; text = '{}'; }
    else if (!signedIn) { status = 401; text = '{"error":"AUTH_REQUIRED"}'; }
    else if (body.table === 'stale') { status = 409; text = '{"error":"DATA_CONTRACT_MISMATCH"}'; }
    else if (body.operation === 'get') text = JSON.stringify({ data: owner ? { id: '1', title: 'PRIVATE' } : null, access: { filtered: true } });
    else if (body.operation === 'list') text = JSON.stringify({ data: owner ? [{ id: '1' }] : [], access: { filtered: true } });
    else { status = 404; text = '{"error":"DATA_NOT_FOUND"}'; }
    res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(text);
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${app.address().port}`;
  const stub = await platform(async (req, url, body, res, answer) => {
    if (url.pathname === `/v1/projects/${PROJECT}/urls`) { answer(200, { prod_fallback: origin }); return true; }
    return false;
  });
  try {
    const { out } = await run(stub.base, `
      const app = await openTestApp();
      const { owner, outsider } = await app.users('owner', 'outsider');
      const ok = await app.refuse([outsider, app.signedOut], [['DATA', 'notes', { operation: 'get', id: '1' }], ['DATA', 'notes', { operation: 'list' }],
        ['DATA', 'notes', { operation: 'delete', id: '1' }]], { lacks: 'PRIVATE', label: 'only the owner', control: owner });
      const stale = await app.refuse(outsider, [['DATA', 'stale', { operation: 'list' }]], { label: 'stale' });
      console.log('RESULT', ok, stale);
      await app.done(); process.exitCode = 0;`);
    assert.match(out, /PASS only the owner: outsider data notes get/);
    assert.match(out, /PASS only the owner: signed out data notes list/);
    assert.match(out, /PASS only the owner: outsider data notes delete/);
    assert.match(out, /PASS only the owner: control owner was allowed data notes get/);
    assert.match(out, /PASS only the owner: control owner was allowed data notes list/);
    assert.doesNotMatch(out, /control owner data notes delete/, 'a write is never sent as the control');
    assert.match(out, /FAIL stale: outsider data stale list — expected 401 or 403 or 404, got 409 .*DATA_CONTRACT_MISMATCH/);
    assert.match(out, /RESULT true false/);
    assert.doesNotMatch(out, /PRIVATE/);
  } finally { await stub.close(); await new Promise((resolve) => app.close(resolve)); }
});

test('app.page() takes Playwright from a path outside the app folder, and says how when it cannot find it', async () => {
  const stub = await platform();
  const root = mkdtempSync(join(tmpdir(), 'kit-pw-'));
  const fake = join(root, 'tools', 'node_modules', 'fake-playwright');
  mkdirSync(fake, { recursive: true });
  writeFileSync(join(fake, 'package.json'), JSON.stringify({ name: 'fake-playwright', main: 'index.js' }));
  writeFileSync(join(fake, 'index.js'), `exports.chromium = { launch: async (options) => {
    if (options?.channel === 'chrome') {
      console.log('CHROME UNAVAILABLE');
      throw new Error('Chrome is not installed');
    }
    return { close: async () => {}, newContext: async ({ baseURL }) => ({ close: async () => {}, setDefaultTimeout: (ms) => console.log('TIMEOUT', ms),
      newPage: async () => ({ goto: async (p) => { console.log('GOTO', baseURL + p); }, locator: () => ({ count: async () => 0, waitFor: async () => {} }) }) }) };
  } };`);
  try {
    const { out } = await run(stub.base, `
      const app = await openTestApp({ playwright: ${JSON.stringify(fake)} });
      const { a } = await app.users('a');
      await app.page(a, '/inbox');
      const missing = await openTestApp();
      try { await missing.page(null, '/'); } catch (error) { console.log('ERR', error.message); }
      await missing.done(); await app.done(); process.exitCode = 0;`);
    assert.equal(out.includes('CHROME UNAVAILABLE'), process.platform === 'darwin');
    assert.match(out, /GOTO https:\/\/swtest-stub\.somewhere\.site\/inbox/);
    assert.match(out, /TIMEOUT 10000/, 'a wrong expectation costs 10 s, not 30');
    assert.match(out, /ERR app\.page\(\) needs Playwright and could not find it here, in NODE_PATH, globally or next to PLAYWRIGHT_BROWSERS_PATH\. Pass its path: openTestApp\(\{ playwright: '\/path\/to\/node_modules\/playwright' \}\) or set PLAYWRIGHT_MODULE/);
  } finally { await stub.close(); }
});

test('app.page() finds Playwright installed next to PLAYWRIGHT_BROWSERS_PATH without being told', async () => {
  const stub = await platform();
  const tools = mkdtempSync(join(tmpdir(), 'kit-tools-'));
  const fake = join(tools, 'tools-env', 'node_modules', 'playwright');
  mkdirSync(fake, { recursive: true });
  writeFileSync(join(fake, 'package.json'), JSON.stringify({ name: 'playwright', main: 'index.js' }));
  writeFileSync(join(fake, 'index.js'), `exports.chromium = { launch: async () => ({ close: async () => {}, newContext: async ({ baseURL }) => ({ close: async () => {}, setDefaultTimeout: () => {},
    newPage: async () => ({ goto: async (p) => { console.log('GOTO', baseURL + p); }, locator: () => ({ count: async () => 0, waitFor: async () => {} }) }) }) }) };`);
  mkdirSync(join(tools, 'pw-browsers'));
  try {
    const { out } = await run(stub.base, `
      const app = await openTestApp();
      const { a } = await app.users('a');
      await app.page(a, '/inbox');
      await app.done(); process.exitCode = 0;`, { PLAYWRIGHT_BROWSERS_PATH: join(tools, 'pw-browsers') });
    assert.match(out, /GOTO https:\/\/swtest-stub\.somewhere\.site\/inbox/);
  } finally { await stub.close(); }
});
test('refuse() with lacks passes an own-data 200 that leaves the text out, and expectRefused records PASS or FAIL on kit users', async () => {
  const app = createServer(async (req, res) => {
    const signedIn = (req.headers.cookie ?? '').includes(fixtureAccessPrefix);
    const owner = (req.headers.cookie ?? '').includes('00000000-0000-4000-8000-000000000000');
    let status = 200, text;
    if (req.url === '/api/me') { status = signedIn ? 200 : 401; text = signedIn ? JSON.stringify({ email: owner ? 'only-for-the-owner' : 'someone-else' }) : '{"error":"AUTH_REQUIRED"}'; }
    else if (req.url === '/api/notes/1') { status = owner ? 200 : 404; text = owner ? '{"title":"x"}' : '{"error":"NOT_FOUND"}'; }
    else { status = 404; text = '{}'; }
    res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(text);
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${app.address().port}`;
  const stub = await platform(async (req, url, body, res, answer) => {
    if (url.pathname === `/v1/projects/${PROJECT}/urls`) { answer(200, { prod_fallback: origin }); return true; }
    return false;
  });
  try {
    const { out } = await run(stub.base, `
      const app = await openTestApp();
      const { owner, outsider } = await app.users('owner', 'outsider');
      await app.refuse([outsider, app.signedOut], [['GET', '/api/me']], { lacks: 'only-for-the-owner', label: 'own data only' });
      await app.refuse(owner, [['GET', '/api/me']], { lacks: 'only-for-the-owner', label: 'a leak still fails' });
      await outsider.session.expectRefused('GET /api/notes/1', undefined, { allowed: owner.session });
      await owner.session.expectRefused('GET /api/notes/1');
      await app.done(); process.exitCode = 0;`);
    assert.match(out, /PASS own data only: outsider GET \/api\/me/);
    assert.match(out, /PASS own data only: signed out GET \/api\/me/);
    assert.match(out, /FAIL a leak still fails: owner GET \/api\/me — expected 401 or 403 or 404, got 200/);
    assert.match(out, /PASS refused: outsider GET \/api\/notes\/1/);
    assert.match(out, /FAIL refused: owner GET \/api\/notes\/1/);
    assert.match(out, /3 passed, 2 failed/);
  } finally { await stub.close(); await new Promise((resolve) => app.close(resolve)); }
});

// An access test must never pass for a write the outsider was allowed to make. The two answers that count as hidden
// without a refusal status (a 2xx that leaves the lacks text out, a data answer with no rows) are for reads only.
test('refuse() passes a write only on a refusal status: an allowed DELETE, POST or data write fails, with or without lacks', async () => {
  const app = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const signedIn = (req.headers.cookie ?? '').includes(fixtureAccessPrefix);
    const [, , area] = req.url.split('/');
    let status = 404, text = '{"error":"NOT_FOUND"}';
    if (req.url === '/__sw/data') {
      // "open" and "bare" let anyone write; "bare" answers a write with no row. "guarded" refuses the outsider.
      if (body.table === 'guarded') [status, text] = signedIn ? [404, '{"error":"DATA_NOT_FOUND"}'] : [401, '{"error":"AUTH_REQUIRED"}'];
      else if (body.operation === 'list') [status, text] = [200, '{"data":[],"access":{"filtered":true}}'];
      else if (body.operation === 'get') [status, text] = [200, '{"data":null,"access":{"filtered":true}}'];
      else if (body.table === 'bare') [status, text] = [200, '{"data":null,"count":1,"changes":1}'];
      else [status, text] = [200, '{"data":{"id":"1"},"count":1,"changes":1}'];
    }
    else if (area === 'open') [status, text] = req.method === 'POST' ? [201, '{"id":"2"}'] : [200, '{"ok":true}'];
    else if (area === 'tasks') [status, text] = [200, '{"tasks":[{"title":"the outsider\'s own task"}]}'];
    else if (area === 'guarded') [status, text] = signedIn ? [404, '{"error":"NOT_FOUND"}'] : [401, '{"error":"AUTH_REQUIRED"}'];
    else if (area === 'gone') [status, text] = [410, '{"error":"GONE"}'];
    else if (area === 'leaky') [status, text] = [403, '{"error":"FORBIDDEN","note":"MEMBER-ONLY"}'];
    res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(text);
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${app.address().port}`;
  const stub = await platform(async (req, url, body, res, answer) => {
    if (url.pathname === `/v1/projects/${PROJECT}/urls`) { answer(200, { prod_fallback: origin }); return true; }
    return false;
  });
  try {
    const { out } = await run(stub.base, `
      const app = await openTestApp();
      const { outsider } = await app.users('outsider');
      const open = await app.refuse(outsider, [['DELETE', '/api/open/1'], ['POST', '/api/open', { title: 'x' }], ['PUT', '/api/open/1', { title: 'y' }],
        ['PATCH', '/api/open/1', { title: 'y' }], ['DATA', 'open', { operation: 'delete', id: '1' }],
        ['DATA', 'open', { operation: 'update', id: '1', values: { title: 'y' } }], ['DATA', 'open', { operation: 'create', values: { title: 'z' } }]],
        { lacks: 'MEMBER-ONLY', label: 'open writes' });
      const bare = await app.refuse(outsider, [['DATA', 'bare', { operation: 'delete', id: '1' }],
        ['DATA', 'bare', { operation: 'update', id: '1', values: { title: 'y' } }]], { label: 'writes answered with no row' });
      const reads = await app.refuse(outsider, [['GET', '/api/tasks'], ['DATA', 'open', { operation: 'list' }], ['DATA', 'open', { operation: 'get', id: '1' }]],
        { lacks: 'MEMBER-ONLY', label: 'filtered reads' });
      const guarded = await app.refuse([outsider, app.signedOut], [['DELETE', '/api/guarded/1'], ['POST', '/api/guarded', { title: 'x' }],
        ['DATA', 'guarded', { operation: 'delete', id: '1' }]], { lacks: 'MEMBER-ONLY', label: 'guarded writes' });
      const gone = await app.refuse(outsider, [['DELETE', '/api/gone/1']], { status: 410, lacks: 'MEMBER-ONLY', label: 'own status' });
      const leaky = await app.refuse(outsider, [['DELETE', '/api/leaky/1']], { lacks: 'MEMBER-ONLY', label: 'leaky refusal' });
      console.log('RESULT', open, bare, reads, guarded, gone, leaky);
      await app.done(); process.exitCode = 0;`);
    for (const write of ['DELETE /api/open/1', 'POST /api/open', 'PUT /api/open/1', 'PATCH /api/open/1']) {
      assert.ok(out.includes(`FAIL open writes: outsider ${write} — expected 401 or 403 or 404, got 20`), `${write} was allowed, so it must fail:\n${out}`);
    }
    for (const operation of ['delete', 'update', 'create']) {
      assert.ok(out.includes(`FAIL open writes: outsider data open ${operation} — expected 401 or 403 or 404, got 200`), `data ${operation} was allowed, so it must fail:\n${out}`);
    }
    assert.doesNotMatch(out, /PASS open writes/);
    assert.match(out, /FAIL writes answered with no row: outsider data bare delete — expected 401 or 403 or 404, got 200/);
    assert.match(out, /FAIL writes answered with no row: outsider data bare update — expected 401 or 403 or 404, got 200/);
    assert.match(out, /PASS filtered reads: outsider GET \/api\/tasks/, 'a read that answers 200 without the lacks text still passes');
    assert.match(out, /PASS filtered reads: outsider data open list/);
    assert.match(out, /PASS filtered reads: outsider data open get/);
    assert.equal(out.match(/PASS guarded writes/g)?.length, 6, 'a refusal status still passes for writes');
    assert.match(out, /PASS own status: outsider DELETE \/api\/gone\/1/);
    assert.match(out, /FAIL leaky refusal: outsider DELETE \/api\/leaky\/1 — answered 403 but contains lacks\[0\]/);
    assert.match(out, /RESULT false false true true true false/);
    assert.match(out, /10 passed, 10 failed/);
  } finally { await stub.close(); await new Promise((resolve) => app.close(resolve)); }
});

// tsk_961754e3: an account signed up at an address this run minted is deleted by the exact id the platform named on
// its auth mail. Another address, or mail from before the minting, never yields an id.
test('done() deletes the account made at a minted address by the id on its mail, and only that one', async () => {
  const later = () => new Date(Date.now() + 1_000).toISOString();
  let deletion;
  const stub = await platform(async (req, url, body, res, answer) => {
    if (url.pathname === '/v1/email/test-inbox') {
      const address = url.searchParams.get('address');
      if (address.startsWith('guest-')) {
        return answer(200, { messages: [
          { id: 'm2', to: address, subject: 'Verify', verification_code: '123456', created_at: later(), app_user_id: 'u_invitee' },
          { id: 'm1', to: address, subject: 'Old', verification_code: '000000', created_at: '2000-01-01T00:00:00.000Z', app_user_id: 'u_before_minting' },
        ] }), true;
      }
      return answer(200, { messages: [{ id: 'm3', to: address, subject: 'Verify', verification_code: '654321', created_at: later(), app_user_id: 'u_not_minted' }] }), true;
    }
    if (url.pathname === '/v1/auth/users/delete') {
      deletion = { body, project: url.searchParams.get('project_id') };
      return answer(200, { results: body.ids.map((id) => ({ id, outcome: 'deleted' })), groups_deleted: [] }), true;
    }
    return false;
  });
  try {
    const { code, out } = await run(stub.base, `
      const app = await openTestApp();
      await app.users('owner');
      const minted = app.inboxAddress('guest');
      console.log('code', await app.verificationCode(minted));
      await app.testInbox('someone@swtest-stub.test.somewhere.site');
      await app.verificationCode('someone@swtest-stub.test.somewhere.site');
      await app.done();
    `);
    assert.equal(code, 0, out);
    assert.match(out, /code 123456/);
    assert.deepEqual(deletion.body.ids, ['u_invitee']);
    // Invitees go with the teams they created and no one else is in (tsk_8d139268); never a team that predates the run.
    assert.equal(deletion.body.delete_groups_they_created, true);
    assert.equal('delete_groups_only_they_belong_to' in deletion.body, false);
    assert.equal(deletion.project, PROJECT);
    const sent = JSON.stringify(stub.seen.filter(({ method }) => method !== 'GET'));
    assert.doesNotMatch(sent, /u_before_minting|u_not_minted/);
  } finally { await stub.close(); }
});

test('a test user kept as a team\'s last owner leaves done() unconfirmed, naming the user and why', async () => {
  const stub = await platform(async (req, url, body, res, answer) => {
    if (url.pathname === '/v1/auth/test-users' && req.method === 'DELETE') {
      return answer(409, { error: 'LAST_OWNER', message: 'The group "Run team with a guest" would be left without an owner.' }), true;
    }
    return false;
  });
  try {
    const { code, out } = await run(stub.base, `
      const app = await openTestApp();
      await app.users('owner');
      await app.done();
    `);
    assert.equal(code, 0, out);
    assert.match(out, /Could not confirm cleanup of test users 0000/);
    assert.match(out, /Run team with a guest/);
  } finally { await stub.close(); }
});

test('a browser that never started is said once, by page(), and leaves nothing to close', async () => {
  const stub = await platform();
  try {
    const { out } = await run(stub.base, `
      const app = await openTestApp({ playwright: { chromium: { launch: async () => { throw new Error('no browser here'); } } } });
      const { owner } = await app.users('owner');
      try { await app.page(owner); } catch (error) { console.log('THROW', error.message); }
      await app.done();`);
    assert.match(out, /THROW no browser here/);
    assert.match(out, /0 passed, 0 failed\. Test users deleted\./);
    assert.doesNotMatch(out, /Unhandled|test ran to the end/);
  } finally { await stub.close(); }
});

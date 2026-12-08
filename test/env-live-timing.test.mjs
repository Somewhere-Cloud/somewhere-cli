import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `env set` and `env delete` say when the live app uses the change only from the platform's answer, the rule the
// app's keys-and-settings screen follows: a production change's own requires_deploy; for a value shared with
// previews, the project list's requires_deploy (a shared change answers true whenever previews are touched); for a
// preview-only change, nothing about the live app; and nothing at all when the answer is not a real boolean.
// The CLI used to print "This value reaches your app on its next deploy." whenever requires_deploy was true, also
// for a shared value on a project whose live app takes it within a minute (tsk_206de407).
const cli = join(dirname(fileURLToPath(import.meta.url)), '../bin/somewhere.js');
const LIVE_SOON = 'The live app uses the change within a minute.';
const LIVE_DEPLOY = 'The live app uses the change after its next deploy.';

let answers = {};
let requests = [];
const server = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const url = new URL(req.url, 'http://fixture');
  requests.push({ method: req.method, path: url.pathname });
  const answer = req.method === 'POST' && url.pathname === '/v1/env' ? answers.save
    : req.method === 'DELETE' && url.pathname.startsWith('/v1/env/') ? answers.remove
    : req.method === 'GET' && url.pathname === '/v1/env' ? answers.list
    : null;
  if (!answer) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND', message: 'Not found.' })); return; }
  res.writeHead(answer.status ?? 200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(answer.body));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
test.after(() => server.close());

const saved = (scope, requires_deploy) => ({ status: 201, body: { ok: true, data: { project_id: 'proj_fixture', key: 'K', scope, visibility: 'server', set: true, ...(requires_deploy === undefined ? {} : { requires_deploy }) } } });
const removed = (scope, requires_deploy) => ({ body: { ok: true, data: { project_id: 'proj_fixture', key: 'K', scope, deleted: true, ...(requires_deploy === undefined ? {} : { requires_deploy }) } } });
const list = (requires_deploy) => ({ body: { ok: true, data: { project_id: 'proj_fixture', requires_deploy, keys: [] } } });

function run(args) {
  requests = [];
  const base = mkdtempSync(join(tmpdir(), 'sw-env-timing-'));
  const configDir = join(base, 'config');
  mkdirSync(configDir);
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ token: 'smt_fixture_access', user: { email: 'dev@example.test', username: 'dev' } }));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, 'env', ...args, '--project', 'proj_fixture'], {
      cwd: base,
      env: {
        ...process.env, HOME: base, USERPROFILE: base, SOMEWHERE_CONFIG_DIR: configDir,
        SOMEWHERE_API_URL: `http://127.0.0.1:${server.address().port}/v1`, SOMEWHERE_NO_NOTIFICATIONS: '1', CI: '1', NO_COLOR: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
}
const listReads = () => requests.filter((r) => r.method === 'GET' && r.path === '/v1/env').length;

test('a production value the platform answers requires_deploy: false is used by the live app within a minute', async () => {
  answers = { save: saved('prod', false) };
  const r = await run(['set', 'K', 'v', '--scope', 'prod']);
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes(LIVE_SOON), r.out);
  assert.ok(!r.out.includes('next deploy'), r.out);
  assert.equal(listReads(), 0, 'a production answer needs no second read');
});

test('a production value the platform answers requires_deploy: true is used after the next deploy', async () => {
  answers = { save: saved('prod', true) };
  const r = await run(['set', 'K', 'v', '--scope', 'prod']);
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes(LIVE_DEPLOY), r.out);
});

test('a value shared with previews takes the live timing from the project list, not from the save answer', async () => {
  answers = { save: saved('all', true), list: list(false) };
  const r = await run(['set', 'K', 'v', '--scope', 'all']);
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes(LIVE_SOON), r.out);
  assert.ok(!r.out.includes('next deploy'), 'the save answer is true because previews keep their values; the live app still takes it within a minute');
  answers = { save: saved('all', true), list: list(true) };
  const legacy = await run(['set', 'K', 'v', '--scope', 'all']);
  assert.ok(legacy.out.includes(LIVE_DEPLOY), legacy.out);
});

test('a preview-only value says nothing about the live app', async () => {
  answers = { save: saved('dev', true), list: list(false) };
  const r = await run(['set', 'K', 'v', '--scope', 'dev']);
  assert.equal(r.code, 0, r.out);
  assert.ok(!r.out.includes('The live app'), r.out);
  assert.equal(listReads(), 0);
});

test('no timing sentence when the platform did not answer a real boolean', async () => {
  answers = { save: saved('prod', undefined) };
  const missing = await run(['set', 'K', 'v', '--scope', 'prod']);
  assert.equal(missing.code, 0, missing.out);
  assert.ok(!missing.out.includes('The live app'), missing.out);
  answers = { save: saved('prod', 'false') };
  const text = await run(['set', 'K', 'v', '--scope', 'prod']);
  assert.ok(!text.out.includes('The live app'), 'a string is not the platform saying it');
  answers = { save: saved('all', true), list: { status: 500, body: { ok: false, error: 'INTERNAL_ERROR', message: 'Fixture failure.' } } };
  const unread = await run(['set', 'K', 'v', '--scope', 'all']);
  assert.equal(unread.code, 0, 'the value is saved; only the timing is unknown');
  assert.ok(!unread.out.includes('The live app'), unread.out);
});

test('env delete says the live timing by the same rule', async () => {
  answers = { remove: removed('prod', false) };
  const prod = await run(['delete', 'K', '--scope', 'prod']);
  assert.equal(prod.code, 0, prod.out);
  assert.ok(prod.out.includes(LIVE_SOON), prod.out);
  answers = { remove: removed('all', true), list: list(false) };
  const shared = await run(['delete', 'K']);
  assert.ok(shared.out.includes(LIVE_SOON), shared.out);
  answers = { remove: removed('dev', true) };
  const preview = await run(['delete', 'K', '--scope', 'dev']);
  assert.ok(!preview.out.includes('The live app'), preview.out);
  answers = { remove: removed('prod', undefined) };
  const unsaid = await run(['delete', 'K', '--scope', 'prod']);
  assert.ok(!unsaid.out.includes('The live app'), unsaid.out);
});

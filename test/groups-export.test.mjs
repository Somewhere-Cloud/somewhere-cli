import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOKEN = 'smt_groups_export_fixture';
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const distIndex = join(repoRoot, 'dist', 'index.js');
const sourceIndex = join(repoRoot, 'src', 'index.ts');

function run(args, env) {
  return new Promise((resolvePromise) => {
    const sourceRunner = process.env.SOMEWHERE_TEST_SOURCE_RUNNER;
    const child = spawn(sourceRunner ?? process.execPath, sourceRunner ? [sourceIndex, ...args] : [distIndex, ...args], {
      cwd: repoRoot,
      env: { ...process.env, ...env, SOMEWHERE_TOKEN: '', SOMEWHERE_NO_NOTIFICATIONS: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

function home() {
  const dir = mkdtempSync(join(tmpdir(), 'sw-groups-export-home-'));
  mkdirSync(join(dir, '.somewhere'), { recursive: true });
  writeFileSync(join(dir, '.somewhere', 'config.json'), JSON.stringify({ token: TOKEN, user: { email: 'owner@example.test' } }) + '\n');
  return dir;
}

async function withServer(handler, fn) {
  const server = createServer(handler);
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}/v1`);
  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }
}

const envFor = (dir, apiUrl) => ({ HOME: dir, USERPROFILE: dir, SOMEWHERE_CONFIG_DIR: join(dir, '.somewhere'), SOMEWHERE_API_URL: apiUrl });

const document = {
  version: 1,
  project_id: 'p-1',
  observed_at: '2026-12-04T17:00:00.000Z',
  groups: [{ id: 'grp_1', name: 'Crew', created_by: 'u-ann', created_at: 1000 }],
  members: [
    { group_id: 'grp_1', user_id: 'u-ann', role: 'owner', created_at: 1000 },
    { group_id: 'grp_1', user_id: 'u-bob', role: 'member', created_at: 1200 },
  ],
  app_roles: [{ user_id: 'u-cat', role: 'staff', created_at: 3000 }],
};

test('groups export reads the owner export once and writes the document to a new 0600 file', async () => {
  const dir = home();
  const output = join(dir, 'groups.json');
  const requests = [];
  await withServer((req, res) => {
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, data: document }));
  }, async (apiUrl) => {
    const result = await run(['groups', 'export', '--project', 'p-1', '--output', output], envFor(dir, apiUrl));
    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.match(result.stdout + result.stderr, /1 group, 2 memberships, 1 app-role grant/);
  });
  assert.deepEqual(requests, [{ method: 'GET', url: '/v1/auth/groups/export?project_id=p-1', authorization: `Bearer ${TOKEN}` }]);
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), document);
  assert.equal(statSync(output).mode & 0o777, 0o600);
});

test('groups export never overwrites an existing file and sends nothing', async () => {
  const dir = home();
  const output = join(dir, 'groups.json');
  writeFileSync(output, 'keep me');
  const requests = [];
  await withServer((req, res) => { requests.push(req.url); res.end('{}'); }, async (apiUrl) => {
    const result = await run(['groups', 'export', '--project', 'p-1', '--output', output], envFor(dir, apiUrl));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /already exists/);
  });
  assert.deepEqual(requests, []);
  assert.equal(readFileSync(output, 'utf8'), 'keep me');
});

test('a refusal (over the cap, or not the owner) is printed as the platform said it and writes no file', async () => {
  const dir = home();
  const output = join(dir, 'groups.json');
  const message = 'This app has 1 groups, 10,000 memberships and 0 app-role grants, 10,001 in all; one groups export carries up to 10,000. Nothing was exported.';
  await withServer((req, res) => {
    res.writeHead(413, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'GROUPS_EXPORT_LIMIT_EXCEEDED', message, data: { counts: { groups: 1, members: 10000, app_roles: 0 }, limit: 10000 } }));
  }, async (apiUrl) => {
    const result = await run(['groups', 'export', '--project', 'p-1', '--output', output], envFor(dir, apiUrl));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /10,001 in all/);
  });
  assert.equal(existsSync(output), false);
});

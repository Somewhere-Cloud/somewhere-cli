import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// `somewhere project findable [on|off]` (tsk_fc6bdea0): reads or sets the owner's search listing setting through
// GET / PATCH /v1/projects/:id, and prints the setting only.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const distIndex = join(repoRoot, 'dist', 'index.js');

function run(args, env, cwd) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [distIndex, ...args], {
      cwd, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env, CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1' },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

async function withApi(fn) {
  const requests = [];
  let findable = false;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
      if (req.method === 'PATCH') findable = JSON.parse(body).findable;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data: { id: 'p1', name: 'swtest-findable', findable } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const HOME = mkdtempSync(join(tmpdir(), 'sw-findable-home-'));
  mkdirSync(join(HOME, '.somewhere'), { recursive: true });
  writeFileSync(join(HOME, '.somewhere', 'config.json'),
    JSON.stringify({ token: 'smt_findable', user: { email: 'dev@example.com', username: 'dev' } }) + '\n');
  const cwd = mkdtempSync(join(tmpdir(), 'sw-findable-fixture-'));
  const env = { HOME, USERPROFILE: HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, SOMEWHERE_API_URL: `http://127.0.0.1:${server.address().port}/v1` };
  try { await fn({ requests, run: (args) => run(args, env, cwd) }); } finally { server.close(); }
}

test('findable on / off sends PATCH { findable } and prints the setting', async () => {
  await withApi(async ({ requests, run }) => {
    let r = await run(['project', 'findable', 'on', '--project', 'swtest-findable']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout + r.stderr, /findable: on/);
    assert.deepEqual(requests.at(-1), { method: 'PATCH', url: '/v1/projects/swtest-findable', body: { findable: true } });
    r = await run(['project', 'findable', 'off', '--project', 'swtest-findable']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout + r.stderr, /findable: off/);
    assert.deepEqual(requests.at(-1).body, { findable: false });
    assert.doesNotMatch(r.stdout + r.stderr, /search engines (are|were) told|will (appear|be listed)/i);
  });
});

test('findable with no argument reads the setting and writes nothing', async () => {
  await withApi(async ({ requests, run }) => {
    const r = await run(['project', 'findable', '--project', 'swtest-findable']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout + r.stderr, /findable: off/);
    assert.deepEqual(requests.map((q) => q.method), ['GET']);
  });
});

test('anything but on or off is refused before any request', async () => {
  await withApi(async ({ requests, run }) => {
    const r = await run(['project', 'findable', 'yes', '--project', 'swtest-findable']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /findable takes on or off/);
    assert.equal(requests.length, 0);
  });
});

test('the command is listed in project --help', async () => {
  await withApi(async ({ run }) => {
    const r = await run(['project', '--help']);
    assert.match(r.stdout, /findable/);
  });
});

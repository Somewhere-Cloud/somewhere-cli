import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const distIndex = join(repoRoot, 'dist', 'index.js');
const sourceIndex = join(repoRoot, 'src', 'index.ts');

function run(args, env) {
  return new Promise((resolvePromise) => {
    const sourceRunner = process.env.SOMEWHERE_TEST_SOURCE_RUNNER;
    const child = spawn(sourceRunner ?? process.execPath, sourceRunner ? [sourceIndex, ...args] : [distIndex, ...args], {
      cwd: repoRoot,
      env: {
        ...process.env,
        ...env,
        SOMEWHERE_TOKEN: '',
        SOMEWHERE_NO_NOTIFICATIONS: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.stdin.end();
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

function writeConfig(home) {
  mkdirSync(join(home, '.somewhere'), { recursive: true });
  writeFileSync(join(home, '.somewhere', 'config.json'), JSON.stringify({
    token: 'smt_auth_export_fixture',
    user: { email: 'owner@example.test', username: 'owner' },
  }) + '\n');
}

async function withServer(handler, fn) {
  const server = createServer(handler);
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}/v1`);
  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }
}

const firstUser = { id: 'app-user-one', email: 'one@example.test', created_at: 100 };
const secondUser = { id: 'app-user-two', email: 'two@example.test', created_at: 100 };

function outputFixture() {
  const home = mkdtempSync(join(tmpdir(), 'sw-auth-inventory-'));
  const output = join(home, 'auth-export.json');
  writeConfig(home);
  return {
    output,
    args: ['auth', 'export', 'project-a', '--output', output],
    env: (apiUrl) => ({ HOME: home, SOMEWHERE_CONFIG_DIR: join(home, '.somewhere'), USERPROFILE: home, SOMEWHERE_API_URL: apiUrl }),
  };
}

function page(req, res, status, payload) {
  assert.equal(req.method, 'GET');
  const url = new URL(req.url, 'http://test');
  assert.equal(url.pathname, '/v1/auth/users/inventory');
  assert.equal(url.searchParams.get('project_id'), 'project-a');
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

test('auth export collects every inventory page in a new private file and explains password hashes', async () => {
  const fixture = outputFixture();
  const cursors = [];
  await withServer((req, res) => {
    const cursor = new URL(req.url, 'http://test').searchParams.get('cursor');
    cursors.push(cursor);
    page(req, res, 200, { ok: true, data: {
      project_id: 'canonical-project-a',
      total: 2,
      users: cursor ? [secondUser] : [{ ...firstUser, password_hash: 'test-value-never-exported' }],
      next_cursor: cursor ? null : '100.app-user-one',
    } });
  }, async (apiUrl) => {
    const result = await run(fixture.args, fixture.env(apiUrl));
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Wrote 2 app users/);
    assert.match(result.stdout, /request bcrypt password hashes at migration@somewhere.cloud/);
    assert.doesNotMatch(result.stdout + result.stderr, /one@example|two@example|test-value-never-exported/);
  });
  assert.deepEqual(cursors, [null, '100.app-user-one']);
  assert.equal(statSync(fixture.output).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(fixture.output, 'utf8')), {
    project_id: 'canonical-project-a', total: 2, users: [firstUser, secondUser],
  });
});

test('auth export refuses an existing path before any inventory read', async () => {
  const fixture = outputFixture();
  writeFileSync(fixture.output, 'original');
  let requests = 0;
  await withServer((req, res) => {
    requests++;
    res.writeHead(500).end();
  }, async (apiUrl) => {
    const result = await run(fixture.args, fixture.env(apiUrl));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Refusing to overwrite existing path/);
  });
  assert.equal(requests, 0);
  assert.equal(readFileSync(fixture.output, 'utf8'), 'original');
});

test('auth export removes an incomplete file and reports the refusal without printing user data', async () => {
  for (const refused of [true, false]) {
    const fixture = outputFixture();
    await withServer((req, res) => {
      const cursor = new URL(req.url, 'http://test').searchParams.get('cursor');
      if (cursor && refused) return page(req, res, 503, { ok: false, error: 'AUTHORITY_UNAVAILABLE', message: 'Try again shortly.' });
      page(req, res, 200, { ok: true, data: {
        project_id: 'canonical-project-a', total: 2,
        users: cursor ? [] : [firstUser],
        next_cursor: cursor ? null : '100.app-user-one',
      } });
    }, async (apiUrl) => {
      const result = await run(fixture.args, fixture.env(apiUrl));
      assert.equal(result.status, 1);
      assert.match(result.stderr, refused ? /Try again shortly/ : /inventory changed or was incomplete/);
      assert.doesNotMatch(result.stdout + result.stderr, /one@example/);
      assert.equal(existsSync(fixture.output), false);
    });
  }
});

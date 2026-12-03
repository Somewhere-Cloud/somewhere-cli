import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// `deploy --name` names the project a deploy creates. A folder already deployed under another
// name is refused, never renamed, so a test app cannot quietly keep a folder-derived name.
const distIndex = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');

const requests = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    requests.push({ line: `${req.method} ${req.url}`, body });
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && req.url.endsWith('/projects')) {
      const name = JSON.parse(body).name;
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true, data: { id: '0b0b0b0b-0000-4000-8000-000000000001', name, subdomain: name } }));
      return;
    }
    res.statusCode = 503;
    res.end(JSON.stringify({ ok: false, error: 'UNAVAILABLE', message: 'test server' }));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const apiUrl = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

function run(args, cwd, configDir) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [distIndex, ...args], {
      cwd,
      env: { ...process.env, NO_COLOR: '1', SOMEWHERE_API_URL: apiUrl, SOMEWHERE_CONFIG_DIR: configDir },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

const account = { token: 'smt_account', user: { email: 'dev@example.com', username: 'dev' } };

function fixture({ link } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sw-deploy-name-'));
  const configDir = join(root, 'config');
  const app = join(root, 'some-folder');
  mkdirSync(configDir);
  mkdirSync(app);
  writeFileSync(join(configDir, 'config.json'), JSON.stringify(account));
  writeFileSync(join(app, 'index.html'), '<html><body>hi</body></html>\n');
  if (link) writeFileSync(join(app, '.somewhere.json'), JSON.stringify(link));
  return { app, configDir };
}

test('a folder deployed under another name is refused, not renamed, and nothing is sent', async () => {
  requests.length = 0;
  const link = { project_id: 'proj_linked', name: 'swtest-old', subdomain: 'swtest-old' };
  const { app, configDir } = fixture({ link });
  const r = await run(['deploy', '--name', 'swtest-new'], app, configDir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /This folder deploys to "swtest-old" \(proj_linked\); --name swtest-new does not rename it\./);
  assert.match(r.stderr, /add --new to publish a new project named swtest-new/);
  assert.deepEqual(requests, []);
  assert.deepEqual(JSON.parse(readFileSync(join(app, '.somewhere.json'), 'utf8')), link);
});

test('--name with --project is refused before anything is sent', async () => {
  requests.length = 0;
  const { app, configDir } = fixture();
  const r = await run(['deploy', '--name', 'swtest-x', '--project', 'proj_other', '--json'], app, configDir);
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).error, 'INVALID_OPTIONS');
  assert.deepEqual(requests, []);
});

test('--new --name creates the project under that name, not the folder name', async () => {
  requests.length = 0;
  const { app, configDir } = fixture();
  await run(['deploy', '--new', '--name', 'swtest-named-1203'], app, configDir);
  const create = requests.find((x) => x.line.startsWith('POST') && x.line.endsWith('/projects'));
  assert.ok(create, requests.map((x) => x.line).join(', '));
  assert.equal(JSON.parse(create.body).name, 'swtest-named-1203');
  assert.doesNotMatch(create.body, /some-folder/);
});

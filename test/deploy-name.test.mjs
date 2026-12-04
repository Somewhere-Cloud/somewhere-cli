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
const projectId = '0b0b0b0b-0000-4000-8000-000000000001';
let existing = null;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    requests.push({ line: `${req.method} ${req.url}`, body });
    res.setHeader('Content-Type', 'application/json');
    const path = req.url.split('?')[0];
    if (req.method === 'GET' && path.endsWith('/projects')) {
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true, data: { projects: existing ? [existing] : [] } }));
      return;
    }
    if (req.method === 'POST' && path.endsWith('/projects') && existing) {
      // The platform answers a temporary account's create with a name it already has by returning that project.
      res.statusCode = 201;
      res.end(JSON.stringify({ ok: true, data: existing.omitCreated ? existing : { ...existing, created: false } }));
      return;
    }
    if (req.method === 'POST' && req.url.endsWith('/projects')) {
      const name = JSON.parse(body).name;
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true, data: { id: projectId, name, subdomain: name, created: true } }));
      return;
    }
    if (req.method === 'POST' && path === '/deploy') {
      res.end(JSON.stringify({ ok: true, data: {
        project_id: projectId, release_id: 'release-1', active_release_id: 'release-1',
        version: 1, status: 'success', release_publish: true, files_deployed: 1, has_functions: false, warnings: [],
      } }));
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

function fixture({ link, config = account } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sw-deploy-name-'));
  const configDir = join(root, 'config');
  const app = join(root, 'some-folder');
  mkdirSync(configDir);
  mkdirSync(app);
  writeFileSync(join(configDir, 'config.json'), JSON.stringify(config));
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

test('a signed-in first deploy with --name creates and links the exact project before publishing', async () => {
  requests.length = 0;
  const { app, configDir } = fixture();
  const result = await run(['deploy', '--name', 'swtest-signed-in', '--json'], app, configDir);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const createIndex = requests.findIndex((request) => request.line === 'POST /projects');
  const publishIndex = requests.findIndex((request) => request.line === 'POST /deploy');
  assert.ok(createIndex >= 0 && publishIndex > createIndex, requests.map((request) => request.line).join(', '));
  assert.equal(JSON.parse(requests[createIndex].body).name, 'swtest-signed-in');
  assert.equal(JSON.parse(requests[publishIndex].body).project_id, projectId);
  const linked = JSON.parse(readFileSync(join(app, '.somewhere.json'), 'utf8'));
  assert.equal(linked.project_id, projectId);
  assert.equal(linked.source_base.release_id, 'release-1');
});

test('a signed-in dry run with --name never creates a project or links the folder', async () => {
  requests.length = 0;
  const { app, configDir } = fixture();
  const result = await run(['deploy', '--name', 'swtest-signed-in', '--dry-run', '--json'], app, configDir);
  assert.equal(result.status, 1);
  assert.deepEqual(requests, []);
  assert.throws(() => readFileSync(join(app, '.somewhere.json')), { code: 'ENOENT' });
});

// The publisher's case (Dec 3): an existing, already-deployed temporary app of that name. --name must
// never turn a deploy from an unrelated folder into a deploy onto it, with or without --force --yes.
const temporary = {
  token: 'smt_tmp_fixture', temporary: true, user: { email: '', username: '' },
  temp_expires_at: new Date(Date.now() + 3_600_000).toISOString(), claim_url: 'https://somewhere.cloud/claim/swtc_fixture',
};
for (const extra of [[], ['--force', '--yes']]) {
  test(`--name of an existing deployed app is refused before anything is created or uploaded ${extra.join(' ') || '(no flags)'}`, async () => {
    requests.length = 0;
    existing = { id: '0c0c0c0c-0000-4000-8000-0000000000aa', name: 'swtest-existing', subdomain: 'swtest-existing-abc', status: 'live' };
    try {
      const { app, configDir } = fixture({ config: temporary });
      const r = await run(['deploy', '--name', 'swtest-existing', ...extra], app, configDir);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stdout + r.stderr, /A project named "swtest-existing" already exists \(0c0c0c0c-0000-4000-8000-0000000000aa\)\. Nothing was created or sent\./);
      assert.doesNotMatch(r.stdout + r.stderr, /Could not create/, 'only the real reason is printed');
      assert.ok(!requests.some((x) => x.line.startsWith('POST') && /\/projects$/.test(x.line.split('?')[0])), 'no create: ' + requests.map((x) => x.line).join(', '));
      assert.ok(!requests.some((x) => /\/deploy/.test(x.line)), 'no upload: ' + requests.map((x) => x.line).join(', '));
      assert.throws(() => readFileSync(join(app, '.somewhere.json')), 'the folder is not linked');
    } finally {
      existing = null;
    }
  });
}

for (const [status, omitCreated] of [['live', false], ['draft', false], ['live', true]]) {
  test(`a create answered with an existing ${status} project (${omitCreated ? 'no created field' : 'created: false'}) is refused even when the name lookup missed it`, async () => {
    requests.length = 0;
    const { app, configDir } = fixture();
    existing = { id: '0c0c0c0c-0000-4000-8000-0000000000bb', name: 'Swtest-Case', subdomain: 'swtest-case', status, ...(omitCreated ? { omitCreated } : {}) };
    try {
      // The lookup answers nothing (as if the name differed), then the create returns the existing app.
      const r = await run(['deploy', '--new', '--name', 'swtest-other-name', '--json'], app, configDir);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.equal(JSON.parse(r.stdout).error, 'PROJECT_NAME_EXISTS');
      assert.ok(!requests.some((x) => /\/deploy/.test(x.line)));
      assert.throws(() => readFileSync(join(app, '.somewhere.json')), 'the folder is not linked');
    } finally {
      existing = null;
    }
  });
}

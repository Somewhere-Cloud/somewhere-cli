// : deploy and check report what they UPLOAD, not what the site
// publishes.  (founder/task decision, superseding the earlier
// upload-everything behaviour): a tests/ or __tests__/ folder is held back by
// default and named as not published; other subfolders such as e2e/ still
// upload. The CLI never claims a subfolder is private, and the platform's own
// warnings about what it keeps private are printed as sent. A server that
// sends no such warning gets no claim from the CLI either way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const distIndex = join(repoRoot, 'dist', 'index.js');

const SCHEMA_NOTE = 'notes: no access rule declared, so it defaults to owner(), which scopes ordinary signed-in access to each user’s own rows; published columns are also readable by anyone (publicRead). For a table every signed-in user can read, declare shared(); for a team, group(); details: somewhere docs declared-data';
const SERVER_WARNING = 'Not published (2 test files): e2e/run.mjs, tests/note.txt. Files inside tests/, e2e/ folders stay in your project\'s private source and are never served on your site.';

function run(args, { cwd, env }) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [distIndex, ...args], {
      cwd,
      env: { ...process.env, SOMEWHERE_MCP_URL: 'http://127.0.0.1:1/mcp', ...env, CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (status) => resolvePromise({ status, stdout, stderr, all: stdout + stderr }));
  });
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}

function project() {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-upload-report-home-'));
  mkdirSync(join(HOME, '.somewhere'), { recursive: true });
  writeFileSync(join(HOME, '.somewhere', 'config.json'), JSON.stringify({ token: 'smt_upload_report', user: { email: 'u@example.com', username: 'u' } }) + '\n');
  const dir = mkdtempSync(join(tmpdir(), 'sw-upload-report-app-'));
  const files = {
    '.somewhere.json': JSON.stringify({ project_id: 'proj_upload_report', name: 'upload-report', subdomain: 'upload-report' }) + '\n',
    'index.html': '<html><body><script type="module" src="/src/main.js"></script></body></html>\n',
    'src/main.js': 'document.body.dataset.ready = "1";\n',
    'tests/note.txt': 'test account notes\n',
    'e2e/run.mjs': 'export const run = 1;\n',
    'NOTES.md': 'agent scratch notes\n',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, dir };
}

/** One fake platform. `warnings` is what this server version says. */
async function withPlatform(warnings, fn) {
  const requests = [];
  const deployData = { files: 4, url: 'https://upload-report.somewhere.site', has_functions: false, build_log: [], warnings, schema_notes: [SCHEMA_NOTE] };
  const dryRunData = {
    current_version: 3,
    static_files: { added: [], modified: ['index.html'], removed: [], added_count: 0, modified_count: 1, removed_count: 0 },
    functions: null,
    warnings,
  };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : null;
      requests.push({ method: req.method, url: req.url, body: parsed });
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        sendJson(res, 200, { ok: true, data: parsed?.dry_run ? dryRunData : deployData });
      } else if (req.method === 'POST' && req.url === '/v1/deploy/check') {
        sendJson(res, 200, { ok: true, data: { ok: true, errors: [], warnings, build_log: [] } });
      } else {
        sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
      }
    });
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}/v1`, requests, deployData);
  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }
}

const uploaded = (request) => Object.keys(request.body.files ?? {}).sort();
const EXPECTED_UPLOAD = ['index.html', 'src/main.js'];
const EXPECTED_OMISSIONS = ['NOTES.md', 'e2e/run.mjs', 'tests/note.txt'];

for (const [label, warnings] of [['a server that names private files', [SERVER_WARNING]], ['a server that sends no warning', []]]) {
  test(`deploy with ${label}: uploads referenced subfolders, holds back local files, and reports server warnings`, async () => {
    const { HOME, dir } = project();
    await withPlatform(warnings, async (apiUrl, requests) => {
      const env = { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl };
      const first = await run(['deploy'], { cwd: dir, env });
      assert.equal(first.status, 0, first.all);
      assert.equal(first.stdout.split(/\r?\n/).filter(line => line === SCHEMA_NOTE).length, 1);
      const deploy = requests.find((r) => r.url === '/v1/deploy');
      assert.deepEqual(uploaded(deploy), EXPECTED_UPLOAD, 'referenced source uploads and unreferenced test files stay local');
      assert.ok(!('NOTES.md' in deploy.body.files), 'an unreferenced root note is still held back');

      assert.match(first.all, /Not published: 3 local files stay on your machine\. See them: somewhere deploy --list-unpublished/);
      assert.doesNotMatch(first.all, /A deploy publishes your app/);
      assert.match(first.all, /2 static files uploaded$/m);
      // : the headline's files are named, from the same selection the request carried.
      assert.match(first.all, /Uploaded: index\.html, src\/main\.js/);
      assert.doesNotMatch(first.all, /static files? deployed/);

      if (warnings.length) {
        assert.equal(first.all.split(SERVER_WARNING).length - 1, 1, 'the server warning is printed once, as sent');
      } else {
        assert.doesNotMatch(first.all, /test files?|kept private|private source|never served/i, 'no inferred claim either way');
      }
      assert.doesNotMatch(first.all, /Published \(/);

      const repeated = await run(['deploy'], { cwd: dir, env });
      assert.equal(repeated.status, 0, repeated.all);
      assert.deepEqual(uploaded(requests.filter((r) => r.url === '/v1/deploy').at(-1)), EXPECTED_UPLOAD);
      const summary = 'Not published: 3 local files stay on your machine.';
      for (const output of [first.all, repeated.all]) {
        assert.equal(output.split(summary).length - 1, 1, 'each deploy prints one short omission summary');
        assert.doesNotMatch(output, /Every other file in this folder|Unreferenced operational folders/);
      }

      const before = requests.length;
      const omitted = await run(['deploy', '--list-unpublished', '--json'], { cwd: dir, env });
      assert.equal(omitted.status, 0, omitted.all);
      assert.deepEqual(JSON.parse(omitted.stdout).excluded.map(({ path }) => path).sort(), EXPECTED_OMISSIONS);
      assert.equal(requests.length, before, 'listing omissions is local');

      const included = await run(['deploy', '--include', 'e2e/run.mjs'], { cwd: dir, env });
      assert.equal(included.status, 0, included.all);
      assert.deepEqual(uploaded(requests.filter((r) => r.url === '/v1/deploy').at(-1)), ['e2e/run.mjs', ...EXPECTED_UPLOAD]);
    });
  });
}

test('deploy --json prints the raw response plus the exact uploaded paths, warnings included', async () => {
  const { HOME, dir } = project();
  await withPlatform([SERVER_WARNING], async (apiUrl, requests, deployData) => {
    const result = await run(['deploy', '--json'], { cwd: dir, env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl } });
    assert.equal(result.status, 0, result.all);
    assert.deepEqual(JSON.parse(result.stdout), { ...deployData, uploaded: { static_files: EXPECTED_UPLOAD, functions: [] } });
    assert.deepEqual(uploaded(requests.find((r) => r.url === '/v1/deploy')), EXPECTED_UPLOAD);
  });
});

test('deploy --dry-run sends the same upload and prints the server warning as sent', async () => {
  const { HOME, dir } = project();
  await withPlatform([SERVER_WARNING], async (apiUrl, requests) => {
    const result = await run(['deploy', '--dry-run'], { cwd: dir, env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl } });
    assert.equal(result.status, 0, result.all);
    const dry = requests.find((r) => r.url === '/v1/deploy');
    assert.equal(dry.body.dry_run, true);
    assert.deepEqual(uploaded(dry), EXPECTED_UPLOAD);
    assert.equal(result.all.split(SERVER_WARNING).length - 1, 1);
    assert.doesNotMatch(result.all, /A deploy publishes your app/);
    assert.match(result.all, /Uploaded: index\.html, src\/main\.js/);
    const json = await run(['deploy', '--dry-run', '--json'], { cwd: dir, env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl } });
    assert.equal(json.status, 0, json.all);
    assert.deepEqual(JSON.parse(json.stdout).uploaded, { static_files: EXPECTED_UPLOAD, functions: [] });
  });
});

test('deploy-check sends the same upload, names held-back root files truthfully, and passes warnings through', async () => {
  const { HOME, dir } = project();
  await withPlatform([SERVER_WARNING], async (apiUrl, requests) => {
    const env = { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl };
    const human = await run(['deploy-check'], { cwd: dir, env });
    assert.equal(human.status, 0, human.all);
    const check = requests.find((r) => r.url === '/v1/deploy/check');
    assert.deepEqual(uploaded(check), EXPECTED_UPLOAD);
    assert.match(human.all, /Not published: 3 local files stay on your machine\. See them: somewhere deploy --list-unpublished/);
    assert.doesNotMatch(human.all, /A deploy publishes your app/);
    assert.equal(human.all.split(SERVER_WARNING).length - 1, 1);

    const json = await run(['deploy-check', '--json'], { cwd: dir, env });
    assert.equal(json.status, 0, json.all);
    assert.deepEqual(JSON.parse(json.stdout).warnings, [SERVER_WARNING]);
  });
});


test('non-TTY deploy prints collection once across all preflight warnings and keeps JSON quiet', async () => {
  const { HOME, dir } = project();
  writeFileSync(join(dir, 'server.js'), 'const app = {}; app.listen(3000);\n');
  symlinkSync(join(dir, 'index.html'), join(dir, 'linked.html'));
  await withPlatform([SERVER_WARNING], async (apiUrl, requests, deployData) => {
    const env = { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl };
    const human = await run(['deploy'], { cwd: dir, env });
    assert.equal(human.status, 0, human.all);
    assert.equal(human.stderr.split('Collecting files...').length - 1, 1, human.all);
    assert.match(human.all, /Not published: 3 local files stay on your machine\. See them: somewhere deploy --list-unpublished/);
    assert.match(human.all, /1 file\(s\) will NOT be uploaded/);
    assert.match(human.all, /linked\.html — symlink \(not followed\)/);
    assert.match(human.all, /This looks like a Node server app/);
    assert.match(human.all, /every file published as a static asset is public/);
    assert.match(human.all, /Serve routes from api\/ instead\. A file at api\/hello\.ts with this line serves \/api\/hello\./);
    assert.doesNotMatch(human.all, /stays linked to/, 'a deploy to an existing link gets no reuse hint');
    assert.equal(human.all.split(SERVER_WARNING).length - 1, 1);
    const deploy = requests.find((r) => r.url === '/v1/deploy');
    assert.ok(!('NOTES.md' in deploy.body.files));
    assert.ok(!('linked.html' in deploy.body.files));
    assert.ok('server.js' in deploy.body.files);

    const json = await run(['deploy', '--json'], { cwd: dir, env });
    assert.equal(json.status, 0, json.all);
    const { uploaded: sent, ...raw } = JSON.parse(json.stdout);
    assert.deepEqual(raw, deployData);
    assert.deepEqual(sent.static_files, Object.keys(deploy.body.files).sort());
    // No progress or preflight prose; only the local omissions, one line each by
    // path and reason, so a --json caller still learns what stayed local.
    assert.deepEqual(json.stderr.trim().split('\n').map((line) => line.split(' — ')[0]),
      [...[...EXPECTED_OMISSIONS].sort((a, b) => a.localeCompare(b)).map((path) => `not published: ${path}`), 'not uploaded: linked.html'], json.all);
  });
});

test('a refused first deploy --new says the folder stays linked, and a plain deploy there reuses that project', async () => {
  const { HOME } = project();
  const dir = mkdtempSync(join(tmpdir(), 'sw-upload-report-new-'));
  writeFileSync(join(dir, 'index.html'), '<h1>Notes</h1>\n');
  writeFileSync(join(dir, 'server.js'), 'const app = {}; app.listen(3000);\n');
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : null;
      requests.push({ method: req.method, url: req.url, body: parsed });
      if (req.method === 'GET' && req.url.startsWith('/v1/projects?')) {
        sendJson(res, 200, { ok: true, data: { projects: [] } });
      } else if (req.method === 'POST' && req.url === '/v1/projects') {
        sendJson(res, 200, { ok: true, data: { id: `proj_reuse_${requests.length}`, name: parsed.name, subdomain: parsed.subdomain, status: 'draft', created: true } });
      } else if (req.method === 'POST' && req.url === '/v1/deploy' && /listen\(/.test(parsed.files?.['server.js'] ?? '')) {
        sendJson(res, 400, { ok: false, error: 'SERVER_APP_UNSUPPORTED', message: 'Deploy refused because server.js starts a long-running Node server.' });
      } else if (req.method === 'POST' && req.url === '/v1/deploy') {
        sendJson(res, 200, { ok: true, data: { files: 2, url: 'https://reuse.somewhere.site', has_functions: false, build_log: [], warnings: [] } });
      } else {
        sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
      }
    });
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  try {
    const env = { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: `http://127.0.0.1:${server.address().port}/v1` };
    const json = await run(['deploy', '--new', '--json'], { cwd: dir, env });
    assert.equal(json.status, 1, json.all);
    assert.doesNotMatch(json.all, /stays linked to/, '--json output carries no hint');

    const refused = await run(['deploy', '--new', '--name', 'reuse-notes'], { cwd: dir, env });
    assert.equal(refused.status, 1, refused.all);
    assert.match(refused.all, /\[SERVER_APP_UNSUPPORTED, HTTP 400\]/);
    assert.equal(refused.all.split('This folder stays linked to reuse-notes. After you change the files, run `somewhere deploy` here to deploy them to that project.').length - 1, 1, refused.all);
    const created = requests.filter((r) => r.method === 'POST' && r.url === '/v1/projects').length;
    const linkedId = requests.filter((r) => r.url === '/v1/deploy').at(-1).body.project_id;

    const again = await run(['deploy'], { cwd: dir, env });
    assert.equal(again.status, 1, again.all);
    assert.doesNotMatch(again.all, /stays linked to/, 'no hint when this run created no project');

    writeFileSync(join(dir, 'server.js'), '// routes moved to api/\n');
    const fixed = await run(['deploy'], { cwd: dir, env });
    assert.equal(fixed.status, 0, fixed.all);
    assert.equal(requests.filter((r) => r.method === 'POST' && r.url === '/v1/projects').length, created, 'plain deploys create no project');
    assert.equal(requests.filter((r) => r.url === '/v1/deploy').at(-1).body.project_id, linkedId);
  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }
});

test('typecheck --project and deploy use the installed compiler or pinned fallback, with identical upload rules', async () => {
  for (const via of ['project', 'npx']) {
    const { HOME, dir } = project();
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ include: ['api/**/*.ts'] }));
    mkdirSync(join(dir, 'api'));
    if (via === 'project') {
      const modules = join(dir, 'node_modules');
      mkdirSync(join(modules, '.bin'), { recursive: true });
      symlinkSync(join(repoRoot, 'node_modules', 'typescript'), join(modules, 'typescript'), 'junction');
      if (process.platform === 'win32') {
        writeFileSync(join(modules, '.bin', 'tsc.cmd'), '@node "%~dp0..\\typescript\\bin\\tsc" %*\r\n');
      } else {
        symlinkSync(join('..', 'typescript', 'bin', 'tsc'), join(modules, '.bin', 'tsc'));
      }
    }
    const route = join(dir, 'api', 'check.ts');
    const source = `declare const sw: { auth: { server: { grantRole(): void } } };
export const GET = () => { sw.auth.server.grantRole(); return VALUE; };
`;
    writeFileSync(route, source.replace('VALUE', 'missing'));
    await withPlatform([], async (apiUrl, requests) => {
      const env = { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl };
      const checked = await run(['typecheck', '--project', '--json'], { cwd: dir, env });
      assert.equal(checked.status, 1, checked.all);
      const verdict = JSON.parse(checked.stdout);
      assert.equal(verdict.via, via);
      assert.deepEqual(verdict.errors.map(({ file, code }) => [file, code]), [['api/check.ts', 'TS2304']]);

      const stopped = await run(['deploy'], { cwd: dir, env });
      assert.equal(stopped.status, 1, stopped.all);
      assert.match(stopped.all, /Deploy stopped before upload/);
      const stoppedDryRun = await run(['deploy', '--dry-run'], { cwd: dir, env });
      assert.equal(stoppedDryRun.status, 1, stoppedDryRun.all);
      assert.match(stoppedDryRun.all, /Deploy stopped before upload/);
      assert.doesNotMatch(stoppedDryRun.all, /Dry run: sending/);
      assert.ok(requests.every(({ url }) => url !== '/v1/deploy'));
      for (const { stderr } of [checked, stopped]) {
        const roleLines = stderr.split('\n').filter(line => /Role-method hints skipped|grantRole was removed/.test(line));
        assert.equal(roleLines.length, 1);
        assert.match(roleLines[0], via === 'project' ? /grantRole was removed/ : /TypeScript is unavailable/);
      }

      writeFileSync(route, source.replace('VALUE', '42'));
      const clean = await run(['typecheck', '--project', '--json'], { cwd: dir, env });
      assert.equal(clean.status, 0, clean.all);
      assert.deepEqual(JSON.parse(clean.stdout).errors, []);
      const deployed = await run(['deploy', '--json'], { cwd: dir, env });
      assert.equal(deployed.status, 0, deployed.all);
      assert.deepEqual(uploaded(requests.find(({ url }) => url === '/v1/deploy')), [...EXPECTED_UPLOAD, 'tsconfig.json']);
      assert.deepEqual(JSON.parse(deployed.stdout).uploaded.functions, ['api/check.ts']);
    });
  }
});

test('deploy names database artifacts it holds back even with --include', async () => {
  const { HOME, SOMEWHERE_CONFIG_DIR, dir } = project();
  mkdirSync(join(dir, 'supabase'), { recursive: true });
  writeFileSync(join(dir, 'supabase', 'seed.sql'), '-- synthetic seed');
  writeFileSync(join(dir, 'backup.sqlite'), 'synthetic backup');
  await withPlatform([], async (apiUrl, requests) => {
    const output = await run(['deploy', '--include', 'supabase/seed.sql', '--include', 'backup.sqlite'], {
      cwd: dir, env: { HOME, SOMEWHERE_CONFIG_DIR, SOMEWHERE_API_URL: apiUrl },
    });
    assert.equal(output.status, 0, output.all);
    assert.match(output.all, /Not published: 5 local files stay on your machine\. Kept private: backup\.sqlite, supabase\/seed\.sql\./);
    const deploy = requests.find(request => request.url === '/v1/deploy');
    assert.deepEqual(uploaded(deploy), EXPECTED_UPLOAD);
    assert.deepEqual(Object.keys(deploy.body.binary_files ?? {}), []);
  });
});

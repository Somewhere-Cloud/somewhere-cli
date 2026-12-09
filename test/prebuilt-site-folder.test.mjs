// tsk_24706ca5: `somewhere deploy --prebuilt <folder>` (`.` included) means "this folder is the site".
// Everything in it is published except the fixed never-publish set, and each held-back file is named
// with its reason. `--prebuilt` with no folder keeps the project-folder rules, which hold back root
// files nothing references (a test run once published a tester's notes file); when they hold one
// back, the summary names the way out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const distIndex = join(repoRoot, 'dist', 'index.js');
const WAY_OUT = 'To publish the folder as it is, name it: somewhere deploy --prebuilt <folder>.';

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

// A static export as a framework writes it: pages as extensionless-route .txt/.html files at the root.
function site() {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-site-folder-home-'));
  mkdirSync(join(HOME, '.somewhere'), { recursive: true });
  writeFileSync(join(HOME, '.somewhere', 'config.json'), JSON.stringify({ token: 'smt_site_folder', user: { email: 'u@example.com', username: 'u' } }) + '\n');
  const dir = mkdtempSync(join(tmpdir(), 'sw-site-folder-app-'));
  const files = {
    '.somewhere.json': JSON.stringify({ project_id: 'proj_site_folder', name: 'site-folder', subdomain: 'site-folder' }) + '\n',
    'index.html': '<html><body>home</body></html>\n',
    'about.html': '<html><body>about</body></html>\n',
    'about.txt': '1:"$Sreact.fragment"\n',
    'NOTES.md': 'release notes for the site\n',
    'dist/app.js': 'export const a = 1;\n',
    '.env': 'SECRET=x\n',
    'node_modules/pkg/index.js': 'module.exports = 1;\n',
    '.well-known/security.txt': 'Contact: mailto:security@example.com\n',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return { env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME }, dir };
}

async function withPlatform(fn) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : null;
      requests.push({ method: req.method, url: req.url, body: parsed });
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        res.end(JSON.stringify({ ok: true, data: { files: 1, url: 'https://site-folder.somewhere.site', has_functions: false, build_log: [], warnings: [] } }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND', message: req.url }));
      }
    });
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}/v1`, requests);
  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }
}

const sentPaths = (body) => [...Object.keys(body.files ?? {}), ...Object.keys(body.binary_files ?? {}), ...Object.keys(body.blobs ?? {})].sort();

test('deploy --prebuilt . publishes the folder as it is and names each held-back file with its reason', async () => {
  const { env, dir } = site();
  const listed = await run(['deploy', '--prebuilt', '.', '--list-unpublished', '--json'], { cwd: dir, env });
  assert.equal(listed.status, 0, listed.all);
  const excluded = JSON.parse(listed.stdout).excluded;
  assert.deepEqual(excluded.map(({ path }) => path).sort(), ['.env', 'node_modules/']);
  for (const { reason } of excluded) assert.ok(reason, 'each held-back file carries a reason');

  const plain = await run(['deploy', '--prebuilt', '.', '--list-unpublished'], { cwd: dir, env });
  assert.equal(plain.status, 0, plain.all);
  assert.match(plain.all, /Not published: \.env \([^)]+\)/);
  assert.match(plain.all, /Not published: node_modules\/ \([^)]+\)/);
  assert.ok(!plain.all.includes(WAY_OUT), 'a named folder needs no way out');

  await withPlatform(async (apiUrl, requests) => {
    const deployed = await run(['deploy', '--prebuilt', '.'], { cwd: dir, env: { ...env, SOMEWHERE_API_URL: apiUrl } });
    assert.equal(deployed.status, 0, deployed.all);
    const deploy = requests.find((r) => r.url === '/v1/deploy' && !r.body?.dry_run);
    assert.ok(deploy, deployed.all);
    assert.deepEqual(sentPaths(deploy.body), ['.well-known/security.txt', 'NOTES.md', 'about.html', 'about.txt', 'dist/app.js', 'index.html']);
    assert.equal(deploy.body.allow_bundled, true);
  });
});

test('deploy --prebuilt with no folder keeps the project-folder rules and names the way out', async () => {
  const { env, dir } = site();
  const listed = await run(['deploy', '--prebuilt', '--list-unpublished', '--json'], { cwd: dir, env });
  assert.equal(listed.status, 0, listed.all);
  const held = JSON.parse(listed.stdout).excluded.map(({ path }) => path);
  assert.ok(held.includes('about.txt') && held.includes('NOTES.md'), `today's root rule still holds back unreferenced root files: ${held.join(', ')}`);

  const plain = await run(['deploy', '--prebuilt', '--list-unpublished'], { cwd: dir, env });
  assert.equal(plain.status, 0, plain.all);
  assert.match(plain.all, /Not published \(\d+\): [^\n]*about\.txt[^\n]*\. To publish the folder as it is, name it: somewhere deploy --prebuilt <folder>\./);

  await withPlatform(async (apiUrl, requests) => {
    const deployed = await run(['deploy', '--prebuilt'], { cwd: dir, env: { ...env, SOMEWHERE_API_URL: apiUrl } });
    assert.equal(deployed.status, 0, deployed.all);
    const deploy = requests.find((r) => r.url === '/v1/deploy' && !r.body?.dry_run);
    assert.ok(!sentPaths(deploy.body).includes('about.txt'));
    assert.match(deployed.all, /See them: somewhere deploy --list-unpublished\. To publish the folder as it is, name it: somewhere deploy --prebuilt <folder>\./);
  });
});

test('a deploy without --prebuilt prints no way out', async () => {
  const { env, dir } = site();
  const plain = await run(['deploy', '--list-unpublished'], { cwd: dir, env });
  assert.equal(plain.status, 0, plain.all);
  assert.match(plain.all, /Not published \(\d+\): /);
  assert.ok(!plain.all.includes(WAY_OUT));
});

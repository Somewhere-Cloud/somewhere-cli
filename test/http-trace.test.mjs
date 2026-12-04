import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// SOMEWHERE_TRACE=1 prints one stderr line per HTTP call (method, host/path, status, ms) and never
// a header, token, query string or body. Without it, nothing is printed.
const distIndex = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');

const server = createServer((req, res) => {
  res.statusCode = 404;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ ok: false, error: 'PROJECT_NOT_FOUND', message: 'Project not found.' }));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const apiUrl = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

function run(args, cwd, env) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [distIndex, ...args], { cwd, env: { ...process.env, NO_COLOR: '1', SOMEWHERE_API_URL: apiUrl, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sw-trace-'));
  const configDir = join(root, 'config');
  const app = join(root, 'app');
  mkdirSync(configDir);
  mkdirSync(app);
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ token: 'smt_secret_trace_token', user: { email: 'dev@example.com', username: 'dev' } }));
  writeFileSync(join(app, 'index.html'), '<html><body>hi</body></html>\n');
  writeFileSync(join(app, '.somewhere.json'), JSON.stringify({ project_id: 'proj_trace', name: 'swtest-trace', subdomain: 'swtest-trace' }));
  return { app, configDir };
}

test('SOMEWHERE_TRACE=1 prints each call with method, path, status and ms, and no secrets', async () => {
  const { app, configDir } = fixture();
  const r = await run(['deploy', '--json'], app, { SOMEWHERE_CONFIG_DIR: configDir, SOMEWHERE_TRACE: '1' });
  const lines = r.stderr.split('\n').filter((l) => l.startsWith('[trace] '));
  assert.ok(lines.length > 0, r.stderr);
  for (const line of lines) assert.match(line, /^\[trace\] (GET|POST|PUT|PATCH|DELETE) 127\.0\.0\.1:\d+\/\S* (\d{3}|failed) \d+ms$/);
  assert.ok(lines.some((l) => / 404 /.test(l)), lines.join('\n'));
  assert.doesNotMatch(r.stderr, /smt_secret_trace_token|Authorization|\?/);
  assert.doesNotMatch(r.stdout, /\[trace\]/, 'JSON on stdout stays clean');
});

test('without SOMEWHERE_TRACE nothing is traced', async () => {
  const { app, configDir } = fixture();
  const r = await run(['deploy', '--json'], app, { SOMEWHERE_CONFIG_DIR: configDir, SOMEWHERE_TRACE: '' });
  assert.doesNotMatch(r.stderr + r.stdout, /\[trace\]/);
});

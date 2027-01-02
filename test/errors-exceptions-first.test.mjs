import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recentErrors } from './errors-stand-in.mjs';

// tsk_d2aff9ef: the limit was applied before refusals were dropped, so 20 refusals hid an exception just behind them.
test('errors shows an exception behind 35 refusals, counts each refusal once, and says what was read', async () => {
  const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const row = (id, minutes, more) => ({ id, endpoint: '/api/orders', method: 'GET', source: 'function', created_at: at(minutes), trace_id: id, ...more });
  const refusal = (i, more = {}) => row(`no-${i}`, 1 + i / 100, { status_code: 403, kind: 'refusal', error_code: 'FORBIDDEN', error_message: 'Not your order.', ...more });
  const boom = row('boom', 30, { status_code: 500, kind: 'exception', source: 'server', error_code: 'FUNCTION_ERROR', error_message: 'TypeError: boom' });
  const old = row('old', 60 * 72, { status_code: 500, kind: 'exception', error_code: 'FUNCTION_ERROR', error_message: 'TypeError: old' });
  const refusals = Array.from({ length: 35 }, (_, i) => refusal(i, i < 5 ? { status_code: 401, error_code: 'UNAUTHORIZED', error_message: 'Sign in first.' } : {}));
  let rows = [...refusals, boom];
  const requests = [];
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/deploy/status?project_id=fixture') return res.end(JSON.stringify({ ok: true, data: { needs_attention: { since: null, items: [] } } }));
    requests.push(req.url);
    res.end(JSON.stringify({ ok: true, data: recentErrors(req.url, rows) }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const config = mkdtempSync(join(tmpdir(), 'sw-errors-first-config-'));
  const dir = mkdtempSync(join(tmpdir(), 'sw-errors-first-app-'));
  writeFileSync(join(config, 'config.json'), JSON.stringify({ token: 'smt_fixture', user: { email: '', username: '' } }));
  const run = (...flags) => new Promise((resolve) => {
    const child = spawn(process.execPath, [join(process.cwd(), 'dist/index.js'), 'errors', 'fixture', ...flags], { cwd: dir, env: { ...process.env, SOMEWHERE_CONFIG_DIR: config, SOMEWHERE_API_URL: `http://127.0.0.1:${server.address().port}/v1`, CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1', NO_COLOR: '1' } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
  try {
    let out = await run('--exceptions', '--limit', '20');
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /TypeError: boom/);
    assert.match(out.stdout, /1 exception in the last 24 hours\./);
    assert.doesNotMatch(out.stdout, /Not your order/);

    out = await run();
    const lines = out.stdout.split('\n');
    assert.match(lines[1], /^\s+exception\s+1\s+500\s+30m ago\s+GET \/api\/orders\s+TypeError: boom/, 'the exception comes first');
    assert.match(lines[2], /refused\s+5\s+401\s+1m ago\s+GET \/api\/orders\s+UNAUTHORIZED: Sign in first\./);
    assert.match(lines[3], /refused\s+30\s+403\s+1m ago\s+GET \/api\/orders\s+FORBIDDEN: Not your order\./);
    assert.equal(lines[4], '', 'one line for each different refusal');
    assert.match(out.stdout, /Read the newest 36 error rows, all there are: 35 refused on purpose\./);
    assert.match(out.stdout, /errors --json --limit 100.* trace_id; .*logs --trace <trace_id>/, 'how to open one refusal');

    out = await run('--limit', '20');
    assert.match(out.stdout, /TypeError: boom/, 'a short read still shows the exception');
    assert.match(out.stdout, /Read the newest 20 error rows \(the limit; older ones exist, so these counts are partial\)/);

    // Older than the window: absent from the exceptions view, which names its window; --since reaches it.
    rows = [boom, old];
    out = await run('--exceptions');
    assert.doesNotMatch(out.stdout, /TypeError: old/);
    out = await run('--exceptions', '--since', '7d');
    assert.match(out.stdout, /TypeError: old/);
    assert.match(out.stdout, /2 exceptions since 20\d\d-/);
    out = await run();
    assert.match(out.stdout, /TypeError: old/);
    assert.match(out.stdout, /1 exception in the last 24 hours, and 1 older one among the newest rows\./);
    out = await run('--exceptions', '--limit', '1', '--since', '7d');
    assert.match(out.stdout, /The list stops at the newest 1; more exist\./);

    // JSON keeps its shape: one read, one array; a cut list says so on stderr.
    rows = [...refusals, boom];
    requests.length = 0;
    out = await run('--json');
    assert.equal(JSON.parse(out.stdout).length, 20);
    assert.match(out.stderr, /Stopped at the newest 20 rows; older ones exist/);
    assert.deepEqual(requests, ['/v1/errors/recent?project_id=fixture&limit=20']);
    out = await run('--json', '--exceptions');
    assert.deepEqual(JSON.parse(out.stdout).map((r) => r.id), ['boom']);
    out = await run('--json', '--since', '1h');
    assert.equal(out.status, 1);
    assert.match(out.stdout + out.stderr, /--since works together with --exceptions/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(config, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true });
  }
});

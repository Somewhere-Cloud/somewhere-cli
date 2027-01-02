import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recentErrors } from './errors-stand-in.mjs';

// : collapse only classified client disconnects in human output.
test('errors collapses recognized disconnects while preserving ambiguous outcomes and raw JSON', async () => {
  const base = { endpoint: '/api/poll', method: 'GET', status_code: 499, source: 'function', kind: 'refusal', created_at: new Date().toISOString() };
  const explicit = { ...base, id: 'explicit', error_code: 'CLIENT_DISCONNECTED', error_message: 'Caller closed connection' };
  const legacy = { ...base, id: 'legacy', error_code: 'HTTP_499', error_message: 'CLIENT_DISCONNECTED: GET /api/poll — caller left' };
  const keep = [
    { ...base, id: 'ordinary499', error_code: 'HTTP_499', error_message: 'App chose this outcome' },
    { ...legacy, id: 'noKind', kind: null },
    { ...legacy, id: 'noSource', source: null },
    { ...legacy, id: 'api', source: 'api' },
    { ...legacy, id: 'exception499', kind: 'exception' },
    { ...legacy, id: 'nearPrefix', error_message: 'CLIENT_DISCONNECTEDISH: real failure' },
    { ...legacy, id: 'failure500', status_code: 500, kind: 'exception', error_message: 'Handler failed after client left' },
  ];
  let rows = [explicit, legacy, ...keep];
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    // The text view reads status's list beside the rows, for its rollback line; nothing needs attention here.
    if (req.url === '/v1/deploy/status?project_id=fixture') return res.end(JSON.stringify({ ok: true, data: { needs_attention: { since: null, items: [] } } }));
    res.end(JSON.stringify({ ok: true, data: recentErrors(req.url, rows) }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const config = mkdtempSync(join(tmpdir(), 'sw-disconnect-config-'));
  const dir = mkdtempSync(join(tmpdir(), 'sw-disconnect-app-'));
  writeFileSync(join(config, 'config.json'), JSON.stringify({ token: 'smt_fixture', user: { email: '', username: '' } }));
  const cli = join(process.cwd(), 'dist/index.js');
  const run = flags => new Promise(resolve => {
    const child = spawn(process.execPath, [cli, 'errors', 'fixture', ...flags], { cwd: dir, env: { ...process.env, SOMEWHERE_CONFIG_DIR: config, SOMEWHERE_API_URL: `http://127.0.0.1:${server.address().port}/v1`, CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1' } });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
  try {
    let out = await run([]);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /2 client disconnects collapsed.*--json/);
    assert.doesNotMatch(out.stdout, /Caller closed connection/);
    assert.match(out.stdout, /App chose this outcome/);
    assert.match(out.stdout, /Handler failed after client left/);
    assert.match(out.stdout, /CLIENT_DISCONNECTEDISH/);
    assert.match(out.stdout, /3 exceptions in the last 24 hours\.\n.*4 refused on purpose/);
    out = await run(['--json']);
    assert.deepEqual(JSON.parse(out.stdout), rows);
    out = await run(['--exceptions', '--json']);
    assert.deepEqual(JSON.parse(out.stdout), rows.filter(row => row.kind !== 'refusal'));
    out = await run(['--exceptions']);
    assert.doesNotMatch(out.stdout, /collapsed/);
    assert.match(out.stdout, /3 exceptions/);
    rows = [explicit, legacy];
    out = await run([]);
    assert.match(out.stdout, /2 client disconnects collapsed.*--json/);
    assert.match(out.stdout, /No exceptions in the last 24 hours/);
    assert.doesNotMatch(out.stdout, /No errors|Nothing broke/);
    rows = [explicit]; out = await run([]);
    assert.match(out.stdout, /1 client disconnect collapsed/);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(config, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true });
  }
});

// tsk_8b5fd272: a caller that went away before the function answered is its own kind, not an exception, however the
// platform files the row; it stays visible because whether the handler finished is unknown.
test('errors names a caller that left before the answer, and does not count it as an exception', async () => {
  const base = { endpoint: '/api/report', method: 'GET', status_code: 499, source: 'function', created_at: new Date().toISOString() };
  const rows = [
    { ...base, id: 'lost', kind: 'exception', error_code: 'FUNCTION_RESPONSE_LOST', error_message: 'FUNCTION_RESPONSE_LOST: The caller connection ended before the function responded. Its outcome is unknown.' },
    { ...base, id: 'lostLegacy', kind: 'exception', error_code: 'HTTP_499', error_message: 'FUNCTION_RESPONSE_LOST: The caller connection ended before the function responded. Its outcome is unknown.' },
    // The platform that names the kind (caller_left) sends the edge line's own explanation as the message.
    { ...base, id: 'named', endpoint: 'unknown', kind: 'caller_left', error_code: 'FUNCTION_RESPONSE_LOST', error_message: 'CLIENT_DISCONNECTED: GET (route not matched yet) — the caller went away after 8200ms, before the function answered.' },
    { ...base, id: 'crash', status_code: 500, kind: 'exception', error_code: 'FUNCTION_ERROR', error_message: 'TypeError: boom' },
    // A handler that fails after the caller left is still a failure.
    { ...base, id: 'leftThen500', status_code: 500, kind: 'exception', error_code: 'FUNCTION_ERROR', error_message: 'CLIENT_DISCONNECTED: GET /api/slow → 500 (9000ms) — the handler finished after the caller left' },
  ];
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/deploy/status?project_id=fixture') return res.end(JSON.stringify({ ok: true, data: { needs_attention: { since: null, items: [] } } }));
    res.end(JSON.stringify({ ok: true, data: recentErrors(req.url, rows) }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const config = mkdtempSync(join(tmpdir(), 'sw-caller-left-config-'));
  const dir = mkdtempSync(join(tmpdir(), 'sw-caller-left-app-'));
  writeFileSync(join(config, 'config.json'), JSON.stringify({ token: 'smt_fixture', user: { email: '', username: '' } }));
  const cli = join(process.cwd(), 'dist/index.js');
  const run = flags => new Promise(resolve => {
    const child = spawn(process.execPath, [cli, 'errors', 'fixture', ...flags], { cwd: dir, env: { ...process.env, SOMEWHERE_CONFIG_DIR: config, SOMEWHERE_API_URL: `http://127.0.0.1:${server.address().port}/v1`, CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1', NO_COLOR: '1' } });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
  try {
    let out = await run([]);
    assert.equal(out.status, 0, out.stderr);
    assert.equal((out.stdout.match(/(?<!after the )caller left(?! before)/g) ?? []).length, 2, 'one line for the two alike, one for the other');
    assert.match(out.stdout, /caller left\s+2\s+499/);
    assert.match(out.stdout, /whether the function finished its work is unknown/);
    assert.match(out.stdout, /the caller went away after 8200ms, before the function answered/);
    assert.match(out.stdout, /2 exceptions in the last 24 hours\./);
    assert.match(out.stdout, /0 refused on purpose, 3 where the caller left before the answer/);
    // The platform leaves these rows out of an exceptions-only read.
    for (const row of rows) if (row.id.startsWith('lost')) row.kind = 'caller_left';
    out = await run(['--exceptions']);
    assert.doesNotMatch(out.stdout, /(?<!after the )caller left(?! before)/);
    assert.match(out.stdout, /2 exceptions\b/);
    out = await run(['--exceptions', '--json']);
    assert.deepEqual(JSON.parse(out.stdout).map((r) => r.id), ['crash', 'leftThen500']);
    // No exceptions left: the full view still shows what was answered, and the exceptions view claims only its window.
    rows.splice(0, rows.length, ...rows.filter((r) => r.kind === 'caller_left'),
      { ...base, id: 'refused', status_code: 401, kind: 'refusal', error_code: 'UNAUTHORIZED', error_message: 'Sign in first.' });
    out = await run([]);
    assert.match(out.stdout, /No exceptions in the last 24 hours\./, out.stdout);
    assert.match(out.stdout, /1 refused on purpose, 3 where the caller left before the answer/, out.stdout);
    out = await run(['--exceptions']);
    assert.match(out.stdout, /No exceptions in the last 24 hours\./, out.stdout);
    assert.doesNotMatch(out.stdout, /refused|caller left/);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(config, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true });
  }
});

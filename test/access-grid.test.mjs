import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accessCheckNow, accessGrid, accessSummary, formatAccessReport } from '../dist/lib/access-grid.js';

const distIndex = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');
const PROJECT = 'aaaaaaaa-1111-4222-8333-777777777777';

// Lines as the platform's access probes write them (worker services/access-check/run.ts).
const probe = (table, operation, as, outcome, extra = {}) => ({
  name: `POST /__sw/data (built-in data endpoint), ${operation} ${table} as ${as}`, as, method: 'POST', path: '/__sw/data',
  status: outcome === 'failed' ? 200 : 404, expected: 'access refusal', pass: outcome === 'passed', outcome,
  request: { method: 'POST', url: 'https://app.example/__sw/data', body: { contract: 'c', table, operation, ...(operation === 'list' ? { limit: 1 } : { id: 'r1' }) } },
  responses: [{ status: outcome === 'failed' ? 200 : 404, observed: outcome === 'failed' ? 'The test row was returned' : 'Access refused' }],
  ...extra,
});
const ok = (table, op, as) => probe(table, op, as, 'passed');
const passing = {
  status: 'checked', sentence: 'No problems found in the checks that ran.', findings: [], passed: true, tables_checked: 3, checked_at: '2026-12-10T20:00:00Z',
  checks: [
    ok('notes', 'list', 'stranger'), ok('notes', 'list', 'signed_out'),
    ok('notes', 'get', 'stranger'), ok('notes', 'update', 'stranger'), ok('notes', 'delete', 'stranger'),
    ok('notes', 'get', 'signed_out'), ok('notes', 'update', 'signed_out'), ok('notes', 'delete', 'signed_out'),
    ok('team_tasks', 'list', 'stranger'), ok('team_tasks', 'list', 'signed_out'),
    { ...ok('team_tasks', 'create', 'user_a'), name: 'Refuse a create without access in team_tasks', status: 403 },
    // Not an access probe: a page check in the same stored run.
    { name: 'Browser navigation to /', as: 'signed_out', method: 'flow', path: '/', status: 0, pass: false, outcome: 'failed' },
  ],
  not_checked: { routes_without_read_check: [], routes_without_write_check: [], schedules_not_run: [], other: [
    'Browser page crawl',
    'Changes and deletes by others in "team_tasks": not checked here, because a test row there would be seen by real people (people other than a row\'s creator (a team, an app role or a share) can see its rows). Run the preview check, which works on a copy of the data',
  ] },
};

test('one table per declared table tried, one row per caller, each cell judged against the schema', () => {
  const grid = accessGrid(passing, 'after_deploy');
  assert.deepEqual(grid.tables, [
    { table: 'notes', callers: {
      stranger: { read: 'refused', create: null, update: 'refused', delete: 'refused' },
      signed_out: { read: 'refused', create: null, update: 'refused', delete: 'refused' } } },
    { table: 'team_tasks', callers: {
      stranger: { read: 'refused', create: 'refused', update: null, delete: null },
      signed_out: { read: 'refused', create: null, update: null, delete: null } } },
  ]);
  assert.equal(grid.declared_tables, 3);
  assert.match(grid.not_tried[0], /a member, a member with a higher role, and a member of another team/);
  assert.match(grid.not_tried[1], /^Changes and deletes by others in "team_tasks"/);
  // The failed page line belongs to another part of the run; it does not fail the access check.
  assert.equal(accessSummary(passing).outcome, 'passed');
  const text = formatAccessReport(passing, 'after_deploy');
  assert.match(text[0], /after-deploy run, checked 2026-12-10T20:00:00Z/);
  assert.ok(text.includes('notes'));
  assert.ok(text.some((l) => /^ {2}signed-in stranger +no +- +no +no$/.test(l)), text.join('\n'));
  assert.ok(text.some((l) => /^ {2}signed-out visitor +no +- +- +-$/.test(l)), text.join('\n'));
  assert.ok(text.some((l) => /^2 of 3 declared tables tried\. .* privacy says who can read each table\.$/.test(l)), text.join('\n'));
  assert.deepEqual(JSON.parse(text.at(-1)), { outcome: 'passed', counts: { passed: 11, failed: 0, could_not_check: 0, warnings: 0 }, source: 'after_deploy' });
});

test('a too-open rule is a YES cell, a FAIL line with the request, and a failed outcome', () => {
  const leaky = { ...passing, passed: false, findings: [{ kind: 'read', actor: 'stranger', table: 'notes', via: 'data list' }],
    checks: passing.checks.map((l) => (l.as === 'stranger' && l.request?.body.table === 'notes' && l.request.body.operation === 'list' ? probe('notes', 'list', 'stranger', 'failed') : l)) };
  assert.equal(accessGrid(leaky, 'run_now').tables[0].callers.stranger.read, 'allowed');
  const text = formatAccessReport(leaky, 'run_now');
  assert.ok(text.some((l) => /^ {2}signed-in stranger +YES +- +no +no$/.test(l)), text.join('\n'));
  assert.ok(text.some((l) => /^FAIL POST \/__sw\/data .* list notes as stranger$/.test(l)));
  assert.ok(text.some((l) => l.startsWith('  Reproduce: {"method":"POST"')));
  assert.equal(accessSummary(leaky).outcome, 'failed');
});

test('reads the live release\'s after-deploy run when it has the probes; --again, or none stored, runs the probes now', async () => {
  const calls = [];
  const client = (stored) => ({ call: async (method, path, body) => {
    calls.push(`${method} ${path}${body?.check ? ' ' + body.check : ''}`);
    if (method === 'GET') return { access_check: stored };
    return { status: 'finished', scope: 'partial', selection: 'access', read: 'GET /v1/deploy/log?project_id=p1&check_run_id=chk_1',
      access_check: { ...passing, scope: 'partial', selection: 'access', checked_parts: ['access'] } };
  } });
  const stored = await accessCheckNow(client(passing), 'p1');
  assert.equal(stored.source, 'after_deploy');
  assert.deepEqual(calls.splice(0), ['GET /deploy/log']);
  const again = await accessCheckNow(client(passing), 'p1', { again: true });
  assert.equal(again.source, 'run_now');
  assert.deepEqual(calls.splice(0), ['POST /deploy/checks/targeted access']);
  const none = await accessCheckNow(client(null), 'p1');
  assert.equal(none.source, 'run_now');
  assert.deepEqual(calls.splice(0), ['GET /deploy/log', 'POST /deploy/checks/targeted access']);
});

test('somewhere test --only access prints the grid and exits 1 when a cell disagrees; --json carries the grid', async () => {
  const HOME = mkdtempSync(join(process.env.TMPDIR, 'sw-access-home-'));
  const dir = mkdtempSync(join(process.env.TMPDIR, 'sw-access-app-'));
  mkdirSync(join(HOME, '.somewhere'), { recursive: true });
  writeFileSync(join(HOME, '.somewhere', 'config.json'), JSON.stringify({ token: 'smt_access', user: { email: 'dev@example.com', username: 'dev' } }) + '\n');
  writeFileSync(join(dir, '.somewhere.json'), JSON.stringify({ project_id: PROJECT }) + '\n');
  let stored = passing;
  const requests = [];
  const send = (res, status, payload) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); };
  const s = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url.includes('/notices')) return send(res, 200, { ok: true, data: { notices: [] } });
      requests.push(`${req.method} ${req.url.split('?')[0]}`);
      if (req.url.startsWith('/v1/deploy/log')) return send(res, 200, { ok: true, data: { access_check: stored } });
      send(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const apiUrl = `http://127.0.0.1:${s.address().port}/v1`;
  const run = (extra) => new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [distIndex, 'test', '--only', 'access', ...extra], { cwd: dir, env: { ...process.env, HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl, CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1' } });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (c) => (stdout += c)); child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
  try {
    const good = await run([]);
    assert.equal(good.status, 0, good.stdout + good.stderr);
    assert.match(good.stdout, /^ {2}signed-in stranger +no +- +no +no$/m);
    assert.deepEqual(requests, ['GET /v1/deploy/log'], 'reads the stored run; starts nothing');
    stored = { ...passing, checks: passing.checks.map((l) => (l.as === 'signed_out' && l.request?.body.operation === 'delete' ? probe('notes', 'delete', 'signed_out', 'failed') : l)) };
    const bad = await run([]);
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /^ {2}signed-out visitor +no +- +no +YES$/m);
    const json = await run(['--json']);
    assert.equal(json.status, 1);
    const report = JSON.parse(json.stdout);
    assert.equal(report.outcome, 'failed');
    assert.equal(report.access.source, 'after_deploy');
    assert.equal(report.access.tables[0].callers.signed_out.delete, 'allowed');
    assert.ok(report.checks.every((l) => l.path === '/__sw/data'), 'only the access probes are reported');
  } finally {
    s.close();
  }
});

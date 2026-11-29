import assert from 'node:assert/strict';
import test from 'node:test';
import { dataFilterFindings } from '../dist/lib/source-lint.js';
import { Results, callerOf } from '../dist/lib/testing-app.js';
import { UserSession } from '../dist/testing.js';

test('data-filter rule names operators the app data endpoint refuses, and only those', () => {
  const browser = "import { data } from 'somewhere:data';\nconst a = await data.tasks.list({ where: { id: { in: ids } } as any });\nconst b = await data.tasks.list({ where: { team_id: 't' } });";
  const variable = "import { data } from 'somewhere:data';\nconst where: Record<string, unknown> = { due: { gte: '2026' } };\nawait data.tasks.list({ where } as never);";
  const testFile = "import { openTestApp } from '@somewhere-cloud/cli/testing';\nawait a.data('tasks', { operation: 'list', where: { 'status': { 'ne': 'x' } } });";
  const server = "export default sw.endpoint({ handler: async (_, sw) => sw.db.from('tasks', { where: { id: { in: ids } } }) });";
  const found = dataFilterFindings({ 'src/a.ts': browser, 'src/b.ts': variable, 'tests/c.mjs': testFile, 'api/d.ts': server, 'src/e.d.ts': browser });
  assert.deepEqual(found.map(f => [f.file, f.line, f.rule]), [['src/a.ts', 2, 'somewhere/data-filter'], ['src/b.ts', 3, 'somewhere/data-filter'], ['tests/c.mjs', 2, 'somewhere/data-filter']]);
  assert.match(found[0].message, /where\.id uses \{ in: … \}.*DATA_INPUT_INVALID/);
  assert.match(found[1].message, /where\.due uses \{ gte/);
});

test('checks report PASS and FAIL lines without throwing', (t) => {
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  const results = new Results();
  const reply = { status: 403, ok: false, body: { error: 'NO' }, text: '{"error":"NO"}', requestId: 'r1' };
  assert.deepEqual(results.expect(reply, [403, 404], 'refused'), { error: 'NO' });
  results.expect(reply, 200, 'allowed');
  results.check('plain', true);
  assert.deepEqual([results.passed, results.failed], [2, 1]);
  assert.equal(lines[0], 'PASS refused');
  assert.equal(lines[1], 'FAIL allowed — expected 200, got 403 (request r1): {"error":"NO"}');
});

test('caller methods send JSON and read the reply', async (t) => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    seen.push([options.method, url.pathname, options.body ?? null]);
    return new Response(JSON.stringify({ ok: true }), { status: 201, headers: { 'x-request-id': 'req-1' } });
  });
  const caller = callerOf(new UserSession('https://fixture.test'));
  const reply = await caller.post('/api/tasks', { title: 'x' });
  assert.deepEqual([reply.status, reply.body, reply.requestId], [201, { ok: true }, 'req-1']);
  await caller.get('/api/tasks');
  await caller.delete('/api/tasks/1');
  assert.deepEqual(seen, [['POST', '/api/tasks', '{"title":"x"}'], ['GET', '/api/tasks', null], ['DELETE', '/api/tasks/1', null]]);
});

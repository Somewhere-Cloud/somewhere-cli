import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// : a platform refusal of POST /v1/deploy/check keeps its own
// code under --json (as `deploy --json` does), never the generic CLI_ERROR.
const cli = join(dirname(fileURLToPath(import.meta.url)), '../bin/somewhere.js');
let reply;
let requests = [];
let payload;
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (req.url === '/') { res.writeHead(404); res.end(); return; }
  payload = JSON.parse(Buffer.concat(chunks).toString());
  requests.push(`${req.method} ${req.url}`);
  res.writeHead(reply.status, { 'content-type': 'application/json', 'x-request-id': 'req_fixture_0001' });
  res.end(JSON.stringify(reply.body));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
test.after(() => server.close());

function run(args, extra = {}) {
  payload = undefined;
  requests = [];
  const base = mkdtempSync(join(tmpdir(), 'sw-deploy-check-json-'));
  const configDir = join(base, 'config');
  const app = join(base, 'app');
  mkdirSync(configDir);
  mkdirSync(join(app, 'api'), { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ token: 'smt_fixture_access', user: { email: 'dev@example.test', username: 'dev' } }));
  writeFileSync(join(app, 'index.html'), '<!doctype html><title>x</title>');
  writeFileSync(join(app, 'api', 'form.ts'), 'export default async function (req) { return Response.json(await req.json()); }\n');
  for (const [path, content] of Object.entries(extra)) writeFileSync(join(app, path), content);
  const local = `http://127.0.0.1:${server.address().port}`;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: app,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env, HOME: base, USERPROFILE: base, SOMEWHERE_CONFIG_DIR: configDir,
        SOMEWHERE_API_URL: `${local}/v1`, SOMEWHERE_MCP_URL: `${local}/mcp`, SOMEWHERE_RUNNER_URL: local,
        SOMEWHERE_NO_NOTIFICATIONS: '1', CI: '1', NO_COLOR: '1',
      },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (v) => stdout += v);
    child.stderr.on('data', (v) => stderr += v);
    child.on('close', (status) => {
      rmSync(base, { recursive: true, force: true });
      resolve({ status, stdout, stderr, requests });
    });
  });
}

for (const [code, message] of [
  ['ENDPOINT_BODY_UNDECLARED', 'api/form.ts reads the request body without declaring a body schema.'],
  ['ENDPOINT_AUTH_OMITTED', 'api/form.ts does not declare auth.'],
]) {
  test(`deploy-check --json keeps the platform code ${code}`, async () => {
    reply = { status: 400, body: { ok: false, error: code, message } };
    const json = await run(['deploy-check', '--project', 'proj_fixture', '--json']);
    assert.equal(json.status, 1, json.stdout + json.stderr);
    assert.deepEqual(json.requests, ['POST /v1/deploy/check']);
    const body = JSON.parse(json.stdout);
    assert.equal(body.ok, false);
    assert.equal(body.error, code);
    assert.equal(body.message, message);
    assert.equal(body.request_id, 'req_fixture_0001');

    const text = await run(['deploy-check', '--project', 'proj_fixture']);
    assert.equal(text.status, 1);
    assert.ok(text.stderr.includes(message), text.stderr);
    assert.ok(text.stderr.includes(code), text.stderr);
  });
}

test('schema refusal shows independent lint findings and names the skipped checks', async () => {
  const lint = {
    coverage: { request_ownership: 'skipped' },
    findings: [
      { rule: 'somewhere/schema-declaration', file: 'db/schema.ts', line: 1, message: 'Unknown schema helper.' },
      { rule: 'somewhere/index-route', file: 'api/form/index.ts', line: 1, message: 'Duplicate route.', fix: 'Keep one handler.', docs: 'https://somewhere.cloud/docs/functions.txt' },
    ],
  };
  reply = { status: 400, body: { ok: false, error: 'SCHEMA_DECLARATION_INVALID', message: 'Unknown schema helper.', data: { lint } } };
  const text = await run(['deploy-check', '--project', 'proj_fixture']);
  assert.equal(text.status, 1);
  assert.match(text.stderr, /Unknown schema helper/);
  assert.match(text.stdout, /warning somewhere\/index-route: Duplicate route/);
  assert.match(text.stdout, /Not checked until db\/schema.ts has no errors: .*somewhere\/request-ownership/);
  assert.match(text.stdout, /Platform compilation was skipped/);
  assert.doesNotMatch(text.stdout, /warning somewhere\/schema-declaration/);
  const json = await run(['deploy-check', '--project', 'proj_fixture', '--json']);
  assert.equal(json.status, 1);
  assert.deepEqual(JSON.parse(json.stdout).data.lint, lint);
});

const check = ['deploy-check', '--project', 'proj_fixture', '--json'];
const handler = ['--run', '/api/form'];

test('both linked checks send a handler above the separate asset threshold', async () => {
  reply = { status: 200, body: { ok: true, data: { ok: true, response: { status: 200 } } } };
  const source = 'export default () => Response.json({})\n//'.padEnd(5 * 1024 ** 2 + 1, 'x');
  for (const args of [check, [...check, ...handler]]) {
    const result = await run(args, { 'api/form.ts': source });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(payload.functions?.['api/form.ts']?.length, source.length);
  }
});

test('linked checks stop before submitting an incomplete functions map', async () => {
  for (const args of [check, [...check, ...handler]]) {
    const result = await run(args, { 'api/extra.ts': Buffer.alloc(8 * 1024 ** 2 + 1, 120) });
    assert.deepEqual(result.requests, []);
    assert.equal(result.status, 1);
    const body = JSON.parse(result.stdout);
    assert.equal(body.error, 'FILE_TOO_LARGE');
    assert.deepEqual(body.paths, ['api/extra.ts']);
    assert.doesNotMatch(body.message, /static assets/);
  }
});

test('large static files affect the inline compile but stay outside handler checks', async () => {
  reply = { status: 200, body: { ok: true, data: { ok: true, response: { status: 200 } } } };
  const files = { 'demo.mp4': Buffer.alloc(9 * 1024 ** 2) };
  const compile = await run(['deploy-check', '--project', 'proj_fixture'], files);
  assert.deepEqual(compile.requests, []);
  assert.equal(compile.status, 1);
  assert.match(compile.stderr, /demo\.mp4/);
  assert.match(compile.stderr, /static assets/);
  const invocation = await run([...check, ...handler], files);
  assert.equal(invocation.status, 0, invocation.stdout + invocation.stderr);
  assert.ok(payload.functions['api/form.ts']);
  assert.equal(payload.binary_files, undefined);
});

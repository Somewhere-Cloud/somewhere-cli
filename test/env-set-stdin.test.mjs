import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `somewhere env set KEY --stdin` fed by another Node program, as in
// `somewhere call auth_webhook_set … | somewhere env set KEY --stdin`. A synchronous read of fd 0 threw EAGAIN
// on that pipe and the one-time secret was lost (feature builds, Dec 1). A set that fails keeps the piped
// value in a file only the user can read and never prints it.
const cli = join(dirname(fileURLToPath(import.meta.url)), '../bin/somewhere.js');
const VALUE = 'whsec_fixture_NOT_A_REAL_SECRET_41c2';

let status = 200;
let requests = [];
const server = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (req.url === '/') { res.writeHead(404); res.end(); return; }
  requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : undefined });
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(status === 200
    ? { ok: true, data: { key: 'K', scope: 'all', visibility: 'server' } }
    : { ok: false, error: 'INTERNAL_ERROR', message: 'Fixture failure.' }));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
test.after(() => server.close());

function run(extra = []) {
  requests = [];
  const base = mkdtempSync(join(tmpdir(), 'sw-env-stdin-'));
  const configDir = join(base, 'config');
  mkdirSync(configDir);
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ token: 'smt_fixture_access', user: { email: 'dev@example.test', username: 'dev' } }));
  // The writer is a Node process that writes after a pause, like a CLI printing an API answer.
  const writer = `setTimeout(() => process.stdout.write(${JSON.stringify(VALUE + '\n')}), 300)`;
  const cmd = `"${process.execPath}" -e '${writer}' | "${process.execPath}" "${cli}" env set K --stdin --project proj_fixture ${extra.join(' ')}`;
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', cmd], {
      cwd: base,
      env: {
        ...process.env, HOME: base, USERPROFILE: base, SOMEWHERE_CONFIG_DIR: configDir,
        SOMEWHERE_API_URL: `http://127.0.0.1:${server.address().port}/v1`, SOMEWHERE_NO_NOTIFICATIONS: '1', CI: '1', NO_COLOR: '1',
      },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out, configDir }));
  });
}

test('a value piped from another Node program is read and set', async () => {
  status = 200;
  const r = await run();
  assert.equal(r.code, 0, r.out);
  assert.equal(requests.length, 1, r.out);
  assert.equal(requests[0].body.value, VALUE, 'one final line ending removed, nothing else');
  assert.ok(!r.out.includes(VALUE), 'the value is never printed');
});

test('a set that fails keeps the piped value in a private file and says how to finish', async () => {
  status = 500;
  const r = await run();
  assert.notEqual(r.code, 0);
  assert.ok(!r.out.includes(VALUE), 'the value is never printed');
  const dir = join(r.configDir, 'unsaved-values');
  const files = readdirSync(dir);
  assert.equal(files.length, 1);
  const file = join(dir, files[0]);
  assert.equal(readFileSync(file, 'utf8'), VALUE);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match(r.out, /The value was not set\. It is kept in .*env set K --stdin < "/);
});

test('a refusal before sending (bad --scope) also keeps the value', async () => {
  status = 200;
  const r = await run(['--scope', 'nope']);
  assert.notEqual(r.code, 0);
  assert.equal(requests.length, 0);
  assert.equal(readdirSync(join(r.configDir, 'unsaved-values')).length, 1);
});

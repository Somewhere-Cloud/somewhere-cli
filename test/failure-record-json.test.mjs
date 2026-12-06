import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Every failed command leaves its record in last-error.json, in --json mode as in text mode, so `support packet`
// reports the failure that just happened and not an older one. A --json failure printed straight to stdout used to
// skip the record: `project delete <id> --confirm-code <code> --json` answered { ok: false, ... } and left the
// previous failure in place.
const distIndex = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');
const PROJECT = '0b0c1d2e-3f40-4152-8364-758697a8b9ca';

const server = createServer(async (req, res) => {
  for await (const _ of req) { /* drain */ }
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('X-Request-Id', 'req_5d1c9e2a4b7f');
  if (req.method === 'GET' && req.url === `/v1/projects/${PROJECT}`) {
    res.end(JSON.stringify({ ok: true, data: { id: PROJECT, name: 'record-test' } }));
    return;
  }
  res.statusCode = 403;
  res.end(JSON.stringify({ ok: false, error: 'INVALID_CODE', message: 'Invalid, expired, or already-used confirmation code.' }));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
test.after(() => server.close());

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sw-failure-record-'));
  const configDir = join(root, 'config');
  mkdirSync(configDir);
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ token: 'smt_' + 'r'.repeat(32), user: { email: 'dev@example.test', username: 'd' } }));
  // An older failure the new one must replace.
  writeFileSync(join(configDir, 'last-error.json'), JSON.stringify({ schema: 'somewhere.repro/1', client: { kind: 'cli', version: '0.0.1' },
    captured_at: '2026-01-01T00:00:00.000Z', code: 'OLDER_FAILURE', outcome: 'refused' }));
  return { root, configDir };
}
function run(args, { root, configDir }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [distIndex, ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1', SOMEWHERE_API_URL: `http://127.0.0.1:${server.address().port}/v1`, SOMEWHERE_CONFIG_DIR: configDir } });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    child.on('close', (status) => resolve({ status, out }));
  });
}
const recorded = (configDir) => {
  const file = join(configDir, 'last-error.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
};

test('a failed command replaces last-error.json with its own failure, with --json and without', async () => {
  for (const json of [true, false]) {
    const fx = fixture();
    const failed = await run(['project', 'delete', PROJECT, '--confirm-code', '123456', ...(json ? ['--json'] : [])], fx);
    assert.notEqual(failed.status, 0, failed.out);
    assert.match(failed.out, /INVALID_CODE/);
    const record = recorded(fx.configDir);
    assert.deepEqual([record?.code, record?.http_status, record?.request_id, record?.command], ['INVALID_CODE', 403, 'req_5d1c9e2a4b7f', 'project delete'],
      `${json ? '--json' : 'text'}: ${JSON.stringify(record)}`);
  }
  // A refusal the CLI makes itself, before any call, printed with --json.
  const fx = fixture();
  const refused = await run(['project', 'delete', PROJECT, '--force', '--json'], fx);
  assert.notEqual(refused.status, 0, refused.out);
  assert.match(refused.out, /"error": "UNKNOWN_OPTION"/);
  const record = recorded(fx.configDir);
  assert.deepEqual([record?.code, record?.command], ['CLI_ERROR', 'project delete'], JSON.stringify(record));
});

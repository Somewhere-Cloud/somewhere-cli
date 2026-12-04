import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Founder report (waitlist 2338, snag 2): creating a project from the CLI was
// only findable by digging through `somewhere project --help`. The commands an
// agent reads first now name the one command that creates and links one.
const distIndex = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');
const help = (...args) => {
  const configDir = mkdtempSync(join(tmpdir(), 'sw-help-'));
  const r = spawnSync(process.execPath, [distIndex, ...args, '--help'], {
    encoding: 'utf8',
    env: { ...process.env, SOMEWHERE_CONFIG_DIR: configDir, SOMEWHERE_API_URL: 'http://127.0.0.1:9', CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1' },
  });
  return r.stdout + r.stderr;
};

test('deploy --help says how to create a project, and that --project targets an existing one', () => {
  const out = help('deploy');
  assert.match(out, /No project yet\?/);
  assert.match(out, /somewhere init --bare --name <name>/);
  assert.match(out, /Existing project to deploy to/);
  assert.match(out, /somewhere pull <app>/);
});

test('projects --help names the create command', () => {
  assert.match(help('projects'), /somewhere init --template bare --name <name>/);
});

test('unknown delete commands give the exact project command without executing it', () => {
  const configDir = mkdtempSync(join(tmpdir(), 'sw-delete-guidance-'));
  const env = { ...process.env, SOMEWHERE_CONFIG_DIR: configDir, SOMEWHERE_API_URL: 'http://127.0.0.1:9', CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1' };
  for (const [command, options] of [['delete', []], ['rm', ['--json']]]) {
    const result = spawnSync(process.execPath, [distIndex, command, 'example-id', ...options], { encoding: 'utf8', env });
    assert.equal(result.status, 1);
    const message = options.length ? JSON.parse(result.stdout).message : result.stderr;
    assert.match(message, /unknown command/);
    assert.match(message, /Run `somewhere project delete <name-or-id>`/);
  }
});

// A signed-out first-run agent ran `init --bare` and was only told to log in
// (tsk_c9ee9a5b). Every account-only command now also names the signed-out deploy.
test('signed out, an account-only command names deploy as the way to go live without an account', () => {
  const configDir = mkdtempSync(join(tmpdir(), 'sw-signed-out-'));
  const r = spawnSync(process.execPath, [distIndex, 'init', '--bare', '--name', 'swtest-signed-out'], {
    encoding: 'utf8',
    cwd: mkdtempSync(join(tmpdir(), 'sw-signed-out-dir-')),
    env: { ...process.env, SOMEWHERE_CONFIG_DIR: configDir, SOMEWHERE_API_URL: 'http://127.0.0.1:9', CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1' },
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /Not logged in\. To put a folder live without an account, run somewhere deploy there/);
  assert.match(help('deploy'), /Signed out, deploy creates a temporary app and prints its claim link/);
});

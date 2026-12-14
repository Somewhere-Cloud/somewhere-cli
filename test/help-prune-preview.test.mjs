//  (CLI help half): deploy and promote both state what happens to
// functions missing from the source.  / : the new
// preview and browser options are discoverable from --help.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const distIndex = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');
const help = (...args) => {
  const home = mkdtempSync(join(tmpdir(), 'sw-help-home-'));
  const result = spawnSync(process.execPath, [distIndex, ...args, '--help'], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, SOMEWHERE_CONFIG_DIR: join(home, '.somewhere'), CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1' },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.replace(/\s+/g, ' ');
};

test('deploy and promote help say both remove functions missing from the source', () => {
  const deploy = help('deploy');
  assert.match(deploy, /a full `somewhere deploy` REMOVES deployed functions that are not in this directory/);
  assert.match(deploy, /`somewhere promote` makes production exactly the preview the same way/);
  const promote = help('promote');
  assert.match(promote, /Production becomes exactly the preview: promote removes production functions the preview does not include and names each one/);
  assert.doesNotMatch(promote, /--prune/);
});

test('preview help lists --once and the link subcommand; browser help lists --close and --auth-user', () => {
  const preview = help('preview');
  assert.match(preview, /--once Sync once, print the preview link and promote command, and exit/);
  assert.match(preview, /link \[options\] Mint a fresh single-use link to the open preview/);
  const link = help('preview', 'link');
  assert.match(link, /--preview-session <id>/);
  const browser = help('browser');
  assert.match(browser, /--close <session>/);
  assert.match(browser, /--auth-user <email\|user_id>/);
  assert.match(browser, /end after 5 min idle or 10 min in total/);
  assert.match(browser, /--url only sets where a NEW session starts/);
});

test('test help distinguishes live work, saved results and preview targets', () => {
  const text = help('test');
  assert.match(text, /live app/i);
  assert.match(text, /write live data/i);
  assert.match(text, /run schedules/i);
  assert.match(text, /access_check.*GET \/v1\/deploy\/log/);
  assert.match(text, /--preview.*Playwright.*scripts.*external services/i);
  assert.doesNotMatch(text, /production is never touched/i);
});

test('mixed data projects can discover both exports', () => {
  const dump = help('db', 'dump');
  assert.match(dump, /one database/i);
  assert.match(dump, /--plane raw/);
  assert.match(dump, /--plane managed/);
  assert.doesNotMatch(dump, /every row/i);
});

test('manual and preview jobs distinguish production from external calls', () => {
  const manual = help('cron', 'run');
  assert.match(manual, /production.*disabled/i);
  assert.match(manual, /--preview/);
  assert.match(manual, /timeout.*(history|runs)/i);
  assert.match(help('preview', 'run-job'), /external.*(real|live)/i);
});

test('GitHub connection help covers committed files and retained handlers', () => {
  const connect = help('git', 'connect');
  assert.match(connect, /committed.*\.somewhereignore/);
  assert.match(connect, /function.*live/i);
});

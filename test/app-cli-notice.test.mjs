// An app keeps the CLI version it records until `somewhere upgrade`; a newer release is made visible once a day.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { appCliNotice } from '../dist/lib/app-cli-notice.js';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '../dist/index.js');
const VERSION = JSON.parse(readFileSync(join(here, '../package.json'), 'utf8')).version;
const [major, minor, patch] = VERSION.split('.').map(Number);
const NEXT = `${major}.${minor}.${patch + 1}`;
const root = mkdtempSync(join(tmpdir(), 'app-cli-notice-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
function app(files) {
  const dir = join(root, `app-${n++}`);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}
const recorded = (version) => ({ name: 'app', somewhere: { cli_version: version }, devDependencies: { '@somewhere-cloud/cli': version } });
const line = (from, to, then = ', then `npm install`') =>
  `This app is pinned to somewhere CLI ${from}; ${to} is out, and the docs describe it. To move: \`npx -y @somewhere-cloud/cli@latest upgrade\`${then}.`;

/** A config folder whose daily release lookup has just answered, and whose API and npm are unreachable. */
function config(latest) {
  const dir = join(root, `config-${n++}`);
  mkdirSync(dir);
  writeFileSync(join(dir, 'update-check.json'), JSON.stringify({ checkedAt: Date.now(), latest }));
  return dir;
}
function run(cwd, configDir, args, extra = {}) {
  const env = { ...process.env, SOMEWHERE_CONFIG_DIR: configDir, SOMEWHERE_API_URL: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_COLOR: '1' };
  for (const name of ['CI', 'SOMEWHERE_NO_NOTIFICATIONS', 'SOMEWHERE_PINNED_CLI', 'npm_command']) delete env[name];
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', env: { ...env, ...extra } });
}
const said = (result) => result.stderr.split('\n').filter((text) => /is out, and the docs/.test(text));

test('the recorded CLI says once a day that a patch release is out, on stderr beside clean --json', () => {
  const dir = app({ 'package.json': recorded(VERSION) });
  const settings = config(NEXT);
  const first = run(dir, settings, ['status', '--json']);
  assert.deepEqual(said(first), [line(VERSION, NEXT)]);
  assert.doesNotMatch(JSON.stringify(JSON.parse(first.stdout)), /is out/, 'stdout is the command\'s JSON alone');
  assert.deepEqual(said(run(dir, settings, ['status', '--json'])), [], 'the second call that day is silent');
  assert.deepEqual(said(run(app({ 'package.json': recorded(VERSION) }), settings, ['status'])), [line(VERSION, NEXT)], 'another app has its own day');
  assert.deepEqual(said(run(dir, config(NEXT), ['status'], { CI: '1' })), []);
  assert.deepEqual(said(run(dir, config(NEXT), ['status'], { SOMEWHERE_NO_NOTIFICATIONS: '1' })), []);
});

test('a newer CLI says the same line once when it hands the command to the recorded one', () => {
  const dir = app({
    'package.json': recorded('0.0.1'),
    'node_modules/@somewhere-cloud/cli/package.json': { name: '@somewhere-cloud/cli', version: '0.0.1', bin: { somewhere: 'run.js' } },
    'node_modules/@somewhere-cloud/cli/run.js': 'console.log(JSON.stringify(process.argv.slice(2)));',
  });
  const settings = config(VERSION);
  const first = run(dir, settings, ['status', '--json']);
  assert.deepEqual(JSON.parse(first.stdout), ['status', '--json'], 'the recorded CLI still runs the command');
  assert.equal(first.stderr, `${line('0.0.1', VERSION)}\n`);
  assert.equal(run(dir, settings, ['status', '--json']).stderr, '');
});

test('silent at the newest version, when the record is newer, and with no recorded version', () => {
  const quiet = (files, latest) => assert.deepEqual(said(run(app(files), config(latest), ['status'])), []);
  quiet({ 'package.json': recorded(VERSION) }, VERSION);
  quiet({ 'package.json': recorded(VERSION) }, '0.0.1');
  quiet({ '.somewhere.json': { project_id: 'p', name: 'p', subdomain: 'p', cli_version: NEXT } }, VERSION);
  quiet({ 'package.json': { name: 'app' } }, NEXT);
});

test('upgrade run by the recorded CLI names the newer release; its --json stays clean', () => {
  const dir = app({ 'package.json': recorded(VERSION) });
  const settings = config(NEXT);
  const human = run(dir, settings, ['upgrade']);
  assert.match(human.stdout, new RegExp(`already pinned to ${VERSION}`));
  assert.deepEqual(said(human), [line(VERSION, NEXT)]);
  const json = run(dir, settings, ['upgrade', '--json']);
  assert.deepEqual(JSON.parse(json.stdout).updated, []);
  assert.deepEqual(said(json), [line(VERSION, NEXT)], 'an upgrade that was asked for always answers');
  assert.deepEqual(said(run(dir, config(VERSION), ['upgrade'])), []);
});

test('upgrade still asks for npm install while the installed CLI is another version', () => {
  const installed = (version) => app({
    'package.json': recorded(VERSION),
    'node_modules/@somewhere-cloud/cli/package.json': { name: '@somewhere-cloud/cli', version },
  });
  assert.match(run(installed('0.0.1'), config(VERSION), ['upgrade']).stdout, new RegExp(`Run npm install to install ${VERSION} and its test kit`));
  assert.doesNotMatch(run(installed(VERSION), config(VERSION), ['upgrade']).stdout, /npm install/);
});

test('docs says it before its text, once', async () => {
  const dir = app({ 'package.json': recorded(VERSION) });
  const settings = config(NEXT);
  const first = run(dir, settings, ['docs', '--list']);
  assert.deepEqual(said(first), [line(VERSION, NEXT)]);
  assert.doesNotMatch(first.stderr, /These docs describe/);
  assert.deepEqual(said(run(dir, settings, ['docs', '--list'])), []);
});

test('again the next day; npm install only where package.json lists the CLI', () => {
  const dir = app({ '.somewhere.json': { project_id: 'p', name: 'p', subdomain: 'p', cli_version: VERSION } });
  const shownPath = join(root, 'shown.json');
  const day = 86_400_000;
  const notice = (now) => appCliNotice(dir, VERSION, NEXT, { shownPath, now: () => now, env: {} });
  assert.equal(notice(day), line(VERSION, NEXT, ''));
  assert.equal(notice(2 * day - 1), null);
  assert.equal(notice(2 * day), line(VERSION, NEXT, ''), 'again the next day');
});

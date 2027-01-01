import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const { lastRunWasScripts } = await import('../dist/lib/test-scripts.js');

function project(files) {
  const root = mkdtempSync(join(tmpdir(), 'sw-reruns-'));
  mkdirSync(join(root, 'tests'));
  writeFileSync(join(root, '.somewhere.json'), JSON.stringify({ project_id: 'project' }));
  writeFileSync(join(root, 'config.json'), JSON.stringify({ token: 'smt_stub' }));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, 'tests', name), body);
  return root;
}

function somewhere(root, args) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, 'test', ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, SOMEWHERE_CONFIG_DIR: root, SOMEWHERE_API_URL: 'http://127.0.0.1:1/v1', CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1' },
  });
  return { code: status, out: stdout + stderr };
}

test('a focused rerun stays on the selected failed scripts, project and target', () => {
  const fails = (name) => `console.log('ran ${name} ' + (process.env.SOMEWHERE_TEST_PREVIEW === '1' ? 'preview' : 'live')); process.exitCode = 1;`;
  const root = project({ 'a.mjs': fails('a'), 'b.cjs': fails('b'), 'pass.mjs': "console.log('ran pass');" });
  const run = (...args) => somewhere(root, args);
  const first = run('--preview', 'tests');
  assert.equal(first.code, 1, first.out);
  assert.match(first.out, /ran a preview/);
  assert.match(first.out, /ran b preview/);
  mkdirSync(join(root, 'tests/empty'));
  for (const args of [['--failed'], ['--preview', '--failed', 'tests/empty'], ['--preview', '--failed', 'tests/pass.mjs']]) {
    const refused = run(...args);
    assert.equal(refused.code, 1);
    assert.doesNotMatch(refused.out, /ran (a |b |pass)|▶/);
  }
  writeFileSync(join(root, 'tests/a.mjs'), "console.log('ran a fixed');");
  const only = run('--preview', '--failed', './tests/a.mjs');
  assert.equal(only.code, 0, only.out);
  assert.match(only.out, /ran a fixed/);
  assert.doesNotMatch(only.out, /ran b|ran pass/);
  const remaining = run('--preview', '--failed');
  assert.match(remaining.out, /ran b preview/);
  assert.doesNotMatch(remaining.out, /ran a|ran pass/);
  writeFileSync(join(root, '.somewhere.json'), JSON.stringify({ project_id: 'another-project' }));
  const relinked = run('--preview', '--failed');
  assert.equal(relinked.code, 1);
  assert.doesNotMatch(relinked.out, /ran b|▶/);
});

test('a bare --failed follows the last runner in a project that also has Playwright specs', () => {
  const root = project({ 'some test.mjs': 'process.exitCode = 1;', 'other.spec.ts': '' });
  const first = somewhere(root, ['--preview', 'tests/some test.mjs']);
  assert.equal(first.code, 1, first.out);
  assert.equal(lastRunWasScripts(root), true);
  writeFileSync(join(root, 'tests/some test.mjs'), "console.log('correct script');");
  const rerun = somewhere(root, ['--preview', '--failed']);
  assert.equal(rerun.code, 0, rerun.out);
  assert.match(rerun.out, /correct script/);
  writeFileSync(join(root, '.somewhere/tests/results.json'), '{}');
  assert.equal(lastRunWasScripts(root), false);
});

test('an empty named folder stops before any other tests run', () => {
  const root = project({ 'a.mjs': "console.log('unexpected script');", 'other.spec.ts': '' });
  mkdirSync(join(root, 'tests/empty'));
  const result = somewhere(root, ['tests/a.mjs', 'tests/empty']);
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /No tests in tests\/empty\. No tests ran\./);
  assert.doesNotMatch(result.out, /unexpected script|▶/);
});

import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { formatDeployTestsLine, deployTestStatus } from '../dist/lib/deploy-tests.js';
import { confirmedRelease } from '../dist/lib/test-reporter.js';
import { collectFiles } from '../dist/lib/files.js';
import { hasSpecFiles, listScripts } from '../dist/lib/test-scripts.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

test('a run is tied to one release only when start, fixtures and end agree', () => {
  assert.equal(confirmedRelease('rel_1', ['rel_1'], 'rel_2'), null, 'R1 at start, R2 at the end');
  assert.equal(confirmedRelease('rel_1', ['rel_1'], null), null, 'final lookup failed');
  assert.equal(confirmedRelease('rel_1', ['rel_1', 'rel_2'], 'rel_1'), null, 'a fixture saw another release');
  assert.equal(confirmedRelease('rel_1', ['rel_1'], 'rel_1'), 'rel_1');
});

test('deploy --test is passed only for the release it published, and never green when tests fail or skip', () => {
  assert.equal(deployTestStatus(0, { release: 'release changed during run', releaseConfirmed: false }, 'rel_1').status, 'failed');
  assert.equal(deployTestStatus(0, { release: 'rel_2', releaseConfirmed: true }, 'rel_1').status, 'failed');
  assert.equal(deployTestStatus(0, { release: 'rel_1', releaseConfirmed: true }, 'rel_1').status, 'passed');
  assert.equal(deployTestStatus(1, { release: 'rel_1', releaseConfirmed: true }, 'rel_1').status, 'failed');
  assert.match(formatDeployTestsLine({ status: 'failed', release: 'rel_1', results: { passed: 3, failed: 1 } }), /^The deploy is live\. Its tests FAILED: 1 failed, 3 passed/);
  assert.match(formatDeployTestsLine({ status: 'not_run', release: 'rel_1', reason: 'x' }), /^The deploy is live\. Its tests did NOT run: x/);
  assert.match(formatDeployTestsLine({ status: 'passed', release: 'rel_1', results: { passed: 2, skipped: 2 } }), /2 passed, 2 skipped \(a skipped test proves nothing\)/);
});

test('deploy publishes saved checks/*.json and no local runner picks them up', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sw-starter-checks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'checks'), { recursive: true });
  writeFileSync(join(root, 'checks/add-a-note.json'), JSON.stringify({ actions: [{ click: '[data-testid=note-save]' }], signed_in: true }));
  writeFileSync(join(root, 'index.html'), '<h1>app</h1>');
  assert.deepEqual(listScripts(root, []), []);
  const collected = collectFiles(root);
  assert.ok(collected.published.includes('checks/add-a-note.json'), 'deploy publishes checks/*.json');
  assert.deepEqual(collected.excluded.filter(e => e.path.startsWith('checks/')), []);
});

test('test --preview runs the starter script against the preview (SOMEWHERE_TEST_PREVIEW=1)', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'sw-preview-script-'));
  const cwd = join(sandbox, 'app');
  const config = join(sandbox, 'config');
  mkdirSync(join(cwd, 'tests'), { recursive: true });
  mkdirSync(config);
  writeFileSync(join(cwd, '.somewhere.json'), JSON.stringify({ project_id: 'fixture-project' }));
  writeFileSync(join(cwd, 'tests', 'starter.mjs'), 'console.log(`preview=${process.env.SOMEWHERE_TEST_PREVIEW}`);');
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, 'test', ...args], {
    cwd, encoding: 'utf8',
    env: { ...process.env, SOMEWHERE_CONFIG_DIR: config, SOMEWHERE_API_URL: 'http://127.0.0.1:9', CI: '1', SOMEWHERE_TEST_PREVIEW: '' },
  });
  const preview = run('--preview');
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  assert.match(preview.stdout, /preview=1/);
});

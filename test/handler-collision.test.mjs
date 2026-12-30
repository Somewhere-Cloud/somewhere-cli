import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectFiles } from '../dist/lib/files.js';
import { planPreviewSave } from '../dist/commands/dev.js';

function fixture(t, key) {
  const base = mkdtempSync(join(tmpdir(), 'sw-handler-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cwd = join(base, 'app');
  for (const file of [key, 'functions/' + key]) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), 'export default ' + JSON.stringify(file));
  }
  return { cwd, base };
}

for (const key of ['api/weather.ts', '_lib/model.js', '[slug].mjs']) {
  test('two sources refuse the same handler key ' + key, t => {
    const { cwd } = fixture(t, key);
    const message = key + ' and functions/' + key + ' both publish as ' + key;
    for (const options of [{}, { deployBlobs: true }, { readBinary: false }]) {
      assert.throws(() => collectFiles(cwd, options), e => e.message.includes(message));
    }
    writeFileSync(join(cwd, '.somewhereignore'), 'functions/\n');
    const selected = collectFiles(cwd);
    assert.deepEqual(selected.published, [key]);
    assert.equal(selected.functions[key], 'export default ' + JSON.stringify(key));
  });
}

test('test helpers stay out until explicitly included', t => {
  const { cwd } = fixture(t, 'api/weather.test.ts');
  assert.deepEqual(collectFiles(cwd).published, []);
  const include = ['functions/api/weather.test.ts'];
  assert.deepEqual(collectFiles(cwd, { include }).published, include);
  assert.throws(() => collectFiles(cwd, { include: [...include, 'api/weather.test.ts'] }), /both publish/);
});

test('deploy and check refuse ambiguous handlers before upload in JSON mode', t => {
  const { cwd, base } = fixture(t, 'api/weather.ts');
  const cli = fileURLToPath(new URL('../bin/somewhere.js', import.meta.url));
  const url = 'http://127.0.0.1:1';
  for (const args of [['deploy-check'], ['deploy', '--dry-run'], ['deploy']]) {
    const result = spawnSync(process.execPath, [cli, ...args, '--json'], {
      cwd, encoding: 'utf8', timeout: 10000, env: { ...process.env, HOME: base, USERPROFILE: base,
        SOMEWHERE_CONFIG_DIR: join(base, 'config'), CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1',
        SOMEWHERE_API_URL: url + '/v1', SOMEWHERE_MCP_URL: url + '/mcp', SOMEWHERE_RUNNER_URL: url },
    });
    assert.equal(result.status, 1, result.stderr);
    const response = JSON.parse(result.stdout);
    assert.equal(response.ok, false);
    assert.match(JSON.stringify(response), /api\/weather.ts and functions\/api\/weather.ts both publish as api\/weather.ts/);
  }
});

test('watch holds a conflicting save and never deletes the original when the new file is removed', t => {
  const key = 'api/weather.ts', alias = 'functions/' + key;
  const { cwd } = fixture(t, key);
  writeFileSync(join(cwd, 'index.html'), '<html></html>');
  const inPreview = new Set([key]);
  const queue = { pendingChanged: new Set([alias, 'index.html']), pendingDeleted: new Set(), heldChanged: new Set(), heldDeleted: new Set() };
  assert.equal(planPreviewSave(cwd, queue, inPreview).action, 'refuse');
  queue.pendingDeleted.add(alias);
  assert.deepEqual(planPreviewSave(cwd, queue, inPreview), { action: 'send', upload: ['index.html'], deleted: [] });
  queue.pendingChanged.add(alias);
  queue.pendingDeleted.add(key);
  assert.deepEqual(planPreviewSave(cwd, queue, inPreview), { action: 'send', upload: [alias], deleted: [key] });
});

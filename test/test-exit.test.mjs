import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// After a test kit's summary line the script ends (tsk_68b0c27e): a script that ends normally is untouched;
// one held open by something it opened (here a listening socket standing in for a Playwright browser) gets one
// line and exits with the code the kit set, shortly after.
const helper = fileURLToPath(new URL('../dist/lib/test-exit.js', import.meta.url));
const run = (body) => {
  const started = Date.now();
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `import { endFinishedScript } from ${JSON.stringify(helper)};\n${body}`],
    { encoding: 'utf8', timeout: 20_000 });
  return { ...child, ms: Date.now() - started };
};

test('a finished script that holds nothing open exits at once, with no line', () => {
  const r = run("process.exitCode = 1; endFinishedScript('app.done()'); console.log('summary');");
  assert.equal(r.status, 1);
  assert.equal(r.stderr, '');
  assert.ok(r.ms < 1500, `took ${r.ms} ms`);
});

test('a finished script held open by what it opened gets one line and the kit\'s exit code', () => {
  const r = run("import { createServer } from 'node:net';\n"
    + "createServer().listen(0, '127.0.0.1');\n"
    + "process.exitCode = 2; endFinishedScript('app.finish()'); console.log('summary');");
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /^The test finished, but something the script opened is still open, .*Playwright browser.*before app\.finish\(\)\. Ending the process now\.\n$/);
  assert.ok(r.ms >= 1400 && r.ms < 10_000, `took ${r.ms} ms`);
});

test('a script that passed and is held open exits 0', () => {
  const r = run("setInterval(() => {}, 1000); process.exitCode = 0; endFinishedScript('app.done()');");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /before app\.done\(\)/);
});

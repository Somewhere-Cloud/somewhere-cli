import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assertJsonFields } from './json-fields.mjs';

const { splitManifests } = await import('../dist/lib/app-test.js');
const { expandScriptFolders, hasSpecFiles, listScripts, runScripts, describeScriptResults, recordScriptResults, lastFailedScripts } = await import('../dist/lib/test-scripts.js');

function project(files) {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'sw-test-scripts-'));
  for (const [path, body] of Object.entries(files)) { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), body); }
  return root;
}

test('somewhere test with no specs runs every tests/*.mjs and *.cjs script and reports failures first, one line each', async () => {
  const root = project({
    'tests/app-check.mjs': "console.log('PASS the signed-in page shows the account');\n",
    'tests/e2e.cjs': "console.log('PASS sign up'); console.log('FAIL owner adds a member - member-error never appeared'); process.exit(1);\n",
    'tests/helper.json': '{}',
  });
  assert.equal(hasSpecFiles(root), false);
  const scripts = listScripts(root, []);
  assert.deepEqual(scripts, ['tests/app-check.mjs', 'tests/e2e.cjs']);
  const results = await runScripts(root, scripts, [], process.env);
  const lines = describeScriptResults(results);
  assert.deepEqual(lines, [
    'FAIL tests/e2e.cjs: owner adds a member - member-error never appeared',
    'PASS tests/app-check.mjs',
    // These scripts hand over no checks of their own: the summary counts scripts, not checks.
    'FAILED: 1 of 2 scripts',
    'Next: if the app changed, run npx @somewhere-cloud/cli deploy first. Rerun failed scripts with npx @somewhere-cloud/cli test --failed',
  ]);
  recordScriptResults(root, results, false);
  assert.deepEqual(lastFailedScripts(root), ['tests/e2e.cjs'], '--failed reruns only the failed script');
  const passing = describeScriptResults(results.map((result) => ({ ...result, ok: true, exitCode: 0, reason: null })));
  assert.equal(passing.at(-1), 'PASSED: 2 scripts');
});

test('after a preview run the next step names preview, never deploy, and the rerun stays on the preview', async () => {
  const cli = 'npx @somewhere-cloud/cli';
  const previewEnv = { ...process.env, SOMEWHERE_TEST_PREVIEW: '1' };
  const next = async (files, env) => {
    const root = project(files);
    const lines = describeScriptResults(await runScripts(root, listScripts(root, []), [], env));
    return lines.find((line) => line.startsWith('Next: '));
  };
  const onPreview = `Next: if the app changed, run ${cli} preview first. Rerun failed scripts with ${cli} test --preview --failed`;
  const onLive = `Next: if the app changed, run ${cli} deploy first. Rerun failed scripts with ${cli} test --failed`;
  const fails = "console.log('FAIL the note is saved'); process.exit(1);\n";
  // What a script using either kit hands over; `preview` says what it tested.
  const says = (preview, checks) => `require('node:fs').writeFileSync(process.env.SW_TEST_REPORT, ${JSON.stringify(JSON.stringify({ from: 'x', leftBehind: [], preview, checks }))}); process.exitCode = ${checks.length ? 1 : 0};\n`;
  const failed = [{ name: 'the note is saved', ok: false, error: 'HTTP 500' }];

  assert.equal(await next({ 'tests/a.mjs': fails }, previewEnv), onPreview, 'started with --preview');
  assert.equal(await next({ 'tests/a.cjs': says(true, failed) }, process.env), onPreview, 'the script chose its preview itself');
  assert.equal(await next({ 'tests/a.cjs': says(false, failed) }, previewEnv), onLive, 'the script says it tested the live app');
  assert.equal(await next({ 'tests/a.mjs': fails }, process.env), onLive);
  const mixed = project({ 'tests/a.cjs': says(true, failed), 'tests/b.cjs': says(false, failed) });
  const both = await runScripts(mixed, listScripts(mixed, []), [], process.env);
  assert.deepEqual(describeScriptResults(both).filter((line) => line.startsWith('Next: ')), [onPreview, onLive]);
  recordScriptResults(mixed, both, false, 'project');
  assert.deepEqual(lastFailedScripts(mixed, 'project', true, []), ['tests/a.cjs']);
  assert.deepEqual(lastFailedScripts(mixed, 'project', false, []), ['tests/b.cjs']);
  assert.equal(await next({ 'tests/a.cjs': says(true, []) }, process.env), `Next: fix the error in the script's output, then run ${cli} test --preview again.`);
  assert.equal(await next({ 'tests/a.mjs': "console.error('icudtl.dat not found'); process.exit(1);\n" }, previewEnv),
    `Next: give the browser access as the FAIL line says. Rerun failed scripts with ${cli} test --preview --failed`);
});

test('somewhere test --json over scripts prints one JSON line with the listed fields', () => {
  const root = project({
    '.somewhere.json': JSON.stringify({ project_id: 'proj_tj', name: 'tj', subdomain: 'tj' }),
    'tests/a.mjs': "console.log('PASS ok');\n",
  });
  const config = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'sw-test-scripts-config-'));
  writeFileSync(join(config, 'config.json'), JSON.stringify({ token: 'smt_scripts', user: { email: 'scripts@example.com' } }));
  // The platform is unreachable: only the background reference-check note needs it, and it is said on stderr.
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../dist/index.js', import.meta.url)), 'test', 'tests/a.mjs', '--json'], {
    cwd: root, encoding: 'utf8',
    env: { ...process.env, SOMEWHERE_CONFIG_DIR: config, SOMEWHERE_API_URL: 'http://127.0.0.1:1/v1', CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1' },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const answer = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assertJsonFields('somewhere test --json (scripts)', answer);
  assert.deepEqual([answer.passed, answer.failed], [1, 0]);
});

test('a project with specs keeps the spec runner; an empty tests/ says what to add', () => {
  assert.equal(hasSpecFiles(project({ 'tests/team.spec.ts': '' })), true);
  assert.match(describeScriptResults([])[0], /^No tests found: add a Playwright script as tests\/<name>\.mjs or \.cjs/);
});

test('the CLI prints a handed-over failure in full, with short passes and the result path', async () => {
  const report = (checks) => `require('node:fs').writeFileSync(process.env.SW_TEST_REPORT, JSON.stringify({ checks: ${JSON.stringify('CHECKS')}, resultFile: '.somewhere/app-check.json' }));\n`.replace('"CHECKS"', JSON.stringify(checks));
  const passing = project({ 'tests/app-check.cjs': report([{ name: 'the signed-in page shows the account', ok: true }, { name: 'sign out, then sign back in', ok: true }, { name: 'at phone width nothing scrolls sideways', ok: true }]) });
  const ok = describeScriptResults(await runScripts(passing, listScripts(passing, []), [], process.env));
  assert.deepEqual(ok, ['PASS the signed-in page shows the account', 'PASS sign out, then sign back in', 'PASS at phone width nothing scrolls sideways', 'PASSED: 3 checks in 1 script']);
  assert.match(describeScriptResults(await runScripts(passing, listScripts(passing, []), [], process.env), { verbose: true }).at(-1), /^Full result: \.somewhere\/app-check\.json$/);
  const failing = project({ 'tests/app-check.cjs': report([
    { name: 'sign up', ok: true },
    { name: 'owner adds a member', ok: false, error: 'member-error never appeared\npage 1: …',
      failure: { expected: 'The member is listed.', happened: 'The app refused the invite.', step: 'Send the invitation', evidence: 'HTTP 403' } },
    { name: 'edit the member', ok: false, skipped: 'prerequisite', error: 'Requires “owner adds a member”, which did not pass.' },
  ]) + 'process.exitCode = 1;\n' });
  assert.deepEqual(describeScriptResults(await runScripts(failing, listScripts(failing, []), [], process.env)), [
    'FAIL owner adds a member',
    '  Expected: The member is listed.',
    '  Happened: The app refused the invite.',
    '  Step: Send the invitation',
    '  Evidence: HTTP 403',
    'PASS sign up',
    'SKIPPED edit the member: Requires “owner adds a member”, which did not pass.',
    'FAILED: 1 of 3 checks in 1 script (1 skipped)',
    'Next: if the app changed, run npx @somewhere-cloud/cli deploy first. Rerun failed scripts with npx @somewhere-cloud/cli test --failed',
    'Full result: .somewhere/app-check.json',
  ]);
});

test('a crashed script names its real error, never a stack-frame marker; a browser crash says so', async () => {
  const { failureReason } = await import('../dist/lib/test-scripts.js');
  const node = [
    'Warning: Detected unsettled top-level await at file:///p/tests/app-check.mjs:16',
    'const [ana, ben] = await Promise.all([person(), person()]);',
    '                   ^',
    '',
    'file:///p/node_modules/@somewhere-cloud/cli/dist/lib/form-auth.js:122',
    '        throw new StepError(`${name} failed`);',
    '              ^',
    '',
    'StepError: signUp: the browser stopped (it crashed or was closed) before this step finished, so this is not an app error.',
    '    at step (file:///p/form-auth.js:122:15)',
    '',
    'Node.js v26.13.0',
  ].join('\n');
  assert.equal(failureReason(node), 'StepError: signUp: the browser stopped (it crashed or was closed) before this step finished, so this is not an app error.');
  assert.match(failureReason('[err] icudtl.dat not found in bundle\n[err] GPU process isn\'t usable. Goodbye.\n          ^\n'), /^the browser could not read its own files/);
  // A script that ends while an await never finishes: Node prints only a warning and the source line.
  assert.equal(failureReason('PASS first check\nWarning: Detected unsettled top-level await at file:///p/tests/app-check.mjs:2\nconst page = await new Promise(() => {});\n             ^\n\n\n'),
    'the script ended while still waiting at app-check.mjs:2: that await never finished');
  // A script whose checks all passed but whose cleanup failed: the done() line, not a PASS line named "... refused".
  assert.equal(failureReason('PASS mood 6 refused\nPASS export lacks heron\n2 passed, 0 failed. Could not confirm cleanup of test users a, b (HTTP 409 NOT_A_TEST_IDENTITY: Nothing was deleted.).'),
    '2 passed, 0 failed. Could not confirm cleanup of test users a, b (HTTP 409 NOT_A_TEST_IDENTITY: Nothing was deleted.).');
});

test('a browser that cannot read its own files is named, with what to do, and its log stays off the screen', async () => {
  const root = project({ 'tests/app-check.mjs': `
    if (!/pw:browser/.test(process.env.DEBUG ?? '')) { console.log('FAIL the runner did not turn the browser log on'); process.exit(1); }
    console.error('2026-11-15T21:52:19.297Z pw:browser [pid=1][err] ERROR:icu_util.cc(188)] icudtl.dat not found in bundle');
    console.error('2026-11-15T21:52:19.476Z pw:browser [pid=1][err] FATAL:gpu_data_manager_impl_private.cc(385)] GPU process isn\\'t usable. Goodbye.');
    console.error('StepError: signUp: the browser stopped (it crashed or was closed) before this step finished, so this is not an app error.');
    process.exit(1);
  ` });
  const results = await runScripts(root, listScripts(root, []), [], { ...process.env, DEBUG: '' });
  assert.equal(results[0].browserCrashed, true);
  const lines = describeScriptResults(results);
  assert.ok(lines.includes('Next: give the browser access as the FAIL line says. Rerun failed scripts with npx @somewhere-cloud/cli test --failed'), lines.join('\n'));
  assert.match(lines[0], /^FAIL tests\/app-check\.mjs: the browser could not read its own files .* On macOS this is the disk-access permission for the volume it is on: give the app that runs this command access to removable volumes .*, or start it as node node_modules\/@somewhere-cloud\/cli\/bin\/somewhere\.js test\.$/);
});

test('a platform hint cannot hide the error that caused a script to fail', async () => {
  const root = project({ 'tests/app-check.cjs': `
    class CliApiError extends Error { name = 'CliApiError'; }
    const error = new CliApiError('The platform refused the inbox request.');
    error.hint = 'Usage details: read the troubleshooting guide. Platform bug reports: contact support.';
    throw error;
  ` });
  const results = await runScripts(root, listScripts(root, []), [], process.env);
  assert.equal(describeScriptResults(results)[0], 'FAIL tests/app-check.cjs: CliApiError: The platform refused the inbox request.');
});

test('a skipped check never reads as a pass: the summary names it and why', () => {
  const lines = describeScriptResults([{
    script: 'tests/app-check.mjs', ok: false, exitCode: 1, ms: 1, reason: null,
    checks: [
      { name: 'the sign-in page loads', ok: true },
      { name: 'a note stays private to its owner', ok: false, skipped: 'prerequisite', error: 'Requires “sign up through the app”, which did not pass.' },
    ],
  }]);
  assert.deepEqual(lines, [
    'PASS the sign-in page loads',
    'SKIPPED a note stays private to its owner: Requires “sign up through the app”, which did not pass.',
    'NOT ALL CHECKED: 1 passed, 1 skipped in 1 script. A skipped check proves nothing: “a note stays private to its owner” (Requires “sign up through the app”, which did not pass).',
  ]);
  assert.ok(!lines.some((line) => /^PASSED/.test(line)));
});

test('installing test tools changes only package manifests, which never force a redeploy', () => {
  assert.deepEqual(splitManifests(['package-lock.json', 'package.json', 'src/App.tsx']), { app: ['src/App.tsx'], manifests: ['package-lock.json', 'package.json'] });
  assert.deepEqual(splitManifests(['package-lock.json', 'package.json']).app, []);
});

test('a named folder runs every .mjs and .cjs script in it, in name order, with no shell wildcard', () => {
  const root = mkdtempSync(join(tmpdir(), 'sw-script-folder-'));
  mkdirSync(join(root, 'tests', 'nested'), { recursive: true });
  for (const name of ['starter.mjs', 'billing.mjs', 'legacy.cjs', 'notes.md', 'flow.spec.ts']) writeFileSync(join(root, 'tests', name), '');
  writeFileSync(join(root, 'tests', 'nested', 'deep.mjs'), '');
  assert.deepEqual(expandScriptFolders(root, ['tests']), [join('tests', 'billing.mjs'), join('tests', 'legacy.cjs'), join('tests', 'starter.mjs')]);
  // A named file stays as named; a missing path is left for the runner to refuse.
  assert.deepEqual(expandScriptFolders(root, ['tests/billing.mjs', 'tests/missing.mjs']), ['tests/billing.mjs', 'tests/missing.mjs']);
});

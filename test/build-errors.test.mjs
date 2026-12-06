import test from 'node:test';
import assert from 'node:assert/strict';
import { localCodeFrame, isBuildError, buildErrorSummary, renderBuildError } from '../dist/lib/build-errors.js';
import { CliApiError, responseRefusal } from '../dist/lib/client.js';
import { platformToolErrorFromText } from '../dist/lib/platform-tools.js';

const SRC = ['const a = 1;', 'const b = 2;', 'const c = ;', 'const d = 4;', 'const e = 5;'].join('\n');

test('localCodeFrame shows line ±2 with caret at column', () => {
  const frame = localCodeFrame(SRC, 3, 11);
  // eslint-disable-next-line no-control-regex
  const plain = frame.replace(/\[[0-9;]*m/g, '');
  assert.match(plain, />\s+3 \| const c = ;/);
  assert.match(plain, /1 \| const a = 1;/);
  assert.match(plain, /5 \| const e = 5;/);
  const caretLine = plain.split('\n').find((l) => l.includes('^'));
  assert.ok(caretLine, 'caret line present');
  assert.equal(caretLine.indexOf('^'), caretLine.indexOf('|') + 1 + 11);
});

test('localCodeFrame out-of-range line returns empty', () => {
  assert.equal(localCodeFrame(SRC, 99), '');
  assert.equal(localCodeFrame(SRC, 0), '');
});

test('isBuildError requires code + data', () => {
  assert.ok(isBuildError(new CliApiError('BUILD_ERROR', 'm', 400, { file: 'a.ts' })));
  assert.ok(!isBuildError(new CliApiError('BUILD_ERROR', 'm', 400)));
  assert.ok(!isBuildError(new CliApiError('VALIDATION_ERROR', 'm', 400, {})));
  assert.ok(!isBuildError(new Error('m')));
});

test('buildErrorSummary prefers first structured error', () => {
  const err = new CliApiError('BUILD_ERROR', 'long server message', 400, {
    errors: [{ file: 'src/App.tsx', line: 12, column: 3, message: 'Unexpected token' }],
  });
  assert.equal(buildErrorSummary(err), 'src/App.tsx:12:3 — Unexpected token');
});

test('parseBundleErrorText extracts esbuild diagnostics', async () => {
  const { parseBundleErrorText } = await import('../dist/lib/build-errors.js');
  const text = '✗ Build failed with 2 errors:\nsrc/App.tsx:2:18: ERROR: Unexpected ";"\nsrc/other.ts:5:0: ERROR: Could not resolve "./gone"';
  const parsed = parseBundleErrorText(text);
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0], { file: 'src/App.tsx', line: 2, column: 19, message: 'Unexpected ";"' });
  assert.equal(parsed[1].file, 'src/other.ts');
});

test('build refusal prints CLI commands and the request reference', (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const warn = t.mock.method(console, 'error', () => {});
  const hint = "Usage details: docs({ topic: 'deploy' }). Platform bug reports: support_ticket({ message }) returns a ticket_id, and support_ticket({ ticket_id }) returns its response.";
  const body = { error: 'BUILD_ERROR', message: 'Build failed.', data: { file: 'api/broken.ts', line: 2, column: 28, error: 'Could not resolve a fixture import' }, hint };
  const headers = { 'x-request-id': 'fixture-request-id', 'x-trace-id': 'fixture-trace-id' };
  const refusal = responseRefusal(400, JSON.stringify(body), (name) => headers[name]);
  assert.equal(renderBuildError(refusal, process.cwd()), true);
  const output = [...log.mock.calls, ...warn.mock.calls].flatMap(call => call.arguments).join('\n');
  assert.match(output, /somewhere docs deploy/);
  assert.match(output, /somewhere call support_ticket/);
  assert.match(output, /request fixture-request-id · trace fixture-trace-id/);
  assert.doesNotMatch(output, /(?:docs|support_ticket)\(\{/);
});

test('generic REST and connector refusals both translate advice at the CLI boundary', () => {
  const body = {
    error: 'FORBIDDEN', message: "See docs({ topic: 'sw.auth', section: 'sign-in' }).",
    hint: 'Platform bug reports: support_ticket({ message }). App feedback: feedback({ project_id, message }).',
  };
  const text = JSON.stringify(body);
  const rest = responseRefusal(403, text, () => null);
  const tool = platformToolErrorFromText('feedback', text);
  assert.match(rest.message, /somewhere docs sw.auth --section sign-in/);
  assert.match(tool.message, /somewhere docs sw.auth --section sign-in/);
  assert.match(rest.hint, /somewhere call support_ticket/);
  assert.match(rest.hint, /somewhere feedback submit/);
  assert.equal(tool.hint, rest.hint);
});

test('a build error prints what the platform said beyond the heading and frame (tsk_268a1696)', (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const warn = t.mock.method(console, 'error', () => {});
  const frame = "> 1 | export { somewhereAuth as default } from '@somewhere-cloud/sdk/server';\n    |                                          ^";
  const hint = '"@somewhere-cloud/sdk/server" could not be found: "@somewhere-cloud/sdk" is not listed in package.json. Add "@somewhere-cloud/sdk": "0.14.6" under dependencies in package.json, run npm install so package-lock.json matches, and deploy again.';
  const message = `Build failed — api/auth/[...path].ts:1:42 — Could not resolve "@somewhere-cloud/sdk/server"\n\n${frame}\n\n(+1 more build error — see data.errors)\n\n${hint}\n\nThe build stops at this error; a deploy with it fixed can succeed. Nothing from this deploy is live.`;
  const err = new CliApiError('BUILD_ERROR', message, 400, {
    file: 'api/auth/[...path].ts', line: 1, column: 42, error: 'Could not resolve "@somewhere-cloud/sdk/server"', frame,
    errors: [{ file: 'api/auth/[...path].ts', line: 1, column: 42, message: 'Could not resolve "@somewhere-cloud/sdk/server"' }, { file: 'api/b.ts', line: 1, message: 'other' }],
  });
  assert.equal(renderBuildError(err, process.cwd()), true);
  // eslint-disable-next-line no-control-regex
  const output = [...log.mock.calls, ...warn.mock.calls].flatMap(call => call.arguments).join('\n').replace(/\[[0-9;]*m/g, '');
  assert.ok(output.includes(hint), output);
  assert.ok(output.includes('Nothing from this deploy is live. [BUILD_ERROR, HTTP 400]'), output);
  assert.equal(output.split('Build failed').length, 2, 'the heading is printed once');
  assert.ok(!output.includes('more build error — see data.errors'), output);
});

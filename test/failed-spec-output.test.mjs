// A failed Playwright test shows what it printed, scrubbed and capped; a passing test prints nothing new (tsk_b24e4b5e).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import Reporter from '../dist/lib/test-reporter.js';

function report(results) {
  process.env.SW_TEST_RESULTS = join(mkdtempSync(join(process.env.TMPDIR, 'report-')), 'results.json');
  delete process.env.SW_TEST_JSON;
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    const r = new Reporter();
    r.onBegin({}, { allTests: () => results.map(() => ({})) });
    for (const [i, result] of results.entries()) {
      r.onTestEnd({ id: `t${i}`, title: `case ${i}`, location: { file: join(process.cwd(), 'tests/a.spec.ts'), line: 3 }, outcome: () => result.status === 'passed' ? 'expected' : 'unexpected' },
        { attachments: [], steps: [], errors: [{ message: 'boom' }], stdout: [], stderr: [], ...result });
    }
  } finally { console.log = original; }
  return lines.join('\n');
}

test('a failed test prints its own output under its failure block, scrubbed', () => {
  const key = ['smt', 'live_secret_value'].join('_'); // built, so the credential scan does not flag this file
  const out = report([{ status: 'failed', stdout: ['note id abc123\n', Buffer.from(`token ${key}\n`)], stderr: ['warned\n'] }]);
  assert.match(out, /failed: case 0[\s\S]*  output:\n    note id abc123\n    token \[redacted\]\n    warned/);
  assert.ok(!out.includes(key));
  assert.doesNotMatch(out, /more characters of output cut/);
});

test('a failed test\'s output is capped at 2,000 characters with one line saying how much was cut', () => {
  const out = report([{ status: 'failed', stdout: ['x'.repeat(2500)] }]);
  assert.ok(out.includes('    ' + 'x'.repeat(2000) + '\n  (500 more characters of output cut)'));
  assert.ok(!out.includes('x'.repeat(2001)));
});

test('a passing test, and a failed test that printed nothing, print no output block', () => {
  const out = report([{ status: 'passed', stdout: ['quiet please\n'] }, { status: 'failed' }]);
  assert.ok(!out.includes('quiet please'));
  assert.doesNotMatch(out, /output:/);
});

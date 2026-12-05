import test from 'node:test';
import assert from 'node:assert/strict';
import { attentionItems, formatNeedsAttention } from '../dist/lib/needs-attention.js';
import { formatChecksReport } from '../dist/lib/deploy-checks.js';

test('needs attention: nothing when all is well or the platform sends no list', () => {
  assert.deepEqual(formatNeedsAttention(attentionItems({ needs_attention: { since: null, items: [] } })), []);
  assert.deepEqual(attentionItems({}), []);
  assert.deepEqual(attentionItems({ needs_attention: { items: [{ kind: 'x' }, 'bad', null] } }), []);
});

test('needs attention: each line, the command that shows more, and rollback only when the platform offers it', () => {
  const lines = formatNeedsAttention(attentionItems({ needs_attention: { items: [
    { kind: 'cron_failing', line: 'Scheduled job "heartbeat" failed its last 2 runs in a row (JOB_HANDLER_FAILED).', command: 'somewhere cron runs heartbeat', rollback: 'somewhere rollback p1 --yes' },
    { kind: 'setting_missing', line: 'The live code reads the server setting QUOTE_API_KEY, and it is not set.', command: 'somewhere env set QUOTE_API_KEY --stdin --private --scope prod --project p1' },
    { kind: 'unread', line: 'The error log could not be read just now, so this list may be missing something.', command: null },
  ] } }));
  assert.deepEqual(lines, [
    'Needs attention:',
    '  ! Scheduled job "heartbeat" failed its last 2 runs in a row (JOB_HANDLER_FAILED).',
    '    More: somewhere cron runs heartbeat',
    '    Roll back (the live release is the likely cause): somewhere rollback p1 --yes',
    '  ! The live code reads the server setting QUOTE_API_KEY, and it is not set.',
    '    More: somewhere env set QUOTE_API_KEY --stdin --private --scope prod --project p1',
    '  ! The error log could not be read just now, so this list may be missing something.',
  ]);
});

test('a failing smoke check prints its way back when the check names a working version', () => {
  const failing = {
    status: 'checked', sentence: 'x', passed: false,
    checks: [{ name: 'Browser navigation to / signed out on desktop', as: 'signed_out', method: 'flow', path: '/', status: 0, pass: false, outcome: 'failed',
      detail: "a page threw an error on a computer: Cannot read properties of undefined (reading 'title')" }],
    go_back: { cli: 'somewhere restore 6 --project p1 --yes' },
  };
  const out = formatChecksReport(failing).join('\n');
  assert.match(out, /a page threw an error on a computer: Cannot read properties of undefined \(reading 'title'\)/);
  assert.match(out, /Roll back \(the live release is the likely cause\): somewhere restore 6 --project p1 --yes/);
  const passing = { ...failing, passed: true, checks: [{ ...failing.checks[0], pass: true, outcome: 'passed' }] };
  assert.doesNotMatch(formatChecksReport(passing).join('\n'), /Roll back/);
});

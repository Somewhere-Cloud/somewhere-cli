// tsk_cb60d932 — `cron estimate` asks the platform how a schedule change moves scheduled starts, without saving.
// These pin the two things the client itself decides: which proposal it may send (refused locally before any
// request otherwise), and that its summary never reads a known change for one schedule as a known total, or an
// advisory refusal as a saved change. The numbers and rules are the platform's; no request is made here.
import assert from 'node:assert/strict';
import test from 'node:test';

import { cronEstimateAnswer, cronEstimateLines, cronEstimateProposal } from '../dist/commands/cron.js';

test('estimate sends one well-formed proposal and refuses unusable options before any request', () => {
  assert.deepEqual(cronEstimateProposal('*/15 * * * 1-5', { timezone: 'America/Chicago' }, 'harbor-log'),
    { kind: 'create', project_id: 'harbor-log', schedule: '*/15 * * * 1-5', timezone: 'America/Chicago' });
  assert.deepEqual(cronEstimateProposal('0 * * * *', { disable: true }, 'p'),
    { kind: 'create', project_id: 'p', schedule: '0 * * * *', enabled: false });
  // An edit sends only what was given.
  assert.deepEqual(cronEstimateProposal(undefined, { edit: 'cron_1', enable: true }, 'p'),
    { kind: 'edit', project_id: 'p', cron_id: 'cron_1', enabled: true });

  for (const [schedule, opts, why] of [
    [undefined, { edit: '', enable: true }, /--edit needs the cron ID/],
    [undefined, { edit: '  ', enable: true }, /--edit needs the cron ID/],
    [undefined, { edit: 'cron_1' }, /Say what the edit changes/],
    [undefined, {}, /Pass the schedule to estimate/],
    ['0 * * * *', { enable: true, disable: true }, /--enable or --disable, not both/],
    [undefined, { edit: 'cron_1', enable: true, disable: true }, /--enable or --disable, not both/],
  ]) {
    assert.throws(() => cronEstimateProposal(schedule, opts, 'p'), (err) => err.message.startsWith('USAGE_ERROR: ') && why.test(err.message));
  }
});

const answer = (overrides) => ({
  advisory: true,
  window_start: '2027-01-04T06:07:00.000Z',
  window_end: '2027-02-03T06:07:00.000Z',
  scope: 'account',
  rules: 'pass',
  refusals: [],
  not_checked: ['handler', 'payload', 'preview_context', 'checks_when_saved'],
  unknown: [],
  reactivates: true,
  reversible: true,
  target: {
    project_id: 'p', cron_id: 'cron_1',
    before: { schedule: '*/15 * * * 1-5', timezone: 'America/Chicago', enabled: false, starts: 0 },
    after: { schedule: '*/15 * * * 1-5', timezone: 'America/Chicago', enabled: true, starts: 2112 },
    change: 2112, starts_once_deployed: null,
  },
  totals: { before: 528, after: 2640, complete: true, limited_by: null },
  alternative: null,
  explanation: 'This edit turns the schedule on. This adds about 2,112 schedule starts over the next 30 days.',
  ...overrides,
});

test('a known change for one schedule is never shown as a known total, and a refusal never as a saved change', () => {
  const known = cronEstimateLines(cronEstimateAnswer(answer({})), { project: 'p' }).join('\n');
  assert.match(known, /^Estimate only: nothing was saved and no schedule changed\./);
  assert.match(known, /All schedules across the apps you own: 528 → 2,640 starts/);

  // The misleading reading: totals the platform could not count, beside a change it could.
  const partial = cronEstimateLines(cronEstimateAnswer(answer({
    totals: { before: null, after: null, complete: false, limited_by: 'unforecastable' },
  })), { project: 'p' }).join('\n');
  assert.match(partial, /This schedule: \+2,112 starts/);
  assert.match(partial, /All schedules across the apps you own: unknown \(a schedule here whose starts cannot be counted\); the change for this schedule above is still known/);
  assert.doesNotMatch(partial, /528|2,640/);

  // A refused proposal is an advisory answer: it says so first and claims no change.
  const refused = cronEstimateLines(cronEstimateAnswer(answer({
    rules: 'fail',
    refusals: [{ code: 'CRON_SCHEDULE_TOO_FREQUENT', message: 'Too frequent.' }],
    target: { project_id: 'p', cron_id: null, before: null, after: null, change: 0, starts_once_deployed: null },
    totals: { before: 528, after: 528, complete: true, limited_by: null },
    explanation: 'Too frequent. Saving this would not add the schedule.',
  })), { project: 'p' }).join('\n');
  assert.match(refused, /^Estimate only: as proposed, this change would be refused\. Nothing was saved\./);
  assert.match(refused, /Rules checked here: fail \(CRON_SCHEDULE_TOO_FREQUENT\)/);
  assert.match(refused, /Proposed: refused, so this schedule would stay as it is/);

  // Anything that is not the platform's estimate is an error, not an empty estimate.
  assert.throws(() => cronEstimateAnswer({ ok: true, data: { id: 'cron_1' } }), /unexpected shape\. Nothing was saved\./);
});

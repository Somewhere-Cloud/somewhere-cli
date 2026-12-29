import { printPreviewScheduleTest } from '../lib/test-preview-job.js';
import { cliInvocation } from '../lib/cli-invocation.js';
import { Command } from 'commander';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApiClient, CliApiError } from '../lib/client.js';
import { getToken, loadProjectConfig } from '../lib/config.js';
import { shellQuote } from '../lib/next-actions.js';
import { callPlatformTool } from '../lib/platform-tools.js';
import { readAttentionItems, rollbackLine } from '../lib/needs-attention.js';
import { jobPollDelay } from '../lib/poll-delay.js';
import { previewToolClient } from '../lib/preview-credential.js';
import { folderPreviewTool, previewCurrentVersion, waitForPreviewJob } from '../lib/preview-jobs.js';
import {
  compactRecord,
  isRecord,
  resolveProjectRef,
  truncateText,
  unwrapPlatformData,
} from '../lib/platform-command.js';
import { dim, error, platformErrorEnvelope, printJson, printJsonError, success, table, warn } from '../lib/output.js';

interface ProjectOptions {
  project?: string;
  json?: boolean;
}

interface CronListOptions extends ProjectOptions {
  all?: boolean;
}

interface CronCreateOptions extends ProjectOptions {
  name?: string;
  payload?: string;
  disabled?: boolean;
  timezone?: string;
}

interface CronUpdateOptions extends ProjectOptions {
  schedule?: string;
  timezone?: string;
  handler?: string;
  name?: string;
  payload?: string;
  enable?: boolean;
  disable?: boolean;
}

interface CronRow extends Record<string, unknown> {
  cron_id?: string;
  id?: string;
  name?: string;
}

interface CronRunOptions extends ProjectOptions {
  twice?: boolean;
  wait?: boolean;
  timeout?: string;
  preview?: boolean;
}

interface CronRunsOptions extends ProjectOptions {
  limit?: string;
  waitNext?: boolean;
  timeout?: string;
}

interface CronRunResult extends Record<string, unknown> {
  cron_id: string;
  job_id: string;
  status: string;
  trigger: string;
}

interface JobView extends Record<string, unknown> {
  job_id: string;
  status: string;
}

const DEFAULT_WAIT_TIMEOUT_SECONDS = 120;
const WAIT_POLL_INTERVAL_MS = 1000;
/** Statuses job_get reports once a job can no longer change. `indeterminate`
 *  is deliberately absent: it also appears briefly while a job is being
 *  dispatched, so --wait keeps polling it until the timeout. */
const JOB_SUCCESS_STATUS = 'complete';
const JOB_FAILURE_STATUSES = new Set(['failed', 'cancelled']);

const CRON_RUN_UNAVAILABLE = 'This platform version does not serve cron run.';

function parsePayload(value: string | undefined): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (err) {
    throw new Error(`Payload must be a JSON object. ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isRecord(parsed)) throw new Error('Payload must be a JSON object.');
  return parsed;
}

async function runCronTool(
  name: string,
  args: Record<string, unknown>,
  json: boolean | undefined,
  human: (value: unknown) => void,
): Promise<void> {
  try {
    const value = await callPlatformTool(name, args, { allTools: true });
    if (json) printJson(value);
    else human(value);
  } catch (err) {
    error(err instanceof Error ? err.message : String(err), err);
    process.exitCode = 1;
  }
}

function cronRows(value: unknown): CronRow[] {
  const data = unwrapPlatformData(value);
  const rows = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.crons)
      ? data.crons
      : null;
  if (!rows) throw new Error('cron_list returned an unexpected response.');
  return rows.filter(isRecord);
}

/** The plan's schedule policy, which the platform returns for a one-project
 *  listing. Printed even when the list is empty, so an agent learns whether a
 *  schedule will be accepted before trying. */
export function cronPolicyLine(value: unknown): string | null {
  const data = unwrapPlatformData(value);
  const policy = isRecord(data) && isRecord(data.policy) ? data.policy : null;
  if (!policy) return null;
  const plan = typeof policy.plan === 'string' && policy.plan ? `${policy.plan} plan` : 'This plan';
  if (policy.enabled === false) {
    return `${plan}: creating or editing scheduled triggers is not available. See: ${cliInvocation()} docs cron`;
  }
  const limits = [
    typeof policy.max_per_project === 'number' ? `up to ${policy.max_per_project} per project` : null,
    typeof policy.min_interval_minutes === 'number' ? `at most once every ${policy.min_interval_minutes} min` : null,
    typeof policy.background_runs_per_month === 'number' ? `${policy.background_runs_per_month.toLocaleString('en-US')} background runs a month across the account's apps` : null,
  ].filter(Boolean);
  return `${plan}: scheduled triggers allowed${limits.length ? ` (${limits.join(', ')})` : ''}.`;
}

function cronRowId(row: CronRow): string | null {
  if (typeof row.cron_id === 'string' && row.cron_id.length > 0) return row.cron_id;
  if (typeof row.id === 'string' && row.id.length > 0) return row.id;
  return null;
}

function cronRunResult(value: unknown): CronRunResult {
  const data = unwrapPlatformData(value);
  if (!isRecord(data)
      || typeof data.cron_id !== 'string'
      || typeof data.job_id !== 'string'
      || typeof data.status !== 'string'
      || typeof data.trigger !== 'string') {
    throw new Error('cron_run returned an unexpected response.');
  }
  return data as CronRunResult;
}

function jobView(value: unknown): JobView {
  const data = unwrapPlatformData(value);
  if (!isRecord(data) || typeof data.job_id !== 'string' || typeof data.status !== 'string') {
    throw new Error('job_get returned an unexpected response.');
  }
  return data as JobView;
}

function parseWaitTimeout(value: string | undefined): number {
  if (value === undefined) return DEFAULT_WAIT_TIMEOUT_SECONDS;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`USAGE_ERROR: --timeout must be a positive number of seconds, got "${value}".`);
  }
  return seconds;
}

function isTerminalJobStatus(status: string): boolean {
  return status === JOB_SUCCESS_STATUS || JOB_FAILURE_STATUSES.has(status);
}

/** Reads the admitted job until it reaches a terminal status or the deadline
 *  passes; returns the last job view either way. */
async function waitForJob(client: ApiClient, admitted: CronRunResult, timeoutSeconds: number, firstDelayMs: number): Promise<{ job: JobView; timedOut: boolean }> {
  const path = '/jobs/' + encodeURIComponent(admitted.job_id);
  const startedAt = Date.now();
  const deadline = startedAt + timeoutSeconds * 1000;
  let job: JobView = admitted;
  let delay = firstDelayMs;
  for (;;) {
    const remaining = deadline - Date.now();
    if (delay >= remaining) {
      if (remaining > 0) await sleep(remaining);
      return { job, timedOut: true };
    }
    if (delay) await sleep(delay);
    let retryAfter: number | undefined;
    try {
      const view = jobView(await client.call('GET', path, undefined, undefined, {
        onRetryAfter: (ms) => { retryAfter = Math.max(retryAfter ?? 0, ms); },
      }));
      if (isTerminalJobStatus(view.status)) return { job: view, timedOut: false };
      job = view;
    } catch (error) {
      const hint = error instanceof CliApiError ? error.meta.retryAfterMs : undefined;
      if (retryAfter === undefined && hint === undefined) throw error;
      retryAfter = Math.max(retryAfter ?? 0, hint ?? 0);
    }
    delay = Math.max(jobPollDelay(Date.now() - startedAt), retryAfter ?? 0);
  }
}

interface ScheduledObservation {
  cronId: string | null;
  nextRunAt: string | null;
  job: JobView | null;
}

const OWNER_CHANGED_MESSAGE = 'This schedule belongs to a previous owner and remains blocked. Review the handler and payload with the current owner before replacing it.';

function observedCronConfig(cron: CronRow & { cron_id: string }): string {
  if (typeof cron.schedule !== 'string' || typeof cron.handler !== 'string' || typeof cron.enabled !== 'boolean') {
    throw new Error('CRON_NOT_FOUND: The schedule could not be read; no scheduled run can be observed.');
  }
  if (cron.blocked_reason === 'owner_changed') {
    throw new Error(`PROJECT_OWNER_CHANGED: ${OWNER_CHANGED_MESSAGE}`);
  }
  if (!cron.enabled) throw new Error('CRON_DISABLED: The schedule is disabled; waiting stopped.');
  // next_run_at and last-run fields advance during normal dispatch, not configuration changes.
  return JSON.stringify([cron.cron_id, cron.project_id ?? null, cron.name ?? null,
    cron.schedule, cron.timezone ?? 'UTC', cron.handler, cron.payload ?? null]);
}

async function waitForNextScheduledJob(
  initial: CronRow & { cron_id: string },
  project: string | undefined,
  startedAt: number,
  signal: AbortSignal,
  limit: number,
  observation: ScheduledObservation,
): Promise<JobView> {
  const config = observedCronConfig(initial);
  let cron = initial;
  for (;;) {
    signal.throwIfAborted();
    if (observedCronConfig(cron) !== config) {
      throw new Error('CRON_CONFIG_CHANGED: The schedule settings changed while waiting; observation stopped.');
    }
    if (!observation.job) {
      const rows = jobRows(await callPlatformTool('job_get', {
        cron_id: initial.cron_id, ...(project ? { project_id: project } : {}), limit,
      }, { allTools: true, signal }));
      const next = rows.filter((row) => row.trigger === 'scheduled'
        && row.cron_id === initial.cron_id
        && typeof row.cron_scheduled_at === 'string'
        && Date.parse(row.cron_scheduled_at) > startedAt)
        .sort((a, b) => Date.parse(a.cron_scheduled_at as string) - Date.parse(b.cron_scheduled_at as string))[0];
      if (next) observation.job = jobView(next);
      // A run that already started may be the one that used the last of them, so this is asked only while none is found.
      const stopped = next ? null : runLimitLabel(cron);
      if (stopped) throw new Error(`BACKGROUND_RUN_LIMIT_REACHED: The schedule is ${stopped}; waiting stopped.`);
    }
    if (observation.job) {
      const pinned = observation.job;
      const job = jobView(await callPlatformTool('job_get', { job_id: pinned.job_id }, { allTools: true, signal }));
      if (job.job_id !== pinned.job_id || job.cron_id !== initial.cron_id || job.trigger !== 'scheduled'
          || job.cron_scheduled_at !== pinned.cron_scheduled_at) {
        throw new Error('CRON_RUN_MISMATCH: The pinned scheduled occurrence could not be confirmed.');
      }
      observation.job = job;
      if (isTerminalJobStatus(job.status)) return job;
    }
    await new Promise<void>((resolveDelay, reject) => {
      const abort = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolveDelay(); }, WAIT_POLL_INTERVAL_MS);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) { signal.removeEventListener('abort', abort); abort(); }
    });
    cron = await findCronRow(initial.cron_id, project, signal);
  }
}

async function observeNextScheduledRun(target: string, opts: CronRunsOptions, limit: number | undefined): Promise<void> {
  const startedAt = Date.now();
  const timeoutSeconds = parseWaitTimeout(opts.timeout);
  // Node's timer limit: a larger number wraps instead of providing a longer observation window.
  if (timeoutSeconds * 1000 > 2_147_483_647) throw new Error('USAGE_ERROR: --timeout exceeds the supported timer range.');
  const deadline = startedAt + Math.ceil(timeoutSeconds * 1000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.ceil(timeoutSeconds * 1000));
  const observation: ScheduledObservation = { cronId: null, nextRunAt: null, job: null };
  const details = () => ({ cron_id: observation.cronId, observed_after: new Date(startedAt).toISOString(),
    deadline: new Date(deadline).toISOString(), next_run_at: observation.nextRunAt, job: observation.job });
  try {
    const cron = await findCronRow(target, opts.project, controller.signal);
    observation.cronId = cron.cron_id;
    observation.nextRunAt = typeof cron.next_run_at === 'string' ? cron.next_run_at : null;
    observedCronConfig(cron);
    console.error(dim(`Waiting for a natural scheduled run after ${new Date(startedAt).toISOString()}. `
      + `Next slot (UTC): ${nextRunLabel(cron, startedAt)}. Deadline: ${new Date(deadline).toISOString()}.`));
    const project = typeof cron.project_id === 'string' && cron.project_id ? cron.project_id : opts.project;
    const job = await waitForNextScheduledJob(cron, project, startedAt, controller.signal, limit ?? 100, observation);
    const succeeded = job.status === JOB_SUCCESS_STATUS;
    if (!succeeded) process.exitCode = 1;
    if (opts.json) {
      if (succeeded) printJson({ ok: true, data: { ...details(), trigger: 'scheduled' } });
      else printJsonError('CRON_SCHEDULED_JOB_FAILED', `Natural scheduled job ${job.job_id} ${job.status}.`, { data: details() });
    } else {
      console.log(dim(`Natural scheduled occurrence: ${isoSeconds(job.cron_scheduled_at)} (UTC); job ${job.job_id}.`));
      printWaitedJob(job, false, timeoutSeconds);
    }
  } catch (err) {
    if (controller.signal.aborted) {
      const message = observation.job
        ? `Natural scheduled job ${observation.job.job_id} was observed but did not finish during the ${timeoutSeconds}s observation window; it may still complete.`
        : `No natural scheduled occurrence after command start was observed during the ${timeoutSeconds}s observation window. Recent history is bounded; this does not establish that the scheduler failed.`;
      printTypedCronError('CRON_SCHEDULED_WAIT_TIMEOUT', message, opts.json, { data: details() });
    } else {
      const { code, message, extra } = platformErrorParts(err);
      printTypedCronError(code, message, opts.json, { ...extra, data: details() });
    }
  } finally {
    clearTimeout(timer);
  }
}

function formatJobValue(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function printWaitedJob(job: JobView, timedOut: boolean, timeoutSeconds: number): void {
  if (timedOut) {
    error(`Job ${job.job_id} has not finished after ${timeoutSeconds}s (status: ${job.status}). It may still complete; check it with \`${cliInvocation()} call job_get '{"job_id":"${job.job_id}"}'\`.`);
  } else if (job.status === JOB_SUCCESS_STATUS) {
    success(`Scheduled task finished: job ${job.job_id} complete.`);
  } else {
    error(`Scheduled task did not succeed: job ${job.job_id} ${job.status}.`);
  }
  if (job.result !== undefined && job.result !== null) console.log(`Result: ${formatJobValue(job.result)}`);
  if (typeof job.error === 'string' && job.error.length > 0) {
    console.log(`Error: ${typeof job.error_code === 'string' ? `${job.error_code}: ` : ''}${job.error}`);
  }
  if (isRecord(job.recovery) && typeof job.recovery.recovery_error === 'string') {
    console.log(`Recovery: ${job.recovery.recovery_error}`);
  }
  const timings = compactRecord([
    ['created', job.created_at],
    ['started', job.started_at ?? undefined],
    ['completed', job.completed_at ?? undefined],
  ]);
  const timingText = Object.entries(timings).map(([label, at]) => `${label} ${formatJobValue(at)}`).join('  ');
  if (timingText) console.log(dim(timingText));
}

function platformErrorParts(err: unknown): { code: string; message: string; extra?: Record<string, unknown> } {
  const platform = platformErrorEnvelope(err);
  if (platform) return platform;
  const message = err instanceof Error ? err.message : String(err);
  const match = /^([A-Z][A-Z0-9_]+):\s*(.+)$/s.exec(message);
  return match ? { code: match[1], message: match[2] } : { code: 'CLI_ERROR', message };
}

function cronRunUnavailable(err: unknown): boolean {
  const { code, message } = platformErrorParts(err);
  if (/unknown tool\s+["']?cron_run/i.test(message)) return true;
  if (code === 'FORBIDDEN') return true;
  return code === 'NOT_FOUND' && !/^Scheduled task not found\.?$/i.test(message.trim());
}

function printTypedCronError(
  code: string,
  message: string,
  json: boolean | undefined,
  extra?: Record<string, unknown>,
): void {
  if (json) printJsonError(code, message, extra);
  else error(`${code}: ${message}${typeof extra?.hint === 'string' ? ` Next: ${extra.hint}` : ''}`);
  process.exitCode = 1;
}

/** An explicit --project wins; otherwise the linked directory's project.
 *  Undefined only when neither exists, which the caller must treat as
 *  account-wide rather than guessing a project. */
function cronProjectScope(explicit: string | undefined): string | undefined {
  return explicit ?? loadProjectConfig()?.project_id;
}

function matchNamedCron(target: string, project: string | undefined, rows: CronRow[]): CronRow & { cron_id: string } {
  const matches = rows.filter((row) => row.name === target);
  if (matches.length === 0) {
    throw new Error(`CRON_NOT_FOUND: No scheduled task named "${target}" was found${project ? ` in project "${project}"` : ''}.`);
  }
  if (matches.length > 1) {
    throw new Error(`CRON_NAME_AMBIGUOUS: More than one scheduled task is named "${target}". Pass --project or use a cron ID.`);
  }
  const id = cronRowId(matches[0]);
  if (!id) throw new Error('cron_list returned a scheduled task without a cron_id.');
  return { ...matches[0], cron_id: id };
}

async function findNamedCronRow(target: string, explicit: string | undefined, signal?: AbortSignal): Promise<CronRow & { cron_id: string }> {
  const project = cronProjectScope(explicit);
  const rows = cronRows(await callPlatformTool('cron_list', compactRecord([
    ['project_id', project],
  ]), { allTools: true, signal }));
  return matchNamedCron(target, project, rows);
}

async function resolveRunCronId(client: ApiClient, target: string | undefined, explicit: string | undefined): Promise<string> {
  if (target?.startsWith('cron_')) return target;
  const project = cronProjectScope(explicit);
  if (target === undefined && !project) {
    throw new Error('CRON_PROJECT_REQUIRED: Run this in a linked project, pass --project, or supply a task name or cron ID.');
  }
  const rows = cronRows(await client.call('GET', '/cron', undefined, { project_id: project }));
  if (target !== undefined) return matchNamedCron(target, project, rows).cron_id;
  if (!rows.length) throw new Error('CRON_NOT_FOUND: This project has no scheduled tasks.');
  if (rows.length > 1) {
    const names = rows.map((row) => JSON.stringify(row.name ?? cronRowId(row))).join(', ');
    throw new Error(`CRON_NAME_REQUIRED: Pass a task name or cron ID. Scheduled tasks: ${names}.`);
  }
  const id = cronRowId(rows[0]);
  if (!id) throw new Error('cron_list returned a scheduled task without a cron_id.');
  return id;
}

export async function resolveCronId(target: string, explicit: string | undefined): Promise<string> {
  if (target.startsWith('cron_')) return target;
  return (await findNamedCronRow(target, explicit)).cron_id;
}

/** The trigger row for `cron runs`, so its next run can be shown with the
 *  history. A cron ID is looked up in --project when given, otherwise across
 *  the account; a row that cannot be found leaves only the history. */
async function findCronRow(target: string, explicit: string | undefined, signal?: AbortSignal): Promise<CronRow & { cron_id: string }> {
  if (!target.startsWith('cron_')) return findNamedCronRow(target, explicit, signal);
  const rows = cronRows(await callPlatformTool('cron_list', compactRecord([
    ['project_id', explicit],
  ]), { allTools: true, signal }));
  const row = rows.find((candidate) => cronRowId(candidate) === target);
  return { ...(row ?? {}), cron_id: target };
}

/** next_run_at as shown in `cron list` / `cron runs`. A past next run on an
 *  enabled trigger is overdue: the schedule has not advanced it yet. Whether a
 *  run was recorded for it is only known from the run history (`cron runs`). */
export function nextRunLabel(row: Record<string, unknown>, now = Date.now()): string {
  if (row.blocked_reason === 'owner_changed') return 'blocked (owner changed)';
  if (row.enabled === false) return 'paused';
  const stopped = runLimitLabel(row);
  if (stopped) return stopped;
  if (typeof row.next_run_at !== 'string' || !row.next_run_at) return '—';
  const shown = isoSeconds(row.next_run_at);
  return isOverdue(row, now) ? `${shown} (overdue)` : shown;
}

/** A schedule that skips its runs because the account used its background runs for the month, or null. */
function runLimitLabel(row: Record<string, unknown>): string | null {
  if (row.blocked_reason !== 'background_run_limit') return null;
  const resumes = typeof row.resumes_at === 'string' ? ` until ${row.resumes_at.slice(0, 10)}` : '';
  return `stopped${resumes} (monthly background runs used)`;
}

function isOverdue(row: Record<string, unknown>, now: number): boolean {
  if (row.blocked_reason === 'owner_changed' || runLimitLabel(row) || row.enabled === false || typeof row.next_run_at !== 'string') return false;
  const at = Date.parse(row.next_run_at);
  return Number.isFinite(at) && at <= now;
}

/** For an overdue trigger, the run for that exact occurrence if it appears in
 *  the recent history. job_get returns only the latest N runs, so absence there
 *  does not prove no run exists. */
export function overdueOccurrenceLine(
  cron: Record<string, unknown>,
  jobs: Record<string, unknown>[],
  now = Date.now(),
): string | null {
  if (!isOverdue(cron, now)) return null;
  const due = Date.parse(cron.next_run_at as string);
  const job = jobs.find((candidate) => candidate.trigger === 'scheduled'
    && typeof candidate.cron_scheduled_at === 'string'
    && Date.parse(candidate.cron_scheduled_at) === due);
  return job
    ? `The overdue occurrence has a recorded run: job ${String(job.job_id)} (${String(job.status)}).`
    : 'No matching run appears in this recent history.';
}

function isoSeconds(value: unknown): string {
  return typeof value === 'string' && value ? value.replace(/\.\d{3}Z$/, 'Z') : '—';
}

function parseRunsLimit(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error(`USAGE_ERROR: --limit must be a whole number from 1 to 100, got "${value}".`);
  }
  return limit;
}

function jobRows(value: unknown): Record<string, unknown>[] {
  const data = unwrapPlatformData(value);
  if (!isRecord(data) || !Array.isArray(data.jobs)) throw new Error('job_get returned an unexpected response.');
  return data.jobs.filter(isRecord);
}

function jobOutcome(job: Record<string, unknown>): string {
  if (typeof job.error === 'string' && job.error) {
    return truncateText(`${typeof job.error_code === 'string' && job.error_code ? `${job.error_code}: ` : ''}${job.error}`, 48);
  }
  if (job.result === undefined || job.result === null) return '—';
  return truncateText(formatJobValue(job.result), 48);
}

function printCronMutation(verb: string, value: unknown): void {
  const data = unwrapPlatformData(value);
  const id = isRecord(data) && typeof data.id === 'string'
    ? data.id
    : isRecord(data) && typeof data.cron_id === 'string'
      ? data.cron_id
      : null;
  success(`${verb}${id ? ` ${id}` : ''}.`);
  if (!isRecord(data)) return;
  if (data.blocked_reason === 'owner_changed') {
    console.log(dim(OWNER_CHANGED_MESSAGE));
    return;
  }
  if (!('runs_if_active_30d' in data)) return;
  const runs = data.runs_if_active_30d;
  console.log(dim(typeof runs === 'number'
    ? `If enabled on a deployed app, this schedule requests ${runs.toLocaleString('en-US')} runs in the next 30 days.`
    : 'The 30-day run estimate is unavailable.'));
  if (typeof data.warning === 'string') warn(data.warning);
}

/** `cron run <task> --preview`: the task's handler and payload, once, in this folder's open preview, through the
 *  platform's preview admission (one attempt, at most 270 s, no user). The production schedule is only read. Its
 *  outcome is read through the preview's own credential: a production job read never sees a preview job. */
async function runCronInPreview(client: ApiClient, cronId: string, opts: CronRunOptions, timeoutSeconds: number): Promise<void> {
  const tool = await folderPreviewTool({});
  const version = await previewCurrentVersion(tool.credential);
  let firstDelayMs = 0;
  const result = cronRunResult(await client.call('POST', `/cron/${encodeURIComponent(cronId)}/run-preview`, version, undefined, {
    onRetryAfter: (ms) => { firstDelayMs = ms; },
  }));
  if (!opts.wait) {
    if (opts.json) { printJson({ ok: true, data: result }); return; }
    success(`Scheduled task queued in preview ${version.preview_session_id} (not finished yet). Job ${result.job_id}.`);
    console.log(dim('The production schedule did not change. Pass --wait to wait for the run to finish and see its result.'));
    return;
  }
  if (!opts.json) console.log(dim(`Job ${result.job_id} queued in preview ${version.preview_session_id} for cron ${result.cron_id}; waiting up to ${timeoutSeconds}s…`));
  const { job, timedOut } = await waitForPreviewJob(previewToolClient(tool.credential), result.job_id, timeoutSeconds, firstDelayMs);
  const succeeded = !timedOut && job.status === JOB_SUCCESS_STATUS;
  if (!succeeded) process.exitCode = 1;
  if (opts.json) {
    const run = { cron_id: result.cron_id, job_id: result.job_id, trigger: result.trigger, environment: 'preview', preview_session_id: version.preview_session_id };
    if (timedOut) printJsonError('CRON_RUN_WAIT_TIMEOUT', `Job ${job.job_id} has not finished after ${timeoutSeconds}s (status: ${job.status}).`, { data: { ...run, job } });
    else if (!succeeded) printJsonError('CRON_RUN_JOB_FAILED', `Job ${job.job_id} ${job.status}.`, { data: { ...run, job } });
    else printJson({ ok: true, data: { ...run, job } });
    return;
  }
  if (timedOut) {
    error(`Job ${job.job_id} has not finished after ${timeoutSeconds}s (status: ${job.status}). It keeps running on its own in the preview (one attempt, at most 270 s).`);
    return;
  }
  printWaitedJob(job as unknown as JobView, false, timeoutSeconds);
}

interface CronEstimateOptions extends ProjectOptions {
  edit?: string;
  timezone?: string;
  enable?: boolean;
  disable?: boolean;
}

interface CronEstimateState {
  schedule: string;
  timezone: string;
  enabled: boolean;
  starts: number | null;
}

/** The platform's answer from POST /cron/proposals. Its rules, numbers and wording are the platform's. */
export interface CronEstimate {
  advisory: true;
  window_start: string;
  window_end: string;
  scope: string;
  rules: string;
  refusals: Array<{ code: string; message: string }>;
  not_checked: string[];
  unknown: string[];
  reactivates: boolean;
  reversible: boolean | null;
  target: {
    project_id: string;
    cron_id: string | null;
    before: CronEstimateState | null;
    after: CronEstimateState | null;
    change: number | null;
    starts_once_deployed: number | null;
  };
  totals: { before: number | null; after: number | null; complete: boolean; limited_by: string | null };
  alternative: { schedule: string; timezone: string; starts: number; change: number } | null;
  explanation: string;
}

/** The one proposal `cron estimate` sends. A new schedule is proposed enabled unless --disable says otherwise; an
 *  edit sends only the fields given. Refused here, before any request: an empty edit ID, an edit that changes
 *  nothing, a new schedule without an expression, and --enable with --disable. */
export function cronEstimateProposal(schedule: string | undefined, opts: CronEstimateOptions, project: string): Record<string, unknown> {
  if (opts.enable && opts.disable) throw new Error('USAGE_ERROR: Pass --enable or --disable, not both.');
  const enabled = opts.enable ? true : opts.disable ? false : undefined;
  if (opts.edit !== undefined) {
    if (!opts.edit.trim()) throw new Error('USAGE_ERROR: --edit needs the cron ID of the schedule to change.');
    if (schedule === undefined && opts.timezone === undefined && enabled === undefined) {
      throw new Error('USAGE_ERROR: Say what the edit changes: a new schedule, --timezone, --enable or --disable.');
    }
    return compactRecord([
      ['kind', 'edit'], ['project_id', project], ['cron_id', opts.edit],
      ['schedule', schedule], ['timezone', opts.timezone], ['enabled', enabled],
    ]);
  }
  if (schedule === undefined) {
    throw new Error('USAGE_ERROR: Pass the schedule to estimate, or --edit <cron-id> to estimate a change to an existing one.');
  }
  return compactRecord([
    ['kind', 'create'], ['project_id', project], ['schedule', schedule], ['timezone', opts.timezone], ['enabled', enabled],
  ]);
}

function estimateState(value: unknown): value is CronEstimateState | null {
  return value === null || (isRecord(value) && typeof value.schedule === 'string' && typeof value.timezone === 'string'
    && typeof value.enabled === 'boolean' && (value.starts === null || typeof value.starts === 'number'));
}

export function cronEstimateAnswer(value: unknown): CronEstimate {
  const a = unwrapPlatformData(value);
  if (!isRecord(a) || a.advisory !== true || typeof a.explanation !== 'string' || typeof a.rules !== 'string'
      || typeof a.window_start !== 'string' || typeof a.window_end !== 'string' || !Array.isArray(a.refusals)
      || !Array.isArray(a.unknown) || !Array.isArray(a.not_checked)
      || !isRecord(a.target) || !estimateState(a.target.before) || !estimateState(a.target.after)
      || !isRecord(a.totals) || typeof a.totals.complete !== 'boolean') {
    throw new Error('The schedule estimate came back in an unexpected shape. Nothing was saved.');
  }
  return a as unknown as CronEstimate;
}

const signed = (n: number): string => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toLocaleString('en-US')}`;
const startsText = (n: number | null): string => (n === null ? 'starts unknown' : `about ${n.toLocaleString('en-US')} starts`);
const stateText = (s: CronEstimateState): string => `${s.schedule} (${s.timezone}), ${s.enabled ? 'on' : 'off'}, ${startsText(s.starts)}`;

const LIMITED_BY: Record<string, string> = {
  apps: 'more apps than one estimate examines',
  schedules: 'more schedules than one estimate examines',
  calendars: 'more different schedules than one estimate counts',
  unforecastable: 'a schedule here whose starts cannot be counted',
};

/** What `cron estimate` prints: first that nothing was saved, then the platform's own explanation and figures. */
export function cronEstimateLines(a: CronEstimate, next: { project: string; edit?: string; enable?: boolean }): string[] {
  const lines = [a.rules === 'fail'
    ? 'Estimate only: as proposed, this change would be refused. Nothing was saved.'
    : 'Estimate only: nothing was saved and no schedule changed.'];
  lines.push(a.explanation, '');
  lines.push(`Window:   ${a.window_start} to ${a.window_end} (30 days)`);
  if (a.target.before) lines.push(`Now:      ${stateText(a.target.before)}`);
  lines.push(`Proposed: ${a.target.after ? stateText(a.target.after) : 'refused, so this schedule would stay as it is'}`);
  lines.push(`This schedule: ${a.target.change === null ? 'change unknown' : `${signed(a.target.change)} starts`}`);
  const where = a.scope === 'account' ? 'across the apps you own' : 'for this app only';
  if (a.totals.complete && a.totals.before !== null && a.totals.after !== null) {
    lines.push(`All schedules ${where}: ${a.totals.before.toLocaleString('en-US')} → ${a.totals.after.toLocaleString('en-US')} starts`);
  } else {
    const reason = LIMITED_BY[a.totals.limited_by ?? ''] ?? 'not everything could be counted';
    lines.push(`All schedules ${where}: unknown (${reason})${a.target.change === null ? '' : '; the change for this schedule above is still known'}`);
  }
  lines.push(`Rules checked here: ${a.rules}${a.refusals.length ? ` (${a.refusals.map((r) => r.code).join(', ')})` : ''}`);
  if (a.unknown.length) lines.push(`Cannot be estimated: ${a.unknown.join(', ').replace(/_/g, ' ')}`);
  if (a.not_checked.length) lines.push(`Not checked by an estimate: ${a.not_checked.join(', ').replace(/_/g, ' ')}`);
  if (a.alternative) {
    const flags = [`--timezone ${shellQuote(a.alternative.timezone)}`, `--project ${shellQuote(next.project)}`,
      ...(next.edit !== undefined ? [`--edit ${shellQuote(next.edit)}`] : []), ...(next.enable ? ['--enable'] : [])];
    lines.push('', `Slower option: ${a.alternative.schedule} (${a.alternative.timezone}), ${startsText(a.alternative.starts)}. Estimate it before deciding:`,
      `  ${cliInvocation()} cron estimate ${shellQuote(a.alternative.schedule)} ${flags.join(' ')}`);
  }
  lines.push('', 'Starts are calendar occurrences, not finished jobs: actual jobs can be skipped, delayed or retried.',
    `Nothing changes until you save it yourself with \`${cliInvocation()} cron create\` or \`${cliInvocation()} cron update\`.`);
  return lines;
}

export function registerCron(program: Command): void {
  const cron = program
    .command('cron')
    .description('Manage scheduled triggers')
    .addHelpText(
      'after',
      `\nExamples:\n  ${cliInvocation()} cron list                 # linked project; --all lists every project\n`
        + `  ${cliInvocation()} cron estimate "0 8 * * *" --timezone America/Los_Angeles  # 30-day starts first; saves nothing\n`
        + `  ${cliInvocation()} cron create "0 8 * * *" /api/daily-digest --name daily-digest --timezone America/Los_Angeles --disabled\n`
        + `  ${cliInvocation()} cron update daily-digest --enable  # start scheduled runs when you are ready\n`
        + `  ${cliInvocation()} cron runs daily-digest         # recent scheduled and manual runs, and the next run\n`
        + `  ${cliInvocation()} cron runs daily-digest --wait-next --timeout 3600  # observe a natural future occurrence\n`
        + `\nOptional manual run in production, even when disabled\n  ${cliInvocation()} cron run daily-digest --wait\n`
        + '\nA new schedule is read in UTC unless --timezone names an IANA zone. `cron list` shows the\n'
        + 'zone each trigger is stored in, and `cron update --schedule` keeps that zone unless --timezone changes it.\n',
    );

  cron
    .command('list')
    .alias('ls')
    .description('List scheduled triggers for the linked project, or across projects with --all')
    .option('-p, --project <project>', 'Project slug or ID; defaults to the linked project')
    .option('--all', 'List scheduled triggers across every project you can access')
    .option('--json', 'Print the complete response as JSON')
    .action(async (opts: CronListOptions) => {
      if (opts.all && opts.project) {
        error('Pass --project <project> or --all, not both.');
        process.exitCode = 1;
        return;
      }
      const project = opts.all ? undefined : cronProjectScope(opts.project);
      if (!opts.all && !project) {
        console.error(dim('No linked project: listing across all projects. Pass --project <project> to scope, or --all to say so.'));
      }
      await runCronTool('cron_list', compactRecord([
        ['project_id', project],
      ]), opts.json, (value) => {
        const rows = cronRows(value);
        if (rows.length === 0) {
          console.log(dim('No scheduled triggers.'));
        } else {
          // Each trigger's schedule is read in its own stored zone.
          table(['ID', 'Name', 'Schedule', 'Time zone', 'Handler', 'Enabled', 'Next run (UTC)'], rows.map((row) => [
            cronRowId(row) ?? '—',
            truncateText(row.name, 32),
            typeof row.schedule === 'string' ? row.schedule : '—',
            typeof row.timezone === 'string' && row.timezone ? row.timezone : '—',
            truncateText(row.handler, 48),
            row.enabled === false ? 'no' : 'yes',
            nextRunLabel(row),
          ]));
        }
        const policy = cronPolicyLine(value);
        if (policy) console.log(dim(policy));
      });
    });

  cron
    .command('run [cron-id-or-name]')
    .description('Run a scheduled task now without changing its schedule. The default runs production work even when the schedule is disabled. Omit the name when your project has exactly one task.')
    .option('-p, --project <project>', 'Project slug or ID used to resolve a task name; defaults to the linked project')
    .option('--wait', 'Wait for the queued job to finish and print its result; exits non-zero on failure or timeout')
    .option('--preview', 'Run the task\'s handler and payload once in this folder\'s open preview instead (its code, data, files and mail); the production schedule never changes')
    .option('--twice', 'With --preview, wait for each of two runs and report declared table row count changes')
    .option('--timeout <seconds>', `With --wait, how long to wait before giving up (default ${DEFAULT_WAIT_TIMEOUT_SECONDS})`)
    .option('--json', 'Print the complete response as JSON')
    .addHelpText(
      'after',
      '\nWithout --wait the command reports queue admission. Pass --wait to see the result.\n'
        + 'A timeout stops waiting. Check run history before starting another job.\n',
    )
    .action(async (target: string | undefined, opts: CronRunOptions) => {
      let queued = false;
      try {
        if (opts.twice && (!opts.preview || opts.timeout !== undefined)) {
          throw new Error('USAGE_ERROR: --twice requires --preview and uses the platform job timeout.');
        }
        const timeoutSeconds = parseWaitTimeout(opts.timeout);
        if (opts.timeout !== undefined && !opts.wait) {
          throw new Error('USAGE_ERROR: --timeout only applies with --wait.');
        }
        const client = new ApiClient(getToken());
        const cronId = await resolveRunCronId(client, target, opts.project);
        if (opts.preview) {
          if (opts.twice) {
            await printPreviewScheduleTest(cronId, await folderPreviewTool({}), true, Boolean(opts.json));
            return;
          }
          await runCronInPreview(client, cronId, opts, timeoutSeconds);
          return;
        }
        let firstDelayMs = 0;
        const value = await client.call('POST', `/cron/${encodeURIComponent(cronId)}/run`, undefined, undefined, {
          onRetryAfter: (ms) => { firstDelayMs = ms; },
        });
        queued = true;
        const result = cronRunResult(value);
        if (!opts.wait) {
          if (opts.json) {
            printJson({ ok: true, data: result });
            return;
          }
          success(`Scheduled task queued (not finished yet). Job ${result.job_id}.`);
          console.log(dim(`Cron ${result.cron_id}  Job ${result.job_id}  ${result.status}  trigger: ${result.trigger}`));
          console.log(dim('Pass --wait to wait for the run to finish and see its result.'));
          return;
        }
        if (!opts.json) console.log(dim(`Job ${result.job_id} queued for cron ${result.cron_id}; waiting up to ${timeoutSeconds}s…`));
        const { job, timedOut } = await waitForJob(client, result, timeoutSeconds, firstDelayMs);
        const succeeded = !timedOut && job.status === JOB_SUCCESS_STATUS;
        if (!succeeded) process.exitCode = 1;
        if (opts.json) {
          const run = { cron_id: result.cron_id, job_id: result.job_id, trigger: result.trigger };
          if (timedOut) {
            printJsonError('CRON_RUN_WAIT_TIMEOUT', `Job ${job.job_id} has not finished after ${timeoutSeconds}s (status: ${job.status}).`, { data: { ...run, job } });
          } else if (!succeeded) {
            printJsonError('CRON_RUN_JOB_FAILED', `Job ${job.job_id} ${job.status}.`, { data: { ...run, job } });
          } else {
            printJson({ ok: true, data: { ...run, job } });
          }
          return;
        }
        printWaitedJob(job, timedOut, timeoutSeconds);
      } catch (err) {
        // Once cron_run has answered, a later error comes from reading the queued job and
        // says nothing about whether cron run exists on this platform.
        if (!queued && cronRunUnavailable(err)) {
          printTypedCronError('CRON_RUN_NOT_AVAILABLE', CRON_RUN_UNAVAILABLE, opts.json);
          return;
        }
        const { code, message, extra } = platformErrorParts(err);
        printTypedCronError(code, message, opts.json, extra);
      }
    });

  cron
    .command('runs <cron-id-or-name>')
    .description('Show recent runs of a scheduled task, scheduled and manual, with its next run')
    .option('-p, --project <project>', 'Project slug or ID used to resolve a task name; defaults to the linked project')
    .option('--limit <n>', 'How many recent runs to show, 1-100 (default 20)')
    .option('--wait-next', 'Observe a natural scheduled occurrence after command start and wait for that job to finish')
    .option('--timeout <seconds>', `With --wait-next, total observation time (default ${DEFAULT_WAIT_TIMEOUT_SECONDS}s)`)
    .option('--json', 'Print the trigger and its runs as JSON')
    .addHelpText(
      'after',
      '\nTRIGGER is "scheduled" for a run the schedule started (SCHEDULED FOR is the occurrence it\n'
        + 'served) and "manual" for `cron run`. Times are UTC. A scheduled run is recorded shortly after\n'
        + 'its scheduled time, not exactly on it; until the schedule advances, the next run shows as\n'
        + 'overdue, and this command says whether a run for that occurrence appears in the recent\n'
        + 'history shown.\n'
        + '\n--wait-next is read-only: it ignores manual runs and older scheduled slots, pins one job,\n'
        + 'and waits within --timeout. Changes to schedule settings or a disabled schedule stop the wait.\n'
        + 'The observation uses at most --limit recent rows per read (default 100 while waiting).\n'
        + 'A timeout reports what was not observed; it does not mean the timer never fired.\n'
        + 'If a login renewal is already underway, it can finish after the observation deadline.\n',
    )
    .action(async (target: string, opts: CronRunsOptions) => {
      try {
        const limit = parseRunsLimit(opts.limit);
        if (opts.timeout !== undefined && !opts.waitNext) throw new Error('USAGE_ERROR: --timeout only applies with --wait-next.');
        if (opts.waitNext) {
          await observeNextScheduledRun(target, opts, limit);
          return;
        }
        const cron = await findCronRow(target, opts.project);
        const projectId = typeof cron.project_id === 'string' && cron.project_id ? cron.project_id : opts.project;
        // Read beside the runs: whether the live release is the likely cause is the platform's call (status's list).
        const attention = !opts.json && projectId ? readAttentionItems(new ApiClient(getToken()), projectId) : null;
        const jobs = jobRows(await callPlatformTool('job_get', compactRecord([
          ['cron_id', cron.cron_id],
          ['project_id', projectId],
          ['limit', limit],
        ]), { allTools: true }));
        if (opts.json) {
          printJson({ ok: true, data: { cron, jobs } });
          return;
        }
        const name = typeof cron.name === 'string' && cron.name ? `${cron.name} (${cron.cron_id})` : cron.cron_id;
        console.log(`${name}${typeof cron.schedule === 'string' ? `  ${cron.schedule}${typeof cron.timezone === 'string' && cron.timezone ? ` ${cron.timezone}` : ''}` : ''}`);
        if ('next_run_at' in cron || 'enabled' in cron) console.log(dim(`Next run (UTC): ${nextRunLabel(cron)}`));
        const occurrence = overdueOccurrenceLine(cron, jobs);
        if (occurrence) console.log(dim(occurrence));
        if (jobs.length === 0) {
          console.log(dim('No runs yet.'));
          return;
        }
        // A preview's run is labelled as one: it never reads as a production failure.
        table(['Job', 'Ran in', 'Trigger', 'Scheduled for', 'Status', 'Started', 'Finished', 'Result'], jobs.map((job) => [
          typeof job.job_id === 'string' ? job.job_id : '—',
          job.environment === 'preview'
            ? `preview ${typeof job.preview_session_id === 'string' ? job.preview_session_id : ''}`.trim()
            : job.environment === 'production' ? 'production' : '—',
          typeof job.trigger === 'string' ? job.trigger : '—',
          isoSeconds(job.cron_scheduled_at),
          typeof job.status === 'string' ? job.status : '—',
          isoSeconds(job.started_at),
          isoSeconds(job.completed_at),
          jobOutcome(job),
        ]));
        const rollback = (await attention)?.find((item) => item.kind === 'cron_failing'
          && (item.name === cron.name || item.name === cron.cron_id))?.rollback;
        if (rollback) console.log(rollbackLine(rollback));
      } catch (err) {
        const { code, message, extra } = platformErrorParts(err);
        printTypedCronError(code, message, opts.json, extra);
      }
    });

  cron
    .command('create <schedule> <handler>')
    .description('Create a scheduled trigger (5-field cron expression, read in UTC unless --timezone says otherwise)')
    .addHelpText('after', '\nHandler is a deployed route such as /api/tick, not a source filename such as api/tick.js.\n'
      + 'For refreshes, consider a webhook or a cached read.\n'
      + '\nTo see the next 30 days\' scheduled starts before creating, estimate the same schedule. Nothing is saved:\n'
      + `  ${cliInvocation()} cron estimate "0 8 * * *" --timezone America/Los_Angeles\n`
      + `  ${cliInvocation()} cron create "0 8 * * *" /api/daily-digest --timezone America/Los_Angeles\n`
      + '\n--disabled saves a schedule that stays off until you enable it; it still counts toward the project\'s schedule limit.\n')
    .option('-p, --project <project>', 'Project slug or ID; defaults to the linked project')
    .option(
      '--timezone <iana>',
      'IANA time zone the schedule is read in, e.g. America/Los_Angeles. Daylight saving is handled for you. Omit for UTC.',
    )
    .option('--name <name>', 'Display name')
    .option('--payload <json>', 'JSON object sent to the handler')
    .option('--disabled', 'Create without firing on schedule')
    .option('--json', 'Print the complete response as JSON')
    .action(async (schedule: string, handler: string, opts: CronCreateOptions) => {
      try {
        const project = resolveProjectRef(opts.project);
        const args = compactRecord([
          ['project_id', project],
          ['schedule', schedule],
          ['handler', handler],
          ['name', opts.name],
          ['payload', parsePayload(opts.payload)],
          ['enabled', opts.disabled ? false : undefined],
          // Forwarded verbatim: the platform owns time-zone validation and DST,
          // so the CLI never converts an offset or second-guesses the name.
          ['timezone', opts.timezone],
        ]);
        await runCronTool('cron_create', args, opts.json, (value) => {
          printCronMutation('Scheduled trigger created', value);
          const data = unwrapPlatformData(value);
          const id = isRecord(data) ? cronRowId(data) : null;
          if (opts.disabled) {
            console.log(dim('The schedule is disabled. Enable it when you want scheduled runs to start.'));
          } else if (id) {
            console.log(dim(`An optional manual run executes the handler in production.\n  ${cliInvocation()} cron run ${shellQuote(id)} --project ${shellQuote(project)} --wait`));
          }
        });
      } catch (err) {
        error(err instanceof Error ? err.message : String(err), err);
        process.exitCode = 1;
      }
    });

  cron
    .command('update <cron-id-or-name>')
    .description('Update a scheduled trigger')
    .option('-p, --project <project>', 'Project slug or ID used to resolve a task name; defaults to the linked project')
    .option('--schedule <expression>', "New 5-field cron expression, read in the trigger's stored time zone (shown by cron list) unless --timezone changes it")
    .option('--timezone <iana>', 'New IANA time zone the schedule is read in, e.g. America/Los_Angeles; omit to keep the stored zone')
    .option('--handler <path-or-url>', 'New project-relative /api path or https URL')
    .option('--name <name>', 'New display name')
    .option('--payload <json>', 'New JSON object sent to the handler')
    .option('--enable', 'Resume future runs')
    .option('--disable', 'Pause future runs')
    .option('--json', 'Print the complete response as JSON')
    .action(async (target: string, opts: CronUpdateOptions) => {
      try {
        if (opts.enable && opts.disable) throw new Error('Pass --enable or --disable, not both.');
        const args = compactRecord([
          ['schedule', opts.schedule],
          ['timezone', opts.timezone],
          ['handler', opts.handler],
          ['name', opts.name],
          ['payload', parsePayload(opts.payload)],
          ['enabled', opts.enable ? true : opts.disable ? false : undefined],
        ]);
        if (Object.keys(args).length === 0) {
          throw new Error('No update supplied. Pass a field such as --schedule, --timezone, --handler, --enable, or --disable.');
        }
        const cronId = await resolveCronId(target, opts.project);
        await runCronTool('cron_update', { cron_id: cronId, ...args }, opts.json, (value) => printCronMutation('Scheduled trigger updated', value));
      } catch (err) {
        const { code, message, extra } = platformErrorParts(err);
        printTypedCronError(code, message, opts.json, extra);
      }
    });

  cron
    .command('estimate [schedule]')
    .description('Estimate how a new or changed schedule changes scheduled starts over the next 30 days, without saving anything')
    .option('-p, --project <project>', 'Project slug or ID; defaults to the linked project')
    .option('--edit <cron-id>', 'Estimate a change to this existing schedule instead of a new one')
    .option('--timezone <iana>', 'IANA time zone the schedule is read in; for a new schedule omit for UTC, for --edit omit to keep the stored zone')
    .option('--enable', 'Propose the schedule turned on (a new schedule is on unless --disable)')
    .option('--disable', 'Propose the schedule turned off')
    .option('--json', 'Print the complete response as JSON')
    .addHelpText(
      'after',
      `\nExamples:\n  ${cliInvocation()} cron estimate '*/15 * * * 1-5' --timezone America/Chicago --project my-app\n`
        + `  ${cliInvocation()} cron estimate --edit <cron-id> --enable --project my-app\n`
        + `  ${cliInvocation()} cron estimate '*/30 * * * 1-5' --edit <cron-id> --project my-app\n`
        + '\nNothing is saved, started or reserved, and the handler and payload are not checked. An edit sends only\n'
        + 'what you pass. The platform counts calendar occurrences in the schedule\'s zone; actual jobs can be\n'
        + 'skipped, delayed or retried.\n',
    )
    .action(async (schedule: string | undefined, opts: CronEstimateOptions) => {
      try {
        const project = resolveProjectRef(opts.project);
        const proposal = cronEstimateProposal(schedule, opts, project);
        // One request, never retried as a write: an estimate stores, starts and reserves nothing.
        const value = await new ApiClient(getToken()).call('POST', '/cron/proposals', proposal);
        const answer = cronEstimateAnswer(value);
        if (opts.json) {
          printJson({ ok: true, data: value });
          return;
        }
        for (const line of cronEstimateLines(answer, { project, edit: opts.edit, enable: opts.enable })) console.log(line);
      } catch (err) {
        const { code, message, extra } = platformErrorParts(err);
        printTypedCronError(code, message, opts.json, extra);
      }
    });

  cron
    .command('delete <cron-id-or-name>')
    .alias('rm')
    .description('Delete a scheduled trigger')
    .option('-p, --project <project>', 'Project slug or ID used to resolve a task name; defaults to the linked project')
    .option('--json', 'Print the complete response as JSON')
    .action(async (target: string, opts: ProjectOptions) => {
      try {
        const cronId = await resolveCronId(target, opts.project);
        await runCronTool('cron_delete', { cron_id: cronId }, opts.json, (value) => {
          printCronMutation('Scheduled trigger deleted', value);
        });
      } catch (err) {
        const { code, message, extra } = platformErrorParts(err);
        printTypedCronError(code, message, opts.json, extra);
      }
    });
}

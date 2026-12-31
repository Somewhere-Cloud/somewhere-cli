import { cliInvocation } from '../lib/cli-invocation.js';
import { shellQuote } from '../lib/next-actions.js';
import { Command } from 'commander';
import { startFrontendDev } from '../lib/frontend-dev.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import chokidar from 'chokidar';
import prompts from 'prompts';
import open from '../lib/open.js';
import ora from '../lib/spinner.js';
import { ApiClient, CliApiError, LONG_CALL_TIMEOUT_MS } from '../lib/client.js';
import { buildErrorSummary, isBuildError, renderBuildError } from '../lib/build-errors.js';
import { getToken, loadConfig, loadProjectConfig, readSourceBase, saveSourceBase } from '../lib/config.js';
import { classifyInto, classifyKey, collectFiles, handlerCollision, neverPublishedName, oversizeRefusal, previewBatchCheck, previewOversizeRefusal, sensitiveReferenceRefusal } from '../lib/files.js';
import { reportUnseenFiles } from '../lib/unseen-files.js';
import { isSensitiveDeployPath } from '../lib/vendor/deploy-paths.js';
import { bold, dim, error, green, info, printJson, printJsonError, red, success, teal, warn, yellow } from '../lib/output.js';
import { startDeployPrestart } from '../lib/deploy-prestart.js';
import { readConfirmedProject, reportUnconfirmedTarget } from '../lib/linked-target.js';
import { showProjectNotices } from '../lib/project-notices.js';
import { getDeployedProjectServingUrl } from '../lib/project-urls.js';
import { callPlatformTool } from '../lib/platform-tools.js';
import { isRecord, unwrapPlatformData } from '../lib/platform-command.js';
import { countPublishSurface, formatPublishSurface } from '../lib/surface-counts.js';
import { promoteCommandForShell, promoteCommandLines } from '../lib/promote-handoff.js';
import { hashSent } from '../lib/base-files.js';
import { table } from '../lib/output.js';
import { forgetPreviewCredential, isDeadPreviewCredential, loadPreviewCredential, mintPreviewCredential, previewToolClient } from '../lib/preview-credential.js';
import { folderPreviewTool, waitForPreviewJob } from '../lib/preview-jobs.js';
import {
  clearPreviewRecord,
  decideContinue,
  formatDuration,
  loadPreviewRecord,
  openPreviewsFromStatus,
  previewIsStale,
  savePreviewRecord,
  type OpenPreview,
} from '../lib/preview-record.js';

const DEBOUNCE_MS = 500;
/** A file written without pause (a log) cannot hold a save back longer than this. */
const MAX_SAVE_WAIT_MS = 3_000;
const RETRYABLE_DRAFT_CODES = new Set([
  'TIMEOUT',
  'SERVER_SLOW',
  'NETWORK_ERROR',
  'RELEASE_PREVERIFY_UNAVAILABLE',
]);

/**
 * The preview this loop was watching has finished — it was promoted, or closed.
 *
 * A promote ends the preview session, but the watcher used to keep running and
 * keep failing, once per save, with the platform's API-client wording
 *. The loop knows perfectly well what happened; it should stop
 * and say so, not relay a refusal written for a machine.
 */
class PreviewFinishedError extends Error {
  constructor(readonly reason: 'promoted' | 'closed') {
    super(reason);
    this.name = 'PreviewFinishedError';
  }
}

/** Did the platform just tell us this preview is over? */
function previewFinishedReason(err: unknown): 'promoted' | 'closed' | null {
  if (!(err instanceof CliApiError) || err.code !== 'DRAFT_SESSION_TERMINAL') return null;
  const status = (err.data as { terminal_status?: unknown } | undefined)?.terminal_status;
  return status === 'promoted' ? 'promoted' : 'closed';
}

function typedErrorCode(err: unknown): string | undefined {
  if (err instanceof CliApiError) return err.code;
  if (!(err instanceof Error)) return undefined;
  const code = /^([A-Z][A-Z0-9_]{2,}):(?:\s|$)/.exec(err.message.trim())?.[1];
  // Older MCP envelopes used TOOL_ERROR around the real project lookup
  // refusal. Do not let that compatibility wrapper re-expose the account's
  // project inventory while the typed platform fix rolls out.
  if (code === 'TOOL_ERROR' && /\bProject\b[^\n]*\bnot found\b/i.test(err.message)) {
    return 'PROJECT_NOT_FOUND';
  }
  return code;
}

interface DeployResult {
  release_id?: string;
  active_release_id?: string;
  files?: string[] | number;
  files_deployed?: number;
  preview_url?: string;
  has_functions?: boolean;
  build_log?: string[];
  warnings?: string[];
  preview_session_id?: string;
  preview_id?: string;
  draft_id?: string;
  candidate_release_id?: string;
}

interface PatchResult {
  preview_url?: string;
  version: number;
  warnings?: string[];
  function_errors?: Array<{ route?: string; error?: string } | string>;
  bundle_error?: string;
  status?: 'success' | 'partial' | 'compile_degraded' | 'functions_degraded';
  preview_session_id?: string;
  preview_id?: string;
  draft_id?: string;
  candidate_release_id?: string;
}

export interface PreviewCandidateHandoff {
  draftId: string;
  candidateReleaseId: string;
  capabilityUrl: string;
  projectRef: string;
  /** Runnable in THIS shell — carries `--yes` when nobody can answer a prompt. */
  promoteCommand: string;
}

export async function mintPreviewHandoff(
  client: ApiClient,
  projectId: string,
  draftId: string,
  candidateReleaseId: string,
): Promise<PreviewCandidateHandoff> {
  const cap = await client.call<{ preview_url?: string }>(
    'POST',
    `/projects/${encodeURIComponent(projectId)}/preview/mint`,
    { draft_id: draftId, candidate_release_id: candidateReleaseId },
  );
  if (!cap || typeof cap.preview_url !== 'string' || !cap.preview_url.includes('/__sw_cap?t=')) {
    throw new Error('The platform created the candidate but did not return its preview capability URL.');
  }
  // The preview's own tool credential (users, test users, captured mail), minted once per preview
  // under your sign-in and kept privately; preview tool commands use only it.
  if (!loadPreviewCredential(projectId, draftId)) {
    try {
      await mintPreviewCredential(client, projectId, draftId);
    } catch (err) {
      warn(`The preview works, but its tool credential was not minted (${err instanceof Error ? err.message : String(err)}). `
        + `\`${cliInvocation()} preview users\` and \`${cliInvocation()} preview mail\` mint it when first used.`);
    }
  }
  return {
    draftId,
    candidateReleaseId,
    capabilityUrl: cap.preview_url,
    projectRef: projectId,
    promoteCommand: promoteCommandForShell({
      previewSessionId: draftId,
      previewId: candidateReleaseId,
      projectRef: projectId,
      interactive: process.stdin.isTTY === true,
    }),
  };
}

function printPreviewHandoff(handoff: PreviewCandidateHandoff, warnings: string[] = []): void {
  console.log(`${teal('🌐')} ${bold('Preview capability:')} ${teal(handoff.capabilityUrl)}`);
  for (const warning of warnings) warn(warning);
  printPreviewIdentity(handoff.draftId, handoff.candidateReleaseId, handoff.projectRef);
}

function printPreviewIdentity(draftId: string, candidateReleaseId: string, projectRef: string): void {
  console.log(dim(`   preview_session_id: ${draftId}`));
  console.log(dim(`   preview_id: ${candidateReleaseId}`));
  // The printed command has to run in the shell that is reading it: an agent or
  // a script gets the `--yes` form, because a bare promote refuses when there
  // is no terminal to answer its confirmation.
  for (const line of promoteCommandLines({
    previewSessionId: draftId,
    previewId: candidateReleaseId,
    projectRef,
    interactive: process.stdin.isTTY === true,
  })) {
    console.log(dim(`   ${line}`));
  }
}

export async function callDraftCandidate<T>(
  client: ApiClient,
  path: '/deploy' | '/deploy/patch',
  body: Record<string, unknown>,
  onRetry?: (error: CliApiError) => void,
): Promise<T> {
  try {
    return await client.call<T>('POST', path, body, undefined, {
      timeoutMs: LONG_CALL_TIMEOUT_MS,
    });
  } catch (err) {
    if (!(err instanceof CliApiError) || !RETRYABLE_DRAFT_CODES.has(err.code)) throw err;
    onRetry?.(err);
    // The exact same draft_operation_id makes this a read/replay of one
    // immutable build result, never a hidden rebase onto whatever is live now.
    return client.call<T>('POST', path, body, undefined, {
      timeoutMs: LONG_CALL_TIMEOUT_MS,
    });
  }
}

function elapsedLabel(ms: number): string {
  const seconds = Math.max(0.1, Math.round(ms / 100) / 10);
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${(seconds - minutes * 60).toFixed(1)}s`;
}

function previewHeartbeatMs(): number {
  const raw = process.env.SOMEWHERE_PREVIEW_HEARTBEAT_MS
    ?? process.env.SOMEWHERE_DEPLOY_HEARTBEAT_MS;
  if (!raw) return 30_000;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 30_000;
}

/** Preserve the platform's typed state without replacing it with a generic
 * "failed". This is deliberately compact enough for a progress line. */
export function previewPlatformState(value: unknown): string | null {
  if (value instanceof CliApiError) {
    const data = isRecord(value.data) ? value.data : {};
    const state = ['phase', 'state', 'status', 'terminal_status']
      .map((key) => typeof data[key] === 'string' ? `${key}=${data[key]}` : null)
      .filter((item): item is string => item !== null);
    return [`code=${value.code}`, ...state].join(', ');
  }
  if (!isRecord(value)) return null;
  const state: string[] = [];
  if (typeof value.status === 'string') state.push(`status=${value.status}`);
  if (typeof value.release_publish === 'boolean') {
    state.push(`release_publish=${value.release_publish}`);
  }
  return state.length ? state.join(', ') : null;
}

/** A long preview bootstrap phase must never look frozen. */
export async function runPreviewPhase<T>(
  label: string,
  operation: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  info(`${label}... ${dim('(0.0s)')}`);
  const heartbeat = setInterval(() => {
    console.error(`${label} still running after ${elapsedLabel(Date.now() - startedAt)}...`);
  }, previewHeartbeatMs());
  try {
    const result = await operation();
    const state = previewPlatformState(result);
    success(`${label} ${dim(`(${elapsedLabel(Date.now() - startedAt)})`)}${state ? ` — platform state: ${state}` : ''}`);
    return result;
  } catch (err) {
    const state = previewPlatformState(err);
    error(`${label} failed after ${elapsedLabel(Date.now() - startedAt)}${state ? ` — platform state: ${state}` : ''}`, err);
    throw err;
  } finally {
    clearInterval(heartbeat);
  }
}

export type PreviewSessionState = 'active' | 'promoted' | 'closed' | 'missing' | 'unknown';

/** Read the preview lifecycle fields returned by deploy_status. A missing row
 * is kept distinct so the monitor only treats it as terminal after it has
 * observed this exact session active. */
export function previewSessionStateFromDeployment(
  value: unknown,
  previewSessionId: string,
  previewId: string,
): PreviewSessionState {
  const deployment = unwrapPlatformData(value);
  if (!isRecord(deployment)) return 'unknown';
  if (deployment.active_release_id === previewId
      || deployment.promoted_from_candidate_id === previewId
      || deployment.promoted_from_preview_id === previewId) return 'promoted';

  const candidates = Array.isArray(deployment.preview_candidates)
    ? deployment.preview_candidates.filter(isRecord)
    : [];
  const candidate = candidates.find((item) =>
    item.preview_session_id === previewSessionId || item.draft_id === previewSessionId);
  if (!candidate) return 'missing';
  const typedState = typeof candidate.terminal_status === 'string'
    ? candidate.terminal_status
    : typeof candidate.status === 'string'
      ? candidate.status
      : 'active';
  if (typedState === 'promoted') return 'promoted';
  if (['closed', 'expired', 'cancelled', 'canceled', 'terminal'].includes(typedState)) return 'closed';
  return 'active';
}

/** The session's lifecycle state, and whether production has moved past its base. */
async function readPreviewSession(
  client: ApiClient,
  projectId: string,
  previewSessionId: string,
  previewId: string,
): Promise<{ state: PreviewSessionState; stale: boolean }> {
  try {
    const status = await client.call('GET', '/deploy/status', undefined, { project_id: projectId });
    const open = openPreviewsFromStatus(status);
    const mine = open.previews.find((item) => item.previewSessionId === previewSessionId);
    return {
      state: previewSessionStateFromDeployment(status, previewSessionId, previewId),
      stale: mine ? previewIsStale(mine, open.activeReleaseId) : false,
    };
  } catch {
    return { state: 'unknown', stale: false };
  }
}

/** Every save checks the session first, so this only catches changes while
 * idle. Each run picks its own 24-36 s period so watchers do not line up. */
export function previewPollMs(): number {
  const parsed = Math.floor(Number(process.env.SOMEWHERE_PREVIEW_POLL_MS));
  // Timers turn anything outside this range into a 1 ms loop.
  return parsed >= 1 && parsed <= 2_147_483_647 ? parsed : 24_000 + Math.floor(Math.random() * 12_001);
}

export function registerPreview(program: Command) {
  const preview = program
    .command('preview')
    .description(
      'Run the frontend and functions together at a private URL. Every plan includes previews for signed-in accounts. See https://somewhere.cloud/pricing for limits. '
        + 'A preview starts with its own users and a separate copy of managed data. Use test credentials for outside services, since HTTP requests can have real effects. '
        + 'The CLI starts from a published release. --publish-first publishes this folder to production. '
        + 'Use --once for one build, --watch to sync each save, or --new to open a separate session. '
        + `Sign up in the preview or add test users with \`${cliInvocation()} preview user-add\`. Read captured sign-in mail with \`${cliInvocation()} preview mail\`. `
        + 'New users cannot see rows private to a production user. '
        + `\`${cliInvocation()} test --preview\` runs Playwright specs if present, otherwise test scripts. `
        + `Preview schedules run only on demand with \`${cliInvocation()} cron run <name> --preview\`. AI calls count toward the monthly cap. `
        + `See \`${cliInvocation()} docs dev-environments\` for supported services. `
        + `\`${cliInvocation()} dev\` hot reloads only the frontend and calls the live backend.`,
    )
    .option('--project <id>', 'Override project ID')
    .option(
      '--publish-first',
      'For a project that has never been published: publish this directory to production first, so the preview has a live version to build on. Without it you are asked, and a script that cannot be asked is refused.',
    )
    .option('--json', 'Print a typed JSON refusal when preview cannot start')
    .option('--once', 'Sync once, print the preview link and promote command, and exit instead of watching (what it does when the output is not a terminal)')
    .option('--watch', 'Keep watching and syncing every save even when the output is not a terminal')
    .option('--new', 'Open a fresh preview (a new copy of production data) instead of continuing this folder\'s open one')
    // `somewhere preview <typo>` used to ignore the word and open a new preview
    // with a fresh copy of production data; an unknown word is refused instead.
    .allowExcessArguments(false)
    .action(async (opts: { project?: string; publishFirst?: boolean; json?: boolean; once?: boolean; watch?: boolean; new?: boolean }) => {
      // An agent's shell is not a terminal and cannot sit in a watch loop: there it syncs once and exits.
      await runHotDeploy({ ...opts, once: opts.once === true || (opts.watch !== true && process.stdout.isTTY !== true) });
    });

  preview
    .command('list')
    .description('List open previews with their age and when they close; each holds a copy of production data until promoted, closed or expired')
    .option('--project <id>', 'Override project ID')
    .option('--json', 'Print the previews as JSON')
    .action(async (_opts: unknown, cmd: Command) => {
      // `preview` defines --project and --json too and would take them; read both levels.
      const opts = cmd.optsWithGlobals() as { project?: string; json?: boolean };
      try {
        const projectId = opts.project ?? loadProjectConfig()?.project_id;
        if (!projectId) throw new Error(`No project linked. Run \`${cliInvocation()} init\` or pass --project <id>.`);
        const { activeReleaseId, previews } = openPreviewsFromStatus(
          await callPlatformTool('deploy_status', { project_id: projectId }, { allTools: true }),
        );
        const mine = loadPreviewRecord(process.cwd(), projectId)?.preview_session_id ?? null;
        const now = Date.now();
        const rows = previews.map((item) => ({
          preview_session_id: item.previewSessionId,
          preview_id: item.previewId,
          created_at: item.createdAt,
          last_updated_at: item.lastUpdatedAt,
          expires_at: item.expiresAt,
          age_seconds: item.createdAt ? Math.round((now - Date.parse(item.createdAt)) / 1000) : null,
          expires_in_seconds: item.expiresAt ? Math.round((Date.parse(item.expiresAt) - now) / 1000) : null,
          promotable: !previewIsStale(item, activeReleaseId),
          this_folder: item.previewSessionId === mine,
        }));
        if (opts.json) {
          printJson({ project_id: projectId, active_release_id: activeReleaseId, previews: rows });
          return;
        }
        if (rows.length === 0) {
          console.log(`No open previews. Start one with: ${cliInvocation()} preview`);
          return;
        }
        table(['Preview session', 'Preview id', 'Opened', 'Last saved', 'Closes in', 'Promotable', 'Folder'], rows.map((row) => [
          row.preview_session_id,
          row.preview_id,
          row.age_seconds === null ? '—' : `${formatDuration(row.age_seconds * 1000)} ago`,
          row.last_updated_at ? `${formatDuration(now - Date.parse(row.last_updated_at))} ago` : '—',
          row.expires_in_seconds === null ? '—' : formatDuration(row.expires_in_seconds * 1000),
          row.promotable ? 'yes' : 'no: production changed',
          row.this_folder ? 'this folder' : '',
        ]));
        console.log(dim('Each open preview holds a copy of production data until it is promoted, closed, or expires.'));
        console.log(dim(`Close one: ${cliInvocation()} preview close <preview_session_id>. Promote one: ${cliInvocation()} promote <preview_session_id> <preview_id>.`));
      } catch (err) {
        if (opts.json) printJsonError(typedErrorCode(err) ?? 'PREVIEW_LIST_FAILED', err instanceof Error ? err.message : String(err), undefined, err);
        else error(err instanceof Error ? err.message : String(err), err);
        process.exitCode = 1;
      }
    });

  // ── Preview tools: the preview's own users, test users and captured mail ─────────────────────
  // Every call carries ONLY this preview's tool credential (lib/preview-credential.ts); your own
  // sign-in is used for nothing but minting that credential, and never for the preview's data.
  const previewToolTarget = folderPreviewTool;
  function previewToolFailed(err: unknown, json: boolean | undefined, fallbackCode: string, target?: { projectId: string; previewSessionId: string }): void {
    if (target && isDeadPreviewCredential(err)) forgetPreviewCredential(target.projectId, target.previewSessionId);
    const message = isDeadPreviewCredential(err)
      ? `That preview is closed, promoted or expired, or its credential was revoked. Start or continue a preview with \`${cliInvocation()} preview\`.`
      : err instanceof Error ? err.message : String(err);
    if (json) printJsonError(typedErrorCode(err) ?? fallbackCode, message, undefined, err);
    else error(message, err);
    process.exitCode = 1;
  }

  preview
    .command('users')
    .description('List the users of this folder\'s open preview (a preview starts with none; production accounts are never copied)')
    .option('--project <id>', 'Override project ID')
    .option('--preview-session <id>', 'Which preview (its preview_session_id); default: this folder\'s')
    .option('--json', 'Print the users as JSON')
    .action(async (_opts: unknown, cmd: Command) => {
      const opts = cmd.optsWithGlobals() as { project?: string; previewSession?: string; json?: boolean };
      let target;
      try {
        target = await previewToolTarget(opts);
        const result = await previewToolClient(target.credential).call<{ preview_session_id: string; users: Array<Record<string, unknown>> }>('GET', '/preview-tools/users');
        if (opts.json) { printJson(result); return; }
        if (result.users.length === 0) {
          console.log(`Preview ${result.preview_session_id} has no users yet. Sign up in the app, or add one: ${cliInvocation()} preview user-add`);
          return;
        }
        table(['Email', 'User id', 'Verified', 'Kind'], result.users.map((u) => [
          String(u.email), String(u.id), u.email_verified ? 'yes' : 'no', u.test ? 'test user' : 'signed up',
        ]));
      } catch (err) { previewToolFailed(err, opts.json, 'PREVIEW_USERS_FAILED', target); }
    });

  preview
    .command('user-add [email]')
    .description('Create a managed test user in this folder\'s open preview and print its password once (default address: a reserved test address)')
    .option('--password <password>', 'Use this password instead of a generated one')
    .option('--name <display_name>', 'Display name')
    .option('--project <id>', 'Override project ID')
    .option('--preview-session <id>', 'Which preview (its preview_session_id); default: this folder\'s')
    .option('--json', 'Print the user and password as JSON')
    .action(async (email: string | undefined, _opts: unknown, cmd: Command) => {
      const opts = cmd.optsWithGlobals() as { password?: string; name?: string; project?: string; previewSession?: string; json?: boolean };
      let target;
      try {
        target = await previewToolTarget(opts);
        const result = await previewToolClient(target.credential).call<{ preview_session_id: string; user: Record<string, unknown>; password: string }>(
          'POST', '/preview-tools/users', { ...(email ? { email } : {}), ...(opts.password ? { password: opts.password } : {}), ...(opts.name ? { display_name: opts.name } : {}) });
        if (opts.json) { printJson(result); return; }
        success(`Test user ${String(result.user.email)} created in preview ${result.preview_session_id}.`);
        console.log(`   password: ${result.password}`);
        console.log(dim('   Sign in with it in the preview. It exists only in this preview and is deleted when the preview closes.'));
      } catch (err) { previewToolFailed(err, opts.json, 'PREVIEW_USER_ADD_FAILED', target); }
    });

  preview
    .command('user-remove <id_or_email>')
    .description('Delete a managed test user from this folder\'s open preview (users who signed up in the app are kept)')
    .option('--project <id>', 'Override project ID')
    .option('--preview-session <id>', 'Which preview (its preview_session_id); default: this folder\'s')
    .option('--json', 'Print the result as JSON')
    .action(async (idOrEmail: string, _opts: unknown, cmd: Command) => {
      const opts = cmd.optsWithGlobals() as { project?: string; previewSession?: string; json?: boolean };
      let target;
      try {
        target = await previewToolTarget(opts);
        const result = await previewToolClient(target.credential).call<{ preview_session_id: string; deleted: boolean }>(
          'DELETE', `/preview-tools/users/${encodeURIComponent(idOrEmail)}`);
        if (opts.json) { printJson(result); return; }
        success(`Deleted test user ${idOrEmail} from preview ${result.preview_session_id}; its sessions ended.`);
      } catch (err) { previewToolFailed(err, opts.json, 'PREVIEW_USER_REMOVE_FAILED', target); }
    });

  preview
    .command('run-job <handler-path>')
    .description('Run one handler path once in this folder\'s open preview, as one signed job delivery, and wait for its result (a scheduled task is a handler path plus a payload)')
    .option('--payload <json>', 'JSON payload the handler receives (default: none)')
    .option('--no-wait', 'Return as soon as the run is queued instead of waiting for its result')
    .option('--timeout <seconds>', 'How long to wait for the result (default 300)')
    .option('--project <id>', 'Override project ID')
    .option('--preview-session <id>', 'Which preview (its preview_session_id); default: this folder\'s')
    .option('--json', 'Print the run (and its result) as JSON')
    .addHelpText('after', '\nThe run uses the preview\'s own code, data, files, users and mail; it has no signed-in user (like a scheduled\n'
      + 'run in production). External requests can reach real services. Use sandbox credentials and test inputs.\n'
      + `To run a production schedule\'s handler and payload this way: ${cliInvocation()} cron run <name> --preview\n`)
    .action(async (handlerPath: string, _opts: unknown, cmd: Command) => {
      const opts = cmd.optsWithGlobals() as { payload?: string; wait?: boolean; timeout?: string; project?: string; previewSession?: string; json?: boolean };
      let target;
      try {
        let payload: unknown;
        if (opts.payload !== undefined) {
          try { payload = JSON.parse(opts.payload); } catch { throw new Error('--payload must be JSON, for example --payload \'{"id":1}\'. Nothing ran.'); }
        }
        const timeout = opts.timeout === undefined ? 300 : Number(opts.timeout);
        if (!Number.isFinite(timeout) || timeout < 1 || timeout > 3600) throw new Error('--timeout must be a number of seconds from 1 to 3600. Nothing ran.');
        target = await previewToolTarget(opts);
        const client = previewToolClient(target.credential);
        let firstDelayMs = 0;
        const queued = await client.call<{ job_id: string; preview_session_id: string; preview_id: string; timeout_seconds: number }>(
          'POST', '/preview-tools/run-job', { handler: handlerPath, ...(payload !== undefined ? { payload } : {}) }, undefined,
          { onRetryAfter: (ms) => { firstDelayMs = ms; } });
        if (opts.wait === false) {
          if (opts.json) { printJson(queued); return; }
          success(`Queued ${handlerPath} in preview ${queued.preview_session_id}: job ${queued.job_id} (not finished yet).`);
          console.log(dim('Run without --no-wait to wait for its result.'));
          return;
        }
        if (!opts.json) console.log(dim(`Job ${queued.job_id} queued in preview ${queued.preview_session_id} (version ${queued.preview_id}); waiting up to ${timeout}s…`));
        const { job, timedOut } = await waitForPreviewJob(client, queued.job_id, timeout, firstDelayMs);
        const succeeded = !timedOut && job.status === 'complete';
        if (!succeeded) process.exitCode = 1;
        if (opts.json) {
          if (succeeded) printJson({ ok: true, data: job });
          else printJsonError(timedOut ? 'PREVIEW_RUN_WAIT_TIMEOUT' : 'PREVIEW_RUN_JOB_FAILED',
            timedOut ? `Job ${job.job_id} has not finished after ${timeout}s (status: ${job.status}).` : `Job ${job.job_id} ${job.status}${job.error_code ? ` (${job.error_code})` : ''}.`, { data: job });
          return;
        }
        if (succeeded) {
          success(`${handlerPath} ran once in the preview: complete.`);
          if (job.result !== null && job.result !== undefined) console.log(JSON.stringify(job.result, null, 2).slice(0, 4000));
        } else if (timedOut) {
          error(`Job ${job.job_id} has not finished after ${timeout}s (status: ${job.status}). It keeps running on its own (one attempt, at most 270 s); nothing needs to be run again.`);
        } else {
          error(`${handlerPath} ${job.status} in the preview${job.error_code ? ` (${job.error_code})` : ''}${job.error ? `: ${job.error}` : '.'}`);
        }
      } catch (err) { previewToolFailed(err, opts.json, 'PREVIEW_RUN_JOB_FAILED', target); }
    });

  preview
    .command('mail')
    .description('Read the sign-in mail this folder\'s open preview captured (verification codes, reset links); it is never sent to anyone')
    .option('--limit <n>', 'How many messages, newest first (default 20, at most 200)')
    .option('--project <id>', 'Override project ID')
    .option('--preview-session <id>', 'Which preview (its preview_session_id); default: this folder\'s')
    .option('--json', 'Print the messages as JSON')
    .action(async (_opts: unknown, cmd: Command) => {
      const opts = cmd.optsWithGlobals() as { limit?: string; project?: string; previewSession?: string; json?: boolean };
      let target;
      try {
        target = await previewToolTarget(opts);
        const limit = opts.limit ? Number(opts.limit) : 20;
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('--limit must be a whole number from 1 to 200.');
        const result = await previewToolClient(target.credential).call<{ preview_session_id: string; messages: Array<Record<string, unknown>> }>(
          'GET', '/preview-tools/mail', undefined, { limit });
        if (opts.json) { printJson(result); return; }
        if (result.messages.length === 0) {
          console.log(`Preview ${result.preview_session_id} has captured no mail yet.`);
          return;
        }
        for (const m of result.messages) {
          console.log(`${bold(String(m.subject))}  ${dim(String(m.created_at))}`);
          console.log(`   to: ${String(m.to)}`);
          if (m.verification_code) console.log(`   code: ${String(m.verification_code)}`);
          if (m.magic_link) console.log(`   link: ${String(m.magic_link)}`);
        }
        console.log(dim(`Captured by preview ${result.preview_session_id}; nothing was delivered.`));
      } catch (err) { previewToolFailed(err, opts.json, 'PREVIEW_MAIL_FAILED', target); }
    });

  preview
    .command('close [preview_session_id]')
    .description('Close a preview and delete its copy of production data and files (default: this folder\'s open preview)')
    .option('--project <id>', 'Override project ID')
    .option('--all', 'Close every open preview of the project')
    .option('--json', 'Print the result as JSON')
    .action(async (previewSessionId: string | undefined, _opts: unknown, cmd: Command) => {
      const opts = cmd.optsWithGlobals() as { project?: string; all?: boolean; json?: boolean };
      try {
        const projectId = opts.project ?? loadProjectConfig()?.project_id;
        if (!projectId) throw new Error(`No project linked. Run \`${cliInvocation()} init\` or pass --project <id>.`);
        if (opts.all && previewSessionId) throw new Error('Pass a preview_session_id or --all, not both.');
        const { previews } = openPreviewsFromStatus(
          await callPlatformTool('deploy_status', { project_id: projectId }, { allTools: true }),
        );
        const recorded = loadPreviewRecord(process.cwd(), projectId);
        let targets: string[];
        if (opts.all) targets = previews.map((item) => item.previewSessionId);
        else if (previewSessionId) targets = [previewSessionId];
        else if (recorded && previews.some((item) => item.previewSessionId === recorded.preview_session_id)) targets = [recorded.preview_session_id];
        else if (previews.length === 1) targets = [previews[0].previewSessionId];
        else if (previews.length === 0) throw new Error('No open preview for this project; nothing was closed.');
        else throw new Error(`${previews.length} previews are open and this folder has none of its own; name one, or pass --all: ${previews.map((item) => item.previewSessionId).join(', ')}. Nothing was closed.`);
        if (targets.length === 0) {
          if (opts.json) printJson({ project_id: projectId, closed: [] });
          else console.log('No open previews; nothing was closed.');
          return;
        }
        const client = new ApiClient(getToken());
        const results: Array<{ preview_session_id: string; status: string }> = [];
        let failed = false;
        for (const id of targets) {
          try {
            // The platform answers once the preview is closed and its links stop working; its copy of the
            // production data and files is deleted after the answer, and the platform retries that itself.
            const res = await client.call<{ status?: string }>(
              'POST', '/deploy/preview/close', { project_id: projectId, preview_session_id: id },
            );
            results.push({ preview_session_id: id, status: res?.status ?? 'closed' });
            if (recorded?.preview_session_id === id) clearPreviewRecord(process.cwd());
            forgetPreviewCredential(projectId, id);
            if (!opts.json) success(`Closed preview ${id}. Its copy of the production data and files is deleted afterwards.`);
          } catch (err) {
            failed = true;
            const code = typedErrorCode(err);
            results.push({ preview_session_id: id, status: code ?? 'error' });
            if (!opts.json) {
              error(`Preview ${id} was not closed: ${err instanceof Error ? err.message : String(err)}`, err);
              if (code === 'DRAFT_NOT_FOUND') info(`\`${cliInvocation()} preview list\` shows the open previews.`);
            }
          }
        }
        if (opts.json) printJson({ project_id: projectId, closed: results });
        if (failed) process.exitCode = 1;
      } catch (err) {
        if (opts.json) printJsonError(typedErrorCode(err) ?? 'PREVIEW_CLOSE_FAILED', err instanceof Error ? err.message : String(err), undefined, err);
        else error(err instanceof Error ? err.message : String(err), err);
        process.exitCode = 1;
      }
    });

  preview
    .command('link')
    .description('Mint a fresh single-use link to the open preview (each link works once)')
    .option('--project <id>', 'Override project ID')
    .option('--preview-session <id>', 'Which preview, when more than one is open (its preview_session_id)')
    .option('--json', 'Print { url, preview_session_id, preview_id } as JSON')
    .action(async (_opts: unknown, cmd: Command) => {
      // `preview` also defines --project and --json, and Commander gives them to
      // the parent; optsWithGlobals reads them wherever they were parsed.
      const opts = cmd.optsWithGlobals() as { project?: string; previewSession?: string; json?: boolean };
      try {
        const projectId = opts.project ?? loadProjectConfig()?.project_id;
        if (!projectId) throw new Error(`No project linked. Run \`${cliInvocation()} init\` or pass --project <id>.`);
        const status = await callPlatformTool('deploy_status', { project_id: projectId }, { allTools: true });
        // Without a choice, this folder's own open preview is the one meant.
        const folderPreview = loadPreviewRecord(process.cwd(), projectId)?.preview_session_id;
        const folderOpen = folderPreview && openPreviewsFromStatus(status).previews.some((item) => item.previewSessionId === folderPreview);
        const candidate = choosePreviewCandidate(status, opts.previewSession ?? (folderOpen ? folderPreview : undefined));
        const handoff = await mintPreviewHandoff(
          new ApiClient(getToken()), projectId, candidate.draftId, candidate.candidateReleaseId,
        );
        if (opts.json) {
          printJson({
            url: handoff.capabilityUrl,
            preview_session_id: handoff.draftId,
            preview_id: handoff.candidateReleaseId,
            promote_command: handoff.promoteCommand,
          });
          return;
        }
        printPreviewHandoff(handoff);
        console.log(dim(`   This link works once; run \`${cliInvocation()} preview link\` again for another.`));
      } catch (err) {
        if (opts.json) printJsonError(typedErrorCode(err) ?? 'PREVIEW_LINK_FAILED', err instanceof Error ? err.message : String(err), undefined, err);
        else error(err instanceof Error ? err.message : String(err), err);
        process.exitCode = 1;
      }
    });
}

/** The open preview a fresh link should point at: the one the
 *  caller named, or the only open one. Several open previews and no choice is
 *  an error that lists them, never a guess. */
export function choosePreviewCandidate(
  status: unknown,
  previewSessionId?: string,
): { draftId: string; candidateReleaseId: string } {
  const open = openPreviewsFromStatus(status).previews
    .map((item) => ({ draftId: item.previewSessionId, candidateReleaseId: item.previewId }));
  if (previewSessionId) {
    const match = open.find((item) => item.draftId === previewSessionId);
    if (!match) throw new Error(`No open preview has preview_session_id ${previewSessionId}. Open previews: ${open.map((item) => item.draftId).join(', ') || 'none'}.`);
    return match;
  }
  if (open.length === 0) throw new Error(`No open preview for this project. Start one with: ${cliInvocation()} preview --once`);
  if (open.length > 1) {
    throw new Error(`${open.length} previews are open; name one with --preview-session <id>: ${open.map((item) => item.draftId).join(', ')}.`);
  }
  return open[0];
}

export function registerDev(program: Command) {
  program.command('dev')
    .description('Frontend hot reload with API requests proxied to your deployed project. Backend code runs only after deploy or preview.')
    // dev runs no command of yours: a stray `dev npm run dev` is refused, not ignored.
    .allowExcessArguments(false)
    .option('--project <id>', 'Override project ID')
    .option('--port <port>', 'Local frontend port', '8787')
    .option('--open', 'Open the local frontend in your browser')
    .action(async (opts: { project?: string; port: string; open?: boolean }) => {
      try {
        const projectId = opts.project ?? loadProjectConfig()?.project_id;
        if (!projectId) throw new Error(`No project linked. Run ${cliInvocation()} init or pass --project <id>.`);
        const client = new ApiClient(getToken());
        const target = await getDeployedProjectServingUrl(client, projectId);
        await startFrontendDev(process.cwd(), target, Number(opts.port), opts.open);
      } catch (err) {
        error(err instanceof Error ? err.message : String(err), err);
        process.exitCode = 1;
      }
    });
}

export const CLOUD_DEV_UNAVAILABLE_MESSAGE =
  `\`${cliInvocation()} preview\` is not included in this account\'s plan. `
  + 'Plans that include hosted previews are listed at https://somewhere.cloud/pricing.';

/**
 * Does this account have private previews?
 *
 * Returns `true`/`false` when the platform states it, and `null` when it does
 * not — a read that fails, or a platform that stopped reporting the field.
 * `null` must NEVER refuse: an unknown answer is not a denial, and telling
 * someone whose account works today to upgrade would be a worse bug than the
 * one this check exists to fix. Only an explicit `false` stops the command.
 *
 * That is safe HERE, and only here, because of where the answer is used: an
 * unknown entitlement is read on the path that already requires explicit
 * consent to publish (see resolveBaseRelease), so it can no longer wave through
 * a production release nobody asked for. It is the RELEASE read, not this one,
 * that must refuse when it cannot answer.
 *
 * On a never-published project the platform answers this with the plain plan
 * entitlement (there is no release to bind a preview to yet), which is exactly
 * the case the caller needs.
 */
export async function readCloudDevAllowed(
  projectId: string,
  call: typeof callPlatformTool = callPlatformTool,
): Promise<boolean | null> {
  try {
    const project = unwrapPlatformData(
      await call('project_get', { project_id: projectId }, { allTools: true }),
    );
    if (isRecord(project) && typeof project.cloud_dev_allowed === 'boolean') {
      return project.cloud_dev_allowed;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The plans that include previews, read from the public plan table rather than
 * typed here, so a plan change never leaves this refusal naming the wrong ones.
 * Null when the table cannot be read; the refusal then stays plan-neutral.
 */
export async function readPreviewPlanNames(client: Pick<ApiClient, 'call'>): Promise<string[] | null> {
  try {
    const pricing = await client.call<Record<string, unknown>>('GET', '/pricing');
    const tiers: unknown[] = isRecord(pricing) && Array.isArray(pricing.tiers) ? pricing.tiers : [];
    const names = tiers
      .filter(isRecord)
      .filter((tier) => isRecord(tier.limits) && tier.limits.preview_allowed === true)
      .map((tier) => (typeof tier.name === 'string' ? tier.name : null))
      .filter((name): name is string => name !== null && name.length > 0);
    return names.length ? names : null;
  } catch {
    return null;
  }
}

/** The customer-facing refusal, naming the plans when the table was readable. */
export function cloudDevUnavailableMessage(planNames: string[] | null): string {
  if (!planNames?.length) return CLOUD_DEV_UNAVAILABLE_MESSAGE;
  const list = planNames.length === 1
    ? planNames[0]
    : `${planNames.slice(0, -1).join(', ')} and ${planNames[planNames.length - 1]}`;
  return `\`${cliInvocation()} preview\` is not included in this account\'s plan. `
    + `It is included on the ${list} plan${planNames.length === 1 ? '' : 's'}: https://somewhere.cloud/pricing.`;
}

export class CloudDevUnavailableError extends Error {
  readonly code = 'CLOUD_DEV_NOT_ENABLED';

  constructor() {
    super(CLOUD_DEV_UNAVAILABLE_MESSAGE);
    this.name = 'CloudDevUnavailableError';
  }
}

/**
 * What the platform says about this project's live version.
 *
 * `known: false` is the entire point of this type. The previous shape was
 * `string | null`, and `null` carried two opposite meanings at once: "there is
 * positively nothing live" and "I could not find out". The caller acts on that
 * answer by PUBLISHING THE WORKING DIRECTORY TO PRODUCTION, so collapsing the
 * two costs a customer a production release on a project that was already live
 * — which is exactly what happened, because a Free account's own production
 * deploy status answers 403 today and the 403 became `null`.
 *
 * A read that cannot answer is `unknown`, and unknown never publishes.
 */
export type BaseReleaseState =
  | { known: true; activeReleaseId: string | null }
  | { known: false; reason: string; code?: string };

/**
 * Read the project's live version, distinguishing "nothing is live" from
 * "could not tell". Every failure mode — a refusal, a server error, a dropped
 * connection, a 200 whose shape this CLI does not recognise — is `unknown`.
 *
 * The caller supplies its existing status read so this step does not fetch twice.
 */
export async function readBaseReleaseState(
  readStatus: () => Promise<unknown>,
): Promise<BaseReleaseState> {
  let status: unknown;
  try {
    status = await readStatus();
  } catch (err) {
    const code = typedErrorCode(err);
    return {
      known: false,
      reason: err instanceof Error ? err.message : String(err),
      ...(code ? { code } : {}),
    };
  }
  if (!isRecord(status)) {
    return { known: false, reason: 'the platform did not describe this project.' };
  }
  if (typeof status.active_release_id === 'string') {
    return { known: true, activeReleaseId: status.active_release_id };
  }
  // The ONLY answer that may lead to a publish: the platform states this
  // project is not published. Note the deliberate asymmetry — a project that IS
  // published but does not name a version behind it falls through to unknown
  // below rather than being treated as never-published, because the cost of
  // being wrong in that direction is publishing over a live app.
  if (status.published === false) return { known: true, activeReleaseId: null };
  return {
    known: false,
    reason: 'the platform did not say which version of this project is live.',
  };
}

/** The live version could not be read, so nothing may be published over it. */
export class BaseReleaseUnknownError extends Error {
  readonly code: string;

  constructor(readonly reason: string, platformCode?: string) {
    super(platformCode === 'PROJECT_NOT_FOUND'
      ? 'Project not found or you do not have access to it. Nothing was created or changed.'
      : 'Could not tell whether this project already has a live version, so nothing was published. '
        + `The platform said: ${reason}`);
    this.code = platformCode === 'PROJECT_NOT_FOUND' ? platformCode : 'BASE_RELEASE_UNKNOWN';
    this.name = 'BaseReleaseUnknownError';
  }
}

/**
 * Publishing this directory to production was never agreed to.
 *
 * `declined` — asked, and the answer was no.
 * `not-asked` — nothing here could ask (a script, an agent, a piped shell), so
 * the answer is no by default. Consent that cannot be given is not consent.
 */
export class PublishConsentRequiredError extends Error {
  readonly code = 'PUBLISH_CONSENT_REQUIRED';

  constructor(readonly why: 'declined' | 'not-asked') {
    super('Nothing was published.');
    this.name = 'PublishConsentRequiredError';
  }
}

export type PublishConsent = 'granted' | 'declined' | 'not-asked';

/** Missing folder provenance cannot be repaired by observing the live release. */
export class SourceBaseRequiredError extends Error {
  readonly code = 'BASE_RELEASE_REQUIRED';
  constructor() {
    super(`This folder has no usable source base. Save your edits, run \`${cliInvocation()} pull\`, then reapply them before starting a preview. Nothing was published.`);
    this.name = 'SourceBaseRequiredError';
  }
}

/** The folder's source was read from a production version that is no longer
 *  live. The platform refuses that snapshot (STALE_RELEASE_BASE) only after
 *  uploading and building it; the folder already knows, so say it first. */
export class SourceBaseStaleError extends Error {
  readonly code = 'STALE_RELEASE_BASE';
  constructor(readonly baseReleaseId: string, readonly activeReleaseId: string) {
    super('Production changed since this folder was last pulled or deployed, so a new preview cannot start from it. '
      + `Nothing was uploaded. Next: run \`${cliInvocation()} pull\` (it keeps your edits and stops if a file changed both here `
      + `and live), then \`${cliInvocation()} preview\` again.`);
    this.name = 'SourceBaseStaleError';
  }
}

export class FirstPublishReleaseUnknownError extends Error {
  readonly code = 'PUBLISHED_RELEASE_UNKNOWN';
  constructor() {
    super(`The first publish completed but did not return its release. Save your edits, run \`${cliInvocation()} pull\`, then reapply them before starting a preview.`);
    this.name = 'FirstPublishReleaseUnknownError';
  }
}

/** Keep the folder's observed base. Live status only establishes availability;
 *  an empty project can be published once after explicit consent. */
export async function resolveBaseRelease(args: {
  sourceBase: { releaseId: string | null } | null;
  cloudDevAllowed: () => Promise<boolean | null>;
  readBaseReleaseState: () => Promise<BaseReleaseState>;
  confirmPublish: () => Promise<PublishConsent>;
  publish: () => Promise<string | undefined>;
  announce?: (message: string) => void;
}): Promise<{ baseReleaseId: string; published: boolean }> {
  if ((await args.cloudDevAllowed()) === false) throw new CloudDevUnavailableError();

  const state = await args.readBaseReleaseState();
  if (!state.known) throw new BaseReleaseUnknownError(state.reason, state.code);
  if (!args.sourceBase) throw new SourceBaseRequiredError();
  if (args.sourceBase.releaseId) {
    if (state.activeReleaseId && args.sourceBase.releaseId !== state.activeReleaseId) {
      throw new SourceBaseStaleError(args.sourceBase.releaseId, state.activeReleaseId);
    }
    return { baseReleaseId: args.sourceBase.releaseId, published: false };
  }
  if (state.activeReleaseId) throw new SourceBaseRequiredError();

  args.announce?.(
    'This project has never been published, so there is no live version for a private preview to build on.',
  );
  args.announce?.(
    'Publishing it once now would put the files in this directory in front of your users. '
    + 'After that, every preview stays private to you and production only changes when you promote.',
  );
  const consent = await args.confirmPublish();
  if (consent !== 'granted') throw new PublishConsentRequiredError(consent);

  const publishedReleaseId = await args.publish();
  if (!publishedReleaseId?.trim()) throw new FirstPublishReleaseUnknownError();
  return { baseReleaseId: publishedReleaseId, published: true };
}

/**
 * Ask, once, before the one thing `somewhere preview` can do to a live site.
 *
 * A prompt is the primary mechanism rather than a bare flag because the publish
 * happens on a FIRST run, when nobody knows a flag is needed — a flag-only
 * design would either block every interactive first run or, worse, be added
 * blindly and re-open the hole. A prompt nobody can answer is not consent
 * either, so a non-interactive shell (a script, an agent, a piped terminal)
 * gets `not-asked` and the refusal names `--publish-first`, which is the same
 * consent given up front.
 */
export async function readPublishConsent(publishFirst: boolean): Promise<PublishConsent> {
  if (publishFirst) return 'granted';
  if (!process.stdin.isTTY) return 'not-asked';
  const { ok } = await prompts({
    type: 'confirm',
    name: 'ok',
    message: 'Publish this directory to production now, so the preview has a live version to build on?',
    initial: false,
  });
  return ok === true ? 'granted' : 'declined';
}

async function reportCloudDevUnavailable(client: ApiClient, json?: boolean): Promise<void> {
  const message = cloudDevUnavailableMessage(await readPreviewPlanNames(client));
  if (json) printJsonError('CLOUD_DEV_NOT_ENABLED', message);
  else {
    error(message);
    info('Nothing was created or changed — whatever is live stays live.');
    info(`\`${cliInvocation()} deploy\` publishes to production on any plan, and \`${cliInvocation()} dev\` runs the same app on your machine.`);
  }
  process.exitCode = 1;
}

/** `preview --project <ref>` named a project other than the one this folder is linked to. */
export function formatLinkedPreviewMismatch(linkedProjectId: string, ref: string, resolvedProjectId: string): string {
  return [
    `This folder is linked to project ${linkedProjectId} (in .somewhere.json), but --project ${ref} names a different project (${resolvedProjectId}). Nothing was uploaded and no preview was opened.`,
    '',
    'Next steps:',
    `  Preview this folder's linked project: run \`${cliInvocation()} preview\` (no --project).`,
    `  Work on ${ref}: run \`${cliInvocation()} pull ${shellQuote(ref)} --out <fresh-folder>\`, re-apply your changes there, then run \`${cliInvocation()} preview\`.`,
  ].join('\n');
}

async function runHotDeploy(opts: { project?: string; publishFirst?: boolean; json?: boolean; once?: boolean; new?: boolean }) {
  const token = getToken();
  const client = new ApiClient(token);
  const cwd = process.cwd();

  let projectId = opts.project;
  let subdomain: string | undefined;
  if (!projectId) {
    const config = loadProjectConfig();
    if (!config) {
      error(`No project linked. Run \`${cliInvocation()} init\` or pass --project <id>.`);
      process.exit(1);
    }
    projectId = config.project_id;
    subdomain = config.subdomain;
  }
  // The project read supplies the same entitlement as project_get, without
  // starting an MCP session. An unknown result still follows the existing
  // entitlement and release checks before any upload.
  const login = loadConfig();
  // Near expiry, a read can rotate the shared refresh token.
  const parallelReads = !login?.refresh_token || Date.parse(login.access_expires_at ?? '') - Date.now() > 120_000;
  // In a linked folder an explicit --project is confirmed against the link before anything is uploaded, as in `deploy`.
  const linkedProjectId = opts.project ? loadProjectConfig(cwd)?.project_id : undefined;
  type PreviewProject = { id?: string; cloud_dev_allowed?: boolean };
  const projectRead: Promise<PreviewProject | null> = linkedProjectId
    ? readConfirmedProject<PreviewProject>(client, projectId)
    : client.call<PreviewProject>('GET', `/projects/${encodeURIComponent(projectId)}`).catch(() => null);
  const earlyNotices = parallelReads ? showProjectNotices(client, projectId) : undefined;
  let project: PreviewProject | null;
  try {
    project = await projectRead;
  } catch (err) {
    reportUnconfirmedTarget(err, 'preview', linkedProjectId!, projectId, opts.json === true);
    process.exit(1);
  }
  if (linkedProjectId && project?.id) {
    if (project.id !== linkedProjectId) {
      error(formatLinkedPreviewMismatch(linkedProjectId, projectId, project.id));
      process.exit(1);
    }
    // The ref may have been the linked project's slug: this folder's own base and preview are recorded under its id.
    projectId = project.id;
  }
  const previewAllowed = typeof project?.cloud_dev_allowed === 'boolean' ? project.cloud_dev_allowed : null;
  if (previewAllowed === false) {
    await reportCloudDevUnavailable(client, opts.json);
    return;
  }
  // A credentials file the source names refuses before upload.
  const collected = collectFiles(cwd);
  const sensitiveRefusal = sensitiveReferenceRefusal(collected);
  if (sensitiveRefusal) {
    if (opts.json) printJsonError('SENSITIVE_FILE_REFERENCED', sensitiveRefusal);
    else error(sensitiveRefusal);
    process.exit(1);
  }
  const sizeRefusal = oversizeRefusal(collected);
  if (sizeRefusal) {
    if (opts.json) printJsonError('FILE_TOO_LARGE', sizeRefusal);
    else error(sizeRefusal);
    process.exit(1);
  }
  const { files, binaryFiles, functions } = collected;
  const firstOperationId = `previewop_${randomUUID()}`;
  const showPublishProgress = opts.publishFirst === true && opts.json !== true;
  const phase = <T>(label: string, operation: () => Promise<T>): Promise<T> =>
    showPublishProgress ? runPreviewPhase(label, operation) : operation();
  const say = opts.json ? () => {} : info;

  // One preview per folder: continue the one this folder opened while it is
  // open and still promotable, instead of copying production again.
  const recorded = loadPreviewRecord(cwd, projectId);
  const notices = earlyNotices ?? showProjectNotices(client, projectId);
  let stopPrestart = previewAllowed === true && !login?.claim_access
    ? startDeployPrestart(client, projectId) : undefined;
  if (!parallelReads) await notices;
  const previewAccess = previewAllowed === null && parallelReads && (opts.new || !recorded)
    ? readCloudDevAllowed(projectId)
    : undefined;
  // Use the same snapshot to find a continued preview and validate a new base.
  const status = client.call('GET', '/deploy/status', undefined, { project_id: projectId });
  const readBase = () => readBaseReleaseState(() => status);
  let openNow: { activeReleaseId: string | null; previews: OpenPreview[] } = { activeReleaseId: null, previews: [] };
  try {
    const snapshot = await status;
    if (recorded || !opts.new) openNow = openPreviewsFromStatus(snapshot);
  } catch {
    // The base check below reports the status error if a preview can't be continued.
  }
  await notices;
  const decision = decideContinue({
    recorded, open: openNow.previews, activeReleaseId: openNow.activeReleaseId, forceNew: opts.new === true,
  });
  let draftId: string;
  let expectedPreviewId: string | null;
  if (decision.action === 'continue') {
    draftId = decision.preview.previewSessionId;
    expectedPreviewId = decision.preview.previewId;
    const when: string[] = [];
    if (decision.preview.createdAt) when.push(`opened ${formatDuration(Date.now() - Date.parse(decision.preview.createdAt))} ago`);
    if (decision.preview.expiresAt) when.push(`closes in ${formatDuration(Date.parse(decision.preview.expiresAt) - Date.now())} if unused`);
    say(`Continuing this folder's preview ${draftId}${when.length ? ` (${when.join(', ')})` : ''}.`);
    say('Pass --new to open a fresh preview with a new copy of production data instead.');
  } else {
    draftId = `draft_${randomUUID()}`;
    expectedPreviewId = null;
    if (decision.reason === 'stale') {
      if (!opts.json) {
        warn(`This folder's preview ${decision.recorded.preview_session_id} was opened from an older production version, so it can no longer be promoted. Opening a new one.`);
        info(`It still holds a copy of production data until it expires; close it with: ${cliInvocation()} preview close ${decision.recorded.preview_session_id}`);
      }
    } else if (decision.reason === 'not-open') {
      say(`This folder's last preview ${decision.recorded.preview_session_id} is no longer open; opening a new one.`);
      clearPreviewRecord(cwd);
    } else if (decision.reason === 'none-recorded' && openNow.previews.length > 0) {
      say(`${openNow.previews.length} other preview${openNow.previews.length === 1 ? ' is' : 's are'} open for this project (${cliInvocation()} preview list). Opening a new one for this folder.`);
    }
  }

  // The first preview snapshot must name the production release it was read
  // from (base_release_id) — the platform binds the preview to that exact
  // source release. Everything about how that id is obtained, including
  // the refusal to invent one, lives in resolveBaseRelease. A continued
  // preview already has its base.
  let baseReleaseId: string | null = null;
  if (expectedPreviewId === null) try {
    const resolved = await resolveBaseRelease({
      sourceBase: readSourceBase(loadProjectConfig(cwd), projectId),
      cloudDevAllowed: () => phase('Checking preview access', async () => previewAllowed ?? previewAccess ?? readCloudDevAllowed(projectId)),
      readBaseReleaseState: () => phase('Checking the production release', readBase),
      confirmPublish: () => readPublishConsent(opts.publishFirst === true),
      announce: opts.json ? () => {} : info,
      publish: async () => {
        const result = await phase('Publishing the first production version', () =>
          callDraftCandidate<DeployResult>(client, '/deploy', {
            project_id: projectId,
            scope: 'all',
            base_release_id: null,
            files,
            binary_files: binaryFiles,
            functions,
            replace_functions: true,
          }, (retryError) => {
            info(`Publish attempt ended with ${previewPlatformState(retryError)}; retrying the same operation once.`);
          }));
        const releaseId = result.active_release_id ?? result.release_id;
        if (releaseId?.trim()) saveSourceBase(cwd, projectId, releaseId);
        return releaseId;
      },
    });
    baseReleaseId = resolved.baseReleaseId;
    if (resolved.published) success('Published — this project now has a live version.');
  } catch (err) {
    // A completed publish with an unnamed release needs truthful recovery copy;
    // refusal paths below must not claim that anything was published.
    if (err instanceof SourceBaseRequiredError || err instanceof FirstPublishReleaseUnknownError
        || err instanceof SourceBaseStaleError) {
      if (opts.json) printJsonError(err.code, err.message);
      else error(err.message);
      process.exit(1);
    }
    if (err instanceof CloudDevUnavailableError) {
      await reportCloudDevUnavailable(client, opts.json);
      return;
    }
    if (err instanceof BaseReleaseUnknownError) {
      if (err.code === 'PROJECT_NOT_FOUND') {
        if (opts.json) printJsonError(err.code, err.message);
        else error(`${err.code}: ${err.message}`);
        process.exit(1);
      }
      error(err.message);
      info('Nothing was created or changed — whatever is live stays live.');
      info(`Try \`${cliInvocation()} preview\` again. To publish this directory to production deliberately, run \`${cliInvocation()} deploy\`.`);
      process.exit(1);
    }
    if (err instanceof PublishConsentRequiredError) {
      if (opts.json) {
        printJsonError(
          err.code,
          err.why === 'declined'
            ? 'Publishing the first production version was declined. Nothing was created or changed.'
            : 'This project has never been published, so a preview has no live version to build on. Re-run with --publish-first to publish deliberately. Nothing was created or changed.',
        );
        process.exit(1);
      }
      if (err.why === 'declined') {
        warn('Nothing was published — whatever is live stays live.');
      } else {
        error('This project has never been published, so a preview has no live version to build on.');
        info(`Re-run as \`${cliInvocation()} preview --publish-first\` to publish this directory to production first, or run \`${cliInvocation()} deploy\` yourself.`);
        info('Nothing was created or changed — whatever is live stays live.');
      }
      process.exit(1);
    }
    if (!(isBuildError(err) && renderBuildError(err, cwd))) {
      error(err instanceof Error ? err.message : String(err), err);
    }
    error('Could not publish the first version, so the private preview has nothing to build on.');
    process.exit(1);
  }

  // Initial full sync to the PREVIEW slot (preview: true). Writes only the
  // owner-gated dev slot — never prod, never a version bump or history entry.
  // /deploy/patch rejects projects with no prior deploy, so a full (preview)
  // deploy first establishes the sandbox AND returns the {slug}-dev URL.
  const spinner = showPublishProgress ? null : ora('Syncing to preview...').start();

  let candidateReleaseId: string | null = null;
  let initialHandoff: PreviewCandidateHandoff;
  let initialWarnings: string[] = [];
  let initialAutoOpenUrl: string | undefined;
  try {
    // Exact-draft complete-snapshot contract (DRAFT_COMPLETE_SNAPSHOT_REQUIRED):
    // scope:"all", the complete files/binary_files/functions maps (empty maps
    // when there are none), and replace_functions:true. All bytes inline.
    const body: Record<string, unknown> = {
      project_id: projectId,
      scope: 'all',
      files,
      binary_files: binaryFiles,
      functions,
      replace_functions: true,
      preview: true,
      preview_session_id: draftId,
      preview_operation_id: firstOperationId,
      expected_preview_id: expectedPreviewId,
      ...(baseReleaseId !== null ? { base_release_id: baseReleaseId } : {}),
    };
    if (!login?.claim_access) stopPrestart ??= startDeployPrestart(client, projectId);
    const res = await phase('Syncing the first private preview', () =>
      callDraftCandidate<DeployResult>(client, '/deploy', body, (retryError) => {
        info(`Preview sync ended with ${previewPlatformState(retryError)}; retrying the same operation once.`);
      })).finally(stopPrestart);
    const returnedPreviewSessionId = res.preview_session_id ?? res.draft_id;
    const returnedPreviewId = res.preview_id ?? res.candidate_release_id;
    if (returnedPreviewSessionId !== draftId
        || typeof returnedPreviewId !== 'string'
        || typeof res.preview_url !== 'string') {
      throw new Error('The platform did not return the exact preview created by this session.');
    }
    // The validated value, not the legacy field it may have fallen back FROM:
    // reading res.candidate_release_id here would discard the alias resolution
    // two lines above and break the moment the platform returns only the
    // canonical preview_id.
    candidateReleaseId = returnedPreviewId;
    // This folder's preview, with its files exactly as sent: the next
    // `somewhere preview` continues it, and promoting it moves the folder's base.
    savePreviewRecord(cwd, {
      project_id: projectId,
      preview_session_id: draftId,
      preview_id: candidateReleaseId,
      files: hashSent(collected, collected.published),
    });
    // Watch mode opens a browser. Its one-use link must be separate from the
    // link printed for the builder. --once only prints the link.
    if (!opts.once) {
      initialAutoOpenUrl = (await mintPreviewHandoff(client, projectId, draftId, candidateReleaseId)).capabilityUrl;
    }
    initialHandoff = await mintPreviewHandoff(client, projectId, draftId, candidateReleaseId);
    spinner?.stop();
    // The same two numbers, in the same shape, that `somewhere deploy` and
    // `somewhere promote` print. "Synced 3 files" hid the function inside one
    // number and then a later line counted it separately, so one project
    // reported three different sizes of itself.
    success(`Synced ${formatPublishSurface(countPublishSurface({ files, binaryFiles, functions }))} to preview`);
    if (expectedPreviewId === null) say(`Opened preview ${draftId} for this folder; \`${cliInvocation()} preview\` continues it until it is promoted, closed or expires.`);
    initialWarnings = res.warnings ?? [];
  } catch (err) {
    spinner?.fail('Initial sync failed');
    if (!(isBuildError(err) && renderBuildError(err, cwd, `The preview was not updated. Fix the error, then run \`${cliInvocation()} preview\` again.`))) {
      error(err instanceof Error ? err.message : String(err), err);
    }
    const code = typedErrorCode(err);
    if (code === 'STALE_RELEASE_BASE') {
      info(`Next: run \`${cliInvocation()} pull\` (it keeps your edits), then \`${cliInvocation()} preview\` again.`);
    } else if (expectedPreviewId !== null && code && ['DRAFT_SESSION_TERMINAL', 'DRAFT_CANDIDATE_CONFLICT', 'DRAFT_VERSION_MISMATCH', 'DRAFT_NOT_FOUND'].includes(code)) {
      info(`Preview ${draftId} cannot take this save. Next: \`${cliInvocation()} preview --new\` opens a fresh preview.`);
    }
    process.exit(1);
  }

  if (opts.once) {
    // Agents cannot sit in a watch loop: print the link and the promote
    // command, then exit. The preview stays open on the platform until it is
    // promoted or expires; `somewhere preview link` mints another link.
    console.log('');
    printPreviewHandoff(initialHandoff, initialWarnings);
    console.log(`   Test it: ${cliInvocation()} test --preview (targets this preview, so use test inputs for any external calls)`);
    console.log(dim('   private to you. The preview stays open until you promote it or it expires.'));
    console.log(dim(`   Each link works once; mint another with: ${cliInvocation()} preview link`));
    process.exit(0);
  }

  console.log('');
  printPreviewHandoff(initialHandoff, initialWarnings);
  if (initialAutoOpenUrl) open(initialAutoOpenUrl).catch(() => {});

  // Debounced batch of changes. Saving three files in quick succession ships
  // one patch, not three.
  const pendingChanged = new Set<string>();
  const pendingDeleted = new Set<string>();
  // The local paths the preview holds.
  const inPreview = new Set(collected.published);
  // A save that was refused or failed waits here until the next save.
  const heldChanged = new Set<string>();
  const heldDeleted = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let deploying = false;
  let observedSessionActive = false;
  let previewEnded = false;
  let pollingSession = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  const ignored = (p: string) => {
    const rel = relative(cwd, p);
    if (!rel || rel.startsWith('..')) return false;
    const segments = rel.split(/[\\/]/);
    // Files the sensitive-path policy names are never uploaded.
    return isSensitiveDeployPath(segments.join('/')) || segments.some(neverPublishedName);
  };
  const watcher = chokidar.watch(cwd, { ignoreInitial: true, ignored });
  const watcherReady = new Promise<void>((resolve) => watcher.once('ready', () => resolve()));

  const finishPreview = async (
    reason: 'promoted' | 'closed',
    savedChangeWaiting: boolean,
  ): Promise<void> => {
    if (previewEnded) return;
    previewEnded = true;
    console.log('');
    if (reason === 'promoted') {
      success('Promoted — this preview is now your live app, and the preview has finished.');
    } else {
      info('This preview has finished.');
    }
    if (savedChangeWaiting) {
      info('This preview had already finished, so your save was not applied. It is still in your local files.');
    }
    if (savedChangeWaiting) {
      info(`Run ${teal(`${cliInvocation()} preview`)} again to preview that save.`);
    } else {
      info(`Run ${teal(`${cliInvocation()} preview`)} to keep previewing.`);
    }
    if (timer) clearTimeout(timer);
    if (pollTimer) clearInterval(pollTimer);
    await watcher.close().catch(() => {});
    process.exit(0);
  };

  let staleWarned = false;
  const warnStaleOnce = () => {
    if (staleWarned) return;
    staleWarned = true;
    console.log('');
    warn('Production changed since this preview opened (a deploy, promote or rollback), so this preview can no longer be promoted. Saves still update it for review.');
    info(`To ship these edits: stop here (Ctrl-C), run ${teal(`${cliInvocation()} pull`)} (it keeps your edits), then ${teal(`${cliInvocation()} preview`)}; it opens a fresh preview. Close this one with ${teal(`${cliInvocation()} preview close ${draftId}`)}.`);
  };

  let waitingSince: number | null = null;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    waitingSince ??= Date.now();
    timer = setTimeout(flush, Math.max(0, Math.min(DEBOUNCE_MS, waitingSince + MAX_SAVE_WAIT_MS - Date.now())));
  };

  const flush = async () => {
    waitingSince = null;
    if (deploying) {
      schedule(); // re-arm; a deploy is in flight
      return;
    }
    // A change to a file that is not published costs no request.
    const plan = planPreviewSave(cwd, { pendingChanged, pendingDeleted, heldChanged, heldDeleted }, inPreview);
    if (plan.action === 'none') return;
    deploying = true;
    try {
      // Promotion closes a preview. If that happened between polls, this save
      // is not sent, and the loop ends saying so.
      const { state, stale } = await readPreviewSession(
        client,
        projectId!,
        draftId,
        candidateReleaseId!,
      );
      if (state === 'active') observedSessionActive = true;
      if (state === 'promoted' || state === 'closed'
          || (state === 'missing' && observedSessionActive)) {
        await finishPreview(state === 'promoted' ? 'promoted' : 'closed', true);
        return;
      }
      if (stale) warnStaleOnce();
      if (plan.action === 'refuse') {
        error(plan.message);
        return;
      }
      const nextCandidate = await deployBatch(
        client,
        projectId!,
        cwd,
        plan.upload,
        plan.deleted,
        draftId,
        candidateReleaseId!,
      );
      if (nextCandidate) {
        candidateReleaseId = nextCandidate;
        for (const path of plan.deleted) inPreview.delete(path);
        for (const path of plan.upload) inPreview.add(path);
      } else {
        // Not confirmed in the preview: the next save carries it.
        for (const path of plan.upload) heldChanged.add(path);
        for (const path of plan.deleted) heldDeleted.add(path);
      }
    } catch (err) {
      if (!(err instanceof PreviewFinishedError)) throw err;
      await finishPreview(err.reason, true);
    } finally {
      deploying = false;
      if (!previewEnded && (pendingChanged.size || pendingDeleted.size)) schedule();
    }
  };

  const onChange = (abs: string) => {
    const rel = relative(cwd, abs).split(sep).join('/');
    pendingChanged.add(rel);
    pendingDeleted.delete(rel);
    schedule();
  };
  const onUnlink = (abs: string) => {
    const rel = relative(cwd, abs).split(sep).join('/');
    pendingDeleted.add(rel);
    pendingChanged.delete(rel);
    schedule();
  };

  watcher.on('add', onChange).on('change', onChange).on('unlink', onUnlink);

  // The watcher reports nothing from before it was ready. Send what changed
  // since the first sync read this folder, then say it is being watched.
  await watcherReady;
  reportUnseenFiles(watcher, cwd, ignored);
  queueChangesSince(cwd, hashSent(collected, collected.published), { pendingChanged, pendingDeleted });
  await flush();
  console.log(`${green('👀')} ${bold('Watching')} ${dim(cwd)} ${dim('for changes')}`);
  console.log(dim('   private to you — save a file and the preview updates. Not live to users.'));
  console.log(dim('   Ctrl-C to stop.\n'));

  const pollSession = async () => {
    if (previewEnded || deploying || pollingSession) return;
    pollingSession = true;
    const checkedReleaseId = candidateReleaseId;
    try {
      const { state, stale } = await readPreviewSession(client, projectId!, draftId, candidateReleaseId!);
      // A save that started during this read makes its own check.
      if (deploying || candidateReleaseId !== checkedReleaseId) return;
      if (stale) warnStaleOnce();
      if (state === 'active') {
        observedSessionActive = true;
        return;
      }
      if (state === 'promoted' || state === 'closed'
          || (state === 'missing' && observedSessionActive)) {
        const saveWaiting = [pendingChanged, pendingDeleted, heldChanged, heldDeleted].some((paths) => paths.size > 0);
        await finishPreview(state === 'promoted' ? 'promoted' : 'closed', saveWaiting);
      }
    } finally {
      pollingSession = false;
    }
  };
  void pollSession();
  pollTimer = setInterval(() => void pollSession(), previewPollMs());

  process.on('SIGINT', () => {
    console.log(`\n${dim('Stopped watching.')}`);
    if (pollTimer) clearInterval(pollTimer);
    watcher.close().finally(() => process.exit(0));
  });
}

export interface PreviewSaveQueue {
  pendingChanged: Set<string>;
  pendingDeleted: Set<string>;
  heldChanged: Set<string>;
  heldDeleted: Set<string>;
}

/** Queue every published file that is new, different or gone since `sent` (one hash per path) was read. */
export function queueChangesSince(cwd: string, sent: Record<string, string>, queue: Pick<PreviewSaveQueue, 'pendingChanged' | 'pendingDeleted'>): void {
  const now = collectFiles(cwd, { allowHandlerCollision: true });
  const hashes = hashSent(now, now.published);
  const present = new Set([...now.published, ...now.oversize.map((entry) => entry.path)]);
  for (const path of present) if (hashes[path] === undefined || hashes[path] !== sent[path]) queue.pendingChanged.add(path);
  for (const path of Object.keys(sent)) if (!present.has(path)) queue.pendingDeleted.add(path);
}

/**
 * Decide one preview save. The pending saves (and any save held back earlier)
 * are taken from the queue. Files a deploy would not publish are dropped, and
 * a save of only those leaves a held save waiting; a file over the per-file
 * limit refuses the whole save, which is held unchanged until the next save so
 * nothing is lost and nothing is retried in a loop. `inPreview` is the local
 * paths the preview holds: only those can be deleted from it.
 */
export function planPreviewSave(cwd: string, queue: PreviewSaveQueue, inPreview: ReadonlySet<string>):
  | { action: 'none' }
  | { action: 'refuse'; message: string }
  | { action: 'send'; upload: string[]; deleted: string[] } {
  if (!queue.pendingChanged.size && !queue.pendingDeleted.size) return { action: 'none' };
  const changed = [...new Set([...queue.heldChanged, ...queue.pendingChanged])].filter((rel) => !queue.pendingDeleted.has(rel));
  const deleted = [...new Set([...queue.heldDeleted, ...queue.pendingDeleted])].filter((rel) => !queue.pendingChanged.has(rel));
  const refuse = (message: string) => {
    queue.pendingChanged.clear(); queue.pendingDeleted.clear(); queue.heldChanged.clear(); queue.heldDeleted.clear();
    for (const rel of changed) queue.heldChanged.add(rel);
    for (const rel of deleted) queue.heldDeleted.add(rel);
    return { action: 'refuse' as const, message };
  };
  let checked: ReturnType<typeof previewBatchCheck>;
  try {
    checked = previewBatchCheck(cwd, changed);
  } catch (err) {
    return refuse(`Preview unchanged. ${err instanceof Error ? err.message : String(err)} Save again to send the held changes.`);
  }
  const sendable = new Set([...checked.upload, ...checked.oversize.map((entry) => entry.path)]);
  const counts = [...queue.pendingChanged].some((rel) => sendable.has(rel))
    || [...queue.pendingDeleted].some((rel) => inPreview.has(rel) || queue.heldChanged.has(rel));
  if (!counts) {
    queue.pendingChanged.clear(); queue.pendingDeleted.clear();
    return { action: 'none' };
  }
  // Check against untouched handlers too. A refused addition never reached the
  // preview, so removing it must not delete the original handler.
  const next = new Set(inPreview);
  for (const path of deleted) next.delete(path);
  for (const path of checked.upload) next.add(path);
  const collision = handlerCollision(next);
  if (checked.oversize.length || collision) {
    return refuse(collision
      ? `Preview unchanged. ${collision} Save again to send the held changes.`
      : previewOversizeRefusal(checked.oversize));
  }
  queue.pendingChanged.clear(); queue.pendingDeleted.clear(); queue.heldChanged.clear(); queue.heldDeleted.clear();
  const removed = deleted.filter((path) => inPreview.has(path));
  return checked.upload.length || removed.length ? { action: 'send', upload: checked.upload, deleted: removed } : { action: 'none' };
}

async function deployBatch(
  client: ApiClient,
  projectId: string,
  cwd: string,
  changed: string[],
  deleted: string[],
  draftId: string,
  expectedCandidateReleaseId: string,
): Promise<string | null> {
  const updateFiles: Record<string, string> = {};
  const updateFunctions: Record<string, string> = {};
  const updateBinary: Record<string, string> = {};
  const deleteKeys: string[] = [];
  const update = { files: updateFiles, functions: updateFunctions, binaryFiles: updateBinary };
  const sent: string[] = [];

  for (const rel of changed) {
    const abs = join(cwd, rel);
    if (!existsSync(abs)) continue; // changed-then-deleted within the window
    classifyInto(update, cwd, rel);
    sent.push(rel);
  }
  for (const rel of deleted) {
    const { kind, key } = classifyKey(rel);
    // Moving a handler between the two layouts only replaces its contents.
    if (kind !== 'function' || !Object.hasOwn(updateFunctions, key)) deleteKeys.push(key);
  }

  const operationId = `previewop_${randomUUID()}`;
  const body: Record<string, unknown> = {
    project_id: projectId,
    preview: true,
    preview_session_id: draftId,
    preview_operation_id: operationId,
    expected_preview_id: expectedCandidateReleaseId,
  };
  if (Object.keys(updateFiles).length) body.update_files = updateFiles;
  if (Object.keys(updateFunctions).length) body.update_functions = updateFunctions;
  if (Object.keys(updateBinary).length) body.update_binary_files = updateBinary;
  if (deleteKeys.length) body.delete_files = deleteKeys;

  // Nothing real to ship (e.g. every changed file vanished) — skip quietly.
  if (!Object.keys(updateFiles).length
      && !Object.keys(updateFunctions).length
      && !Object.keys(updateBinary).length
      && !deleteKeys.length) return null;

  const label = describeBatch(changed, deleted);
  const t0 = Date.now();
  process.stdout.write(`${dim(stamp())} ${label} ${dim('→ updating preview...')}`);

  try {
    const r = await callDraftCandidate<PatchResult>(client, '/deploy/patch', body);
    const returnedPreviewSessionId = r.preview_session_id ?? r.draft_id;
    const returnedPreviewId = r.preview_id ?? r.candidate_release_id;
    if (returnedPreviewSessionId !== draftId || typeof returnedPreviewId !== 'string') {
      throw new Error('The platform did not return the exact updated preview.');
    }
    const nextCandidate = returnedPreviewId;
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    // Carriage-return overwrites the "updating..." line with the verdict.
    process.stdout.write('\r\x1b[K');

    if (r.bundle_error) {
      console.log(`${dim(stamp())} ${label} ${red('✗ compile failed')} ${dim(`(${secs}s)`)}`);
      error(r.bundle_error);
      info(dim('Your last working preview is still up. Fix and save again.'));
      return null;
    }
    if (r.function_errors?.length) {
      console.log(`${dim(stamp())} ${label} ${yellow('⚠ functions degraded')} ${dim(`(${secs}s)`)}`);
      for (const fe of r.function_errors) {
        const route = typeof fe === 'string' ? fe : fe.route ?? '';
        const detail = typeof fe === 'string' ? '' : fe.error ? ` — ${fe.error}` : '';
        warn(`${route}${detail}`);
      }
      return null;
    }
    if (r.warnings?.length) {
      console.log(`${dim(stamp())} ${label} ${yellow('⚠ preview')} ${dim(`(${secs}s)`)}`);
      for (const w of r.warnings) warn(w);
    } else {
      console.log(`${dim(stamp())} ${label} ${green('✓ preview')} ${dim(`(${secs}s)`)}`);
    }
    // Keep this folder's record equal to what the preview now holds.
    const record = loadPreviewRecord(cwd, projectId);
    if (record && record.preview_session_id === draftId) {
      const nextFiles = { ...record.files };
      for (const rel of deleted) delete nextFiles[rel];
      Object.assign(nextFiles, hashSent(update, sent));
      savePreviewRecord(cwd, { ...record, preview_id: nextCandidate, files: nextFiles });
    }
    try {
      const handoff = await mintPreviewHandoff(client, projectId, draftId, nextCandidate);
      printPreviewHandoff(handoff);
    } catch (err) {
      error(`Preview updated, but its capability URL could not be created: ${err instanceof Error ? err.message : String(err)}`, err);
      printPreviewIdentity(draftId, nextCandidate, projectId);
    }
    return nextCandidate;
  } catch (err) {
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    process.stdout.write('\r\x1b[K');
    if (isBuildError(err)) {
      console.log(`${dim(stamp())} ${label} ${red('✗ compile failed')} ${dim(`(${secs}s)`)} ${yellow(buildErrorSummary(err))}`);
      renderBuildError(err, cwd, 'The preview was not updated.');
      info(dim('Your last working preview is still up. Fix and save again.'));
      return null;
    }
    const finished = previewFinishedReason(err);
    if (finished) {
      // Not a failed save — the preview itself is over. The loop stops on it.
      throw new PreviewFinishedError(finished);
    }
    console.log(`${dim(stamp())} ${label} ${red('✗ failed')} ${dim(`(${secs}s)`)}`);
    error(err instanceof Error ? err.message : String(err), err);
    return null;
  }
}

function describeBatch(changed: string[], deleted: string[]): string {
  const parts: string[] = [];
  if (changed.length === 1 && !deleted.length) return teal(changed[0]);
  if (deleted.length === 1 && !changed.length) return `${teal(deleted[0])} ${dim('(deleted)')}`;
  if (changed.length) parts.push(`${changed.length} changed`);
  if (deleted.length) parts.push(`${deleted.length} deleted`);
  return teal(parts.join(', '));
}

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `[${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}]`;
}

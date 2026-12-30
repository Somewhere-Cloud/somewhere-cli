import { isDatabaseFilePath, isRootDatabaseProjectPath } from '../lib/vendor/serve-guard.js';
import { startDeployPrestart } from '../lib/deploy-prestart.js';
import { protectDeployFiles } from '../lib/vendor/deploy-protected-files.js';
import { FIRST_CLI_PERMISSION } from '../lib/first-cli-permission.js';
import { readStarterProjectName, starterNameSlug } from '../lib/init-scaffold.js';
import { newProjectCommand } from '../lib/link-hint.js';
import { roleMethodHints } from '../lib/role-method-hints.js';
import { cliInvocation } from '../lib/cli-invocation.js';
import { suppressExitNotices } from '../lib/notify/index.js';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { announceNpxTypeScriptFetch, typecheckCompilerSource, missingProjectDependencies, runTypecheck } from '../lib/typecheck.js';
import { TYPECHECK_TYPESCRIPT_VERSION } from '../lib/typecheck-version.js';
import { reportTypecheck } from './typecheck.js';
import { DEPLOY_CHECKS_RUNNING, type AccessCheck, type DeployChecks } from '../lib/deploy-checks.js';
import { unchangedPullScaffolds } from '../lib/scaffold.js';
import { clearBaseFiles, hashFiles, loadBaseFiles, loadLastActivation, saveBaseFiles } from '../lib/base-files.js';
import { withVerifyProgress } from '../lib/verify-progress.js';
import { Command, Option } from 'commander';
import { basename, resolve } from 'node:path';
import prompts from 'prompts';
import ora, { type Ora } from '../lib/spinner.js';
import { ApiClient, CliApiError, formatErrorReference, LONG_CALL_TIMEOUT_MS } from '../lib/client.js';
import { readConfirmedProject, reportUnconfirmedTarget } from '../lib/linked-target.js';
import { awaitPostLiveRender, POST_LIVE_RENDER_STILL_RUNNING, type PostLiveRenderRecord } from '../lib/post-live-render.js';
import { formatLiveRefusalMessage, formatPublicationStillFinishing, liveRefusal, liveRefusalHeadline, publicationStillFinishing } from '../lib/live-refusal.js';
import { isBuildError, renderBuildError } from '../lib/build-errors.js';
import {
  cliConfigDir,
  getToken,
  loadConfig,
  loadProjectConfig,
  loadProjectConfigEntry,
  projectConfigMatchesRef,
  readProjectDeployState,
  readSourceBase,
  saveSourceBase,
  sourceBaseState,
  saveConfig,
  saveProjectConfig,
  saveProjectDeployState,
  saveProjectAppUrl,
  loadTempSession,
  updateTempSession,
  canonicalProjectRoot,
  tempProjectFor,
  withTempProject,
  type ProjectConfigEntry,
  type StoredTempSession,
} from '../lib/config.js';
import { httpsOrigin } from '../lib/project-urls.js';
import { uploadDeployBlobs } from '../lib/deploy-blobs.js';
import { collectFiles, MAX_DEPLOY_BLOB_BYTES, MAX_INLINE_DEPLOY_BYTES, oversizeRefusal, sensitiveReferenceRefusal, type CollectedFiles } from '../lib/files.js';
import { CLI_VERSION } from '../lib/version.js';
import { mintTempAccount } from '../lib/temp-auth.js';
import { recordPinIfMissing } from '../lib/project-pin.js';
import { ensureClaimHandoff } from '../lib/claim-handoff.js';
import { dim, error, formatUserSuppliedNote, green, info, noteFailure, platformErrorEnvelope, printJson, printJsonError, red, success, teal, warn, yellow } from '../lib/output.js';
import type { CliConfig, ProjectConfig } from '../types.js';
import { showProjectNotices } from '../lib/project-notices.js';
import { prepareRunner } from '../lib/test-run.js';
import { formatDeployTestsLine, prepareDeployTests, runDeployTests, type DeployTests } from '../lib/deploy-tests.js';
import { mark as timelineMark, markProcessStart } from '../lib/test-timeline.js';
import { formatReleasePrevious, type ReleasePrevious } from '../lib/release-previous.js';
import { formatNextActions, nextActions, shellQuote } from '../lib/next-actions.js';
import { exitIfProjectNameExists, refuseCreatedProjectThatExists, refuseExistingProjectName } from '../lib/project-name-guard.js';
import { countFromResponse, countFunctionRoutes, formatPublishSurface, formatUploadInventory, uploadInventory } from '../lib/surface-counts.js';
import { plural } from '../lib/plural.js';
import {
  formatVerifyOutput,
  loadVerifyFlow,
  runVerification,
  type VerifyReport,
} from './verify.js';

// Resolve the deploy target directory. `resolve` (not `join`) so an absolute
// `dir` is honored as-is — `join(cwd, '/abs/path')` produced `/cwd/abs/path`
// → ENOENT. `resolve` also normalizes `..` segments.
/** The folder's package.json names a test script (the starter's runs tests/starter.mjs). */
function hasTestScript(dir: string): boolean {
  try {
    const scripts = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }).scripts;
    return typeof scripts?.test === 'string' && scripts.test.trim() !== '';
  } catch { return false; }
}

export function resolveTargetDir(dir?: string, cwd = process.cwd()): string {
  return dir ? resolve(cwd, dir) : cwd;
}

const DOTFILE_NOTICE = 'Deploy always leaves dotfiles and dot-directories out, except .well-known.';

// `--prebuilt` (alias `--allow-bundled`) opts the deploy out of the
// raw-source contract: the worker's bundled-deploy guard keeps pre-built /
// bundled output as-is instead of rejecting it. We surface it as
// `allow_bundled: true` in the deploy body (the field the worker already
// reads). Returns true only when a flag was passed, so a normal deploy never
// sends the field — raw source stays the default.
export function prebuiltOptIn(opts: {
  prebuilt?: boolean;
  allowBundled?: boolean;
}): boolean {
  return Boolean(opts.prebuilt || opts.allowBundled);
}

// Node-server pre-flight: a common first-deploy failure is an
// agent shipping an Express/Fastify app. No server process runs here; the
// platform refuses an upload it recognises as a server (SERVER_APP_UNSUPPORTED)
// and publishes anything else as static files. This advice runs BEFORE the
// answer, so it never predicts it: it teaches the api/ shape. Warning only, never a
// block (rule 9): a static site that happens to carry a local dev server
// script must still deploy clean — hence the requirement that the upload has
// no API handlers (api/, _lib/ or functions/) and the server signal is unambiguous.
const SERVER_FRAMEWORK_DEPS = ['express', 'fastify', 'koa', '@nestjs/core', '@hapi/hapi', 'restify'];
const SERVER_CODE_PATTERN = /\bapp\.listen\s*\(|\bhttp\.createServer\s*\(|\bfastify\s*\(\s*\)|new\s+Koa\s*\(/;
const NEXT_APP_SIGNAL_PREFIX = 'Next.js app';
// One definition of "this is a Next.js app", matching the platform's own
// detector (worker/src/utils/nextjs-detect.ts) exactly: a next.config.* file,
// or `next` in any dependency section. Nothing else.
//
// There used to be a third arm matching Next router PATHS (app/page.tsx,
// pages/**). It was deleted: `src/pages/HomePage.tsx` is
// ordinary Vite + React-Router convention, and our OWN `somewhere init`
// scaffold writes exactly that file — so `somewhere deploy` accused every
// brand-new project of being a Next.js app on its first ever deploy. A real
// Next.js app cannot build without `next` in its dependencies, so the arm
// contributed no true positives, only false ones on the most common React
// layout there is. Do not re-add it; add a corroborated signal instead.
const NEXT_CONFIG_PATTERN = /(^|\/)next\.config\.[^/]+$/i;
const NEXT_DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const;
const NEXT_APP_WARNING =
  "Next.js apps do not run here. Somewhere supports HTML responses from ordinary server functions. " +
  `Port API routes to api/ handlers and HTML pages to root routes such as [...path].ts, or start from a Vite React app. Read ${cliInvocation()} docs functions; deploy raw JSX/TSX.`;
const DEPLOY_HEARTBEAT_MS = 10_000;
const DEPLOY_MAX_ATTEMPTS = 2;
// The CLI's OWN verdicts — transport failures it detected itself, where no
// request ever reached a route. The platform's verdict is a separate input:
// see isRetryableDeployError.
const RETRYABLE_DEPLOY_CODES = new Set(['TIMEOUT', 'SERVER_SLOW', 'NETWORK_ERROR']);
// The longest the CLI will sit on the platform's `retry_after_ms` before its
// one retry. A wait the platform asks for is worth honouring; an unbounded one
// is a hang, and `somewhere deploy` must stay a command that finishes.
const DEPLOY_RETRY_MAX_WAIT_MS = 10_000;
const PUBLICATION_RETRY_BUDGET_MS = 30_000;
const PUBLICATION_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;

export const POST_DEPLOY_HINT =
  `Next: keep building with \`${cliInvocation()} dev\`; run \`${cliInvocation()} deploy\` to update this live app. ` +
  `Once it has real users or data, use \`${cliInvocation()} preview\` before changing what they see.`;

export function isNextAppShapeSignal(signal: string): boolean {
  return signal.startsWith(`${NEXT_APP_SIGNAL_PREFIX} (`);
}

function detectNextAppShape(files: Record<string, string>): string | null {
  const pkgRaw = files['package.json'];
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw) as Record<string, Record<string, string> | undefined>;
      for (const section of NEXT_DEPENDENCY_SECTIONS) {
        const deps = pkg[section];
        if (deps && typeof deps === 'object' && Object.prototype.hasOwnProperty.call(deps, 'next')) {
          return `${NEXT_APP_SIGNAL_PREFIX} (package.json lists "next" in ${section})`;
        }
      }
    } catch {
      /* unparseable package.json is someone else's problem */
    }
  }

  for (const path of Object.keys(files)) {
    if (NEXT_CONFIG_PATTERN.test(path)) return `${NEXT_APP_SIGNAL_PREFIX} (${path})`;
  }

  return null;
}

export function detectNodeServerShape(
  files: Record<string, string>,
  functions: Record<string, string>,
): string | null {
  // The Next check deliberately runs BEFORE the functions trust gate below.
  // Adding platform functions to a Next.js app does not make it deployable —
  // the pages still will not render — so a corroborated `next` signal is worth
  // saying even to a project that ships functions, and
  // `test/deploy-server-shape.test.mjs` pins that on purpose. The scaffold's
  // false positive came from the router-path arm, not from this
  // ordering, and deleting that arm fixes it with the true positive intact.
  const nextSignal = detectNextAppShape(files);
  if (nextSignal) return nextSignal;

  if (Object.keys(functions).length > 0) return null; // has real functions — trust it

  const pkgRaw = files['package.json'];
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw) as { dependencies?: Record<string, string> };
      const hit = SERVER_FRAMEWORK_DEPS.find((d) => pkg.dependencies?.[d]);
      if (hit) return `package.json depends on "${hit}"`;
    } catch {
      /* unparseable package.json is someone else's problem */
    }
  }
  for (const [path, content] of Object.entries(files)) {
    // Root-level entry files only — a vendored lib deep in the tree isn't a signal.
    if (!/^[^/]+\.(js|mjs|cjs|ts)$/.test(path)) continue;
    if (SERVER_CODE_PATTERN.test(content)) return `${path} starts a server (app.listen/createServer)`;
  }
  return null;
}

// Without a recorded name, derive a project name from the directory.
export function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9-]/g, '-');
}

export function randomSuffix(): string {
  return Math.random().toString(36).slice(2, 6).padEnd(4, '0');
}

export function deriveNewProjectName(dirPath: string): string {
  const base = slugify(basename(dirPath)) || 'project';
  return `${base}-${randomSuffix()}`;
}

export function formatTempExpiry(expiresAt?: string, ttlSeconds?: number, nowMs = Date.now()): string {
  const remainingMs = expiresAt ? Date.parse(expiresAt) - nowMs : NaN;
  // When the remaining time cannot be established, the claim instructions
  // that follow still tell the user how to save the project.
  if (!Number.isFinite(remainingMs) || (
    ttlSeconds !== undefined && Number.isFinite(ttlSeconds)
    && (remainingMs > ttlSeconds * 1000 + 60_000 || remainingMs < -60_000)
  )) {
    return 'Temporary app.';
  }
  if (remainingMs <= 0) return 'Temporary app. It has expired.';
  const minutes = Math.ceil(remainingMs / 60_000);
  const remaining = minutes >= 60
    ? plural(Math.round(minutes / 60), 'hour')
    : plural(minutes < 5 ? minutes : Math.min(55, Math.round(minutes / 5) * 5), 'minute');
  return `Temporary app. Expires in about ${remaining}.`;
}


function formatElapsed(at: string | undefined, nowMs = Date.now()): string {
  if (!at) return '';
  const then = new Date(at).getTime();
  if (!Number.isFinite(then)) return '';
  const minutes = Math.max(0, Math.floor((nowMs - then) / 60_000));
  if (minutes < 1) return ' just now';
  if (minutes < 60) return ` ${plural(minutes, 'minute')} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return ` ${plural(hours, 'hour')} ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return ` ${plural(days, 'day')} ago`;
  const months = Math.floor(days / 30);
  return ` ${plural(months, 'month')} ago`;
}

function formatChangeSource(source: string | undefined): string {
  const normalized = source?.trim().toLowerCase();
  if (!normalized) return '';
  if (['dashboard', 'dashboard-editor', 'editor', 'visual-editor'].includes(normalized)) {
    return ' via the dashboard editor';
  }
  if (['cli', 'somewhere-cli', 'command-line'].includes(normalized)) return ' via the CLI';
  if (['mcp', 'agent', 'mcp-agent', 'codex', 'claude'].includes(normalized)) return ' via an MCP agent';
  if (['api', 'public-api', 'rest-api', 'worker', 'd1', 'system', 'internal', 'cron'].includes(normalized)) {
    return ' via the platform';
  }
  return ' via the platform';
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function readStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

export interface StaleBaseDetails {
  current_version?: number;
  base_version?: number;
  changed_files: string[];
  last_change_source?: string;
  last_change_at?: string;
}

export function readStaleBaseDetails(data?: Record<string, unknown>): StaleBaseDetails {
  const current = data?.current_version;
  const base = data?.base_version;
  return {
    current_version: typeof current === 'number' ? current : undefined,
    base_version: typeof base === 'number' ? base : undefined,
    changed_files: readStringList(data?.changed_files),
    last_change_source: readString(data?.last_change_source),
    last_change_at: readString(data?.last_change_at),
  };
}

export function formatStaleBaseExplanation(
  details: StaleBaseDetails,
  nowMs = Date.now(),
): string {
  const files = details.changed_files;
  const source = formatChangeSource(details.last_change_source);
  const elapsed = formatElapsed(details.last_change_at, nowMs);
  const fileList = files.slice(0, 10).join(', ');
  const more = files.length > 10 ? `, and ${files.length - 10} more` : '';
  const changeSummary = files.length > 0
    ? `${plural(files.length, 'file')} edited${source}${elapsed}: ${fileList}${more}`
    : `remote edits${source}${elapsed}`;
  const versionSummary =
    details.current_version !== undefined && details.base_version !== undefined
      ? `Remote is now v${details.current_version}; this machine last deployed v${details.base_version}.`
      : null;

  return [
    `This project changed since your last deploy from this machine — ${changeSummary}. Your deploy was NOT applied.`,
    versionSummary,
    '',
    'Next steps:',
    `  Run \`${cliInvocation()} pull\` to bring the latest deployed source into this directory, review it, then deploy again.`,
    `  Run \`${cliInvocation()} deploy --force --yes\` to overwrite those remote changes intentionally.`,
  ].filter((line): line is string => line !== null).join('\n');
}

// The release-native staleness guard: another production update landed after
// the version this folder came from (dashboard, MCP agent, GitHub or another
// machine). The server names the changed files when it can still read both
// versions; otherwise it says the history is unavailable.
function ownActivationFor(dir: string, projectId: unknown): { kind: 'rollback' | 'restore'; release_id: string } | null {
  const last = loadLastActivation(dir);
  return last && last.project_id === projectId ? { kind: last.kind, release_id: last.release_id } : null;
}

/** What the platform reports about the live release in a STALE_RELEASE_BASE answer. */
export interface StaleReleaseDetails {
  changed_files?: string[];
  history_unavailable?: boolean;
  active_release_id?: string | null;
  active_version?: number;
  base_version?: number;
  active_release_source?: string;
  active_release_deployer?: string;
  active_release_note?: string;
  active_release_created_at?: string;
  changed_files_truncated?: boolean;
  active_release_activation?: 'publish' | 'rollback';
  active_release_activated_at?: string;
}

const SOURCE_WORDS: Record<string, string> = {
  cli: 'the somewhere CLI',
  mcp: 'an agent through the connector (MCP)',
  'dashboard-editor': 'the dashboard',
  dashboard: 'the dashboard',
  github: 'a GitHub push',
};

export function readStaleReleaseDetails(data: Record<string, unknown> | undefined): StaleReleaseDetails {
  const d = data ?? {};
  const num = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? v : undefined);
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  return {
    changed_files: readStringList(d.changed_files),
    history_unavailable: d.history_unavailable === true,
    active_release_id: str(d.active_release_id) ?? null,
    active_version: num(d.active_version),
    base_version: num(d.base_version),
    active_release_source: str(d.active_release_source),
    active_release_deployer: str(d.active_release_deployer),
    active_release_note: str(d.active_release_note),
    active_release_created_at: str(d.active_release_created_at),
    changed_files_truncated: d.changed_files_truncated === true,
    active_release_activation: d.active_release_activation === 'rollback' || d.active_release_activation === 'publish' ? d.active_release_activation : undefined,
    active_release_activated_at: str(d.active_release_activated_at),
  };
}

/**
 * A deploy refused because live is newer than this folder: which version is
 * live, what put it there (naming this folder's own rollback or restore when
 * that is the cause, ), which files changed, and the one next step.
 */
export function formatStaleReleaseBaseExplanation(
  details: StaleReleaseDetails | string[] = {},
  historyUnavailable = false,
  ownActivation: { kind: 'rollback' | 'restore'; release_id: string } | null = null,
): string {
  const d: StaleReleaseDetails = Array.isArray(details) ? { changed_files: details, history_unavailable: historyUnavailable } : details;
  const changed = d.changed_files ?? [];
  const live = d.active_version !== undefined ? `v${d.active_version}` : 'a newer version';
  const folder = d.base_version !== undefined ? `v${d.base_version}` : 'an earlier version';
  const own = ownActivation && d.active_release_id && ownActivation.release_id === d.active_release_id ? ownActivation : null;
  const at = d.active_release_activated_at ?? d.active_release_created_at;
  const elapsed = formatElapsed(at);
  const when = elapsed ? `${elapsed} (${at})` : '';
  const how = own
    ? `Live is ${live}, put back by this folder's own \`somewhere ${own.kind}\`${when}; this folder still holds ${folder}.`
    : d.active_release_activation === 'rollback'
      ? `Live is ${live}, put back by a rollback or restore${when}; this folder came from ${folder}.`
      : d.active_release_deployer
        ? `Live is ${live}, deployed by ${d.active_release_deployer}${when}; this folder came from ${folder}.`
        : d.active_release_source
        ? `Live is ${live}, deployed by ${SOURCE_WORDS[d.active_release_source] ?? `"${d.active_release_source}"`}${when}; this folder came from ${folder}.`
        : `Live is ${live}; this folder came from ${folder}.`;
  const list = changed.slice(0, 10).join(', ');
  const more = changed.length > 10 ? `, and ${changed.length - 10} more` : '';
  return [
    `${own || d.active_release_activation === 'rollback' ? 'Not deployed: live was moved to a different version than the one this folder came from.' : 'Not deployed: live is newer than this folder.'} Nothing was changed. ${how}`,
    d.active_release_note ? formatUserSuppliedNote(d.active_release_note) : null,
    changed.length > 0
      ? `Files that differ between ${folder} and live: ${list}${more}.${d.changed_files_truncated ? ' The list is incomplete.' : ''}`
      : d.history_unavailable ? 'The earlier version is no longer available to compare, so the differing files cannot be listed.' : null,
    '',
    own
      ? `Next step: run \`${cliInvocation()} pull\` to bring this folder to live (local-only files are kept), or \`${cliInvocation()} restore ${d.base_version ?? '<version>'}\` to make ${folder} live again.`
      : `Next step: run \`${cliInvocation()} pull\`. It brings the published files up to live, keeps your edits to other files, and stops if you both changed the same file so you can reconcile it. Then deploy again.`,
    `Use \`${cliInvocation()} deploy --force --yes\` only to replace live source in the selected scope with this folder, which can overwrite or remove someone else’s changes.`,
  ].filter((line): line is string => line !== null).join('\n');
}

/**
 * STALE_RELEASE_BASE on a retry the CLI sent after its own timeout or lost
 * connection: the refusal itself changed nothing, but the FIRST attempt may
 * have gone live (its answer never arrived), so "NOT applied" would be false.
 */
export function formatAmbiguousRetryStaleExplanation(transportFailure: string): string {
  const what = transportFailure === 'TIMEOUT' ? 'timed out'
    : transportFailure === 'SERVER_SLOW' ? 'stalled waiting for the server'
      : 'lost its connection';
  return [
    `The first deploy attempt ${what} before the platform answered, so it may already have gone live. The automatic retry was refused because the live release is now newer than the version this folder came from; that refusal changed nothing.`,
    '',
    'Next steps:',
    `  Check the live release before deploying again: run \`${cliInvocation()} pull\` into a separate folder (or open the dashboard) and compare it with your changes.`,
    `  If your changes are live, you are done. If they are not, deploy again from the pulled source, or run \`${cliInvocation()} deploy --force --yes\` to replace the live release intentionally.`,
  ].join('\n');
}

/** Signed in, nothing linked: deploy never creates or links a project in the
 *  account on its own; say exactly how to ( item 15). */
export function formatSignedInUnlinkedExplanation(): string {
  return [
    'No project is linked to this folder. You are signed in, so deploy will not create or pick a project in your account on its own.',
    '',
    'Next steps:',
    `  New project: run \`${cliInvocation()} deploy --name <name>\` to create it, link this folder and publish. To link first without publishing, run \`${cliInvocation()} init --bare --name <name>\`.`,
    `  Existing app: run \`${cliInvocation()} pull <app>\` in a fresh folder before editing (list yours with \`${cliInvocation()} projects\`).`,
  ].join('\n');
}

/** An adopter can choose a new project without editing the link by hand. */
export function formatLinkedProjectAccessRefusal(signedIn: boolean, dir?: string): string {
  const command = newProjectCommand(dir);
  return signedIn
    ? `This folder is linked to a project this account cannot deploy to. Run \`${command}\` to publish a new project in your account and update .somewhere.json.`
    : `This folder is linked to an existing project and this terminal is signed out. Run \`${command}\` to publish a new temporary project and update .somewhere.json.`;
}

/** Signed out, no stored credential, and the deploy names an existing project. */
export function formatSignedOutExistingTargetExplanation(projectId: string, fromLink: boolean, dir?: string): string {
  if (fromLink) return formatLinkedProjectAccessRefusal(false, dir);
  return [
    `--project names project ${projectId}, but this machine is not signed in, and a new temporary workspace cannot deploy to an existing project. Nothing was created or sent.`,
    '',
    'Next steps:',
    `  If the project is in your account, run \`${cliInvocation()} login\` (it prints a code; approve it in any browser), then deploy again. Without a person to approve: \`printf %s "$SOMEWHERE_TOKEN" | ${cliInvocation()} auth set\` saves an smt_ key; the SOMEWHERE_TOKEN variable on its own does not sign commands in.`,
    `  Start a new temporary project instead: run \`${cliInvocation()} deploy\` without --project in a folder that is not linked.`,
  ].join('\n');
}

/** The stored temporary session expired before this deploy (
 *  item 14). Built only from this machine's own record, so it says nothing
 *  about whether any project exists. */
export function formatExpiredTemporaryProjectExplanation(expiredAt: string): string {
  return [
    `The temporary workspace on this machine expired at ${expiredAt}, and this machine has no record of a claim. Its projects can no longer be deployed to, and a new temporary workspace cannot deploy to this folder's linked project. Nothing was deployed.`,
    '',
    'Next steps:',
    `  If you claimed this workspace in the browser, sign in with \`${cliInvocation()} login\` and deploy again; your projects are in your account.`,
    `  Start a new temporary project: delete this folder\'s .somewhere.json, then run \`${cliInvocation()} deploy\` again.`,
    `  Keep your work in an account: sign in (\`${cliInvocation()} login\`, or \`${cliInvocation()} signup\`), then run \`${cliInvocation()} init --bare --name <name>\` and \`${cliInvocation()} deploy\`.`,
  ].join('\n');
}

// No record of which published version this folder's source came from (a
// folder whose link lost its state, or state from an older CLI). The CLI never
// fills the gap with the current version for a LINKED folder: that would publish
// stale files as if they were based on it. An explicit --project target is the
// one exception (resolveExplicitProjectId + readExplicitProjectLiveBase below):
// the caller named the project, so the CLI reads its live release first and
// declares that as the base; the server's own stale check still refuses a
// release that lands in between.
export function formatBaseRequiredExplanation(): string {
  return [
    'This folder has no record of which published version its files came from, so the deploy was NOT applied.',
    '',
    'Next steps:',
    `  Run \`${cliInvocation()} pull\` to start from the current version, re-apply your changes, then deploy again.`,
    `  Run \`${cliInvocation()} deploy --force --yes\` to replace the current version with this folder intentionally.`,
  ].join('\n');
}

/** `--project <ref>` named a project that is not the one this folder is linked
 *  to. Deploying would publish this folder over a project it never came from,
 *  so the CLI refuses instead of silently switching targets (founder 2026-10-23). */
export function formatLinkedProjectMismatchExplanation(linkedProjectId: string, ref: string, resolvedProjectId: string): string {
  return [
    `This folder is linked to project ${linkedProjectId} (in .somewhere.json), but --project ${ref} names a different project (${resolvedProjectId}). Your deploy was NOT applied.`,
    '',
    'Next steps:',
    `  Deploy this folder to its linked project: run \`${cliInvocation()} deploy\` (no --project).`,
    `  Work on ${ref}: run \`${cliInvocation()} pull ${shellQuote(ref)} --out <fresh-folder>\`, re-apply your changes there, then run \`${cliInvocation()} deploy\`.`,
    `  Replace ${ref} with these files on purpose: copy them into an unlinked folder and run \`${cliInvocation()} deploy --project ${ref} --force --yes\` there.`,
  ].join('\n');
}

/** BASE_REQUIRED for an explicit --project target: this folder has no record of
 *  deploying or pulling it. Pulling into a fresh folder records the base of the downloaded source. */
export function formatExplicitProjectBaseRequiredExplanation(ref: string): string {
  return [
    `Project ${ref} is already live, and this folder has no record of deploying or pulling it, so the deploy was NOT applied. The live app is unchanged.`,
    '',
    'Next steps:',
    `  To change the live app, start from its current files: \`${cliInvocation()} pull ${shellQuote(ref)} --out <fresh-folder>\`, re-apply your changes there, then run \`${cliInvocation()} deploy\`.`,
    `  To replace the live app with this folder's files on purpose: \`${cliInvocation()} deploy --project ${ref} --force --yes\`.`,
  ].join('\n');
}

/** A canonical project id (uuid); slugs and subdomains are resolved first. */
const CANONICAL_PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Resolve an explicit `--project <ref>` (uuid, slug or subdomain) to its
 *  canonical project id. Read-only. From an unlinked folder a ref that cannot
 *  be resolved is null (the deploy itself then names the real error). From a
 *  linked folder it throws: the link cannot be compared, so nothing may be
 *  uploaded. */
export async function resolveExplicitProjectId(client: ApiClient, ref: string, linked: boolean): Promise<string | null> {
  if (linked) return (await readConfirmedProject(client, ref)).id;
  try {
    const project = await client.call<{ id?: unknown }>('GET', `/projects/${encodeURIComponent(ref)}`);
    return typeof project?.id === 'string' && project.id ? project.id : null;
  } catch {
    return null;
  }
}

/** The live release of an explicit `--project` target, read moments before the
 *  upload: a release id, null for a project with no published source (the genesis
 *  claim), or undefined when unknown. Only null is declared, as base_release_id: a
 *  folder with no record of deploying or pulling a live app does not get that app's
 *  release as its base, so the server's BASE_REQUIRED stands. Never
 *  used for a folder that did not name its target, never with --force. */
export async function readExplicitProjectLiveBase(client: ApiClient, projectId: string): Promise<string | null | undefined> {
  try {
    const status = await client.call<{ active_release_id?: unknown; published?: unknown; prod_version?: unknown }>(
      'GET',
      `/deploy/status?project_id=${encodeURIComponent(projectId)}`,
    );
    if (typeof status?.active_release_id === 'string' && status.active_release_id) return status.active_release_id;
    const prodVersion = typeof status?.prod_version === 'number' ? status.prod_version : null;
    if (status?.published === false && !(prodVersion && prodVersion > 0)) return null;
    return undefined;
  } catch {
    return undefined;
  }
}

function findProjectConfigEntry(targetDir: string): ProjectConfigEntry | null {
  const targetEntry = loadProjectConfigEntry(targetDir);
  if (targetEntry) return targetEntry;
  if (targetDir === process.cwd()) return null;
  return loadProjectConfigEntry();
}

/** This folder's published files hash exactly as they did at the release it
 *  last deployed or pulled (`.somewhere/base-files.json` for that release). */
export function unchangedSinceLastPublish(
  entry: ProjectConfigEntry | null,
  targetDir: string,
  hashes: Record<string, string>,
): boolean {
  if (!entry || resolve(entry.dir) !== resolve(targetDir)) return false;
  const projectId = entry.config.project_id;
  const base = loadBaseFiles(targetDir, projectId, readSourceBase(entry.config, projectId)?.releaseId);
  if (!base || base.partial) return false;
  const paths = Object.keys(hashes);
  return paths.length === Object.keys(base.files).length && paths.every((path) => base.files[path] === hashes[path]);
}

/** A temporary credential is reusable until its window closes; no recorded
 *  expiry means the server never gave one, which is not a reason to re-mint. */
/** The stored temporary session's own expiry time has passed. A session that
 *  is merely missing its token is not reported as expired. */
export function temporarySessionExpired(session: { temp_expires_at?: string } | null, nowMs = Date.now()): boolean {
  if (!session?.temp_expires_at) return false;
  const expiresMs = new Date(session.temp_expires_at).getTime();
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

export function isTempSessionLive(
  session: { token?: string; temp_expires_at?: string } | null,
  nowMs = Date.now(),
): boolean {
  if (!session?.token) return false;
  if (!session.temp_expires_at) return true;
  const expiresMs = new Date(session.temp_expires_at).getTime();
  return Number.isFinite(expiresMs) && expiresMs > nowMs;
}

function hasReusableTempCredential(
  config: CliConfig | null,
  nowMs = Date.now(),
): config is CliConfig & { temporary: true } {
  if (!config?.temporary) return false;
  return isTempSessionLive(config, nowMs);
}

interface TempSession {
  claimUrl: string;
  ttlSeconds?: number;
  expiresAt?: string;
  reused: boolean;
  handoffReady?: boolean;
}

export function registerDeploy(program: Command) {
  program
    .command('deploy [dir]')
    .description('Deploy the current directory (anonymous automatically when logged out)')
    .addHelpText('after', `\n${FIRST_CLI_PERMISSION}\n\nFunctions missing from the directory: a full \`${cliInvocation()} deploy\` REMOVES deployed functions that\n`
      + 'are not in this directory (each one is named in the output). `--scope functions` keeps them unless\n'
      + `--replace-functions. \`${cliInvocation()} promote\` is the opposite: it keeps them unless --prune.\n`
      + '\nNo project yet? Signed out, deploy creates a temporary app and prints its claim link; no other step.\n'
      + 'Signed in, deploy never creates one on its own:\n'
      + `  ${cliInvocation()} deploy --name <name>         create, link and publish in one command\n`
      + `  ${cliInvocation()} init --bare --name <name>   create a project in your account and link this folder\n`
      + `  ${cliInvocation()} deploy                       then deploy it\n`
      + `Existing app: \`${cliInvocation()} pull <app>\` downloads the live source and links your folder.\n`)
    .option(
      '--project <ref>',
      `Existing project to deploy to — accepts the project UUID, slug, or subdomain (all three resolve server-side). To create one, run \`${cliInvocation()} init --bare --name <name>\``,
    )
    .option(
      '--scope <scope>',
      "Partial deploy: 'functions' (backend only, leaves the site untouched) or 'static' (site only, leaves functions untouched). Default deploys both.",
    )
    .option(
      '--dry-run',
      'Show what would change (added / modified / removed files) in an already deployed project, without deploying. The files a deploy would publish are sent to Somewhere to compute the change; nothing is published. Never creates a project or a temporary workspace.',
    )
    .option(
      '--replace-functions',
      'Delete deployed functions that are not in this directory. A full deploy already does; use it with --scope functions, which otherwise keeps them.',
    )
    .option(
      '--prebuilt',
      'Deploy pre-built / bundled output (e.g. a dist/ folder) instead of raw source. ' +
        'Raw source is the default and recommended path: the platform compiles your TSX/JSX/TS ' +
        'on deploy, which keeps the app editable end-to-end. Choosing --prebuilt trades that away — ' +
        'pull/export round-trips, find/replace patches, and visual (source-map) editing are disabled ' +
        'for the bundled files. Use it only when you need full control of your own build. ' +
        'Naming the folder (somewhere deploy --prebuilt out) publishes everything in it except node_modules and dotfiles such as .env (.well-known/ is published).',
    )
    .option(
      '--allow-bundled',
      'Alias for --prebuilt.',
    )
    .option('--new', 'Publish to a new project and replace this folder’s .somewhere.json link')
    .option('--name <name>', 'Create and name a project from an unlinked folder. Use --new to create another project from a linked folder')
    .option(
      '--temporary',
      'Deploy to a temporary workspace and show when it expires (automatic when logged out)',
    )
    .option(
      '--force',
      'Overwrite remote changes even when this machine last deployed an older version',
    )
    .option(
      '--include <paths>',
      'Publish a file or folder the deploy would otherwise hold back, e.g. --include NOTES.md or --include tests ' +
        '(comma-separate several, or repeat the flag). A "!NOTES.md" or "!tests/" line in .somewhereignore does the same thing permanently.',
      (value: string, previous: string[] = []) =>
        previous.concat(value.split(',').map((v) => v.trim()).filter(Boolean)),
    )
    .option('--yes', 'Skip confirmation prompts (for --force)')
    .option(
      '--verify [flow.json]',
      'After the deploy is live, run one browser verification flow at desktop and phone size. Omit the file for the default health check.',
    )
    // Kept working for scripts that already call it; no longer documented. The exit-safe form is
    // `somewhere deploy && somewhere test`.
    .addOption(new Option('--test', 'After a successful deploy, run somewhere test once against the new release').hideHelp())
    .option('-m, --message <text>', 'Add a note for this version')
    .option('--json', 'Print the deploy result and its uploaded file list as JSON on stdout. Stderr reports files left out locally and the dotfile rule.')
    .option('--list-unpublished', 'List the local files deploy would keep on your machine, then exit')
    .option('--allow-type-errors', 'Upload even when the local TypeScript check fails')
    .option('--timing', 'Print deploy details and timings')
    .action(async (dir: string | undefined, opts) => {
      // performance.now() counts from process start, so this is the real
      // start-up cost (runtime boot + module load) before the command ran.
      const startupMs = performance.now();
      const targetDir = resolveTargetDir(dir);
      // `--prebuilt <folder>` (`.` included): the named folder is the site, published as it is (tsk_24706ca5).
      // `--prebuilt` with no folder keeps the project-folder publish rules.
      const siteFolder = prebuiltOptIn(opts) && dir !== undefined;
      const excludedNotice = { siteFolder, prebuilt: prebuiltOptIn(opts) };
      if (opts.new && (opts.project || opts.dryRun || opts.temporary)) {
        const message = 'Use --new without --project, --dry-run, or --temporary.';
        if (opts.json) printJsonError('INVALID_OPTIONS', message);
        else error(message);
        process.exit(1);
      }
      const refuseName = (message: string): never => {
        if (opts.json) printJsonError('INVALID_OPTIONS', message);
        else error(message);
        process.exit(1);
      };
      if (opts.name !== undefined) {
        opts.name = String(opts.name).trim();
        if (!opts.name) refuseName('--name needs a name.');
        if (opts.project) refuseName('--name names a project this deploy creates; --project deploys to an existing one, which keeps its name. Nothing was sent.');
      }
      const refuseCredential = (path: string): never => {
        const message = `Nothing was sent. ${JSON.stringify(path)} is a CLI login or key location. Move it outside the deploy folder and try again.`;
        if (opts.json) printJsonError('CLI_CREDENTIAL_IN_DEPLOY', message);
        else error(message);
        process.exit(1);
      };
      const configDir = cliConfigDir();
      if (existsSync(configDir) && existsSync(targetDir)) {
        const config = realpathSync(configDir);
        const target = realpathSync(targetDir);
        const inside = (path: string) => !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
        const configInTarget = relative(target, config);
        if (inside(configInTarget)) refuseCredential(join(configInTarget, 'config.json'));
        if (inside(relative(config, target))) refuseCredential(join(configDir, 'config.json'));
      }
      if (opts.listUnpublished) {
        const { excluded, sensitive, skipped, dotfilesLeftOut, cliCredentialFiles } = collectFiles(targetDir, { include: opts.include ?? [], checkCliCredentials: true, siteFolder });
        if (cliCredentialFiles.length) refuseCredential(cliCredentialFiles.sort()[0]);
        if (dotfilesLeftOut) console.error(DOTFILE_NOTICE);
        if (opts.json) printJson({ excluded, sensitive, skipped });
        else {
          if (excluded.length) printExcludedFiles(excluded, targetDir, { list: true, ...excludedNotice });
          else info('No local files excluded by the publish rules.');
          if (sensitive.length) printSensitiveFiles(sensitive);
          for (const file of skipped) warn(`Not uploaded: ${file.path} — ${file.reason}`);
        }
        return;
      }
      markProcessStart('cli');
      timelineMark('cli:action');
      const runTestsAfter = Boolean(opts.test && !opts.dryRun);
      if (runTestsAfter) process.stderr.write('deploy --test: the documented form is `somewhere deploy && somewhere test`; --test still runs somewhere test once after a successful deploy.\n');
      // A bad local flow must not publish source or mint a temporary account.
      const verifyFlow = opts.verify && !opts.dryRun
        ? loadVerifyFlow(typeof opts.verify === 'string' ? opts.verify : undefined, targetDir)
        : undefined;

      // Reject an empty deploy before authentication, temporary-account minting,
      // project provisioning, notices, or upload. The API's generic object-shape
      // error arrives after all of those side effects and gives a first-time
      // caller no useful next step.
      const collectionStartedAt = performance.now();
      const localLink = loadProjectConfigEntry(targetDir);
      const localBase = localLink && resolve(localLink.dir) === resolve(targetDir)
        ? loadBaseFiles(targetDir, localLink.config.project_id, readSourceBase(localLink.config, localLink.config.project_id)?.releaseId)
        : null;
      const localScaffolds = unchangedPullScaffolds(targetDir, localBase);
      const collected = collectFiles(targetDir, {
        localScaffolds: new Set(Object.keys(localScaffolds)),
        checkCliCredentials: true,
        include: (opts.include as string[] | undefined) ?? [],
        deployBlobs: !opts.dryRun && opts.scope !== 'functions',
        inlineFileLimitBytes: MAX_INLINE_DEPLOY_BYTES,
        siteFolder,
      });
      if (collected.cliCredentialFiles.length) refuseCredential(collected.cliCredentialFiles.sort()[0]);
      // The folder's published files as uploaded: recorded as its base on success.
      const hashStartedAt = collected.blobs?.size && opts.timing ? performance.now() : undefined;
      const publishedHashes = hashFiles(targetDir, collected.published);
      const collectionEndedAt = performance.now();
      const collectionMs = collectionEndedAt - collectionStartedAt;
      const { files, binaryFiles, functions, skipped, excluded, sensitive } = collected;
      if (collected.dotfilesLeftOut) console.error(DOTFILE_NOTICE);
      // A credentials file the source names: refuse before any request, with
      // nothing sent (the deploy API refuses these paths too, after upload).
      const sensitiveRefusal = sensitiveReferenceRefusal(collected);
      if (sensitiveRefusal) {
        if (opts.json) printJsonError('SENSITIVE_FILE_REFERENCED', sensitiveRefusal);
        else error(sensitiveRefusal);
        process.exit(1);
      }
      // A published file over the per-file limit would be left out, deleting
      // its live copy: refuse before any request (dry runs included).
      const tooLargeBlob = [...(collected.blobs ?? [])].find(([, size]) => size > MAX_DEPLOY_BLOB_BYTES);
      const sizeRefusal = tooLargeBlob
        ? `"${tooLargeBlob[0]}" exceeds the 25 MiB static file limit. Reduce its size or serve it from file storage.`
        : oversizeRefusal(collected, MAX_INLINE_DEPLOY_BYTES);
      if (sizeRefusal) {
        if (opts.json) printJsonError('FILE_TOO_LARGE', sizeRefusal);
        else error(sizeRefusal);
        process.exit(1);
      }
      // The API measures the decoded deploy tree, not the JSON body.
      const submittedFiles = opts.scope === 'functions' ? functionDependencyManifest(files) : files;
      const submittedBinaries = opts.scope === 'functions' ? {} : binaryFiles;
      const submittedFunctions = opts.scope === 'static' ? {} : functions;
      const measured = protectDeployFiles(submittedFiles, submittedBinaries);
      const sizes = new Map<string, number>();
      for (const [path, content] of Object.entries(measured.files)) sizes.set(path, Buffer.byteLength(content));
      for (const [path, content] of Object.entries(measured.binaryFiles ?? {})) sizes.set(path, Buffer.byteLength(content, 'base64'));
      for (const [path, content] of Object.entries(submittedFunctions)) sizes.set(path, Buffer.byteLength(content));
      const payloadBytes = [...sizes.values()].reduce((total, bytes) => total + bytes, 0);
      const limitBytes = MAX_INLINE_DEPLOY_BYTES;
      if (payloadBytes > limitBytes) {
        const message = `This deploy contains ${(payloadBytes / 1024 ** 2).toFixed(1)} MiB of files. The inline limit is ${limitBytes / 1024 ** 2} MiB per deploy. Move large assets to file storage before deploying.`;
        if (opts.json) printJsonError('DEPLOY_TOO_LARGE', message, { payload_bytes: payloadBytes, limit_bytes: limitBytes });
        else error(message);
        process.exit(1);
      }
      if (collected.blobs?.size && collected.published.length > 20_000) {
        const message = 'A site can contain up to 20,000 files. Move extra assets to file storage.';
        if (opts.json) printJsonError('DEPLOY_TOO_MANY_FILES', message);
        else error(message);
        process.exit(1);
      }
      if (
        !collected.blobs?.size && Object.keys(files).length === 0
        && Object.keys(binaryFiles).length === 0
        && Object.keys(functions).length === 0
      ) {
        const message =
          'No deployable source found. Create an index.html or add raw app source files, ' +
          `or add API handlers under api/, then run \`${cliInvocation()} deploy\` again.`;
        if (opts.json) printJsonError('NO_DEPLOYABLE_SOURCE', message);
        else error(message);
        process.exit(1);
      }

      const storedConfig = loadConfig();
      // Signed-out deploys start a temporary workspace. An explicit
      // --temporary still requests one even when an import key is present.
      const useTemporary = Boolean(
        opts.temporary || !storedConfig?.token || storedConfig.temporary,
      );
      const importToken = process.env.SOMEWHERE_TOKEN?.trim();
      if (useTemporary && !opts.temporary && !opts.dryRun && importToken
        && (storedConfig?.token !== importToken || !hasReusableTempCredential(storedConfig))) {
        const message = `SOMEWHERE_TOKEN is set. Run \`${cliInvocation()} auth set\` to sign in before deploying. To deploy to a temporary workspace, pass --temporary.`;
        if (opts.json) printJsonError('SIGN_IN_REQUIRED', message);
        else console.error(message);
        process.exit(1);
      }
      const foundProjectEntry = opts.new ? null : findProjectConfigEntry(targetDir);
      let typecheckMs = 0;
      const typecheckStartedAt = performance.now();
      // Authentication and packaging can proceed while tsc runs.
      // Observe rejection immediately, then enforce the result before upload.
      // A plain redeploy of exactly the files this folder last published has
      // nothing new to check: the platform answers that nothing changed.
      const sourceUnchanged = !opts.project && !opts.temporary && unchangedSinceLastPublish(foundProjectEntry, targetDir, publishedHashes);
      if (sourceUnchanged) process.stderr.write('No file changed since this folder\'s last deploy; types were not checked again.\n');
      const hasTsconfig = !sourceUnchanged && existsSync(join(targetDir, 'tsconfig.json'));
      const missingDependencies = hasTsconfig && missingProjectDependencies(targetDir).length > 0;
      const checkingTypes = hasTsconfig && !missingDependencies;
      if (checkingTypes && typecheckCompilerSource(targetDir) === 'npx') {
        announceNpxTypeScriptFetch(TYPECHECK_TYPESCRIPT_VERSION);
      }
      const typecheckHeartbeat = checkingTypes && !opts.json ? setInterval(() => {
        process.stderr.write(`Still checking types before upload after ${formatDeployElapsed(performance.now() - typecheckStartedAt)}...\n`);
      }, deployHeartbeatMs()).unref() : undefined;
      const typecheck = checkingTypes
        ? runTypecheck(targetDir, { deploy: true, publishedFiles: collected.published }).then(value => ({ value }), (error: unknown) => ({ error }))
          .finally(() => {
            clearInterval(typecheckHeartbeat);
            typecheckMs = performance.now() - typecheckStartedAt;
          })
        : Promise.resolve(null);
      // The stored temporary session expired unclaimed and this deploy targets
      // an existing project (a folder link or --project). A freshly minted
      // temporary account owns no project, so minting one only to get a
      // PROJECT_NOT_FOUND back is skipped: the answer comes from this
      // machine's own record, before any request ( item 14).
      if (
        storedConfig?.temporary && storedConfig.temp_expires_at && temporarySessionExpired(storedConfig)
        && (opts.project || foundProjectEntry)
      ) {
        const message = opts.project
          ? formatExpiredTemporaryProjectExplanation(storedConfig.temp_expires_at)
          : `This temporary workspace expired on ${storedConfig.temp_expires_at}. ${formatLinkedProjectAccessRefusal(false, dir)}`;
        noteFailure({ name: 'CliError', code: 'TEMPORARY_SESSION_EXPIRED' });
        if (opts.json) {
          printJson({ ok: false, error: 'TEMPORARY_SESSION_EXPIRED', message, temp_expires_at: storedConfig.temp_expires_at });
        } else {
          console.error(message);
        }
        process.exit(1);
      }

      // No stored credential at all, and the deploy names an existing project
      // (--project or a folder link). A freshly minted temporary account owns
      // no project, so minting one would only end in PROJECT_NOT_FOUND: say so
      // before anything is created or sent.
      const namedTarget = opts.project ? { projectId: String(opts.project), fromLink: false }
        : foundProjectEntry ? { projectId: foundProjectEntry.config.project_id, fromLink: true } : null;
      // A dry run keeps its own pre-request refusal (formatDryRunNeedsProjectExplanation).
      if (!storedConfig?.token && namedTarget && !opts.dryRun) {
        const message = formatSignedOutExistingTargetExplanation(namedTarget.projectId, namedTarget.fromLink, dir);
        if (opts.json) printJsonError('SIGN_IN_REQUIRED', message, { project_id: namedTarget.projectId });
        else console.error(message);
        process.exit(1);
      }

      // Resolved below: present only for a temp (minted or reused) session,
      // never for a normal login — gates both project auto-create and the
      // claim-relay success block.
      let tempSession: TempSession | undefined;

      // True when the temporary workspace is being minted NEXT TO a real
      // account login. The credential then lives in its own file so the
      // developer's account session survives the throwaway deploy, and the
      // throwaway project is remembered there rather than in the directory's
      // `.somewhere.json`.
      const besideRealLogin = Boolean(
        opts.temporary && storedConfig?.token && !storedConfig.temporary,
      );
      let sideCar: StoredTempSession | null = besideRealLogin ? loadTempSession() : null;
      // The throwaway minted beside a real login belongs to this project root
      // only; another directory gets its own.
      const projectRoot = canonicalProjectRoot(targetDir);

      // A dry run reads; it never provisions. Comparing
      // needs a credential that can already open an existing project. Without
      // one, minting a temporary account or creating a project to compare
      // against would be the side effect a dry run promises not to have.
      if (opts.dryRun && useTemporary) {
        const canReuse = besideRealLogin ? isTempSessionLive(sideCar) : hasReusableTempCredential(storedConfig);
        const hasTarget = Boolean(opts.project)
          || (besideRealLogin ? Boolean(tempProjectFor(sideCar, projectRoot)) : Boolean(findProjectConfigEntry(targetDir)));
        if (!canReuse || !hasTarget) {
          const message = formatDryRunNeedsProjectExplanation();
          if (opts.json) printJsonError('DRY_RUN_NEEDS_PROJECT', message);
          else { noteFailure({ name: 'CliError', code: 'DRY_RUN_NEEDS_PROJECT' }); console.error(message); }
          process.exit(1);
        }
      }

      let token: string;
      if (useTemporary) {
        if (!opts.temporary && storedConfig?.token && !storedConfig.temporary) {
          // A stored real login and NO explicit flag: this branch is only
          // reached because the config is a leftover temporary one, so a real
          // token means the account is the right target.
          //
          // An explicit `--temporary` never lands here. Being logged in is not
          // a reason to refuse a temporary workspace — the flag IS the request,
          // and overriding it also dragged in account mode's linked-project
          // requirement, so `--temporary` in an unlinked directory failed
          // outright instead of doing the one thing it was asked to do
          //.
          if (!opts.json) info('Already logged in — deploying to your account.');
          token = getToken();
        } else if (besideRealLogin
          ? isTempSessionLive(sideCar)
          : hasReusableTempCredential(storedConfig)) {
          // Reuse silently — this is the "one credential across shells"
          // requirement: a second `--temporary` deploy before the session expires
          // (a different terminal, a re-run) must not mint a second project.
          const live = besideRealLogin
            ? sideCar!
            : {
                token: (storedConfig as CliConfig).token,
                claim_url: (storedConfig as CliConfig).claim_url,
                temp_expires_at: (storedConfig as CliConfig).temp_expires_at,
              };
          token = live.token;
          tempSession = {
            claimUrl: live.claim_url ?? '',
            expiresAt: live.temp_expires_at,
            reused: true,
          };
        } else {
          // An expired session is replaced, never reused or left to block the
          // deploy; say so once. A folder linked to one of its
          // projects was already refused above.
          const expiredAt = besideRealLogin
            ? (temporarySessionExpired(sideCar) ? sideCar!.temp_expires_at : undefined)
            : (temporarySessionExpired(storedConfig?.temporary ? storedConfig : null) ? storedConfig!.temp_expires_at : undefined);
          if (expiredAt) {
            const note = `The temporary session on this machine expired at ${expiredAt}; starting a new one.`;
            if (opts.json) console.error(note);
            else info(note);
          }
          const signupSpinner = opts.json ? null : ora('Starting a temporary session…').start();
          try {
            const account = await mintTempAccount(undefined, () => {
              if (signupSpinner) signupSpinner.text = 'Completing the temporary session check…';
            });
            signupSpinner?.stop();
            if (besideRealLogin) {
              const minted: StoredTempSession = {
                token: account.key,
                temp_expires_at: account.expires_at,
                claim_url: account.claim_url,
              };
              // Another process may have saved a live credential while this
              // one was minting. Its throwaways live under it, so it stays;
              // this deploy joins it instead of replacing it.
              sideCar = updateTempSession((current) =>
                isTempSessionLive(current) && current!.token !== minted.token ? current : minted);
            } else {
              saveConfig({
                token: account.key,
                temporary: true,
                temp_expires_at: account.expires_at,
                claim_url: account.claim_url,
                user: { email: '', username: '' },
              });
            }
            if (besideRealLogin && sideCar && sideCar.token !== account.key) {
              token = sideCar.token;
              tempSession = { claimUrl: sideCar.claim_url ?? '', expiresAt: sideCar.temp_expires_at, reused: true };
            } else {
              token = account.key;
              tempSession = {
                claimUrl: account.claim_url,
                ttlSeconds: account.ttl_seconds,
                expiresAt: account.expires_at,
                reused: false,
              };
            }
          } catch (err) {
            signupSpinner?.fail('Could not create a temporary session');
            // The platform's typed error (code, status, retry, request ids): the
            // same shape a signed-in deploy reports.
            const status = err instanceof CliApiError
              ? ` ${dim(err.statusCode ? `[${err.code}, HTTP ${err.statusCode}]` : `[${err.code}]`)}` : '';
            const envelope = platformErrorEnvelope(err);
            if (envelope?.code === 'INVALID_POW' || envelope?.code === 'POW_REQUIRED') {
              const message = `The temporary session check failed. Run \`${cliInvocation()} deploy\` to try again.`;
              if (opts.json) {
                printJsonError(envelope.code, message, envelope.extra, err);
              } else {
                error(`${message}${status}`, err);
              }
            } else {
              error(`${err instanceof Error ? err.message : String(err)}${status}`, err);
            }
            process.exit(1);
          }
        }
      } else {
        token = getToken();
      }

      const client = new ApiClient(token, !opts.project && !besideRealLogin ? foundProjectEntry?.config.project_id : undefined);

      // --scope maps to the worker's partial-deploy guard. Reject unknown
      // values up front so a typo can't silently fall back to a full deploy
      // (e.g. `--scope function` wiping the frontend the user meant to keep).
      let scope: 'functions' | 'static' | undefined;
      if (opts.scope !== undefined) {
        if (opts.scope !== 'functions' && opts.scope !== 'static') {
          error(`--scope must be "functions" or "static" (got "${opts.scope}")`);
          process.exit(1);
        }
        scope = opts.scope;
      }

      // A temporary workspace minted beside a real login never targets the
      // directory's linked project: that link names a project the ACCOUNT
      // owns, and this credential is not the account. An explicit --project
      // still wins, because then the caller named the target themselves.
      const linkedProjectEntry = besideRealLogin && !opts.project ? null : foundProjectEntry;
      let targetProjectConfig = linkedProjectEntry?.config;
      let deployStateEntry: ProjectConfigEntry | null = null;
      // Set when this run created a project in a signed-in account and linked this folder to it.
      let linkedNewProjectHere = false;
      let projectId = opts.project as string | undefined;
      if (opts.name !== undefined && !opts.new) {
        // An existing project keeps its name: --name never renames, so a different name is refused.
        const existing = linkedProjectEntry?.config ?? (besideRealLogin ? tempProjectFor(sideCar, projectRoot) : null);
        if (existing?.name && existing.name !== opts.name) {
          refuseName(`This folder deploys to "${existing.name}" (${existing.project_id}); --name ${opts.name} does not rename it. `
            + `Deploy without --name, or add --new to publish a new project named ${opts.name}. Nothing was sent.`);
        }
      }
      if (!projectId) {
        if (linkedProjectEntry) {
          projectId = linkedProjectEntry.config.project_id;
          deployStateEntry = linkedProjectEntry;
        } else if (besideRealLogin && tempProjectFor(sideCar, projectRoot)) {
          // Same temporary session, same project root, same throwaway — a
          // re-run redeploys it instead of creating another. A throwaway from
          // a different root (or the unscoped one older CLIs recorded) is
          // never picked up here.
          targetProjectConfig = tempProjectFor(sideCar, projectRoot)!;
          projectId = targetProjectConfig.project_id;
        } else if (tempSession || opts.new || (opts.name !== undefined && !opts.dryRun)) {
          // An explicit name also opts into creation on a signed-in first deploy.
          const createSpinner = opts.json ? null : ora(tempSession ? 'Creating a temporary project...' : 'Creating a new project...').start();
          try {
            const starterName = tempSession && !besideRealLogin && !opts.new ? readStarterProjectName(targetDir) : undefined;
            const name = opts.name ?? starterName ?? deriveNewProjectName(targetDir);
            // Older servers use the requested label. Current servers allocate a
            // hostname from the display name and return the label they chose.
            const subdomain = opts.name ? (slugify(opts.name).replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'project')
              : starterName
              ? `${starterNameSlug(starterName).slice(0, 35).replace(/-$/, '') || 'project'}-${randomSuffix()}`
              : name;
            // --name names a project this deploy creates, never an existing one.
            if (opts.name) await refuseExistingProjectName(client, name);
            const created = await client.call<{ id: string; name: string; subdomain: string; status?: string; created?: boolean }>(
              'POST',
              '/projects',
              { name, subdomain, cli_version: CLI_VERSION },
            );
            if (starterName && !opts.name && (created.created === false || (created.status !== undefined && created.status !== 'draft'))) {
              throw new Error('A temporary project already uses this name. Change somewhere.project_name in package.json or deploy from the linked folder.');
            }
            refuseCreatedProjectThatExists(created);
            createSpinner?.stop();
            targetProjectConfig = {
              project_id: created.id,
              name: created.name,
              subdomain: created.subdomain ?? subdomain,
              source_base: sourceBaseState(created.id, null),
            };
            if (besideRealLogin && sideCar) {
              // Remembered with the temporary credential, NOT in the
              // directory's `.somewhere.json` — that file is the developer's
              // own link and a throwaway their account does not own has no
              // business overwriting it.
              // Merged into what is on disk now: other roots' throwaways,
              // recorded by other processes since this one loaded, stay. A
              // credential that changed meanwhile is left alone.
              const owner = sideCar.token;
              const created = targetProjectConfig;
              sideCar = updateTempSession((current) =>
                current?.token === owner && !tempProjectFor(current, projectRoot)
                  ? withTempProject(current, projectRoot, created) : current);
              if (sideCar?.token !== owner || tempProjectFor(sideCar, projectRoot)?.project_id !== created.project_id) {
                throw new Error('The temporary session changed while creating this project. Retry this deploy to use its current project.');
              }
            } else {
              saveProjectConfig(targetDir, targetProjectConfig);
              if (!tempSession) {
                deployStateEntry = { dir: targetDir, config: targetProjectConfig };
                linkedNewProjectHere = true;
              }
              if (opts.new && !opts.json) info(`Created ${teal(created.name)} and updated .somewhere.json.`);
            }
            projectId = created.id;
          } catch (err) {
            exitIfProjectNameExists(err, opts.json, createSpinner);
            createSpinner?.fail(tempSession ? 'Could not create a temporary project' : 'Could not create a new project');
            error(err instanceof Error ? err.message : String(err), err);
            process.exit(1);
          }
        } else {
          error(formatSignedInUnlinkedExplanation());
          process.exit(1);
        }
      } else if (linkedProjectEntry && projectConfigMatchesRef(linkedProjectEntry.config, projectId)) {
        deployStateEntry = linkedProjectEntry;
      }

      // A repeat of a full raw upload can leave warm-up to deploy intake. Only
      // the server knows whether configuration or the live release changed.
      const rawFullDeploy = !scope && !prebuiltOptIn(opts) && !tempSession;
      const lastDeploy = sourceUnchanged && projectId && targetProjectConfig
        ? readProjectDeployState(targetProjectConfig, projectId) : null;
      const deferPrestart = rawFullDeploy && !opts.force && !collected.blobs?.size
        && lastDeploy && localBase?.release_id && localBase.project_id === projectId
        && lastDeploy.release_id === localBase.release_id
        && lastDeploy.last_deployed_version === localBase.raw_full_deploy_version;
      const startPrestart = (): (() => void) => projectId && !opts.dryRun && !storedConfig?.claim_access && !deferPrestart
        ? startDeployPrestart(client, projectId) : () => undefined;
      // A linked folder sends nothing to a --project target before the target is confirmed below.
      const confirmTargetFirst = Boolean(opts.project && linkedProjectEntry && !besideRealLogin);
      let stopPrestart = confirmTargetFirst ? () => undefined : startPrestart();

      // An explicit --project is bound to the VERIFIED current project before
      // anything is uploaded (founder 2026-10-23). A folder linked to a different
      // project is refused, never silently redirected, and so is a linked folder
      // whose target cannot be confirmed; --force skips neither. From an unlinked
      // folder an unresolvable ref falls through to the deploy itself, which
      // names the real error.
      let explicitProjectId: string | null = null;
      // The live-base read below depends only on the canonical project id. When the ref already IS one and this folder
      // records no base for it, the read starts beside the resolve; its result is used only if the resolve confirms
      // that same id, otherwise the serial read below runs exactly as before. The resolve still binds
      // the target and refuses a mismatched link before anything is uploaded. readExplicitProjectLiveBase never rejects.
      const earlyLiveBase = opts.project && projectId && !besideRealLogin && !opts.force
        && CANONICAL_PROJECT_ID.test(projectId) && !readSourceBase(targetProjectConfig, projectId)
        ? { projectId, read: readExplicitProjectLiveBase(client, projectId) }
        : null;
      if (opts.project && projectId && !besideRealLogin) {
        try {
          explicitProjectId = await resolveExplicitProjectId(client, projectId, Boolean(linkedProjectEntry));
        } catch (err) {
          reportUnconfirmedTarget(err, 'deploy', linkedProjectEntry!.config.project_id, projectId, Boolean(opts.json));
          process.exit(1);
        }
        if (explicitProjectId) {
          if (linkedProjectEntry && linkedProjectEntry.config.project_id !== explicitProjectId) {
            error(formatLinkedProjectMismatchExplanation(linkedProjectEntry.config.project_id, projectId, explicitProjectId));
            process.exit(1);
          }
          if (linkedProjectEntry && linkedProjectEntry.config.project_id === explicitProjectId) {
            // Same project as the link (the ref was its slug or subdomain): the
            // folder's own recorded base and deploy state apply, as for `deploy`.
            deployStateEntry = linkedProjectEntry;
          }
          projectId = explicitProjectId;
        }
      }
      if (confirmTargetFirst) stopPrestart = startPrestart();

      if (tempSession && projectId && !opts.dryRun) {
        if (besideRealLogin) {
          tempSession.handoffReady = false;
        } else {
          try {
            tempSession.handoffReady = Boolean(await ensureClaimHandoff(projectId));
          } catch (err) {
            tempSession.handoffReady = false;
            if (!opts.json) warn(`Automatic CLI continuation is unavailable: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      // Notices are advisory context: fetched alongside the deploy instead of
      // before it, so their round trip is no longer on the deploy's path. Lines
      // are held and printed at the next settle point (before a prompt, after
      // the result or the failure) so they never interleave with the spinner.
      const noticeLines: string[] = [];
      const noticesFetched = showProjectNotices(client, projectId, { write: (line) => noticeLines.push(line) });
      const settleNotices = async (): Promise<void> => {
        await noticesFetched;
        for (const line of noticeLines.splice(0)) process.stderr.write(`${line}\n`);
      };

      if (opts.force && !opts.yes) {
        await settleNotices();
        if (!process.stdin.isTTY) {
          const message = `Refusing to force deploy without confirmation in a non-interactive shell. Run \`${cliInvocation()} deploy --force --yes\` to overwrite remote changes intentionally.`;
          if (opts.json) {
            printJsonError('CONFIRMATION_REQUIRED', message);
          } else {
            error(message);
          }
          process.exit(1);
        }
        const { ok } = await prompts({
          type: 'confirm',
          name: 'ok',
          message: `Overwrite remote changes for ${teal(projectId)}? This discards edits made outside this machine.`,
          initial: false,
          stdout: opts.json ? process.stderr : undefined,
        });
        if (!ok) {
          if (opts.json) {
            printJsonError('ABORTED', 'Aborted.');
            process.exit(1);
          }
          warn('Aborted.');
          process.exit(1);
        }
      }

      const spinner = opts.json ? null : ora('Collecting files...').start();

      // Publish surface: a deploy publishes the app, not the
      // folder it was built in. Name every held-back file — a silent exclusion
      // is how a private note gets published, and how a needed file goes
      // missing without anyone noticing.
      if (excluded.length && !opts.json && (!tempSession || tempSession.reused || opts.timing)) {
        spinner?.stop();
        // A dry run leaves .somewhere.json as it found it.
        printExcludedFiles(excluded, targetDir, excludedNotice);
        if (process.stderr.isTTY) spinner?.start();
      }
      if (sensitive.length && !opts.json) {
        spinner?.stop();
        printSensitiveFiles(sensitive);
        if (process.stderr.isTTY) spinner?.start();
      }

      // --json keeps stdout for the deploy result alone; every local omission
      // still goes to stderr, by path and reason, so an agent can see it.
      if (opts.json) printLocalOmissionsToStderr({ excluded, sensitive, skipped, notes: collected.notes });
      else if (collected.notes.length) {
        spinner?.stop();
        for (const note of collected.notes) warn(`${note.source} had no effect: ${note.reason}.`);
        if (process.stderr.isTTY) spinner?.start();
      }

      // A deploy replaces the whole project, so a file we skip is DELETED from
      // production if it was there before. Never silent — surface every skip.
      if (skipped.length && !opts.json) {
        spinner?.stop();
        warn(
          `${skipped.length} file(s) will NOT be uploaded — a deploy is a full ` +
            `replacement, so any already deployed will be REMOVED from production:`,
        );
        for (const s of skipped) warn(`  ${dim('•')} ${s.path} — ${s.reason}`);
        if (process.stderr.isTTY) spinner?.start();
      }

      // Node-server pre-flight — see detectNodeServerShape.
      const serverSignal = detectNodeServerShape(files, functions);
      if (serverSignal && !opts.json) {
        spinner?.stop();
        if (isNextAppShapeSignal(serverSignal)) {
          warn(NEXT_APP_WARNING);
        } else {
          warn(`This looks like a Node server app (${serverSignal}). Long-running Node server processes cannot run on somewhere.cloud.`);
          warn('Somewhere can refuse an upload that starts a server, and every file published as a static asset is public.');
          warn('Serve routes from api/ instead. A file at api/hello.ts with this line serves /api/hello.');
          warn("  export default sw.endpoint({ auth: 'none', handler: async () => ({ ok: true }) });");
          warn('A local-only dev helper can stay out of the upload with a line in .somewhereignore.');
          warn(`Full quickstart: ${cliInvocation()} docs start`);
        }
        if (process.stderr.isTTY) spinner?.start();
      }

      const totalFiles =
        Object.keys(files).length +
        Object.keys(binaryFiles).length +
        (collected.blobs?.size ?? 0) +
        Object.keys(functions).length;
      // The exact paths this request carries: one source for the headline count,
      // the terminal list and the JSON `uploaded` field.
      const inventory = uploadInventory(files, binaryFiles, functions, scope);
      if (collected.blobs?.size) {
        inventory.static_files.push(...collected.blobs.keys());
        inventory.static_files.sort((a, b) => a.localeCompare(b));
      }

      if (spinner) spinner.text = checkingTypes ? 'Checking types...' : 'Preparing files...';

      // The platform answered the deploy (or dry run); a later failure is not
      // a refused deploy, so it never gets the relink advice below.
      let deployAnswered = false;
      // When the deploy request went out, for unknown-outcome readback.
      let deployRequestStartedAt = new Date().toISOString();
      // The deploy_attempt_id of the last deploy request sent, set only when that request failed.
      let failedDeployAttemptId: string | undefined;
      // The target came from this folder's link, not --project or a project
      // created just now: a not-found then means the link itself is stale.
      const targetFromLink = !opts.project && Boolean(linkedProjectEntry) && projectId === linkedProjectEntry?.config.project_id;
      // Every successful publish advances the release marker. Only a full
      // deploy can also vouch for the contents of the whole directory.
      const rememberDeployedBase = (releaseId: string | undefined, rawFullVersion?: number) => {
        if (!releaseId || !projectId || opts.dryRun) return;
        const deployedProject = projectId;
        if (besideRealLogin && sideCar && tempProjectFor(sideCar, projectRoot)?.project_id === deployedProject) {
          const owner = sideCar.token;
          sideCar = updateTempSession((current) => {
            const linked = tempProjectFor(current, projectRoot);
            return current?.token === owner && linked?.project_id === deployedProject
              ? withTempProject(current, projectRoot, { ...linked, source_base: sourceBaseState(deployedProject, releaseId) })
              : current;
          });
          return;
        }
        const baseDir = deployStateEntry?.dir ?? targetDir;
        saveSourceBase(baseDir, deployedProject, releaseId);
        if (resolve(baseDir) !== resolve(targetDir)) clearBaseFiles(baseDir);
        else saveBaseFiles(baseDir, {
          project_id: deployedProject, release_id: releaseId, scaffolds: localScaffolds,
          ...(scope ? { partial: true, files: {} } : { files: publishedHashes, raw_full_deploy_version: rawFullVersion }),
        });
      };
      // The platform's answer to the publish, once it gave one: a refusal raised after it (the post-live
      // blank check) still knows the version it published.
      let answered: DeployResult | undefined;
      try {
        const body: Record<string, unknown> = {
          project_id: projectId,
          ...(opts.message !== undefined ? { message: opts.message } : {}),
          // --scope functions deploys ONLY the backend: send no static at all
          // (an empty object, NOT omitted — the worker requires a files map).
          // Sending the on-disk static under scope:functions is what bricked
          // compiled SPAs; the worker now ignores it too, but
          // the CLI shouldn't send it in the first place. --scope static is the
          // inverse: no functions. The dependency manifest is the functions'
          // too: a backend change that adds a package sends package.json (and
          // its lockfile), so the platform builds against the new dependencies.
          files: submittedFiles,
        };
        if (Object.keys(submittedBinaries).length > 0) {
          body.binary_files = submittedBinaries;
        }
        // A full deploy sends the whole directory, so its functions are the
        // complete set: a deployed function no longer here is removed and named
        // in the output. --scope functions keeps the ones it
        // leaves out unless --replace-functions is passed.
        const replaceFunctions = Boolean(opts.replaceFunctions) || !scope;
        if (scope !== 'static' && (replaceFunctions || Object.keys(functions).length > 0)) {
          body.functions = submittedFunctions;
        }
        if (scope) body.scope = scope;
        if (replaceFunctions) body.replace_functions = true;
        if (opts.dryRun) body.dry_run = true;
        // --prebuilt (alias --allow-bundled) opts out of the raw-source
        // contract: the deploy keeps pre-built / bundled output as-is instead
        // of being rejected by the bundled-deploy guard. Omitted entirely when
        // not set so a normal deploy stays the raw-source default.
        const prebuilt = prebuiltOptIn(opts);
        if (prebuilt) body.allow_bundled = true;
        const deployState =
          !tempSession && !opts.dryRun && deployStateEntry
            ? readProjectDeployState(deployStateEntry.config, deployStateEntry.config.project_id)
            : null;
        if (deployState) {
          body.base_version = deployState.last_deployed_version;
          body.source = 'cli';
        }
        // The published version this folder's source came from (null for a
        // project created empty here). Never fetched from the server: a folder
        // with no record must pull, or overwrite deliberately with --force.
        const sourceBase = readSourceBase(targetProjectConfig, projectId);
        if (!opts.force && sourceBase) {
          body.base_release_id = sourceBase.releaseId;
        } else if (!opts.force && explicitProjectId) {
          // The folder has no record of a base but the caller named the target. Only a
          // project with no published source yet is deployed from here as its first
          // version (base null). A live app is never claimed as this folder's base (founder
          // 2026-11-26, replacing the 2026-10-23 live-release binding for this case): the
          // platform refuses with BASE_REQUIRED, so a blank or unrelated folder cannot
          // replace it; the refusal says to pull it, or to replace it with --force.
          const liveBase = earlyLiveBase?.projectId === explicitProjectId
            ? await earlyLiveBase.read
            : await readExplicitProjectLiveBase(client, explicitProjectId);
          if (liveBase === null) body.base_release_id = null;
        }
        // Every CLI deploy names its tool, so a later refusal can say "deployed by the somewhere CLI".
        body.source = 'cli';
        if (opts.force) body.force = true;

        if (missingDependencies) process.stderr.write('Types were not checked locally because project dependencies are not installed.\n');
        const checked = await typecheck;
        if (checked && 'error' in checked) throw checked.error;
        if (checked && !checked.value.ok) {
          if (!opts.json) reportTypecheck(checked.value);
          else {
            const { errors, via, spawnError, raw } = checked.value;
            const detail = spawnError || (!errors.length ? raw.trim() : undefined);
            if (opts.allowTypeErrors) {
              // Keep stdout for the eventual deploy result.
              if (detail) console.error(detail);
              for (const e of errors) console.error(`${e.file}:${e.line}:${e.column} ${e.code} ${e.message}`);
            } else {
              printJsonError('TYPECHECK_FAILED', 'Local type checking failed. Nothing was uploaded.', {
                errors, via, ...(detail ? { detail } : {}),
              });
            }
          }
          for (const hint of roleMethodHints(targetDir, { removedOnly: true })) console.error(hint);
          if (!opts.allowTypeErrors) {
            stopPrestart();
            spinner?.stop();
            error(`Deploy stopped before upload. Calls to missing platform methods or with invalid options will fail at runtime. To upload anyway, run ${cliInvocation()} deploy --allow-type-errors.`);
            process.exitCode = 1;
            return;
          }
          warn('Proceeding with type errors (--allow-type-errors).');
        }
        if (spinner) {
          spinner.text = opts.dryRun ? `Checking ${totalFiles} files...` : `Deploying ${totalFiles} files...`;
        }
        if (opts.dryRun) {
          if (!opts.json) {
            spinner?.stop();
            info(dim(`Dry run: sending ${plural(totalFiles, 'file')} to Somewhere to check what would change. Nothing is published.`));
            if (process.stderr.isTTY) spinner?.start();
          }
          const plan = await callDeployWithRetry<DryRunResult>(client, body, {
            spinner,
            json: Boolean(opts.json),
            dryRun: true,
            baseText: spinner?.text ?? 'Checking deploy...',
          });
          deployAnswered = true;
          spinner?.stop();
          await settleNotices();
          if (opts.json) {
            printJson({ ...plan, uploaded: inventory });
          } else {
            printDryRun(plan, scope);
            info(dim(formatUploadInventory(inventory, true)));
          }
          return;
        }

        if (collected.blobs?.size) {
          spinner?.stop();
          const { blobFiles, checkMs, uploadMs } = await uploadDeployBlobs(client, targetDir, projectId!, collected.blobs, publishedHashes);
          body.blob_files = blobFiles;
          if (hashStartedAt !== undefined) {
            process.stderr.write(`Static file timings (ms) — hash ${Math.round(collectionEndedAt - hashStartedAt)}, check ${Math.round(checkMs)}, upload ${Math.round(uploadMs)}\n`);
          }
          if (process.stderr.isTTY) spinner?.start();
        }
        const requestStartedAt = performance.now();
        deployRequestStartedAt = new Date().toISOString();
        const preparationMs = requestStartedAt - collectionEndedAt;
        body.deploy_attempt_id = crypto.randomUUID();
        const result = await callDeployWithRetry<DeployResult>(client, body, {
          spinner,
          json: Boolean(opts.json),
          dryRun: false,
          baseText: spinner?.text ?? 'Deploying...',
        }).catch(async (err: unknown) => {
          const attemptId = body.deploy_attempt_id;
          if (typeof attemptId === 'string') failedDeployAttemptId = attemptId;
          if (!projectId || typeof attemptId !== 'string' || !outcomeUnknown(err)) throw err;
          if (spinner) spinner.text = 'Checking whether the deploy went live...';
          return await recoverDeployOutcome(client, projectId, attemptId) ?? Promise.reject(err);
        }).finally(stopPrestart);
        deployAnswered = true;
        answered = result;
        const requestMs = performance.now() - requestStartedAt;

        // A release undone by a pointer move answers before its blank-page
        // check (post_live_render: pending). Wait for it, before this folder
        // records the release as its base: a blank page throws the same
        // DEPLOY_BLANK_PAGE a gated deploy does.
        if (spinner) spinner.text = 'Checking the live page...';
        const postLiveStartedAt = performance.now();
        const postLive = await awaitPostLiveRender(client, result.project_id ?? projectId ?? undefined, result);
        if (postLive.kind === 'settled') {
          result.post_live_render = postLive.post_live_render;
          result.blank_page_check = postLive.blank_page_check;
        }
        const postLiveWaitMs = performance.now() - postLiveStartedAt;
        const renderLine = formatPostLiveRenderLine(postLive);
        spinner?.stop();
        await settleNotices();
        const functionErrors = result.function_errors ?? [];
        const hasFunctionErrors = functionErrors.length > 0;
        // The platform confirmed this release before optional verification.
        // Keep its source anchor even when a later check fails.
        if (!hasFunctionErrors) {
          if (!tempSession && typeof result.version === 'number' && deployStateEntry) {
            saveProjectDeployState(
              deployStateEntry.dir,
              deployStateEntry.config.project_id,
              result.version,
              result.active_release_id ?? result.release_id,
            );
          }
          const rawFullVersion = rawFullDeploy && result.project_id === projectId
            && result.active_release_id === result.release_id && (result.release_publish === true || result.status === 'unchanged')
            ? result.version : undefined;
          rememberDeployedBase(result.active_release_id ?? result.release_id, rawFullVersion);
          // The first deploy of a folder that records no CLI version pins the
          // one that deployed it (never a throwaway beside a real login: the
          // folder's .somewhere.json is the developer's own link).
          if (!besideRealLogin && recordPinIfMissing(deployStateEntry?.dir ?? targetDir, CLI_VERSION) && !opts.json) {
            info(`Recorded somewhere CLI ${CLI_VERSION} in .somewhere.json (cli_version). \`${cliInvocation()} upgrade\` moves it.`);
          }
          if (!tempSession && deployStateEntry && result.project_id === deployStateEntry.config.project_id) {
            saveProjectAppUrl(deployStateEntry.dir, deployStateEntry.config.project_id, httpsOrigin(result.url));
          }
        }
        result.warnings = result.warnings?.map(warning => withLocalEnvHint(warning, targetDir));
        result.build_log = result.build_log?.map(line => line.startsWith('warning: ')
          ? `warning: ${withLocalEnvHint(line.slice('warning: '.length), targetDir)}` : line);
        const formatted = formatDeploySuccess(result, {
          scope,
          functionCount: countFunctionRoutes(functions),
          staticFileCount: inventory.static_files.length,
          linkedProject: await linkedProjectWithSubdomain(client, result, targetProjectConfig),
        });
        if (opts.timing && !opts.json) {
          printDeployTiming({ startupMs, preCollectionMs: collectionStartedAt - startupMs, collectionMs, preparationMs, requestMs, afterUploadMs: performance.now() - requestStartedAt - requestMs, typecheckMs, postLiveWaitMs, stageTimingMs: result.stage_timing_ms });
        }
        let verification: VerifyReport | undefined;
        let verificationError: { code: string; message: string } | undefined;
        if (verifyFlow && !hasFunctionErrors) {
          try {
            verification = await withVerifyProgress(() => runVerification({
              project_id: projectId,
              ...(formatted.liveUrl ? { url: formatted.liveUrl } : {}),
            }, verifyFlow, client), !opts.json);
          } catch (cause: unknown) {
            const envelope = platformErrorEnvelope(cause);
            // Keep the existing public error scalars, never arbitrary error data.
            verificationError = {
              code: envelope?.code ?? 'CLI_ERROR',
              message: envelope?.message ?? (cause instanceof Error ? cause.message : 'Verification could not finish.'),
            };
          }
        }
        const verificationFailed = verification?.passed === false || Boolean(verificationError);
        // --test runs only once the release is live and confirmed: never before, never on a failed deploy.
        const runReleaseTests = async (): Promise<DeployTests | undefined> => {
          if (!runTestsAfter) return undefined;
          const release = result.active_release_id ?? result.release_id ?? null;
          if (hasFunctionErrors) return { status: 'not_run', release, reason: 'functions failed to deploy' };
          if (verificationFailed) return { status: 'not_run', release, reason: 'the deploy verification did not pass' };
          return runDeployTests({ client, root: deployStateEntry?.dir ?? targetDir, projectId: result.project_id ?? projectId ?? undefined, json: Boolean(opts.json), release: release ?? undefined, renderPending: postLive.kind === 'timeout', prepared: prepareDeployTests(() => prepareRunner(deployStateEntry?.dir ?? targetDir)) });
        };
        const verificationNextSteps = besideRealLogin ? [
          'Inspect the live URL; keep this project and its claim link.',
          `After claiming and connecting this project, run: ${cliInvocation()} verify --project <PROJECT>`,
        ] : [
          `Read the live release: ${cliInvocation()} status --project <PROJECT>`,
          `Run verification without deploying: ${cliInvocation()} verify --project <PROJECT>`,
        ];
        if (opts.json) {
          // A temporary session adds the claim fields to the server's result;
          // it never replaces it, so version, release_id, warnings,
          // stage_timing_ms and reference_check reach agents either way.
          const output = tempSession
            ? {
                ...result,
                url: formatted.liveUrl,
                claim_url: tempSession.claimUrl,
                expires_at: tempSession.expiresAt ?? null,
                // True only when the claim page can connect this CLI with no
                // extra sign-in; promise continuation only then.
                claim_connects_agent: tempSession.handoffReady === true,
              }
            : result;
          (output as DeployResult & { uploaded?: typeof inventory }).uploaded = inventory;
          if (postLive.kind === 'timeout') output.post_live_render = { status: 'pending', note: POST_LIVE_RENDER_STILL_RUNNING };
          const tests = await runReleaseTests();
          // The platform's background access check: the deploy never waits for it; result.checks says where to read it.
          printJson(verification || verificationError || tests ? {
            ...output,
            deployment_outcome: 'live',
            ...(verification ? { verification } : {}),
            ...(verificationError ? { verification_error: verificationError } : {}),
            ...(verificationFailed ? { next_steps: verificationNextSteps } : {}),
            ...(tests ? { tests: { status: tests.status, release: tests.release, ...(tests.reason ? { reason: tests.reason } : {}), summary: formatDeployTestsLine(tests), results: tests.results ?? null } } : {}),
          } : output);
          if (hasFunctionErrors || verificationFailed || (tests && tests.status !== 'passed')) {
            process.exit(1);
          }
          return;
        }

        // ONE scope-consistent headline — report only the layer this deploy
        // actually touched, so it never claims "Functions deployed" on a
        // static-only deploy or counts static files on a backend-only deploy
        // (audit #3: the old output printed "Functions deployed" + a static
        // count + "the other layer was left untouched" all at once).
        const firstTemporaryRelease = Boolean(tempSession && result.version === 1);
        const cwdDeploysToProject = loadProjectConfig()?.project_id === (result.project_id ?? projectId);
        if (!firstTemporaryRelease || opts.timing) {
          success(formatted.headline);
          info(dim(formatUploadInventory(inventory)));
          if (formatted.projectRef) info(`Project: ${teal(formatted.projectRef)}`);
        }

        if (result.collaborators_behind_note) info(result.collaborators_behind_note);

        // Build log: entry chunk, chunks + sizes, functions + sizes (returned
        // by the worker since ). Surface it instead of a bare
        // "deployed." so the dev can see what the compiler actually produced.
        if (Array.isArray(result.build_log) && result.build_log.length > 0) {
          console.log(`\n${dim('Build')}`);
          for (const line of result.build_log) info(dim(line));
          console.log('');
        }

        // Functions that were preserved because this payload omitted them.
        // Loud, not buried — the dev should know files weren't dropped.
        if (result.preserved_functions && result.preserved_functions.length > 0) {
          warn(
            `Kept ${result.preserved_functions.length} function(s) not in this directory: ${result.preserved_functions.slice(0, 5).join(', ')}${result.preserved_functions.length > 5 ? ', …' : ''} (pass --replace-functions to drop them).`,
          );
        }
        // Functions this deploy removed because they are no longer in the
        // directory — named, so a rename never leaves a silent leftover.
        if (result.removed_functions && result.removed_functions.length > 0) {
          warn(
            `Removed ${result.removed_functions.length} function(s) no longer in this directory: ${result.removed_functions.join(', ')}. `
              + `A full deploy publishes exactly this directory (unlike \`${cliInvocation()} promote\`, which keeps them unless --prune).`,
          );
        }

        // Warnings + function errors must be loud — never let a "success"
        // line hide a partial failure (fail-loudly principle).
        if (hasFunctionErrors) {
          for (const fe of functionErrors) {
            const label = typeof fe === 'string' ? fe : (fe.route ?? JSON.stringify(fe));
            const detail = typeof fe === 'string' ? '' : fe.error ? ` — ${fe.error}` : '';
            error(`Function failed: ${label}${detail}`);
          }
        }
        if (result.warnings && result.warnings.length > 0) {
          const buildWarnings = warningsInBuildLog(result.build_log);
          for (const w of result.warnings) {
            // The first release normally creates tables and indexes. Keep the
            // receipt in --json and --timing, and still print actual warnings.
            const schemaCreated = /^Database schema: (?:table |index on ).+ is created(?:[ .(]|$)/.test(w);
            if (firstTemporaryRelease && !opts.timing && schemaCreated) continue;
            if (!buildWarnings.has(normalizeWarning(w))) warn(w);
          }
        }
        if (result.previous) {
          const rollbackProject = cwdDeploysToProject ? undefined : result.project_id ?? projectId ?? '<project>';
          console.log(formatReleasePrevious(result.previous, rollbackProject, result.version));
        }
        for (const line of result.schema_notes ?? []) console.log(line);
        if (Array.isArray(result.privacy_lines) && (!firstTemporaryRelease || opts.timing)) {
          const lines = result.privacy_lines.filter(line =>
            typeof line === 'string' && (opts.timing || !/^warning:/i.test(line)));
          if (lines.length) console.log(lines.join('\n'));
        }
        if (result.runtime_fixes && result.runtime_fixes.length > 0) {
          for (const fix of result.runtime_fixes) success(fix.message);
        }
        // The platform names the open previews this release made unpromotable.
        const listed: unknown = (result as unknown as { unpromotable_previews?: unknown }).unpromotable_previews;
        const unpromotable = Array.isArray(listed) ? listed.filter((id): id is string => typeof id === 'string') : [];
        if (unpromotable.length > 0) {
          warn(`${unpromotable.length} open preview${unpromotable.length === 1 ? ' was' : 's were'} opened from the previous production version and can no longer be promoted: ${unpromotable.join(', ')}.`);
          info(`To ship a change from one: run \`${cliInvocation()} preview\` here (it opens a fresh preview from this release), and close the old ones with \`${cliInvocation()} preview close <preview_session_id>\` (\`${cliInvocation()} preview list\` shows them).`);
        }

        if (tempSession && !firstTemporaryRelease && !hasFunctionErrors && !verificationFailed) {
          if (!besideRealLogin) {
            const hint = formatReferenceCheckHint(result, cwdDeploysToProject);
            if (hint) info(hint);
          }
          for (const line of formatNextActions(
            nextActions({ stage: 'deploy', projectLinked: false, liveUrl: formatted.liveUrl, temporary: true, testScript: hasTestScript(targetDir) }),
            { command: teal, why: dim },
          )) {
            console.log(line);
          }
        }

        if (!tempSession) {
          if (formatted.liveUrl && !result.warnings?.some(missingSetting)) {
            success(`Live at ${teal(formatted.liveUrl)}`);
          } else {
            success(formatted.liveMessage);
          }
          // The platform's guidance for this release, one sentence per line (the same sentences as its next_step).
          for (const nudge of deployNudges(result)) info(nudge);
          if (renderLine) warn(renderLine);
          if (!hasFunctionErrors && !verificationFailed) {
            // Would a bare `somewhere browser` from HERE reach what was just
            // deployed? It resolves the link from the current directory only
            // (commands/browser.ts → loadProjectConfig()), which is not always
            // the directory this deploy targeted.
            const cwdConfig = loadProjectConfig();
            const checkHint = formatReferenceCheckHint(result, Boolean(cwdConfig && projectId && cwdConfig.project_id === projectId));
            if (checkHint) info(checkHint);
            for (const line of formatNextActions(
              nextActions({
                stage: 'deploy',
                projectLinked: Boolean(
                  cwdConfig && projectId && cwdConfig.project_id === projectId,
                ),
                liveUrl: formatted.liveUrl ?? null,
                temporary: false,
                testScript: hasTestScript(targetDir),
              }),
              { command: teal, why: dim },
            )) {
              console.log(line);
            }
            info(POST_DEPLOY_HINT);
          }
        }

        for (const role of result.unassigned_app_roles ?? []) {
          const command = role.command.replace(/^somewhere /, `${cliInvocation()} `);
          info(`App role ${role.role} has no holder yet. After the person signs in${role.sign_in_url ? ` at ${role.sign_in_url}` : ' to the app'}, run: ${command}`);
        }

        // Remind the dev of the round-trip trade-off they opted into. Raw
        // source stays editable end-to-end; bundled files do not — pull/export
        // round-trips, find/replace patches, and visual editing are disabled
        // for them.
        if (prebuilt) {
          warn(
            'Prebuilt deploy — source round-trip (pull / export / patch / visual edit) is disabled for the bundled files.',
          );
        }

        if (verification) {
          console.log('');
          for (const line of formatVerifyOutput(verification)) console.log(line);
        }
        const tests = await runReleaseTests();
        if (tests) {
          if (tests.status === 'passed') success(formatDeployTestsLine(tests));
          else error(formatDeployTestsLine(tests));
        }

        if (verificationFailed) {
          warn(verificationError
            ? `The deploy is live, but verification could not finish: ${verificationError.message} [${verificationError.code}]`
            : 'The deploy is live, but verification did not pass.');
          for (const step of verificationNextSteps) info(step);
        }
        if (tempSession) {
          suppressExitNotices();
          if (renderLine) warn(renderLine);
          if (formatted.liveUrl) success(`Live URL: ${teal(formatted.liveUrl)}`);
          else info(`Live URL not reported by the platform; \`${cliInvocation()} project view ${formatted.projectRef ?? '<project>'}\` shows it.`);
          info(formatTempExpiry(tempSession.expiresAt, tempSession.ttlSeconds));
          const link = teal(tempSession.claimUrl);
          if (tempSession.handoffReady) {
            info(`Open ${link} and select "Save and connect agent" to work on the saved apps and create new ones. You can choose to include your other apps.`);
          } else if (besideRealLogin) {
            info(`Open ${link} to save the app to your account, then run \`${cliInvocation()} pull ${shellQuote(projectId)}\` in a fresh folder to work on it.`);
          } else {
            info(`Open ${link} to save the app to your account, then run \`${cliInvocation()} login\` to connect this terminal.`);
          }
        }

        // The platform's background access check: the deploy never waits for it (it warns, never blocks).
        if (result.checks) info(DEPLOY_CHECKS_RUNNING);

        // Exit non-zero if any function failed to deploy — a CI step that
        // shells out to `somewhere deploy` should fail, not pass green.
        if (hasFunctionErrors) {
          process.exit(1);
        }
        if (verificationFailed) process.exit(1);
        if (tests && tests.status !== 'passed') process.exit(1);
      } catch (err) {
        spinner?.stop();
        await settleNotices();
        if (
          err instanceof CliApiError &&
          (err.code === 'STALE_BASE' || err.code === 'STALE_RELEASE_BASE' || err.code === 'BASE_REQUIRED')
        ) {
          spinner?.stop();
          const message =
            err.code === 'BASE_REQUIRED'
              ? (opts.project ? formatExplicitProjectBaseRequiredExplanation(String(opts.project)) : formatBaseRequiredExplanation())
              : err.code === 'STALE_RELEASE_BASE'
                ? (deployRetriedAfterTransportFailure(err)
                  ? formatAmbiguousRetryStaleExplanation(deployRetriedAfterTransportFailure(err)!)
                  : formatStaleReleaseBaseExplanation(readStaleReleaseDetails(err.data), false, ownActivationFor(deployStateEntry?.dir ?? targetDir, projectId)))
                : formatStaleBaseExplanation(readStaleBaseDetails(err.data));
          const firstAttempt = err.code === 'STALE_RELEASE_BASE' ? deployRetriedAfterTransportFailure(err) : null;
          noteFailure(err);
          if (opts.json) {
            printJson({ ok: false, error: err.code, message, ...(err.data ?? {}), ...(firstAttempt ? { first_attempt_outcome: 'unknown', first_attempt_failure: firstAttempt } : {}) });
          } else {
            console.error(message);
          }
          process.exit(1);
        }
        // No answer to a request that may have been applied: never "not
        // applied", never a blind retry.
        if (!opts.dryRun && outcomeUnknown(err)) {
          const unknown = err as CliApiError;
          // A temporary session kept beside a real login is not the login `somewhere api` uses, so that
          // command could not read this attempt. The ID is still reported.
          const attempt: UnansweredDeployAttempt | undefined = failedDeployAttemptId === undefined ? undefined : {
            id: failedDeployAttemptId,
            ...(projectId && !besideRealLogin ? { checkCommand: deployAttemptCheckCommand(projectId, failedDeployAttemptId) } : {}),
          };
          const message = formatUnknownDeployOutcomeExplanation(unknown, projectId, deployRequestStartedAt, attempt);
          noteFailure(unknown);
          if (opts.json) {
            printJson(unknownDeployOutcomeJson(unknown, projectId, deployRequestStartedAt, attempt));
          } else {
            spinner?.fail('Deploy outcome unknown');
            console.error(message);
            const reference = formatErrorReference(unknown.meta);
            if (reference) info(dim(reference));
          }
          process.exit(1);
        }
        if (err instanceof CliApiError && err.code === 'DEPLOY_UNVERIFIED') {
          if (opts.json) printJsonError(err.code, err.message, err.data, err);
          else error(err.message);
          process.exit(1);
        }
        // The platform switched production to this version and then could not switch it back: the
        // deploy is live. Say so, and record it as this folder's base so the corrected deploy the
        // message asks for is admitted without --force. Still exits non-zero: it failed its check.
        const live = opts.dryRun ? null : liveRefusal(err);
        if (live && err instanceof CliApiError) {
          const version = live.version
            ?? (answered && (answered.active_release_id ?? answered.release_id) === live.releaseId && typeof answered.version === 'number' ? answered.version : null);
          if (!tempSession && version !== null && deployStateEntry) {
            saveProjectDeployState(deployStateEntry.dir, deployStateEntry.config.project_id, version, live.releaseId);
          }
          rememberDeployedBase(live.releaseId);
          const envelope = platformErrorEnvelope(err);
          // Live, with setup still finishing on its own after the confirm window: a success, exit 0.
          const finishing = publicationStillFinishing(err);
          if (finishing) {
            const subdomain = deployStateEntry?.config.subdomain;
            const finishingUrl = answered?.url ? httpsOrigin(answered.url)
              : subdomain ? `https://${subdomain}.${PROJECT_SITE_DOMAIN}` : null;
            const message = formatPublicationStillFinishing(version, finishing.reason);
            if (opts.json) {
              printJson({
                ok: true,
                live: true,
                deployment_outcome: 'live',
                publication: 'pending',
                ...(finishing.pending ? { pending: finishing.pending } : {}),
                message,
                project_id: projectId,
                release_id: live.releaseId,
                ...(version !== null ? { version } : {}),
                ...(finishingUrl ? { url: finishingUrl } : {}),
                base_recorded: Boolean(projectId),
              });
            } else {
              spinner?.succeed(version !== null ? `Live: v${version}` : 'Live');
              info(message);
              if (finishingUrl) info(`Live at ${teal(finishingUrl)}`);
            }
            process.exit(0);
          }
          const message = formatLiveRefusalMessage(envelope?.message ?? err.message, err.code);
          const liveUrl = answered?.url ? httpsOrigin(answered.url) : null;
          if (opts.json) {
            printJsonError(err.code, message, {
              ...(envelope?.extra ?? {}),
              live: true,
              deployment_outcome: 'live',
              release_id: live.releaseId,
              ...(version !== null ? { version } : {}),
              ...(liveUrl ? { url: liveUrl } : {}),
              base_recorded: Boolean(projectId),
            }, err);
          } else {
            spinner?.fail(liveRefusalHeadline(err.code));
            error(`${message} ${dim(err.statusCode ? `[${err.code}, HTTP ${err.statusCode}]` : `[${err.code}]`)}`);
            if (liveUrl) info(`Live at ${teal(liveUrl)}`);
            if (projectId) info(`This folder now starts from ${version !== null ? `v${version}` : 'this version'}, so the next \`${cliInvocation()} deploy\` here replaces it without --force.`);
            const reference = formatErrorReference(err.meta);
            if (reference) info(dim(reference));
          }
          process.exit(1);
        }
        if (err instanceof CliApiError && targetFromLink && !deployAnswered
          && (err.code === 'PROJECT_NOT_FOUND' || (err.code === 'FORBIDDEN' && err.statusCode === 403))) {
          const nextStep = err.linkedProjectGrantExcluded ? `${cliInvocation()} login` : newProjectCommand(dir);
          const message = err.linkedProjectGrantExcluded ? err.message
            : err.statusCode === 404
              ? `${err.message} To publish a new project instead and update .somewhere.json, run \`${nextStep}\`.`
              : formatLinkedProjectAccessRefusal(!tempSession, dir);
          if (opts.json) {
            printJsonError(err.code, message, {
              ...(platformErrorEnvelope(err)?.extra ?? {}),
              linked_project_id: projectId,
              deployed: false,
              next_steps: [nextStep],
            }, err);
          } else {
            error(message, undefined, err);
          }
          process.exit(1);
        }
        spinner?.fail(opts.dryRun ? 'Dry run failed' : 'Deploy failed');
        // Structured build failures get the full treatment: file:line
        // heading + a code frame rebuilt from the local source (we have the
        // files the server compiled — this is where the CLI beats a remote
        // log dump).
        if (!opts.json && isBuildError(err) && renderBuildError(err, targetDir)) {
          process.exit(1);
        }
        // Always show the error code + HTTP status — "Project not found"
        // with no code/status left a customer unable to tell auth from
        // routing from payload failures.
        if (err instanceof CliApiError) {
          // The correlation ids let support find other deploy failures.
          const reference = formatErrorReference(err.meta);
          if (opts.json) {
            printJsonError(err.code, err.message, {
              ...(platformErrorEnvelope(err)?.extra ?? {}),
            }, err);
          } else {
            error(
              `${err.message} ${dim(err.statusCode ? `[${err.code}, HTTP ${err.statusCode}]` : `[${err.code}]`)}`,
            );
            if (reference) info(dim(reference));
            // A definitive refusal: this folder already links to the project this run created, so a plain deploy here reuses it.
            if (err.code === 'SERVER_APP_UNSUPPORTED' && linkedNewProjectHere && targetDir === process.cwd()) {
              info(`This folder stays linked to ${teal(targetProjectConfig?.name ?? String(projectId))}. After you change the files, run \`${cliInvocation()} deploy\` here to deploy them to that project.`);
            }
          }
        } else {
          error(err instanceof Error ? err.message : String(err), err);
        }
        process.exit(1);
      }
    });
}

export interface DeployResult {
  /** The platform's guidance sentences for this release; an older platform leaves the field out. */
  nudges?: unknown;
  previous?: ReleasePrevious;
  schema_notes?: string[];
  privacy_lines?: string[];
  collaborators_behind_note?: string;
  unassigned_app_roles?: Array<{ role: string; sign_in_url?: string; command: string }>;
  project_id?: string;
  version?: number;
  release_id?: string;
  active_release_id?: string;
  base_release_id?: string | null;
  files_deployed?: number;
  files?: string[] | number;
  url?: string;
  has_functions: boolean;
  build_log?: string[];
  warnings?: string[];
  preserved_functions?: string[];
  removed_functions?: string[];
  function_errors?: Array<{ route?: string; error?: string } | string>;
  runtime_fixes?: Array<{ notice_id: string; title: string; message: string }>;
  status?: string;
  release_publish?: boolean;
  compiled_artifact_digest?: string | null;
  stage_timing_ms?: Record<string, number> | null;
  reference_check?: { status?: string } | null;
  /** Present when the blank-page check runs after the answer. */
  post_live_render?: (PostLiveRenderRecord & { note?: string }) | null;
  blank_page_check?: unknown;
  /** Present after a live deploy whose access check runs in the background. */
  checks?: DeployChecks;
  /** Added by the CLI with --json: the access check as last read. */
  access_check?: AccessCheck | null;
}

/** The line a deploy prints about a blank-page check that ran after it
 *  answered: still running at the deadline, passed with a warning, or could
 *  not finish. A clean pass prints nothing. */
export function formatPostLiveRenderLine(wait: Awaited<ReturnType<typeof awaitPostLiveRender>>): string | null {
  if (wait.kind === 'timeout') return POST_LIVE_RENDER_STILL_RUNNING;
  if (wait.kind !== 'settled') return null;
  const record = wait.post_live_render;
  if (record.status === 'warned' && record.warning) return record.warning;
  if (record.status === 'error') return `live; the blank-page check could not finish${record.message ? ` (${record.message})` : ''}, see the deploy log`;
  return null;
}

/**
 * The after-live reference check runs in the background, so the deploy
 * answer can only say `pending`. Name the existing read that carries its
 * result (the deploy log) for this exact version ( item 4). The
 * project is named unless this directory's link already selects it, because
 * `call` defaults to the linked project.
 */
export function formatReferenceCheckHint(
  result: DeployResult,
  linkedHere: boolean,
): string | null {
  if (result.reference_check?.status !== 'pending') return null;
  if (typeof result.version !== 'number' || !Number.isFinite(result.version)) return null;
  if (!linkedHere && !result.project_id) return null;
  const args = linkedHere
    ? { version: result.version }
    : { project_id: result.project_id, version: result.version };
  return `A reference check is running in the background; read its result with: ${cliInvocation()} call project_deploy_log '${JSON.stringify(args)}'`;
}

export function formatDeployTiming(input: {
  startupMs: number;
  collectionMs: number;
  preparationMs: number;
  requestMs: number;
  preCollectionMs?: number;
  afterUploadMs?: number;
  typecheckMs?: number;
  postLiveWaitMs?: number;
  stageTimingMs?: Record<string, number> | null;
}): string[] {
  const stage = input.stageTimingMs ?? {};
  const rows: Array<[string, number]> = [
    ['cli start-up', input.startupMs],
    ...(input.preCollectionMs === undefined ? [] : [['cli before collection', input.preCollectionMs] as [string, number]]),
    ['cli file collection', input.collectionMs],
    ['cli sign-in, project and packaging', input.preparationMs],
    ['upload + server total', input.requestMs],
    ...(input.afterUploadMs === undefined ? [] : [['cli after-upload checks and state', input.afterUploadMs] as [string, number]]),
    ...(input.typecheckMs === undefined ? [] : [['cli typecheck (overlaps preparation)', input.typecheckMs] as [string, number]]),
    ...(input.postLiveWaitMs === undefined ? [] : [['cli render-check wait (inside after-upload)', input.postLiveWaitMs] as [string, number]]),
    // A stage the server did not measure is left out rather than shown as 0s.
    ...Object.entries(stage)
      .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]))
      .sort(([a], [b]) => a.localeCompare(b)),
  ];
  return rows.map(([name, ms]) => `  ${name}: ${(Math.max(0, ms) / 1000).toFixed(2)}s`);
}

function printDeployTiming(input: {
  startupMs: number;
  collectionMs: number;
  preparationMs: number;
  requestMs: number;
  preCollectionMs?: number;
  afterUploadMs?: number;
  typecheckMs?: number;
  postLiveWaitMs?: number;
  stageTimingMs?: Record<string, number> | null;
}): void {
  console.log(`\n${dim('Timing')}`);
  for (const line of formatDeployTiming(input)) info(dim(line));
  console.log('');
}

interface DeploySuccessFormatOptions {
  scope?: 'functions' | 'static';
  functionCount: number;
  /**
   * How many static files this command actually uploaded, counted from the
   * tree it read. Preferred over the platform's own tally because it is the
   * same count the project reports back and the same count `somewhere preview`
   * prints — one project, one number (parity finding #12). The response fields
   * remain the fallback for callers that have no local tree.
   */
  staticFileCount?: number;
  linkedProject?: Pick<ProjectConfig, 'project_id' | 'subdomain'>;
}

export interface FormattedDeploySuccess {
  staticFileCount: number | null;
  headline: string;
  projectRef: string | null;
  liveUrl: string | null;
  liveMessage: string;
}

const PROJECT_SITE_DOMAIN = 'somewhere.site';

/**
 * The deploy response names the project but not its address. When the link
 * file has no subdomain (a hand-written `{"project_id": ...}`), read it from
 * the project record so the success line can still print the live URL. A
 * failed lookup only loses the URL; the deploy already succeeded.
 */
export async function linkedProjectWithSubdomain(
  client: Pick<ApiClient, 'call'>,
  result: DeployResult,
  linked: Pick<ProjectConfig, 'project_id' | 'subdomain'> | undefined,
): Promise<Pick<ProjectConfig, 'project_id' | 'subdomain'> | undefined> {
  if (!linked || !result.project_id || result.project_id !== linked.project_id) return linked;
  if (typeof result.url === 'string' && result.url.trim()) return linked;
  if (typeof linked.subdomain === 'string' && linked.subdomain.trim()) return linked;
  try {
    const project = await client.call<{ subdomain?: unknown }>(
      'GET',
      `/projects/${encodeURIComponent(result.project_id)}`,
    );
    return typeof project?.subdomain === 'string' && project.subdomain.trim()
      ? { ...linked, subdomain: project.subdomain.trim() }
      : linked;
  } catch {
    return linked;
  }
}

/** The platform's nudges as printable lines; a missing or malformed field prints nothing. */
export function deployNudges(result: { nudges?: unknown }): string[] {
  return Array.isArray(result.nudges) ? result.nudges.filter((n): n is string => typeof n === 'string' && n.trim() !== '') : [];
}

export function formatDeploySuccess(
  result: DeployResult,
  options: DeploySuccessFormatOptions,
): FormattedDeploySuccess {
  const staticFileCount =
    typeof options.staticFileCount === 'number' && Number.isFinite(options.staticFileCount)
      ? options.staticFileCount
      : countFromResponse(result.files_deployed) ?? countFromResponse(result.files);
  const staticLabel =
    staticFileCount === null
      ? 'Static files'
      : formatPublishSurface({ staticFiles: staticFileCount, functions: 0 });

  let headline: string;
  if (options.scope === 'functions') {
    headline = `${formatPublishSurface({ staticFiles: null, functions: options.functionCount })} deployed — site left untouched`;
  } else if (options.scope === 'static') {
    // "uploaded", not "deployed": the count is the source this command sent,
    // and the platform may keep some of it private.
    headline =
      `${staticLabel} uploaded — functions left untouched`;
  } else {
    // The whole surface, in the shape preview and promote also print.
    const both = formatPublishSurface({
      staticFiles: staticFileCount,
      functions: options.functionCount,
    });
    headline =
      `${staticFileCount === null && options.functionCount === 0 ? staticLabel : both} uploaded`;
  }

  const responseUrl =
    typeof result.url === 'string' && result.url.trim() ? result.url.trim() : null;
  // A hand-written link file may carry only project_id; never read a missing
  // subdomain as if it were a string.
  const linkedSubdomain = typeof options.linkedProject?.subdomain === 'string'
    ? options.linkedProject.subdomain.trim()
    : '';
  const subdomain =
    result.project_id &&
      result.project_id === options.linkedProject?.project_id &&
      linkedSubdomain
      ? linkedSubdomain
      : null;
  const liveUrl = responseUrl ??
    (subdomain && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(subdomain)
      ? `https://${subdomain}.${PROJECT_SITE_DOMAIN}`
      : null);

  const missing = result.warnings?.filter(missingSetting).length ?? 0;
  return {
    staticFileCount,
    headline,
    projectRef:
      typeof result.project_id === 'string' && result.project_id.trim()
        ? result.project_id.trim()
        : null,
    liveUrl,
    // Only an older platform omits the URL; name the command that shows it.
    liveMessage: missing
      ? `Live, but ${missing} ${missing === 1 ? 'setting is' : 'settings are'} missing${liveUrl ? ` (${liveUrl})` : ''}`
      : liveUrl
      ? `Live at ${liveUrl}`
      : `Deployed. The platform did not report the live URL; \`${cliInvocation()} project view ${
        typeof result.project_id === 'string' && result.project_id.trim() ? result.project_id.trim() : '<project>'
      }\` shows it.`,
  };
}

function missingSetting(warning: string): string | undefined {
  return /^Missing (?:public|server) setting ([A-Za-z_][A-Za-z0-9_]*)\./.exec(warning)?.[1];
}

export function withLocalEnvHint(warning: string, dir: string): string {
  const key = missingSetting(warning);
  if (!key) return warning;
  try {
    const source = readFileSync(join(dir, '.env'), 'utf8');
    if (new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`, 'm').test(source)) {
      return `${warning} Copy ${key} from your local .env file.`;
    }
  } catch {
    // The deploy works even when there is no readable local .env file.
  }
  return warning;
}

function normalizeWarning(value: string): string {
  return value.replace(/^warning:\s*/i, '').trim();
}

function warningsInBuildLog(buildLog: string[] | undefined): Set<string> {
  const warnings = new Set<string>();
  for (const line of buildLog ?? []) {
    if (/^warning:\s*/i.test(line.trim())) warnings.add(normalizeWarning(line));
  }
  return warnings;
}

interface DryRunResult {
  current_version: number | null;
  static_files: {
    added: string[];
    modified: string[];
    removed: string[];
    added_count: number;
    modified_count: number;
    removed_count: number;
  };
  functions: {
    added: string[];
    removed: string[];
    modified: string[];
  } | null;
  warnings?: string[];
}

interface DeployRetryOptions {
  spinner: Ora | null;
  json: boolean;
  dryRun: boolean;
  baseText: string;
}

/**
 * Errors from a deploy re-sent after the CLI's OWN transport verdict
 * (TIMEOUT / SERVER_SLOW / NETWORK_ERROR) on the previous attempt. That first
 * attempt may have completed on the server, so a STALE_RELEASE_BASE answer to
 * the retry does not mean the deploy was not applied ( item 1).
 */
const retriedAfterTransportFailure = new WeakMap<object, string>();

/** The client-detected failure the deploy was retried after, if any. */
export function deployRetriedAfterTransportFailure(err: unknown): string | null {
  return err && typeof err === 'object' ? retriedAfterTransportFailure.get(err) ?? null : null;
}

async function callDeployWithRetry<T>(
  client: ApiClient,
  body: Record<string, unknown>,
  opts: DeployRetryOptions,
): Promise<T> {
  let transportFailure: string | null = null;
  let attempt = 1;
  let publicationDeadline: number | undefined;
  let publicationRetries = 0;
  let confirmation: { project_id: string; confirm_publication: string } | undefined;
  let pendingResponse: CliApiError | undefined;
  for (;;) {
    const startedAt = Date.now();
    const stopHeartbeat = startDeployHeartbeat(opts, attempt, startedAt);
    const timeoutMs = publicationDeadline === undefined ? deployTimeoutMs()
      : Math.min(deployTimeoutMs(), Math.max(1, Math.floor(publicationDeadline - performance.now())));
    try {
      return await client.call<T>('POST', '/deploy', confirmation ?? body, undefined, {
        timeoutMs,
        ...(publicationDeadline === undefined ? {} : { refresh: false as const }),
      }).finally(stopHeartbeat);
    } catch (err) {
      if (transportFailure && err && typeof err === 'object') retriedAfterTransportFailure.set(err, transportFailure);
      if (err instanceof CliApiError && err.statusCode === 503 && err.code === 'EXEC_CONTROL_PUBLICATION_PENDING') {
        const target = err.data?.confirm_publication;
        if (opts.dryRun || !target || typeof target !== 'object'
          || !('project_id' in target) || typeof target.project_id !== 'string'
          || !('release_id' in target) || typeof target.release_id !== 'string'
          || target.release_id !== err.data?.release_id
          || target.project_id !== (confirmation?.project_id ?? body.project_id ?? target.project_id)
          || (confirmation && confirmation.confirm_publication !== target.release_id)) throw err;
        // A live release may only need its data access confirmed. The exact
        // continuation sends no source and cannot start another publish.
        confirmation ??= { project_id: target.project_id, confirm_publication: target.release_id };
        pendingResponse = err;
        publicationDeadline ??= performance.now() + PUBLICATION_RETRY_BUDGET_MS;
        const backoffMs = PUBLICATION_RETRY_DELAYS_MS[publicationRetries];
        if (backoffMs === undefined) throw err;
        const asked = err.meta.retryAfterMs;
        const waitMs = typeof asked === 'number' && Number.isFinite(asked) && asked >= 0
          ? Math.ceil(asked) : backoffMs;
        if (performance.now() + waitMs >= publicationDeadline) throw err;
        if (!opts.json) {
          opts.spinner?.stop();
          warn(waitMs > 0
            ? `Deploy confirmation is pending. Retrying in ${Math.ceil(waitMs / 1000)}s.`
            : 'Deploy confirmation is pending. Retrying now.');
        }
        await new Promise<void>(resolve => setTimeout(resolve, waitMs));
        if (performance.now() >= publicationDeadline) throw err;
        if (!opts.json) opts.spinner?.start(opts.baseText);
        publicationRetries++;
        continue;
      }
      if (pendingResponse) throw outcomeUnknown(err) ? pendingResponse : err;
      if (attempt >= DEPLOY_MAX_ATTEMPTS) throw err;

      if (!isRetryableDeployError(err)) throw err;
      // A request that may have reached the server is never resent: no
      // platform contract makes a second identical deploy safe while the first
      // may still be running. Only a connection that never
      // opened, or the platform's own retry: true, is sent again.
      if (outcomeUnknown(err)) throw err;
      // Only the CLI's own verdicts leave the first attempt's outcome unknown;
      // a platform retry: true says that attempt changed nothing.
      // Only an unknown first outcome makes a later stale refusal ambiguous; a
      // connection that never opened sent nothing.
      transportFailure = outcomeUnknown(err) ? (err as CliApiError).code : null;
      const waitMs = retryWaitMs(err);
      const reference = err instanceof CliApiError ? formatErrorReference(err.meta) : null;
      if (!opts.json) opts.spinner?.stop();
      warn(
        `${opts.dryRun ? 'Deploy check' : 'Deploy'} ${retryReason(err)} after ${formatDeployElapsed(Date.now() - startedAt)}; retrying once${waitMs ? ` in ${Math.round(waitMs / 1000)}s` : ''}.${reference ? ` Reference: ${reference}.` : ''}`,
      );
      if (!opts.json) opts.spinner?.start(`${opts.baseText} (retry 2/2)`);
      if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
      if (!opts.dryRun) body.deploy_attempt_id = crypto.randomUUID();
      attempt++;
    }
  }
}

/** The request may have reached the server and no authoritative answer was
 *  read: a timeout or dropped connection after the connection opened, or a
 *  response whose body was cut off or never finished. */
export function outcomeUnknown(err: unknown): boolean {
  if (!(err instanceof CliApiError)) return false;
  if (err.meta.responseBodyIncomplete === true) return true;
  if (err.code === 'CONTROL_UNAVAILABLE' || err.code === 'DEPLOY_OUTCOME_UNKNOWN') return true;
  return RETRYABLE_DEPLOY_CODES.has(err.code) && err.meta.notSent !== true;
}

async function recoverDeployOutcome(client: ApiClient, projectId: string, attemptId: string): Promise<DeployResult | null> {
  const query = { project_id: projectId, deploy_attempt_id: attemptId };
  for (const delay of [0, 1_000, 2_000, 4_000, 8_000]) {
    if (delay) await new Promise<void>(resolve => setTimeout(resolve, delay));
    const status = await client.call<Partial<DeployResult> & { deployment_outcome?: string; verified?: boolean }>(
      'GET', '/deploy/status', undefined, query, { timeoutMs: 2_000, refresh: false },
    ).catch(() => null);
    if (status?.deployment_outcome === 'live' && status.verified === true && typeof status.release_id === 'string'
      && status.release_id === status.active_release_id && status.project_id === projectId
      && typeof status.version === 'number') {
      return { ...status, has_functions: status.has_functions === true };
    }
    if (status?.deployment_outcome === 'unverified' && status.project_id === projectId
      && typeof status.release_id === 'string' && status.release_id === status.active_release_id) {
      const next = `${cliInvocation()} status --project ${shellQuote(projectId)}`;
      throw new CliApiError('DEPLOY_UNVERIFIED',
        `The deploy failed verification. The release is still selected for production. Run \`${next}\` to inspect the current release. Deploy attempt: ${attemptId}.`, 409, {
          deployment_outcome: 'unverified', base_recorded: false, deploy_attempt_id: attemptId,
          release_id: status.release_id, active_release_id: status.active_release_id,
          ...(typeof status.version === 'number' ? { version: status.version } : {}),
          next_steps: [next],
        });
    }
    if (status?.deployment_outcome === 'not_live') {
      throw new CliApiError('DEPLOY_NOT_LIVE', `This deploy is not live. Check the deploy log for details. Deploy attempt: ${attemptId}.`, 409, { deploy_attempt_id: attemptId });
    }
    // Older platform versions return their normal status shape or reject the
    // extra field. Neither can identify this deploy.
    if (status && status.deployment_outcome !== 'pending') break;
  }
  return null;
}

/** The deploy request whose answer was lost. */
export interface UnansweredDeployAttempt {
  /** The deploy_attempt_id that request sent. Never the platform's op_id. */
  id: string;
  /** Reads this attempt's status. Left out when the saved login or a missing project ID could not read it. */
  checkCommand?: string;
}

/** The existing raw API command, reading the status of one exact attempt. */
export function deployAttemptCheckCommand(projectId: string, attemptId: string): string {
  const query = new URLSearchParams({ project_id: projectId, deploy_attempt_id: attemptId });
  return `${cliInvocation()} api GET ${shellQuote(`/deploy/status?${query}`)}`;
}

/** The deploy request may have been applied and no answer was read. Only the
 *  attempt ID ties a later status read to this exact request. A deploy-history
 *  entry never does (entries carry no request, trace or attempt id): a later
 *  entry may be another actor's deploy, and client and server clocks differ.
 *  History is offered for investigation only, never as a signal to deploy
 *  again. */
export function formatUnknownDeployOutcomeExplanation(err: CliApiError, projectId: string | undefined, startedAt: string, attempt?: UnansweredDeployAttempt): string {
  const what = err.meta.responseBodyIncomplete ? 'got a response that was cut off before its result could be read'
    : err.code === 'CONTROL_UNAVAILABLE' || err.code === 'DEPLOY_OUTCOME_UNKNOWN' ? 'did not get a confirmed result'
    : err.code === 'TIMEOUT' ? 'timed out' : err.code === 'SERVER_SLOW' ? 'stalled waiting for the server' : 'lost its connection';
  const operation = deployOperationReference(err);
  const ids = [attempt ? `deploy attempt ${attempt.id}` : '', err.meta.requestId ? `request ${err.meta.requestId}` : '', err.meta.traceId ? `trace ${err.meta.traceId}` : '', operation ? `operation ${operation}` : ''].filter(Boolean);
  return [
    `The deploy request ${what} after it may have reached the platform. Its outcome is unknown: it may have gone live, may have been refused, or may still be running. It was not sent again, and this CLI could not confirm what happened to it.`,
    '',
    'What you can do:',
    ...(attempt?.checkCommand ? [
      '  Check this exact deploy with the same login. This only reads its status:',
      `    ${attempt.checkCommand}`,
      '  The attempt ID names this request, not an earlier or later deploy. The answer gives a deployment_outcome:',
      '    live: it is serving.',
      '    unverified: it may be serving, so check the live app before you change anything.',
      "    pending: no confirmed result yet, or no record of it. Check again about 3 minutes after sending a project's first deploy, or about 11 minutes after a later one.",
      '    not_live: it finished and is not serving now. It may have been live and replaced since, or the project may be offline.',
    ] : []),
    ...(projectId ? [`  Look, for investigation only: ${cliInvocation()} call project_deploys '${JSON.stringify({ project_id: projectId })}' lists the project's recent deploys. No entry there is tied to this request, and deploys by anyone else can appear in it, so a later entry does not show what happened to this one.`] : []),
    `  Ask for help with this reference so the platform can find this exact request: ${projectId ? `project ${projectId}, ` : ''}sent at ${startedAt} (this machine's clock)${ids.length ? `, ${ids.join(', ')}` : ''}.`,
    '  Deploying again is your call; nothing here says this request has finished, and a deploy sent while it may still be running can race it.',
  ].join('\n');
}

/** The --json answer for a deploy whose outcome is unknown. */
export function unknownDeployOutcomeJson(err: CliApiError, projectId: string | undefined, startedAt: string, attempt?: UnansweredDeployAttempt): Record<string, unknown> {
  const operation = deployOperationReference(err);
  return {
    ok: false, error: err.code, deployment_outcome: 'unknown',
    message: formatUnknownDeployOutcomeExplanation(err, projectId, startedAt, attempt),
    project_id: projectId, request_started_at: startedAt,
    ...(attempt ? { deploy_attempt_id: attempt.id } : {}),
    ...(err.meta.requestId ? { request_id: err.meta.requestId } : {}), ...(err.meta.traceId ? { trace_id: err.meta.traceId } : {}),
    ...(operation ? { op_id: operation } : {}),
    ...(attempt?.checkCommand ? { next_steps: [attempt.checkCommand] } : {}),
  };
}

// The two forms the platform mints for a deploy operation id: deploy_ plus a SHA-256 in hex, or a UUID v4.
const DEPLOY_OPERATION_ID = /^deploy_(?:[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;

/** The platform's operation id from a DEPLOY_OUTCOME_UNKNOWN answer: a reference to give support, never something
 *  to look up. Only an id in a form the platform mints is kept; anything else in the answer is never shown. */
export function deployOperationReference(err: CliApiError): string | null {
  if (err.code !== 'DEPLOY_OUTCOME_UNKNOWN') return null;
  const opId = err.data?.op_id;
  return typeof opId === 'string' && DEPLOY_OPERATION_ID.test(opId) ? opId : null;
}

function deployTimeoutMs(): number {
  const raw = process.env.SOMEWHERE_DEPLOY_TIMEOUT_MS;
  if (!raw) return LONG_CALL_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : LONG_CALL_TIMEOUT_MS;
}

/**
 * Should this failed deploy be sent again?
 *
 * Two independent answers, and both count. The CLI knows about
 * the failures it detected itself — a timeout, a stalled server, a dropped
 * connection. The PLATFORM knows about the rest, and says so: `retry: true` on
 * the error body is the route stating that this request changed nothing and
 * the same one is safe to send again (PUBLISH_FROZEN, AUTHORITY_UNAVAILABLE,
 * DRAFT_SANDBOX_NOT_READY, the post-verify family). The CLI parsed that field
 * and never consulted it, so an operator retried by hand and the second
 * attempt succeeded.
 *
 * Only an explicit `true` counts: `retry: false` is a refusal, and an absent
 * field is silence — neither is permission to send a mutating request twice.
 */
function isRetryableDeployError(err: unknown): boolean {
  if (!(err instanceof CliApiError)) return false;
  if (RETRYABLE_DEPLOY_CODES.has(err.code)) return true;
  return err.meta.retry === true;
}

/** The wait the platform asked for before the retry, bounded. */
function retryWaitMs(err: unknown): number {
  if (!(err instanceof CliApiError)) return 0;
  const asked = err.meta.retryAfterMs;
  if (typeof asked !== 'number' || !Number.isFinite(asked) || asked <= 0) return 0;
  return Math.min(Math.floor(asked), DEPLOY_RETRY_MAX_WAIT_MS);
}

function retryReason(err: unknown): string {
  if (!(err instanceof CliApiError)) return 'failed';
  if (err.code === 'TIMEOUT') return 'timed out';
  if (err.code === 'SERVER_SLOW') return 'stalled waiting for the server';
  if (err.code === 'NETWORK_ERROR') return 'lost the connection (NETWORK_ERROR)';
  return `was refused with a retryable failure (${err.code})`;
}

function startDeployHeartbeat(
  opts: DeployRetryOptions,
  attempt: number,
  startedAt: number,
): () => void {
  if (opts.json) return () => {};

  const timer = setInterval(() => {
    const elapsed = formatDeployElapsed(Date.now() - startedAt);
    const retry = attempt > 1 ? ' (retry 2/2)' : '';
    if (process.stderr.isTTY && opts.spinner) {
      opts.spinner.text = `${opts.baseText}${retry} — still running after ${elapsed}`;
    } else {
      console.error(`${opts.dryRun ? 'Deploy check' : 'Deploy'} still running after ${elapsed}${retry}...`);
    }
  }, deployHeartbeatMs());

  return () => clearInterval(timer);
}

function deployHeartbeatMs(): number {
  const raw = process.env.SOMEWHERE_DEPLOY_HEARTBEAT_MS;
  if (!raw) return DEPLOY_HEARTBEAT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEPLOY_HEARTBEAT_MS;
}

function formatDeployElapsed(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

// Platform-generated slot artifacts. They live in the deployed slot but are
// never part of a user's source dir (the CLI collector never emits them and
// `somewhere pull` returns clean source), so the server's raw-vs-slot diff
// always reports them as "removed". Filtering them keeps the dry-run signal
// about the user's actual files — not platform internals it regenerates.
const INTERNAL_PREFIXES = ['_compiled/', '_internal/', '_source/'];
const isInternalPath = (p: string) =>
  INTERNAL_PREFIXES.some((prefix) => p.startsWith(prefix));


// ── Publish-surface notice ────────────────────────────────
// Routine exclusions are summarized on deploy and listed by --list-unpublished or --json.
export function printExcludedFiles(
  excluded: Array<{ path: string; reason: string; rootRule?: boolean }>,
  _targetDir: string,
  { list = false, siteFolder = false, prebuilt = false }: { list?: boolean; siteFolder?: boolean; prebuilt?: boolean } = {},
): void {
  // A named site folder (`deploy --prebuilt <folder>`) holds back only the never-publish set: each one, with its reason.
  if (siteFolder) {
    for (const { path, reason } of excluded) info(`Not published: ${path} (${reason})`);
    return;
  }
  // The way out for what the founder hit (tsk_24706ca5): a prebuilt deploy whose root files the project-folder rule held back.
  const wayOut = prebuilt && excluded.some((e) => e.rootRule)
    ? `. To publish the folder as it is, name it: ${cliInvocation()} deploy --prebuilt <folder>.`
    : '';
  const databasePaths = excluded.filter(({ path }) => isDatabaseFilePath(path) || isRootDatabaseProjectPath(path)).map(({ path }) => path);
  if (!list) {
    const singular = excluded.length === 1;
    const names = databasePaths.length ? ` Kept private: ${databasePaths.join(', ')}.` : '';
    info(`Not published: ${excluded.length} local ${singular ? 'file stays' : 'files stay'} on your machine.${names} See them: ${cliInvocation()} deploy --list-unpublished${wayOut}`);
    return;
  }
  info(`Not published (${excluded.length}): ${excluded.map((e) => e.path).join(', ')}${wayOut}`);
  if (databasePaths.length) {
    info(dim('Database files and project folders stay private.'));
  }
  if (databasePaths.length < excluded.length) {
    info(dim(`To include notes, tests or tooling, use ${cliInvocation()} deploy --include <file> or add a "!<file>" line to .somewhereignore.`));
  }
}

/** The --json form of the omission notices: one stderr line per file, stdout
 *  untouched, paths and reasons only (never contents), in a fixed order. */
export function printLocalOmissionsToStderr(omitted: Pick<CollectedFiles, 'excluded' | 'sensitive' | 'skipped'> & { notes?: CollectedFiles['notes'] }): void {
  const groups: Array<[string, Array<{ path: string; reason: string }>]> = [
    ['not published', omitted.excluded],
    ['never uploaded', omitted.sensitive],
    ['not uploaded', omitted.skipped],
  ];
  for (const [label, entries] of groups) {
    for (const entry of [...entries].sort((a, b) => a.path.localeCompare(b.path))) {
      process.stderr.write(`${label}: ${entry.path} — ${entry.reason}\n`);
    }
  }
  for (const note of omitted.notes ?? []) process.stderr.write(`no effect: ${note.source} — ${note.reason}\n`);
}

/** Files held back by the sensitive-path policy (vendored deploy path policy).
 *  Neither --include nor a "!" line publishes them. */
export function printSensitiveFiles(sensitive: CollectedFiles['sensitive']): void {
  info(`Never uploaded (${sensitive.length}): ${sensitive.map((e) => e.path).join(', ')}`);
  info(dim(`Files blocked by the sensitive-path policy stay on your machine; --include and "!" lines do not publish them. The policy matches file names only: a secret under any other name uploads like any other file. Store a secret your code needs with \`${cliInvocation()} env set\` and read it with sw.env in a function.`));
}

/** Why a dry run stops before reaching the platform. */
export function formatDryRunNeedsProjectExplanation(): string {
  return [
    'A dry run compares this folder with a project you have already deployed, and there is none to compare with here:',
    'this folder is not linked to a project, or you are not signed in.',
    'Nothing was created, no temporary workspace was started, and no project or login files were changed.',
    '',
    `To check your code without contacting Somewhere: \`${cliInvocation()} typecheck\` and \`${cliInvocation()} lint\`.`,
    `To deploy for real (signed out, this starts a temporary workspace): \`${cliInvocation()} deploy\`.`,
  ].join('\n');
}

/** What --scope functions sends from the static map: the folder's whole dependency manifest set, and nothing
 *  else. The platform takes the set as sent once package.json is in it, so a lockfile deleted or switched
 *  locally (package-lock.json to npm-shrinkwrap.json) is gone there too, not inherited from the live release. */
export function functionDependencyManifest(files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(['package.json', 'package-lock.json', 'npm-shrinkwrap.json']
    .filter((path) => typeof files[path] === 'string')
    .map((path) => [path, files[path]]));
}

function printDryRun(plan: DryRunResult, scope?: 'functions' | 'static') {
  const scopeNote =
    scope === 'functions'
      ? ' (scope: functions — static unchanged)'
      : scope === 'static'
        ? ' (scope: static — functions unchanged)'
        : '';
  console.log(`\n${teal('Dry run')}${dim(scopeNote)} — nothing was deployed.\n`);

  const sf = {
    added: plan.static_files.added.filter((p) => !isInternalPath(p)),
    modified: plan.static_files.modified.filter((p) => !isInternalPath(p)),
    removed: plan.static_files.removed.filter((p) => !isInternalPath(p)),
  };
  const section = (label: string, items: string[], mark: string) => {
    if (items.length === 0) return;
    console.log(`  ${label} (${items.length})`);
    for (const p of items.slice(0, 50)) info(`${mark} ${p}`);
    if (items.length > 50) info(dim(`  …and ${items.length - 50} more`));
  };

  section(green('Added'), sf.added, green('+'));
  section(yellow('Modified'), sf.modified, yellow('~'));
  section(red('Removed'), sf.removed, red('-'));

  if (plan.functions) {
    const fn = plan.functions;
    section(green('Functions added'), fn.added, green('+'));
    section(yellow('Functions modified'), fn.modified, yellow('~'));
    section(red('Functions removed'), fn.removed, red('-'));
  }

  if (
    sf.added.length === 0 &&
    sf.modified.length === 0 &&
    sf.removed.length === 0 &&
    (!plan.functions ||
      (plan.functions.added.length === 0 &&
        plan.functions.modified.length === 0 &&
        plan.functions.removed.length === 0))
  ) {
    info(dim('No changes — local files match the deployed version.'));
  }

  // Re-derive the removal warning from the user-facing (filtered) diff so we
  // don't fire a scary "will REMOVE" line about platform internals, and don't
  // suppress a genuine removal of the user's own files.
  if (sf.removed.length > 0) {
    warn(
      `This deploy will REMOVE ${sf.removed.length} file(s): ${sf.removed.slice(0, 5).join(', ')}${sf.removed.length > 5 ? ', …' : ''}`,
    );
  }
  if (plan.functions && plan.functions.removed.length > 0) {
    warn(
      `This deploy will REMOVE ${plan.functions.removed.length} function(s): ${plan.functions.removed.slice(0, 5).join(', ')}${plan.functions.removed.length > 5 ? ', …' : ''}`,
    );
  }
  // Pass through any non-removal warnings the server flagged (e.g. version
  // conflict) — but skip the server's removal warnings, which we've already
  // re-derived above from the filtered diff.
  if (plan.warnings && plan.warnings.length > 0) {
    for (const w of plan.warnings) {
      if (/will REMOVE/i.test(w)) continue;
      warn(w);
    }
  }
  console.log('');
}

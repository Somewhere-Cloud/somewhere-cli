import { cliInvocation } from '../lib/cli-invocation.js';
import { rerunCommand } from '../lib/rerun-command.js';
import { Command } from 'commander';
import ora from '../lib/spinner.js';
import prompts from 'prompts';
import { ApiClient, CliApiError } from '../lib/client.js';
import {
  getToken,
  loadProjectConfigEntry,
  projectConfigMatchesRef,
  saveProjectDeployState,
  type ProjectConfigEntry,
} from '../lib/config.js';
import { dim, error, formatUserSuppliedNote, info, platformErrorEnvelope, printJson, printJsonError, success, teal, warn } from '../lib/output.js';
import { getProjectServingUrl, httpsOrigin } from '../lib/project-urls.js';
import { callPlatformTool } from '../lib/platform-tools.js';
import { isRecord, unwrapPlatformData } from '../lib/platform-command.js';
import {
  describeUnreadablePromote,
  isUnreadablePromoteResponse,
  promoteVerdictFromPointer,
  refusalContradictsProduction,
  type ActivePointer,
} from '../lib/promote-outcome.js';
import { formatErrorReference } from '../lib/client.js';
import {
  countFromResponse,
  formatPublishSurface,
  type PublishSurfaceCounts,
} from '../lib/surface-counts.js';
import { promotedDataNotes } from '../lib/promote-handoff.js';
import { saveSourceBase } from '../lib/config.js';
import { formatLiveRefusalMessage, liveRefusal, liveRefusalHeadline } from '../lib/live-refusal.js';
import { saveBaseFiles } from '../lib/base-files.js';
import { clearPreviewRecord, loadPreviewRecord } from '../lib/preview-record.js';

/**
 * After a promote, the folder that made exactly this preview holds what is now
 * live: record the promoted release as its base and the files it sent as the
 * base files, so the next preview or deploy needs no pull first and a later
 * pull tells your edits from live ones. Anything else (another folder's
 * preview, a newer save than this folder sent, functions production kept)
 * leaves the base as it was, and the caller says to pull.
 */
export function recordPromotedBase(
  dir: string,
  projectId: string,
  promoted: { previewSessionId: string; previewId: string; activeReleaseId: string | undefined; preservedFunctions: string[] },
): 'moved' | 'not-this-folder' | 'kept-functions' {
  const record = loadPreviewRecord(dir, projectId);
  if (!record || record.preview_session_id !== promoted.previewSessionId) return 'not-this-folder';
  clearPreviewRecord(dir);
  if (record.preview_id !== promoted.previewId || !promoted.activeReleaseId) return 'not-this-folder';
  if (promoted.preservedFunctions.length > 0) return 'kept-functions';
  saveSourceBase(dir, projectId, promoted.activeReleaseId);
  saveBaseFiles(dir, { project_id: projectId, release_id: promoted.activeReleaseId, files: record.files });
  return 'moved';
}

/**
 * Read what production is serving right now.
 *
 * Tri-state on purpose: a read that FAILED must not look like a project with
 * nothing live, or the caller would treat an absence of evidence as evidence
 *.
 */
async function readActivePointer(client: ApiClient, projectId: string): Promise<ActivePointer> {
  try {
    const status = await client.call('GET', '/deploy/status', undefined, { project_id: projectId });
    if (!isRecord(status)) return { known: false };
    return {
      known: true,
      releaseId: typeof status.active_release_id === 'string' ? status.active_release_id : null,
      version: typeof status.prod_version === 'number' ? status.prod_version : null,
    };
  } catch {
    return { known: false };
  }
}

/**
 * What production actually holds, counted the way `somewhere deploy` and
 * `somewhere preview` count (parity finding #12).
 *
 * The promote response cannot answer this on its own: it returns a static
 * tally that does not match the project's own listing, and says only whether
 * functions exist rather than how many. The project's file listing answers both
 * with the same split every other command prints, so one project stops
 * reporting three different sizes of itself.
 *
 * Best-effort by design — a promote that landed is never failed, downgraded, or
 * delayed on a cosmetic read. `null` means "ask the response instead".
 */
async function readProductionSurface(
  projectId: string,
): Promise<{ staticFiles: number; functions: number } | null> {
  try {
    const listing = unwrapPlatformData(
      await callPlatformTool('project_files_list', { project_id: projectId }, { allTools: true }),
    );
    if (!isRecord(listing) || !isRecord(listing.counts)) return null;
    const staticFiles = countFromResponse(listing.counts.static);
    const binary = countFromResponse(listing.counts.binary) ?? 0;
    const functions = countFromResponse(listing.counts.functions);
    if (staticFiles === null || functions === null) return null;
    return { staticFiles: staticFiles + binary, functions };
  } catch {
    return null;
  }
}

interface PromoteResult {
  previous?: { version: number; rollback_available: boolean; message: string };
  version: number;
  files_promoted: number;
  /** Sent by newer platform versions; absent ones only carry has_functions. */
  functions_promoted?: unknown;
  has_functions: boolean;
  /** The platform's own sentence about what promotion did to the data, when it
   *  sends one. It wins over the CLI's wording so the line can be corrected
   *  without a CLI release. */
  data_notice?: unknown;
  /** Compatibility with the field understood by 0.31.3. */
  data_note?: unknown;
  promoted_draft_id?: string;
  preview_session_id?: string;
  preview_id?: string;
  active_release_id?: string;
  release_id?: string;
  /** Production functions the preview lacked that stayed live (the default). */
  preserved_functions?: string[];
  /** Production functions removed because --prune was passed. */
  removed_functions?: string[];
  /** What production now holds, split as the project's file listing splits it. */
  counts?: { static?: unknown; binary?: unknown; functions?: unknown };
  /** The app's platform URL. */
  url?: unknown;
}

/** The promote answer's own counts of what production holds, when it sends them: the same split
 *  as the project's file listing, so no second read is needed to print the line. */
export function promoteSurfaceFromCounts(
  result: Pick<PromoteResult, 'counts'>,
): { staticFiles: number; functions: number } | null {
  if (!isRecord(result.counts)) return null;
  const staticFiles = countFromResponse(result.counts.static);
  const binary = countFromResponse(result.counts.binary) ?? 0;
  const functions = countFromResponse(result.counts.functions);
  if (staticFiles === null || functions === null) return null;
  return { staticFiles: staticFiles + binary, functions };
}

export function promoteSurfaceFromResponse(
  result: Pick<PromoteResult, 'files_promoted' | 'functions_promoted' | 'has_functions'>,
): PublishSurfaceCounts {
  return {
    staticFiles: countFromResponse(result.files_promoted),
    functions: countFromResponse(result.functions_promoted)
      ?? (result.has_functions === true ? 'some' : 0),
  };
}

export function promoteDataNotesFromResponse(
  result: Pick<PromoteResult, 'data_notice' | 'data_note'>,
): string[] {
  return promotedDataNotes(result.data_notice ?? result.data_note);
}

export function registerPromote(program: Command) {
  program
    .command('promote <preview_session_id> <preview_id>')
    .description(
      'Promote one exact preview to production. Pass the preview_session_id and ' +
        'preview_id returned by the preview; promotion is refused if ' +
        'production or the preview changed.',
    )
    .option('-p, --project <id>', 'Project ID (defaults to the linked project)')
    .option('-m, --message <msg>', 'Release notes for this version')
    .option('-y, --yes', 'Skip confirmation prompt')
    .option(
      '--prune',
      'Remove production functions the preview does not include. By default they stay live.',
    )
    .option('--json', 'Print the raw promote response as JSON')
    .addHelpText('after', '\nFunctions missing from the preview: promote KEEPS production functions the preview does not\n'
      + `include, unless --prune. A full \`${cliInvocation()} deploy\` is the opposite: it removes functions that are not in\n`
      + 'the directory.\n')
    .action(async (draftId: string, candidateReleaseId: string, opts) => {
      const client = new ApiClient(getToken());

      let projectId = opts.project as string | undefined;
      const linkedProjectEntry = loadProjectConfigEntry();
      let deployStateEntry: ProjectConfigEntry | null = null;
      if (!projectId) {
        if (!linkedProjectEntry) {
          if (opts.json) {
            printJsonError('NO_PROJECT', `No project linked and no --project given. Pass it: \`${rerunCommand(undefined, '--project <slug-or-id>')}\`, or link this folder with \`${cliInvocation()} init\`.`);
            process.exit(1);
          }
          error(`No project linked and no --project given. Pass it: \`${rerunCommand(undefined, '--project <slug-or-id>')}\`, or link this folder with \`${cliInvocation()} init\`.`);
          process.exit(1);
        }
        projectId = linkedProjectEntry.config.project_id;
        deployStateEntry = linkedProjectEntry;
      } else if (linkedProjectEntry && projectConfigMatchesRef(linkedProjectEntry.config, projectId)) {
        deployStateEntry = linkedProjectEntry;
      }

      if (!opts.yes) {
        // Fail fast in a non-interactive shell instead of blocking forever on a
        // prompt no one can answer (A-F07): an inherited pipe never delivers a
        // keystroke, so `prompts` hangs. Match deploy's --force guard — exit
        // with actionable -y/--yes guidance rather than a mute wedge.
        if (!process.stdin.isTTY) {
          const message =
            `Refusing to promote without confirmation in a non-interactive shell. Pass -y/--yes to promote intentionally (e.g. \`${cliInvocation()} promote <preview_session_id> <preview_id> --yes\`).`;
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
          message: `Promote preview ${teal(candidateReleaseId)} from session ${teal(draftId)} of ${teal(projectId)} → production?`,
          initial: true,
          stdout: opts.json ? process.stderr : undefined,
        });
        if (!ok) {
          // Non-zero: an abort (or auto-declined non-TTY prompt) is not a promote.
          if (opts.json) {
            printJsonError('ABORTED', 'Aborted.');
            process.exit(1);
          }
          warn('Aborted.');
          process.exit(1);
        }
      }

      // Read the production pointer BEFORE sending. This is the only baseline
      // that can later answer "did the promote land?" when the response itself
      // is unreadable — the candidate id can never answer it, because promote
      // rebuilds the candidate through the ordinary release path and produces a
      // third id distinct from both.
      const pointerBefore = await readActivePointer(client, projectId);

      const spinner = opts.json ? null : ora('Promoting...').start();
      try {
        const r = await client.call<PromoteResult>('POST', '/promote', {
          project_id: projectId,
          message: opts.message,
          source: 'cli',
          preview_session_id: draftId,
          preview_id: candidateReleaseId,
          ...(opts.prune ? { replace_functions: true } : {}),
        });
        spinner?.stop();
        if (deployStateEntry) {
          // The promoted preview may hold changes this folder does not have
          // (another session, the dashboard, an agent), so the folder's source
          // base stays where it was: the next deploy from here is compared with
          // the promoted version and asks for a pull if they differ.
          saveProjectDeployState(
            deployStateEntry.dir,
            deployStateEntry.config.project_id,
            r.version,
          );
        }
        const baseOutcome = deployStateEntry
          ? recordPromotedBase(deployStateEntry.dir, deployStateEntry.config.project_id, {
            previewSessionId: draftId,
            previewId: candidateReleaseId,
            activeReleaseId: r.active_release_id ?? r.release_id,
            preservedFunctions: r.preserved_functions ?? [],
          })
          : 'not-this-folder';
        if (opts.json) {
          printJson(r);
          return;
        }
        // Prefer the project's own listing so this line agrees with what
        // deploy and preview printed for the same tree; fall back to the
        // response, where a missing function count becomes the word rather
        // than an invented number.
        const surface = promoteSurfaceFromCounts(r)
          ?? (await readProductionSurface(projectId))
          ?? promoteSurfaceFromResponse(r);
        success(`Promoted v${r.version} (${formatPublishSurface(surface)})`);
        if (r.previous) info(r.previous.message);
        // Name the preview session this version was promoted from, when known.
        const fromDraft = draftId ?? r.promoted_draft_id;
        if (fromDraft) info(dim(`Promoted from preview session ${teal(fromDraft)}`));
        const kept = r.preserved_functions ?? [];
        if (kept.length > 0) {
          info(`Kept ${kept.length} production function(s) the preview did not include: ${kept.join(', ')} (pass --prune to remove them). A plain \`${cliInvocation()} deploy\` from a directory without them would remove them.`);
        }
        const removed = r.removed_functions ?? [];
        if (removed.length > 0) {
          warn(`Removed ${removed.length} production function(s) the preview did not include: ${removed.join(', ')}.`);
        }
        // The app moved; the data did not. Said here, unprompted, because the
        // alternative is a developer discovering it by opening an empty
        // production page and repeating their whole acceptance pass.
        for (const note of promoteDataNotesFromResponse(r)) info(note);
        // The promote answer carries the platform URL; an older platform's answer does not, so
        // resolve it then (best-effort; never fail a successful promote on it).
        try {
          const servingUrl = httpsOrigin(r.url) ?? await getProjectServingUrl(client, projectId);
          if (servingUrl) info(`Production at ${teal(servingUrl)}`);
        } catch {
          // ignore — the promote already succeeded
        }
        if (opts.message) info(dim(formatUserSuppliedNote(opts.message)));
        if (baseOutcome === 'moved') {
          info(`This folder now starts from v${r.version}: the next \`${cliInvocation()} preview\` or \`${cliInvocation()} deploy\` here needs no pull.`);
        } else if (baseOutcome === 'kept-functions') {
          info(`Production kept functions this folder does not have, so run \`${cliInvocation()} pull\` before the next preview or deploy here (it adds them and keeps your edits).`);
        } else if (deployStateEntry) {
          info(`This folder did not send this exact preview, so run \`${cliInvocation()} pull\` before the next preview or deploy here (it keeps your edits).`);
        }
      } catch (err) {
        const reference = err instanceof CliApiError ? formatErrorReference(err.meta) : null;

        // CASE 1 — the platform never gave us a readable verdict. The flip may
        // have landed before the connection died, so the CLI has no business
        // calling this a failure until it has looked at production.
        if (isUnreadablePromoteResponse(err)) {
          if (spinner) spinner.text = 'Promote response was unreadable — checking production...';
          const pointerAfter = await readActivePointer(client, projectId);
          const verdict = promoteVerdictFromPointer({ before: pointerBefore, after: pointerAfter });
          const described = describeUnreadablePromote(verdict);
          if (
            verdict.kind === 'applied'
            && deployStateEntry
            && pointerAfter.known
            && pointerAfter.version !== null
          ) {
            // Production moved; keep the local record honest even though the
            // response that would normally carry the version never arrived.
            saveProjectDeployState(
              deployStateEntry.dir,
              deployStateEntry.config.project_id,
              pointerAfter.version,
            );
          }
          if (opts.json) {
            if (described.succeeded) {
              printJson({
                status: 'success',
                verified_by: 'production_pointer',
                active_release_id: verdict.kind === 'applied' ? verdict.activeReleaseId : undefined,
                message: `${described.headline} ${described.detail}`,
                request_reference: reference ?? undefined,
              });
              return;
            }
            printJsonError(
              verdict.kind === 'unknown' ? 'PROMOTE_STATUS_UNKNOWN' : 'PROMOTE_NOT_APPLIED',
              `${described.headline} ${described.detail}`,
              );
            process.exit(1);
          }
          if (described.succeeded) {
            spinner?.stop();
            success(described.headline);
            info(described.detail);
            if (reference) info(dim(`Reference: ${reference}`));
            try {
              const servingUrl = await getProjectServingUrl(client, projectId);
              if (servingUrl) info(`Production at ${teal(servingUrl)}`);
            } catch {
              // ignore — production is already confirmed by the pointer
            }
            return;
          }
          spinner?.fail(described.headline);
          error(described.detail);
          if (reference) info(dim(`Reference: ${reference}`));
          process.exit(1);
        }

        // CASE 2 — the platform read the request and refused it. Report the
        // refusal as written, with one exception: a refusal may assert that
        // production was not changed, and it cannot know that a previous
        // attempt did not already change it. Check the pointer before letting
        // that claim stand.
        // The platform switched production to the promoted version and could not switch it back: it is
        // live. Say so plainly. The folder's base stays where it was (this refusal does not say whether
        // production kept functions the preview lacked), so the next step here is a pull.
        const live = liveRefusal(err);
        if (live && err instanceof CliApiError) {
          const envelope = platformErrorEnvelope(err);
          const liveMessage = formatLiveRefusalMessage(envelope?.message ?? err.message, err.code);
          if (opts.json) {
            printJsonError(err.code, liveMessage, { ...(envelope?.extra ?? {}), live: true, deployment_outcome: 'live', release_id: live.releaseId });
            process.exit(1);
          }
          spinner?.fail(liveRefusalHeadline(err.code));
          error(`${liveMessage} ${dim(`[${err.code}, HTTP ${err.statusCode}]`)}`);
          if (deployStateEntry) info(`Production now serves this version: run \`${cliInvocation()} pull\` before the next preview or deploy here (it keeps your edits).`);
          if (reference) info(dim(`Reference: ${reference}`));
          process.exit(1);
        }
        spinner?.fail('Promote failed');
        const message = err instanceof Error ? err.message : String(err);
        const assertsUnchanged = /production was not (changed|touched)/i.test(message);
        const pointerAfter = assertsUnchanged ? await readActivePointer(client, projectId) : { known: false } as ActivePointer;
        const contradicted = refusalContradictsProduction({
          message,
          expectedUnchanged: pointerBefore.known ? pointerBefore.releaseId : null,
          after: pointerAfter,
        });
        if (opts.json) {
          if (err instanceof CliApiError) {
            printJsonError(err.code, message, platformErrorEnvelope(err)?.extra);
          } else {
            printJsonError('CLI_ERROR', message);
          }
          process.exit(1);
        }
        error(message);
        if (contradicted) {
          warn(
            'Production HAS changed since this promote was first attempted — an earlier attempt landed. ' +
              'Check your production URL before promoting again.',
          );
        } else if (assertsUnchanged && !pointerAfter.known) {
          info(
            dim(
              'Production could not be read back to confirm that, so open your production URL to see which version is live.',
            ),
          );
        }
        if (reference) info(dim(`Reference: ${reference}`));
        process.exit(1);
      }
    });
}

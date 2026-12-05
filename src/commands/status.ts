import { printNeedsAttention } from '../lib/needs-attention.js';
import { Command } from 'commander';
import { ApiClient, CliApiError } from '../lib/client.js';
import { getToken, loadConfig, loadProjectConfig } from '../lib/config.js';
import { dim, error, info, printJson, statusDot, teal, timeAgo } from '../lib/output.js';
import { isRecord } from '../lib/platform-command.js';
import { fallbackProjectServingUrl, getAuthoritativeAppUrl, getProjectServingUrl } from '../lib/project-urls.js';
import { chooseProjectRef, projectRefConflictMessage } from '../lib/project-ref.js';
import { promoteCommands } from '../lib/promote-handoff.js';
import { unlinkedFolderHint } from '../lib/link-hint.js';

export interface PreviewCandidateStatus {
  draft_id: string;
  candidate_release_id: string;
  preview_origin?: string;
  expires_at?: string;
}

export interface DeploymentProvenance {
  promotedFromCandidate: string | null;
  shortContentHash: string | null;
}

/** Additive deploy-status fields are untrusted at this boundary: older
 * platforms omit them and malformed values must never break `status`. */
export function deploymentProvenanceFromStatus(
  deployment: Record<string, unknown>,
): DeploymentProvenance {
  const candidate = typeof deployment.promoted_from_candidate_id === 'string'
    && deployment.promoted_from_candidate_id.trim()
    ? deployment.promoted_from_candidate_id.trim()
    : null;
  const hash = typeof deployment.production_content_hash === 'string'
    ? /^sha256:([a-f0-9]{12,})$/i.exec(deployment.production_content_hash.trim())
    : null;
  return {
    promotedFromCandidate: candidate,
    shortContentHash: hash ? `sha256:${hash[1].slice(0, 12)}` : null,
  };
}

export function previewCandidatesFromDeployment(
  deployment: Record<string, unknown>,
): PreviewCandidateStatus[] {
  const raw = Array.isArray(deployment.preview_candidates)
    ? deployment.preview_candidates
    : isRecord(deployment.draft)
        ? [deployment.draft]
        : [];
  return raw.filter(isRecord).flatMap((candidate) => {
    if (typeof candidate.draft_id !== 'string'
        || typeof candidate.candidate_release_id !== 'string') return [];
    return [{
      draft_id: candidate.draft_id,
      candidate_release_id: candidate.candidate_release_id,
      ...(typeof candidate.preview_origin === 'string' ? { preview_origin: candidate.preview_origin } : {}),
      ...(typeof candidate.expires_at === 'string' ? { expires_at: candidate.expires_at } : {}),
    }];
  });
}

const PLAN_ENTITLEMENT_CODES = new Set([
  'CLOUD_DEV_NOT_ENABLED',
  'FEATURE_NOT_ON_PLAN',
  'PLAN_REQUIRED',
  'UPGRADE_REQUIRED',
]);

export interface PlanEntitlementNote {
  code: string;
  message: string;
}

export function planEntitlementFromError(err: unknown): PlanEntitlementNote | null {
  if (!(err instanceof CliApiError) || !PLAN_ENTITLEMENT_CODES.has(err.code)) return null;
  return { code: err.code, message: err.message.trim() };
}

interface ProductionDeployRecord {
  version?: unknown;
  release_id?: unknown;
  active_release_id?: unknown;
  status?: unknown;
  active?: unknown;
}

/** Build the production-only status from the plan-neutral deploy history API.
 * Preview candidates intentionally do not exist on this surface. */
export function productionDeploymentFromHistory(value: unknown): Record<string, unknown> {
  const response = isRecord(value) ? value : {};
  const rawDeploys = Array.isArray(value)
    ? value
    : Array.isArray(response.deploys)
      ? response.deploys
      : Array.isArray(response.releases)
        ? response.releases
        : [];
  const deploys = rawDeploys.filter(isRecord) as ProductionDeployRecord[];
  const topLevelActiveId = typeof response.active_release_id === 'string'
    ? response.active_release_id
    : null;
  const active = deploys.find((deploy) =>
    topLevelActiveId !== null && deploy.release_id === topLevelActiveId)
    ?? deploys.find((deploy) => deploy.active === true)
    ?? [...deploys]
      .filter((deploy) => deploy.status === 'success' || deploy.status === 'live' || deploy.status === 'active')
      .sort((a, b) =>
        (typeof b.version === 'number' ? b.version : -1)
        - (typeof a.version === 'number' ? a.version : -1))[0]
    ?? null;
  const activeReleaseId = topLevelActiveId
    ?? (typeof active?.active_release_id === 'string'
      ? active.active_release_id
      : typeof active?.release_id === 'string'
        ? active.release_id
        : null);
  const prodVersion = typeof response.prod_version === 'number'
    ? response.prod_version
    : typeof response.production_version === 'number'
      ? response.production_version
      : typeof active?.version === 'number'
        ? active.version
        : 0;

  return {
    published: activeReleaseId !== null || prodVersion > 0,
    prod_version: prodVersion,
    active_release_id: activeReleaseId,
    preview_candidates: [],
  };
}

function printProductionDeployment(deployment: Record<string, unknown>): void {
  const prodVersion = typeof deployment.prod_version === 'number'
    ? deployment.prod_version
    : typeof deployment.dev_version === 'number' && deployment.in_sync === true
      ? deployment.dev_version
      : null;
  if (prodVersion !== null) info(`Production version: ${teal(String(prodVersion))}`);
  if (typeof deployment.active_release_id === 'string') {
    info(`Active release: ${dim(deployment.active_release_id)}`);
  }
  if (isRecord(deployment.post_live_render)) {
    const render = deployment.post_live_render;
    const state = render.status === 'error' ? 'failed' : render.status;
    if (typeof state === 'string') info(`Render check: ${state}${typeof render.message === 'string' ? ` — ${render.message}` : ''}`);
  }
  const provenance = deploymentProvenanceFromStatus(deployment);
  if (provenance.promotedFromCandidate) {
    info(`Promoted from candidate ${teal(provenance.promotedFromCandidate)}`);
  }
  if (provenance.shortContentHash) {
    info(`Content hash: ${dim(provenance.shortContentHash)}`);
  }
}

interface ProjectStatus {
  name: string;
  status: string;
  subdomain: string;
  slug?: string;
  updated_at?: string;
}

interface WorkspaceStatus {
  status: string;
  terminal_url?: string | null;
}

async function readStatus<T>(started: PromiseSettledResult<T> | undefined, read: () => Promise<T>): Promise<T> {
  if (!started) return read();
  if (started.status === 'rejected') throw started.reason;
  return started.value;
}

export function registerStatus(program: Command) {
  program
    .command('status [project]')
    .description('Show project and workspace status')
    .option('--project <ref>', 'Project ID, name, slug, or subdomain — the same flag every other command takes. The positional form still works.')
    .option('--json', 'Print the raw status responses as JSON')
    .action(async (projectArg: string | undefined, opts) => {
      const token = getToken();
      const session = loadConfig();
      const claimConnection = Boolean(session?.claim_access);

      const chosen = chooseProjectRef(projectArg, opts.project);
      if (chosen.kind === 'conflict') {
        error(projectRefConflictMessage(chosen));
        process.exit(1);
      }
      let projectId = chosen.kind === 'ref' ? chosen.ref : undefined;
      if (!projectId) {
        const config = loadProjectConfig();
        if (!config) {
          error('No project specified and no .somewhere.json found. Pass a project ID (positionally or with --project).' + unlinkedFolderHint());
          process.exit(1);
        }
        projectId = config.project_id;
      }

      const client = new ApiClient(token, chosen.kind === 'none' ? projectId : undefined);
      let projectStatus: ProjectStatus | null = null;
      let projectError: string | null = null;
      let deploymentStatus: Record<string, unknown> | null = null;
      let deploymentError: string | null = null;
      let deploymentEntitlement: PlanEntitlementNote | null = null;
      let workspaceStatus: WorkspaceStatus | null = null;

      const ref = projectId;
      const readProject = () => client.call<ProjectStatus>('GET', `/projects/${encodeURIComponent(ref)}`);
      const readUrls = () => opts.json ? getAuthoritativeAppUrl(client, ref) : getProjectServingUrl(client, ref);
      const readDeployment = () => client.call('GET', '/deploy/status', undefined, { project_id: ref });
      const readWorkspace = () => client.call<WorkspaceStatus>('GET', '/hosted/status');
      // A refresh can rotate the credential shared by these reads. Keep
      // the existing order when the saved key could need renewal in this run.
      const expiresAt = Date.parse(session?.access_expires_at ?? '');
      const refreshMayBeNeeded = session?.refresh_token && !(expiresAt - Date.now() > 120_000);
      const reads = refreshMayBeNeeded ? undefined : await Promise.allSettled([
        readProject(),
        claimConnection ? null : readUrls(),
        readDeployment(),
        claimConnection ? null : readWorkspace(),
      ] as const);

      try {
        const p = await readStatus(reads?.[0], readProject);
        projectStatus = p;

        if (!opts.json) {
          const servingUrl = claimConnection ? fallbackProjectServingUrl(p)
            : await readStatus(reads?.[1], readUrls).catch(() => fallbackProjectServingUrl(p));
          console.log(`\n  Project: ${teal(p.name)} (${statusDot(p.status)})`);
          if (servingUrl) info(`URL: ${servingUrl}`);
          if (p.updated_at) {
            info(`Last deploy: ${timeAgo(p.updated_at)}`);
          }

        }
      } catch (err) {
        projectError = err instanceof Error ? err.message : String(err);
        if (!opts.json) error(`Project: ${projectError}`);
        process.exitCode = 1; // a failed status must not report success to a script
      }

      try {
        const deployment = await readStatus(reads?.[2], readDeployment);
        if (!isRecord(deployment)) throw new Error('deploy_status returned an unexpected response.');
        deploymentStatus = deployment;
        if (!opts.json) {
          printProductionDeployment(deployment);
          printNeedsAttention(deployment);
          const previewCandidates = previewCandidatesFromDeployment(deployment);
          if (previewCandidates.length > 0) {
            if (deployment.dev_ahead === true) {
              info(`Preview: ${deployment.files_changed ?? 'some'} file(s) ahead of production`);
            } else if (deployment.in_sync === true) {
              info('Deploy state: preview and production are in sync');
            }
          } else if (deployment.preview_comparison !== 'unavailable'
              && Array.isArray(deployment.preview_candidates) && deployment.preview_candidates.length === 0
              && !isRecord(deployment.draft) && !isRecord(deployment.preview_session)) {
            info('No open preview.');
          }
          for (const [index, candidate] of previewCandidates.entries()) {
            info(`Preview candidate${previewCandidates.length > 1 ? ` ${index + 1}` : ''}: ${teal(candidate.draft_id)}`);
            info(`Candidate release: ${dim(candidate.candidate_release_id)}`);
            if (candidate.preview_origin) info(`Preview host: ${candidate.preview_origin}`);
            // Runnable in the shell reading it — a non-interactive caller gets
            // the `--yes` form, since bare promote refuses without a terminal.
            for (const line of promoteCommands({
              previewSessionId: candidate.draft_id,
              previewId: candidate.candidate_release_id,
              projectRef: projectId,
              interactive: process.stdin.isTTY === true,
            })) {
              info(`Promote: ${dim(line)}`);
            }
            if (candidate.expires_at) info(`Preview expires: ${candidate.expires_at}`);
          }
        }
      } catch (err) {
        // A plan entitlement is an answer, not a failure. A healthy project on
        // a plan without cloud dev must still exit 0; only a
        // real problem — deploy failed, project unreachable, auth broken —
        // exits non-zero. The human output shows production only: preview was
        // not asked for, so the plan fact stays in `--json`.
        deploymentEntitlement = planEntitlementFromError(err);
        if (deploymentEntitlement) {
          try {
            const history = await client.call<unknown>(
              'GET',
              `/projects/${encodeURIComponent(projectId)}/deploys`,
            );
            deploymentStatus = productionDeploymentFromHistory(history);
            if (!opts.json) printProductionDeployment(deploymentStatus);
          } catch (historyErr) {
            deploymentError = historyErr instanceof Error ? historyErr.message : String(historyErr);
            if (!opts.json) error(`Production status: ${deploymentError}`);
            process.exitCode = 1;
          }
        } else {
          deploymentError = err instanceof Error ? err.message : String(err);
          if (!claimConnection && err instanceof CliApiError) {
            const next = typeof err.data?.next_step === 'string' ? err.data.next_step : err.hint;
            deploymentError = `${err.code}: ${err.message}${next ? ` Next: ${next}` : ''}`;
          }
          if (!opts.json) error(`Deploy status: ${deploymentError}`);
          process.exitCode = 1;
        }
      }

      if (!claimConnection) try {
        const ws = await readStatus(reads?.[3], readWorkspace);
        workspaceStatus = ws;

        if (ws && !opts.json) {
          console.log('');
          // The hosted code workspace is OPTIONAL and separate from the deployed
          // app — a non-'ready' status here (e.g. "waking") NEVER means the live
          // site is down (audit #8 / ). Label it as the dev workspace
          // and say so, so "waking" doesn't read as an outage.
          const wsStatus = ws.status === 'ready' ? 'running' : ws.status;
          info(`Dev workspace: ${wsStatus} ${dim('— optional code workspace; your deployed app serves regardless')}`);
          if (ws.terminal_url) {
            info(`Terminal: ${dim(ws.terminal_url)}`);
          }
        }
      } catch {
        // No workspace or not configured — just skip
      }

      if (opts.json) {
        let appUrl: string | null = null;
        let appUrlError: { code: string; message: string } | null = null;
        try {
          appUrl = claimConnection
            ? projectStatus && fallbackProjectServingUrl(projectStatus)
            : await readStatus(reads?.[1], readUrls);
          if (!appUrl) appUrlError = { code: 'APP_URL_NOT_REPORTED', message: 'The platform reported no https app URL for this project. Deploy it, then run this again.' };
        } catch (err) {
          appUrlError = { code: 'APP_URL_UNAVAILABLE', message: `Could not read the project's URLs: ${err instanceof Error ? err.message : String(err)}` };
        }
        printJson({
          project: projectStatus,
          app_url: appUrl,
          app_url_error: appUrlError,
          deployment: deploymentStatus,
          workspace: workspaceStatus,
          project_error: projectError,
          deployment_error: deploymentError,
          // A plan fact, reported separately from `deployment_error` so a
          // script never reads "not on your plan" as a broken project.
          deployment_entitlement: deploymentEntitlement === null
            ? null
            : {
                code: deploymentEntitlement.code,
                message: deploymentEntitlement.message,
                deploy_affected: false,
              },

        });
      } else {
        console.log('');
      }
    });
}

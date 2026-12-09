import { cliInvocation } from '../lib/cli-invocation.js';
import { CLI_VERSION } from '../lib/version.js';
import { Command, Option } from 'commander';
import prompts from 'prompts';
import ora from '../lib/spinner.js';
import { ApiClient, CliApiError } from '../lib/client.js';
import { getToken, loadConfig } from '../lib/config.js';
import { readClaimConnection } from '../lib/claim-handoff.js';
import {
  dim,
  error,
  info,
  noteFailure,
  platformErrorEnvelope,
  printJson,
  printJsonError,
  statusDot,
  success,
  table,
  teal,
  timeAgo,
} from '../lib/output.js';
import { fallbackProjectServingUrl, getProjectServingUrl } from '../lib/project-urls.js';
import { resolveProjectRef } from '../lib/platform-command.js';
import { exitIfProjectNameExists, refuseCreatedProjectThatExists } from '../lib/project-name-guard.js';
import { isExactOrigin } from '../lib/allowed-origins.js';

export function registerProject(program: Command) {
  const proj = program
    .command('project')
    .description('Manage projects');

  proj
    .command('create <name>')
    .description('Create a new project')
    .option('--subdomain <subdomain>', 'Custom subdomain')
    .option('--json', 'Print the raw project response as JSON')
    .action(async (name: string, opts) => {
      const client = new ApiClient(getToken());
      const spinner = opts.json ? null : ora('Creating project...').start();
      try {
        const p = await client.call<{
          id: string;
          name: string;
          subdomain: string;
          status: string;
          url?: string;
          created?: boolean;
        }>('POST', '/projects', {
          name,
          subdomain: opts.subdomain ?? name.toLowerCase().replace(/[^a-z0-9-]/g, '-'),
          cli_version: CLI_VERSION,
        });
        refuseCreatedProjectThatExists(p);
        spinner?.stop();
        if (opts.json) {
          printJson(p);
          return;
        }
        success(`Project created: ${teal(p.name)}`);
        info(`ID: ${dim(p.id)}`);
        if (p.url) info(`URL: ${p.url}`);
        info(`Status: ${statusDot(p.status)}`);
        // `project create` does not link this folder; say how to deploy to it.
        info(`Deploy to it: ${teal(`${cliInvocation()} init --link --project ${p.id}`)} then ${teal(`${cliInvocation()} deploy`)}, or ${teal(`${cliInvocation()} deploy --project ${p.id}`)}`);
      } catch (err) {
        exitIfProjectNameExists(err, opts.json, spinner);
        spinner?.fail('Failed');
        error(err instanceof Error ? err.message : String(err), err);
        process.exit(1);
      }
    });

  proj
    .command('list')
    .alias('ls')
    .description('List all projects')
    .option('--json', 'Print the raw projects response as JSON')
    .action(listProjects);

  // Also register top-level `somewhere projects` alias
  program
    .command('projects')
    .description('List all projects')
    .addHelpText('after', `\nCreate an empty project and link this folder:\n  ${cliInvocation()} init --template bare --name <name>`)
    .option('--json', 'Print the raw projects response as JSON')
    .action(listProjects);

  proj
    .command('view [name-or-id]')
    .description('View project details')
    .option('--json', 'Print the raw project response as JSON')
    .action(async (nameOrId: string | undefined, opts) => {
      const client = new ApiClient(getToken());
      try {
        // No argument means the linked project, like every other project command.
        const id = resolveProjectRef(nameOrId);
        const p = await client.call<Record<string, unknown>>(
          'GET',
          `/projects/${encodeURIComponent(id)}`,
        );
        if (opts.json) {
          printJson(p);
          return;
        }
        const servingUrl = await getProjectServingUrl(client, id).catch(() =>
          fallbackProjectServingUrl(p),
        );
        console.log(`\n  ${teal(String(p.name))}`);
        info(`Status:    ${statusDot(String(p.status ?? ''))}`);
        if (servingUrl) info(`URL:       ${servingUrl}`);
        if (p.created_at) info(`Created:   ${String(p.created_at)}`);
      } catch (err) {
        error(err instanceof Error ? err.message : String(err), err);
        process.exit(1);
      }
    });

  // ── Search listing (findable) ────────────────────────────────────────────
  //
  // The owner's setting, off for a new app. It reports the setting only: what
  // search engines list is up to them.
  proj
    .command('findable [state]')
    .description(
      'Show or set whether this app asks search engines to list it (on or off; off for a new app). '
        + 'Off: every response carries X-Robots-Tag: noindex and the generated robots.txt has no Sitemap line. '
        + 'Temporary apps stay off.',
    )
    .option('--project <ref>', 'Project ID, name, slug, or subdomain (defaults to the linked project)')
    .option('--json', 'Print the raw response as JSON')
    .action(async (state: string | undefined, opts: { project?: string; json?: boolean }) => {
      if (state !== undefined && state !== 'on' && state !== 'off') {
        error(`findable takes on or off, not "${state}". Run it with no argument to see the current setting.`);
        process.exit(1);
      }
      const client = new ApiClient(getToken());
      let projectRef: string;
      try {
        projectRef = resolveProjectRef(opts.project);
      } catch (err) {
        error(err instanceof Error ? err.message : String(err), err);
        process.exit(1);
      }
      try {
        const path = `/projects/${encodeURIComponent(projectRef)}`;
        const result = state === undefined
          ? await client.call<{ findable?: boolean }>('GET', path)
          : await client.call<{ findable?: boolean }>('PATCH', path, { findable: state === 'on' });
        if (opts.json) {
          printJson(result);
          return;
        }
        if (typeof result.findable !== 'boolean') {
          error('The platform did not report findable for this project.');
          process.exit(1);
        }
        info(`findable: ${result.findable ? 'on' : 'off'}`);
      } catch (err) {
        error(err instanceof Error ? err.message : String(err), err);
        process.exit(1);
      }
    });

  // ── Allowed origins (CORS) ──────────────────────────────────────────────
  //
  // The command an advisor, a doc, or a support reply would naturally print.
  // It did not exist: the only working path was `somewhere call
  // project_allowed_origins_get/set '{…}'` with a raw project id, so guidance
  // and executable surface disagreed and a developer chasing a blocked
  // cross-origin request hit `error: unknown command` first (parity finding
  // #3). The platform's own tool names stay valid — this is the CLI-shaped
  // spelling of the same two calls.
  const origins = proj
    .command('allowed-origins')
    .alias('origins')
    .description(
      'Read or replace the other web addresses allowed to call this project\'s API from a browser. '
        + 'The project always trusts its own addresses — its somewhere.site subdomain and any verified '
        + 'custom domain — so those are never listed here and never need adding.',
    );

  origins
    .command('list')
    .alias('get')
    .description('Show the other web addresses allowed to call this project from a browser')
    .option('--project <ref>', 'Project ID, name, slug, or subdomain (defaults to the linked project)')
    .option('--json', 'Print the raw response as JSON')
    .action(async (opts: { project?: string; json?: boolean }) => {
      const client = new ApiClient(getToken());
      let projectRef: string;
      try {
        projectRef = resolveProjectRef(opts.project);
      } catch (err) {
        error(err instanceof Error ? err.message : String(err), err);
        process.exit(1);
      }
      try {
        const result = await readAllowedOrigins(client, projectRef);
        if (opts.json) {
          printJson(result);
          return;
        }
        printAllowedOrigins(result);
      } catch (err) {
        error(err instanceof Error ? err.message : String(err), err);
        process.exit(1);
      }
    });

  origins
    .command('set [origins...]')
    .description(
      'Replace the whole list. Each entry is one exact address — scheme, host and optional port, '
        + 'no path and no wildcards (https://app.example.com, http://localhost:5173). '
        + 'Pass --clear to allow no other addresses at all.',
    )
    .option('--project <ref>', 'Project ID, name, slug, or subdomain (defaults to the linked project)')
    .option('--clear', 'Remove every other address (equivalent to setting an empty list)')
    .option('--json', 'Print the raw response as JSON')
    .action(async (originArgs: string[] | undefined, opts: { project?: string; clear?: boolean; json?: boolean }) => {
      const client = new ApiClient(getToken());
      let projectRef: string;
      try {
        projectRef = resolveProjectRef(opts.project);
      } catch (err) {
        error(err instanceof Error ? err.message : String(err), err);
        process.exit(1);
      }
      // Accept both `set a b` and `set a,b` — an agent that has read one form
      // should not be tripped by the other.
      const requested = (originArgs ?? []).flatMap((value) => value.split(',')).map((v) => v.trim()).filter(Boolean);
      if (!requested.length && !opts.clear) {
        error('Nothing to set. Pass one or more addresses, or --clear to allow no other addresses.');
        process.exit(1);
      }
      if (requested.length && opts.clear) {
        error('Pass addresses or --clear, not both.');
        process.exit(1);
      }
      const invalid = requested.filter((value) => !isExactOrigin(value));
      if (invalid.length) {
        error(
          `Not an exact web address: ${invalid.join(', ')}. Use scheme + host + optional port only — `
            + 'https://app.example.com, http://localhost:5173 — with no path, query or wildcard.',
        );
        process.exit(1);
      }
      try {
        const result = await writeAllowedOrigins(client, projectRef, requested);
        if (opts.json) {
          printJson(result);
          return;
        }
        success(requested.length
          ? `Allowed ${requested.length === 1 ? 'address' : 'addresses'} updated.`
          : 'Cleared — no other addresses are allowed.');
        printAllowedOrigins(result);
      } catch (err) {
        error(err instanceof Error ? err.message : String(err), err);
        process.exit(1);
      }
    });

  proj
    .command('delete <id-or-address>')
    .description('Delete a project: it goes offline now and its data is erased after 30 days. --undo restores it within those 30 days.')
    .option('--confirm-code <code>', 'Confirm deletion using the confirmation_code returned by the first call')
    .option('--undo', 'Restore a project you deleted within the last 30 days. It comes back offline; deploy it again to put it online.')
    .option('--json', 'Print the deletion result as JSON')
    .addOption(new Option('--force').hideHelp())
    .action(async (nameOrId: string, opts: { confirmCode?: string; undo?: boolean; json?: boolean; force?: boolean }) => {
      if (opts.force) {
        const message = `Unknown option '--force'. Run ${cliInvocation()} project delete <id-or-address> to get a code, then repeat with --confirm-code <code>.`;
        if (opts.json) printJsonError('UNKNOWN_OPTION', message);
        else error(message);
        process.exit(1);
      }
      if (opts.undo && opts.confirmCode) {
        const message = '--undo restores a deleted project and takes no confirmation code. Run it without --confirm-code.';
        if (opts.json) printJsonError('UNKNOWN_OPTION', message);
        else error(message);
        process.exit(1);
      }
      const client = new ApiClient(getToken());
      if (opts.undo) {
        const spinner = opts.json ? null : ora('Restoring...').start();
        try {
          // The deleted project is named the way it was named before: id, subdomain or slug, resolved server-side.
          const restored = await client.call<{ restored?: boolean; already_restored?: boolean; note?: string }>(
            'POST',
            `/projects/${encodeURIComponent(nameOrId)}/restore`,
            {},
          );
          spinner?.stop();
          if (opts.json) {
            printJson(restored);
            return;
          }
          // Judged by the platform's own field: only a restore that changed the app says "Restored".
          if (restored?.restored === true) {
            success('Restored. It is offline until you deploy it again.');
            if (restored.note) info(restored.note);
          } else {
            info(restored?.note ?? 'This project is not deleted. Nothing changed.');
          }
        } catch (err) {
          spinner?.stop();
          renderDeleteError(err, opts.json);
          process.exit(1);
        }
        return;
      }
      const promptStdout = opts.json ? process.stderr : undefined;
      let project: ProjectDeleteTarget;
      try {
        project = await resolveDeleteTarget(client, nameOrId);
      } catch (err) {
        renderDeleteError(err, opts.json);
        process.exit(1);
      }

      const spinner = opts.json ? null : ora('Requesting deletion...').start();
      try {
        if (opts.confirmCode) {
          if (spinner) spinner.text = 'Deleting...';
          const deleted = await confirmProjectDelete(client, project.id, opts.confirmCode);
          spinner?.stop();
          if (opts.json) {
            printJson(deleted);
            return;
          }
          success('Deleted.');
          printDeleteNote(deleted);
          return;
        }

        const code = await requestDeleteConfirmationCode(client, project.id);
        const confirmCommand = `${cliInvocation()} project delete ${project.id} --confirm-code ${code}`;
        spinner?.stop();

        if (!process.stdin.isTTY) {
          if (opts.json) {
            printJson({
              status: 'needs_confirmation',
              confirmation_code: code,
              confirm_command: confirmCommand,
            });
          } else {
            info(`Confirmation required. Run: ${confirmCommand}`);
          }
          return;
        }

        const projectName = project.name?.trim() || nameOrId;
        const { confirm } = await prompts({
          type: 'text',
          name: 'confirm',
          message: `This will delete "${projectName}": it goes offline now, and its data is erased for good after 30 days.\n  Type the project name to confirm`,
          stdout: promptStdout,
        });

        if (confirm !== projectName) {
          if (opts.json) {
            noteFailure({ name: 'CliError', code: 'ABORTED' });
            printJson({ error: 'ABORTED', message: 'Name did not match. Aborted.' });
            process.exit(1);
          }
          error('Name did not match. Aborted.');
          process.exit(1);
        }

        if (spinner) spinner.text = 'Deleting...';
        const deleted = await confirmProjectDelete(client, project.id, code);
        spinner?.stop();
        if (opts.json) {
          printJson(deleted);
          return;
        }
        success('Deleted.');
        printDeleteNote(deleted);
      } catch (err) {
        spinner?.stop();
        renderDeleteError(err, opts.json);
        process.exit(1);
      }
    });
}

interface ProjectDeleteTarget {
  id: string;
  name?: string | null;
  subdomain?: string | null;
  slug?: string | null;
  is_owner?: boolean;
}

const PROJECT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolveDeleteTarget(client: ApiClient, ref: string): Promise<ProjectDeleteTarget> {
  const project = await client.call<ProjectDeleteTarget>('GET', `/projects/${encodeURIComponent(ref)}`);
  const normalized = ref.toLowerCase();
  if (project.id.toLowerCase() === normalized || (!PROJECT_ID_RE.test(ref)
    && [project.subdomain, project.slug].some((address) => address?.toLowerCase() === normalized))) return project;
  throw new CliApiError('PROJECT_NOT_FOUND', 'Project not found. Use an exact project ID or address.', 404);
}

async function requestDeleteConfirmationCode(client: ApiClient, projectId: string): Promise<string> {
  try {
    const result = await client.call<{
      status?: string;
      confirmation_code?: string;
      code?: string;
    }>(
      'DELETE',
      `/projects/${encodeURIComponent(projectId)}`,
      {},
    );
    if (result?.status === 'needs_confirmation' || result?.confirmation_code !== undefined) {
      const code = result.confirmation_code ?? result.code;
      if (typeof code === 'string' && code.trim()) return code.trim();
      throw new CliApiError(
        'CONFIRMATION_REQUIRED',
        'The server requires confirmation but did not include a confirmation code.',
        500,
      );
    }
  } catch (err) {
    if (err instanceof CliApiError && err.code === 'CONFIRMATION_REQUIRED') {
      const code = err.data?.code;
      if (typeof code === 'string' && code.trim()) return code.trim();
      throw new CliApiError(
        'CONFIRMATION_REQUIRED',
        `${err.message} The server did not include a confirmation code.`,
        err.statusCode,
        err.data,
        err.hint,
      );
    }
    throw err;
  }

  throw new CliApiError(
    'DELETE_CONFIRMATION_MISSING',
    'The server did not require a delete confirmation code, so the CLI refused to continue.',
    500,
  );
}

/** The platform's own sentence about what the delete did and whether it can be restored (it differs for an
 *  ordinary delete, an immediate erase and an incomplete one), so the CLI never promises more than it. */
function printDeleteNote(deleted: unknown): void {
  const note = deleted && typeof deleted === 'object' ? (deleted as { note?: unknown }).note : undefined;
  if (typeof note === 'string' && note.trim()) info(note);
}

function confirmProjectDelete(client: ApiClient, projectId: string, code: string): Promise<unknown> {
  return client.call(
    'DELETE',
    `/projects/${encodeURIComponent(projectId)}`,
    { code },
  );
}

function renderDeleteError(err: unknown, json?: boolean): void {
  if (err instanceof CliApiError) {
    if (json) {
      noteFailure(err);
      printJson({
        ok: false,
        error: err.code,
        message: err.message,
        ...platformErrorEnvelope(err)?.extra,
      });
      return;
    }
    error(
      `${err.message} ${dim(`[${err.code}${err.statusCode ? `, HTTP ${err.statusCode}` : ''}]`)}`,
      undefined,
      err,
    );
    return;
  }
  error(err instanceof Error ? err.message : String(err), err);
}

async function listProjects(opts: { json?: boolean } = {}) {
  const client = new ApiClient(getToken());
  const spinner = opts.json ? null : ora('Fetching projects...').start();
  try {
    if (loadConfig()?.claim_access) {
      const connection = await readClaimConnection(client);
      spinner?.stop();
      if (connection.state !== 'claimed_connected') {
        throw new Error(`This app connection is closed. Run \`${cliInvocation()} login\` and ask the account owner to approve it.`);
      }
      if (opts.json) printJson(connection);
      else {
        const apps = connection.projects ?? [];
        if (apps.length) table(['App', 'ID', 'URL', 'Deploy'], apps.map(app => [
          app.name, app.project_id, app.url, app.can_deploy
            ? 'Available'
            : app.reason === 'private_configuration' ? 'Paused for private configuration' : 'Unavailable',
        ]));
        else info('This connection has no apps yet.');
        if (connection.can_create_projects) info(`Create an app with \`${cliInvocation()} init --name <name>\`.`);
      }
      return;
    }
    const result = await client.call<{
      projects: Array<{
        id?: string;
        name: string;
        status: string;
        subdomain: string;
        slug: string;
        updated_at?: string;
      }>;
    }>('GET', '/projects');
    spinner?.stop();

    if (opts.json) {
      printJson(result);
      return;
    }

    if (!result.projects.length) {
      info(`No projects yet. Create one and link this folder: ${cliInvocation()} init --template bare --name <name>`);
      return;
    }

    table(
      ['Name', 'Status', 'URL', 'Updated'],
      result.projects.map((p) => [
        p.name,
        statusDot(p.status),
        fallbackProjectServingUrl(p) ?? (p.slug ? `${dim('…/' + p.slug)}` : ''),
        p.updated_at ? timeAgo(p.updated_at) : '',
      ]),
    );
  } catch (err) {
    spinner?.fail('Failed');
    error(err instanceof Error ? err.message : String(err), err);
    process.exit(1);
  }
}

/** The allowlist as the platform reports it. */
export interface AllowedOriginsResult {
  project_id?: string;
  allowed_origins?: string[];
  cors_mode?: string;
}

async function readAllowedOrigins(client: ApiClient, ref: string): Promise<AllowedOriginsResult> {
  return client.call<AllowedOriginsResult>(
    'GET',
    `/projects/${encodeURIComponent(ref)}/allowed-origins`,
  );
}

async function writeAllowedOrigins(
  client: ApiClient,
  ref: string,
  allowedOrigins: string[],
): Promise<AllowedOriginsResult> {
  return client.call<AllowedOriginsResult>(
    'PUT',
    `/projects/${encodeURIComponent(ref)}/allowed-origins`,
    { allowed_origins: allowedOrigins },
  );
}

function printAllowedOrigins(result: AllowedOriginsResult): void {
  const list = result.allowed_origins ?? [];
  if (!list.length) {
    info(dim('  No other web addresses are allowed. The project still trusts its own address and any verified custom domain.'));
    return;
  }
  for (const origin of list) info(`  ${teal(origin)}`);
  info(dim('  The project\'s own address and any verified custom domain are always trusted and are not listed here.'));
}

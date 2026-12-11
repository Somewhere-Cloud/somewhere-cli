import { FIRST_CLI_PERMISSION } from '../lib/first-cli-permission.js';
import { cliInvocation } from '../lib/cli-invocation.js';
import { newProjectCommand } from '../lib/link-hint.js';
import { Command } from 'commander';
import prompts from 'prompts';
import ora from '../lib/spinner.js';
import { ApiClient } from '../lib/client.js';
import {
  getToken,
  hasUsableCredential,
  loadConfig,
  temporaryConfigExpired,
  hasGlobalMcpConfig,
  saveGlobalMcpConfig,
  saveMcpConfig,
  loadProjectConfig,
  saveProjectConfig,
  sourceBaseState,
} from '../lib/config.js';
import { installInitDependencies } from '../lib/init-install.js';
import { getAuthoritativeAppUrl } from '../lib/project-urls.js';
import { basename, join } from 'node:path';
import { existsSync } from 'node:fs';
import {
  canWriteInitScaffold,
  initSourceEntries,
  preflightInitScaffold,
  writeInitScaffold,
  writeMissingGuideFiles,
  type InitScaffoldFile,
} from '../lib/init-scaffold.js';
import { INIT_AGENTS_MD, INIT_CLAUDE_MD } from '../lib/init-agent-guide.js';
import { createGreenTemplate } from '../lib/init-green-template.js';
import { BUNDLED_SKILLS_PACK } from '../lib/skills-pack.generated.js';
import { CLAUDE_SKILLS_DIR, SKILLS_DIR, SKILLS_LOCK, fetchLatestPack, installSkills, readLock, skillNames } from '../lib/skills-pack.js';
import { CLI_VERSION } from '../lib/version.js';
import { readProjectPin, recordPinIfMissing } from '../lib/project-pin.js';
import { createFeatureTemplate, extensionPoints } from '../lib/init-feature-template.js';
import {
  describeSelection,
  initCatalog,
  InitSelectionError,
  resolveInitSelection,
  type InitCatalog,
  type InitSelection,
} from '../lib/init-features.js';
import { formatNextActions, nextActions, shellQuote, type NextActionContext } from '../lib/next-actions.js';
import { exitIfProjectNameExists, refuseCreatedProjectThatExists } from '../lib/project-name-guard.js';
import { bold, dim, error, info, printJson, printJsonLine, success, teal, warn } from '../lib/output.js';

interface InitOptions {
  name?: string;
  subdomain?: string;
  link?: boolean;
  project?: string;
  bare?: boolean;
  template?: string;
  features?: string;
  ui?: string;
  catalog?: boolean;
  dryRun?: boolean;
  json?: boolean;
}

const INSTALL_STARTER_MESSAGE = 'Installing the starter\'s pinned dependencies with `npm install` (downloads from npm and runs package install scripts)…';

const INIT_TEMPLATES = ['auth', 'minimal', 'bare'] as const;
type InitTemplateName = (typeof INIT_TEMPLATES)[number];

/** The default (auth) starter is the same generator as `--features auth`. */
const DEFAULT_AUTH_SELECTION: InitSelection = { requested: ['auth'], added: [], modules: ['auth'], ui: 'styled' };

interface LinkProject {
  id: string;
  name: string;
  subdomain: string;
  slug?: string;
  active_release_id?: string | null;
  has_promoted?: boolean;
}

export function registerInit(program: Command) {
  program
    .command('init')
    .description('Write a starter app with a generated AGENTS.md guide')
    .option('--name <name>', 'Project name (skip prompt); sign-in and invitation emails show it')
    .option('--subdomain <slug>', 'Subdomain for the new project; default: derived from --name')
    .option('--link', 'Link local source or scaffold an unpublished project')
    .option('--project <ref>', 'Existing project ID, name, slug, or subdomain (requires --link)')
    .option('--bare', 'Create and link only: no starter source or dependencies (AGENTS.md/CLAUDE.md are still added when absent)')
    .option('--template <name>', 'Starter to write: auth (default), minimal (auth route, no sign-in UI), or bare (link only)', 'auth')
    .option('--features <ids>', 'Generate selected modules into an empty directory, comma-separated: auth, magic-link, private-data, agent (see --catalog)')
    .option('--ui <mode>', 'With --features: styled (default; src/ui + design tokens) or headless (hooks and plain markup)')
    .option('--catalog', 'Print the module catalog for --features and exit; no login, project or files')
    .option('--dry-run', 'With --features: validate the selection and print the file plan; nothing is created')
    .option('--json', 'Print the created or linked project as JSON')
    .addHelpText(
      'after',
      `\n${FIRST_CLI_PERMISSION}\n\nRecommended for a new app: run \`${cliInvocation()} init\` in an empty directory.\n`
        + 'The starter is a deployable React + TypeScript app with cookie sign-in (the\n'
        + '`auth` module): the SDK\'s packaged handler as a one-line api/auth/[...path].ts,\n'
        + 'the SDK client in src/services/auth.ts, hooks in src/auth/, pages in src/pages/,\n'
        + 'replaceable views in src/ui/ and styles in src/styles/, plus an AGENTS.md workflow\n'
        + '(deploy, then test). Sign-in and invitation links (sw.auth.invite) open\n'
        + '/auth/magic, which the starter routes before the sign-in gate.\n'
        + '`--template minimal` includes the SDK and auth route without sign-in screens. Add the notes example with --features auth,private-data.\n'
        + 'Init installs React, the SDK and editor types. The platform builds your source when you deploy.\n'
        + 'TypeScript is fetched when first needed. Vite and Playwright are installed only if you choose to use them.\n'
        + `New starters and --bare also install agent skills in .agents/skills, pinned by skills-lock.json.\n`
        + `\nFor a live app, run \`${cliInvocation()} pull <app>\` to get its source.\n`
        + '\nA directory that already holds an app (package.json, index.html, src/, …) is\n'
        + 'linked and left untouched. A directory holding only other files (notes, a stray\n'
        + 'file) is refused before anything is created. Use --bare only to bring your own\n'
        + 'layout; existing AGENTS.md/CLAUDE.md are never replaced.\n'
        + '\nPick modules instead of a template (agents: no questions asked):\n'
        + `  ${cliInvocation()} init --catalog --json\n`
        + `  ${cliInvocation()} init --name my-app --features private-data --dry-run --json\n`
        + `  ${cliInvocation()} init --name my-app --features auth,private-data --ui styled\n`
        + `  ${cliInvocation()} init --name "Crew" --subdomain crew-app --features magic-link\n`
        + 'Requirements are added and reported (magic-link, private-data and agent add auth). --features only\n'
        + 'writes into an empty directory and is checked before the project is created.\n',
    )
    .action(runInit);
}

/** The init command's handler; `somewhere link` runs it with link set (commands/link.ts). */
export async function runInit(opts: InitOptions, command: Command): Promise<void> {
  const dir = process.cwd();
  if (opts.template === 'bare') opts = { ...opts, bare: true };
  let plan: FeaturePlan | undefined;
  try {
    if (opts.catalog) {
      printCatalog(opts, command);
      return;
    }
    plan = planFeatures(opts, command, dir);
  } catch (err) {
    if (!(err instanceof InitSelectionError)) throw err;
    error(err.message);
    process.exit(2);
  }
  if (plan && opts.dryRun) {
    const files = plan.files.map((file) => file.path);
    if (opts.json) {
      printJson({ dry_run: true, selection: plan.selection, files });
    } else {
      info(`Dry run: ${describeSelection(plan.selection)}`);
      for (const path of files) console.log(`  ${path}`);
      info('Nothing was created. Drop --dry-run (and add --name) to write the starter; a signed-in run also creates the project.');
    }
    return;
  }

  const template = (opts.template ?? 'auth') as InitTemplateName;
  if (!INIT_TEMPLATES.includes(template)) {
    error(`Unknown --template ${opts.template}. Use one of: ${INIT_TEMPLATES.join(', ')}.`);
    process.exit(2);
  }
  if (opts.project && !opts.link) {
    error('--project requires --link.');
    process.exit(1);
  }
  if (opts.subdomain !== undefined && opts.link) {
    error('--subdomain names a new project; it cannot be combined with --link.');
    process.exit(1);
  }
  const existing = loadProjectConfig(dir);
  if (existing && !opts.link) {
    error(`This folder is already linked to a Somewhere project. Run \`${newProjectCommand()}\` to publish a new project and update .somewhere.json. Run ${cliInvocation()} docs adopt for the setup checklist.`);
    process.exit(1);
  }
  if (opts.json && opts.link && !opts.project) {
    error('--project <ref> is required with --link --json.');
    process.exit(1);
  }
  if (opts.json && !opts.link && !opts.name) {
    error('--name <name> is required with --json.');
    process.exit(1);
  }
  // No one can answer a prompt in a non-interactive shell (an agent's exec
  // tool, a script, a pipe): fail fast with the flag instead of waiting.
  if (!process.stdin.isTTY) {
    if (!opts.link && !opts.name) {
      failNonInteractive(`Pass --name <project-name> to create a project in a non-interactive shell (e.g. \`${cliInvocation()} init --name my-app\`).`);
    }
    if (opts.link && !opts.project) {
      failNonInteractive(`Pass --project <ref> to link a project in a non-interactive shell (e.g. \`${cliInvocation()} init --link --project my-app\`).`);
    }
  }

  const shouldScaffold = !opts.bare && canWriteInitScaffold(dir);
  // Decide starter vs existing source before any login, request or write:
  // a folder holding only files that are not an app (a stray file, notes)
  // would otherwise be linked to a new project with no starter and no app.
  if (!shouldScaffold && !opts.bare && !opts.link) {
    const entries = initSourceEntries(dir);
    if (entries.source.length === 0) {
      error(`This directory has no app source, only ${entries.other.join(', ')}. ${cliInvocation()} init writes its starter into an empty directory and links a directory that already holds an app, so nothing was created. Run it in a new empty directory, move these files out, or pass --bare to link this directory without a starter.`);
      process.exit(2);
    }
  }
  const scaffoldFiles = (projectName: string): InitScaffoldFile[] =>
    template === 'minimal' && !plan
      ? createGreenTemplate(projectName)
      : createFeatureTemplate(plan?.selection ?? DEFAULT_AUTH_SELECTION, { appName: projectName });

  // Missing credentials never block local source generation. Linking and
  // bare project creation remain account operations; deploy owns anonymous
  // provisioning and its proof-of-work / temporary-session isolation.
  // An expired temporary session (left by an earlier no-login deploy) is
  // no credential at all: it never blocks the local starter, and deploy
  // replaces it with a fresh one.
  const storedConfig = loadConfig();
  if (!hasUsableCredential(storedConfig) && !opts.link && !opts.bare) {
    const expiredTemporaryAt = temporaryConfigExpired(storedConfig) ? storedConfig.temp_expires_at : undefined;
    if (existing || existsSync(join(dir, '.somewhere.json')) || !shouldScaffold) {
      error(`Local starter generation requires an empty, unlinked directory. Existing files were kept. Run ${cliInvocation()} docs start for the anonymous deploy workflow.`);
      process.exit(1);
    }
    let localName = opts.name;
    if (!localName) {
      const answer = await prompts({ type: 'text', name: 'name', message: 'App name', initial: basename(dir) || 'my-app' });
      localName = answer.name as string | undefined;
      if (!localName) return;
    }
    try {
      const scaffold = writeInitScaffold(dir, scaffoldFiles(localName));
      const skills = await writeInitSkills(dir);
      const next = [`${cliInvocation()} deploy`, `${cliInvocation()} docs start`];
      if (!opts.json) info(INSTALL_STARTER_MESSAGE);
      await installInitDependencies({ cwd: dir, quiet: Boolean(opts.json) });
      if (opts.json) {
        printJson({ local: true, linked: false, name: localName, dir, files: scaffold.created, dependencies_installed: true, skills,
          ...(expiredTemporaryAt ? { expired_temporary_session_ignored: expiredTemporaryAt } : {}),
          ...(plan ? { selection: plan.selection, extension_points: extensionPoints(plan.selection) } : {}), next });
      } else {
        success(`Local starter written to ${dir} (${scaffold.created.length} files); no account or project was created.`);
        if (expiredTemporaryAt) info(`Ignored the temporary session on this machine that expired at ${expiredTemporaryAt}; ${cliInvocation()} deploy starts a new one.`);
        reportSkills(skills);
        reportPin(dir);
        info(`Next: ${cliInvocation()} deploy — publish with a temporary workspace, no login needed.`);
        info(`Quickstart: ${cliInvocation()} docs start`);
        info(`Running a public repo? See ${cliInvocation()} docs adopt.`);
      }
    } catch (err) {
      error(err instanceof Error ? err.message : String(err), err);
      process.exit(1);
    }
    return;
  }
  const token = getToken();
  const client = new ApiClient(token);
  if (existing && !opts.project) {
    warn(`This directory is already linked to ${teal(existing.name)}`);
    const { overwrite } = await prompts({
      type: 'confirm',
      name: 'overwrite',
      message: 'Overwrite?',
      initial: false,
    });
    if (!overwrite) return;
  }

  if (opts.link) {
    try {
      await linkExisting(client, dir, opts.project, Boolean(opts.json), false, shouldScaffold ? async (project) => {
        writeInitScaffold(dir, scaffoldFiles(project.name));
        await writeInitSkills(dir);
        await installInitDependencies({ cwd: dir, quiet: Boolean(opts.json) });
      } : undefined);
    } catch (err) {
      error(err instanceof Error ? err.message : String(err), err);
      process.exit(1);
    }
    return;
  }

  let name = opts.name;
  if (!name) {
    const res = await prompts({
      type: 'text',
      name: 'name',
      message: 'Project name',
      initial: dir.split('/').pop() ?? 'my-app',
    });
    name = res.name;
    if (!name) return;
  }

  // --subdomain wins; with only --name, derive it (no prompt)
  let subdomain: string;
  if (opts.subdomain !== undefined) {
    subdomain = opts.subdomain.trim().toLowerCase();
  } else if (opts.name) {
    subdomain = name.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  } else {
    const subRes = await prompts({
      type: 'text',
      name: 'subdomain',
      message: 'Subdomain',
      initial: name.toLowerCase().replace(/[^a-z0-9-]/g, '-'),
    });
    subdomain = (subRes.subdomain as string)
      .trim();
    if (!subdomain) return;
  }

  const spinner = opts.json ? null : ora('Creating project...').start();
  try {
    const project = await client.call<{
      id: string;
      name: string;
      subdomain: string;
      slug: string;
      status?: string;
      created?: boolean;
    }>('POST', '/projects', { name, subdomain, cli_version: CLI_VERSION });
    refuseCreatedProjectThatExists(project);
    if (opts.json) printJsonLine({ event: 'project_created', project_id: project.id, ...project });
    // The platform's answer, never a host built from the name or slug.
    const appUrl = await getAuthoritativeAppUrl(client, project.id).catch(() => null);

    spinner?.stop();
    if (opts.json) {
      saveProjectConfig(dir, {
        project_id: project.id,
        name: project.name,
        subdomain: project.subdomain ?? subdomain,
        ...(appUrl ? { app_url: appUrl } : {}),
        source_base: sourceBaseState(project.id, null),
      });
      if (shouldScaffold) {
        writeInitScaffold(dir, scaffoldFiles(project.name));
        await writeInitSkills(dir);
        await installInitDependencies({ cwd: dir, quiet: true });
      } else if (opts.bare) {
        writeBareGuide(dir);
        await writeInitSkills(dir);
      }
      recordPinIfMissing(dir, CLI_VERSION);
      printJson({ ...project, app_url: appUrl,
        // The folder already held an app, so no starter was written: say so, as the text output does.
        ...(!shouldScaffold && !opts.bare ? { starter: 'skipped (directory not empty)' } : {}),
        ...(plan ? { selection: plan.selection, extension_points: extensionPoints(plan.selection) } : {}),
      });
      return;
    }
    // The project exists on the account from this moment, before any deploy: say so, with the command that removes it.
    success(`Project created: ${teal(project.name)}. It exists on your account now, before the first deploy.`);
    info(`To remove it: ${cliInvocation()} project delete ${project.id}`);

    saveProjectConfig(dir, {
      project_id: project.id,
      name: project.name,
      subdomain: project.subdomain ?? subdomain,
      ...(appUrl ? { app_url: appUrl } : {}),
      source_base: sourceBaseState(project.id, null),
    });
    success('.somewhere.json written');

    if (shouldScaffold) {
      const scaffold = writeInitScaffold(dir, scaffoldFiles(project.name));
      success(`Full-stack starter written to ${dir} (${scaffold.created.length} files)`);
      reportSkills(await writeInitSkills(dir));
      if (template !== 'minimal' || plan) {
        const selection = plan?.selection ?? DEFAULT_AUTH_SELECTION;
        info(`Modules: ${describeSelection(selection)}`);
        for (const [area, where] of Object.entries(extensionPoints(selection))) console.log(`  ${area}: ${where}`);
      }
      info(INSTALL_STARTER_MESSAGE);
      await installInitDependencies({ cwd: dir, quiet: false });
      success('Dependencies installed');
    } else if (opts.bare) {
      info('Bare project: no starter source or dependencies were added.');
      const guide = writeBareGuide(dir);
      reportSkills(await writeInitSkills(dir));
      if (guide.created.length) success(`Agent workflow guide written (${guide.created.join(', ')})`);
      if (guide.kept.length) info(`Existing ${guide.kept.join(', ')} kept unchanged.`);
    } else {
      info('Existing source preserved; starter files were not added.');
    }
    reportPin(dir);

    console.log('');
    printNext({ stage: 'init', scaffolded: shouldScaffold });
    info(`Running a public repo? See ${cliInvocation()} docs adopt.`);
  } catch (err) {
    exitIfProjectNameExists(err, opts.json, spinner);
    spinner?.fail('Failed to create project');
    error(err instanceof Error ? err.message : String(err), err);
    process.exit(1);
  }
}

interface FeaturePlan {
  selection: InitSelection;
  files: InitScaffoldFile[];
}

/**
 * Validate --features/--ui before any login, request or write. Throws
 * InitSelectionError (exit 2) for unknown ids, conflicting flags, or a
 * directory the starter cannot be written into; returns undefined when the
 * command is not a --features run.
 */
function planFeatures(opts: InitOptions, command: Command, dir: string): FeaturePlan | undefined {
  if (opts.features === undefined) {
    if (opts.ui !== undefined) throw new InitSelectionError('--ui requires --features.');
    if (opts.dryRun) throw new InitSelectionError('--dry-run requires --features.');
    return undefined;
  }
  const conflicts = [
    command.getOptionValueSource('template') === 'cli' ? '--template' : null,
    opts.bare ? '--bare' : null,
    opts.link ? '--link' : null,
    opts.project ? '--project' : null,
  ].filter((flag): flag is string => flag !== null);
  if (conflicts.length) {
    throw new InitSelectionError(
      `--features cannot be combined with ${conflicts.join(', ')}: it writes a new app into an empty directory and never adds files to an existing project.`,
    );
  }
  const selection = resolveInitSelection(opts.features, opts.ui ?? 'styled');
  const files = createFeatureTemplate(selection, { appName: opts.name ?? basename(dir) });
  if (!canWriteInitScaffold(dir)) {
    throw new InitSelectionError(
      'This directory already has files. --features writes only into an empty directory; nothing was created. Run it in a new directory.',
    );
  }
  try {
    preflightInitScaffold(dir, files);
  } catch (err) {
    throw new InitSelectionError(`${err instanceof Error ? err.message : String(err)}. Nothing was created.`);
  }
  return { selection, files };
}

function printCatalog(opts: InitOptions, command: Command): void {
  const extra = [
    opts.features !== undefined ? '--features' : null,
    opts.ui !== undefined ? '--ui' : null,
    opts.dryRun ? '--dry-run' : null,
    opts.name ? '--name' : null,
    opts.subdomain !== undefined ? '--subdomain' : null,
    opts.link ? '--link' : null,
    opts.project ? '--project' : null,
    opts.bare ? '--bare' : null,
    command.getOptionValueSource('template') === 'cli' ? '--template' : null,
  ].filter((flag): flag is string => flag !== null);
  if (extra.length) throw new InitSelectionError(`--catalog only prints the catalog; drop ${extra.join(', ')}.`);
  const catalog: InitCatalog = initCatalog((selection) => createFeatureTemplate(selection, { appName: 'app' }));
  if (opts.json) {
    printJson(catalog);
    return;
  }
  info(bold(`Modules for ${cliInvocation()} init --features`));
  for (const entry of catalog.modules) {
    console.log(`  ${teal(entry.id)}${entry.requires.length ? dim(` (requires ${entry.requires.join(', ')})`) : ''}`);
    console.log(`    ${entry.summary}`);
  }
  info(bold('UI (--ui)'));
  for (const mode of catalog.ui) {
    console.log(`  ${teal(mode.id)}${mode.id === catalog.defaults.ui ? dim(' (default)') : ''}`);
    console.log(`    ${mode.summary}`);
  }
  info(bold('Not generated'));
  for (const entry of catalog.not_offered) console.log(`  ${entry.id}: ${dim(entry.reason)}`);
  console.log('');
  console.log(`  ${catalog.command}`);
}

/** Exit 2 (usage) before any prompt that a non-interactive shell cannot answer. */
function failNonInteractive(message: string): never {
  error(message);
  process.exit(2);
}

export async function linkExisting(
  client: ApiClient,
  dir: string,
  projectRef?: string,
  json = false,
  configureMcp = true,
  scaffold?: (project: LinkProject) => Promise<void>,
) {
  const spinner = json ? null : ora('Fetching projects...').start();
  const result = await client.call<{
    projects: LinkProject[];
  }>('GET', '/projects');
  spinner?.stop();

  if (!result.projects.length) {
    error(`No projects found. Create one first: ${cliInvocation()} project create <name>`);
    process.exit(1);
  }

  let projectId: string | undefined;
  if (projectRef) {
    const normalized = projectRef.toLowerCase();
    const matches = result.projects.filter((project) =>
      project.id === projectRef ||
      project.name.toLowerCase() === normalized ||
      project.slug?.toLowerCase() === normalized ||
      project.subdomain?.toLowerCase() === normalized
    );
    if (matches.length === 0) throw new Error(`Project not found: ${projectRef}`);
    if (matches.length > 1) {
      throw new Error(`Multiple projects match "${projectRef}". Pass the project ID instead.`);
    }
    projectId = matches[0].id;
  } else {
    const selected = await prompts({
      type: 'select',
      name: 'projectId',
      message: 'Select a project to link',
      choices: result.projects.map((p) => ({
        title: `${p.name} (${p.subdomain ?? 'no subdomain'})`,
        value: p.id,
      })),
    });
    projectId = selected.projectId;
  }

  if (!projectId) return;

  const project = result.projects.find((p) => p.id === projectId)!;
  // GET /v1/projects reports a live app as has_promoted: true and does not send active_release_id; a missing field is
  // not a live release (an unpublished app may still be scaffolded here).
  if (scaffold && (project.has_promoted === true || (project.active_release_id ?? null) !== null)) {
    throw new Error(`Run \`${cliInvocation()} pull ${shellQuote(project.id)}\` to get this app’s source before working on it.`);
  }
  const appUrl = await getAuthoritativeAppUrl(client, project.id).catch(() => null);
  await scaffold?.(project);
  const recordedCli = loadProjectConfig(dir)?.cli_version;
  saveProjectConfig(dir, {
    project_id: project.id,
    name: project.name,
    subdomain: project.subdomain,
    ...(appUrl ? { app_url: appUrl } : {}),
    ...(recordedCli ? { cli_version: recordedCli } : {}),
  });
  recordPinIfMissing(dir, CLI_VERSION);
  if (!json) success(`.somewhere.json linked to ${teal(project.name)}`);

  // Standalone link keeps its explicit setup behavior; init never installs agent config.
  if (configureMcp) {
    saveMcpConfig(dir);
    if (!hasGlobalMcpConfig()) {
      saveGlobalMcpConfig();
      if (!json) success('~/.claude.json updated — Claude Code MCP connected');
    }
  }

  if (json) {
    printJson({ ...project, app_url: appUrl });
    return;
  }

  console.log('');
  printNext({ stage: 'init', scaffolded: false });
}

/** Existing installations and same-name project skills remain unchanged during init. */
export async function writeInitSkills(dir: string) {
  if (readLock(dir)) return { kept: `${SKILLS_LOCK} already present` };
  const latest = await fetchLatestPack().catch((err: unknown) => {
    warn(`Could not fetch the latest skills pack: ${err instanceof Error ? err.message : String(err)} Using this CLI's bundled pack.`);
    return null;
  });
  const pack = latest ?? BUNDLED_SKILLS_PACK;
  const taken = skillNames(pack).filter((name) =>
    existsSync(join(dir, SKILLS_DIR, name)) || existsSync(join(dir, CLAUDE_SKILLS_DIR, name)));
  if (taken.length) return { kept: `Project skills ${taken.join(', ')} already exist` };
  return installSkills(dir, pack, { cli: CLI_VERSION, source: latest ? 'docs-host' : 'bundled' });
}

/** Say which CLI version this folder is now pinned to. */
function reportPin(dir: string): void {
  recordPinIfMissing(dir, CLI_VERSION);
  const pin = readProjectPin(dir);
  if (pin) info(`Pinned to somewhere CLI ${teal(pin.spec)} (${pin.source}); \`${cliInvocation()} upgrade\` moves it.`);
}

function reportSkills(result: Awaited<ReturnType<typeof writeInitSkills>>): void {
  if ('version' in result) success(`Agent skills ${teal(result.version)} written to ${SKILLS_DIR}`);
  else info(`Agent skills kept unchanged: ${result.kept}. Run ${cliInvocation()} skills status to inspect them.`);
}

function writeBareGuide(dir: string) {
  return writeMissingGuideFiles(dir, [
    { path: 'AGENTS.md', content: INIT_AGENTS_MD },
    { path: 'CLAUDE.md', content: INIT_CLAUDE_MD },
  ]);
}

/** One rendering of the contextual next steps (lib/next-actions.ts), so create
 *  and link close the same way. */
function printNext(ctx: NextActionContext): void {
  info(bold('Next'));
  for (const line of formatNextActions(nextActions(ctx), { command: teal, why: dim })) {
    console.log(line);
  }
}

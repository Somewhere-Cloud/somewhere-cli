import { API_BASE_URL } from './lib/client.js';
import { installFetchTrace } from './lib/http.js';
import { configureContractWarning } from './lib/platform-contract.js';
import { CLI_PACKAGE_ROOT } from './lib/package-root.js';
import { cliInvocation } from './lib/cli-invocation.js';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command, CommanderError, Option } from 'commander';
import { registerAuth } from './commands/auth.js';
import { registerLogins } from './commands/logins.js';
import { registerInit } from './commands/init.js';
import { registerLink } from './commands/link.js';
import { registerProject } from './commands/project.js';
import { registerPrivacy } from './commands/privacy.js';
import { registerDeploy } from './commands/deploy.js';
import { registerDeploys } from './commands/deploys.js';
import { registerPull } from './commands/pull.js';
import { registerLint } from './commands/lint.js';
import { registerTypecheck } from './commands/typecheck.js';
import { registerHooks } from './commands/hooks.js';
import { registerPromote } from './commands/promote.js';
import { registerRollback } from './commands/rollback.js';
import { registerRestore } from './commands/restore.js';
import { registerDb } from './commands/db.js';
import { registerGroups } from './commands/groups.js';
import { registerPostgres } from './commands/postgres.js';
import { registerDocs } from './commands/docs.js';
import { registerAdvisor } from './commands/advisor.js';
import { registerCatalog } from './commands/catalog.js';
import { registerLogs } from './commands/logs.js';
import { registerErrors } from './commands/errors.js';
import { registerEnv } from './commands/env.js';
import { registerRun } from './commands/run.js';
import { registerStatus } from './commands/status.js';
import { registerOpen } from './commands/open.js';
import { registerClaim } from './commands/claim.js';
import { registerDev, registerPreview } from './commands/dev.js';
import { registerBrowser } from './commands/browser.js';
import { registerVerify } from './commands/verify.js';
import { registerCheck } from './commands/check.js';
import { registerApi } from './commands/api.js';
import { registerFs } from './commands/fs.js';
import { registerMcp } from './commands/mcp.js';
import { registerUpdate } from './commands/update.js';
import { registerUpgrade } from './commands/upgrade.js';
import { registerCall } from './commands/call.js';
import { registerTasks } from './commands/tasks.js';
import { registerFeedback } from './commands/feedback.js';
import { registerGrep } from './commands/grep.js';
import { registerUsage } from './commands/usage.js';
import { registerGit } from './commands/git.js';
import { registerCron } from './commands/cron.js';
import { registerEmail } from './commands/email.js';
import { registerData } from './commands/data.js';
import { registerTest } from './commands/test.js';
import { registerTestUsers } from './commands/test-users.js';
import { registerSupport } from './commands/support.js';
import { buildRecord, commandPath, writeLastError } from './lib/repro-packet.js';
import { registerSkills } from './commands/skills.js';
import { registerAi } from './commands/ai.js';
import { collectNotices, printAppCliNotice, printExitNotices } from './lib/notify/index.js';
import { appCliNotice } from './lib/app-cli-notice.js';
import { cachedLatestVersion } from './lib/notify/providers/update.js';
import { startupNotice } from './lib/startup-notice.js';
import { error, info, printJsonError, setFailureHook, setJsonOutputMode, stripAnsi } from './lib/output.js';
import { loadProjectConfig } from './lib/config.js';
import { noteLastRunCommand, recordLastRun, removeStaleRunRecord } from './lib/last-run.js';
import { recoverClaimHandoff } from './lib/claim-handoff.js';
import { helpSummary } from './lib/help-summary.js';
import { decidePin, npmReportedError, npmVersionNotFound, pinnedNpx, PINNED_CHILD_ENV } from './lib/project-pin.js';
import { CLI_VERSION } from './lib/version.js';
import { PUBLIC_TOOL_NAMES } from './lib/vendor/public-tool-names.generated.js';

const UNKNOWN_COMMAND_HINTS = new Map([
  ['delete', 'project delete <name-or-id>'],
  ['remove', 'project delete <name-or-id>'],
  ['rm', 'project delete <name-or-id>'],
  ['destroy', 'project delete <name-or-id>'],
  ['log', 'logs [project]'],
  ['jobs', 'call job_get'],
]);

function unknownCommandHint(message: string, rootCommand: string | undefined): string {
  const unknown = /^error: unknown command '([^']+)'/.exec(message)?.[1];
  if (!unknown) return message;
  const exec = cliInvocation();
  const usage = rootCommand === 'db' && unknown === 'migrate'
    ? `call db_migrate '{"sql":"CREATE TABLE raw_items (id INTEGER PRIMARY KEY)"}'`
    : unknown === rootCommand ? UNKNOWN_COMMAND_HINTS.get(unknown) : undefined;
  if (usage) return `${message.trimEnd()}\nRun \`${exec} ${usage}\`.\n`;
  if (PUBLIC_TOOL_NAMES.has(unknown)) {
    return `${message.trimEnd()}\nUse \`${exec} call ${unknown}\` to call this tool. Run \`${exec} catalog ${unknown}\` for its arguments.\n`;
  }
  return message;
}

/** Register the no-op flag without taking it from a child that uses it for confirmation. */
function acceptYes(command: Command): boolean {
  const childUsesYes = command.commands.map(acceptYes).some(Boolean);
  const usesYes = command.options.some(option => option.long === '--yes');
  if (!childUsesYes && !usesYes) command.addOption(new Option('--yes').hideHelp());
  return childUsesYes || usesYes;
}

export async function runCli(): Promise<void> {
  // Run a project's pinned CLI from its dependencies or npm's cache.
  const pinned = decidePin(process.cwd(), CLI_VERSION, process.argv, process.env);
  if (pinned.notice) process.stderr.write(pinned.notice + '\n');
  const npmLogs = !pinned.delegate && pinned.delegateVersion ? mkdtempSync(join(tmpdir(), 'somewhere-pin-')) : undefined;
  const invocation = pinned.delegate
    ? { command: process.execPath, args: [pinned.delegate] }
    : pinned.delegateVersion && pinnedNpx(pinned.delegateVersion, { logsDir: npmLogs });
  if (!invocation && pinned.delegateVersion) {
    if (npmLogs) rmSync(npmLogs, { recursive: true, force: true });
    process.stderr.write(`Could not find npx. Run npx -y @somewhere-cloud/cli@${pinned.delegateVersion} with this command.\n`);
    process.exitCode = 1;
    return;
  }
  if (invocation) {
    // The recorded CLI may be too old to say this itself.
    const newer = appCliNotice(process.cwd(), CLI_VERSION, cachedLatestVersion());
    if (newer) process.stderr.write(newer + '\n');
    const run = (call: { command: string; args: string[] }) => spawnSync(call.command, [...call.args, ...process.argv.slice(2)], {
      stdio: 'inherit',
      env: { ...process.env, [PINNED_CHILD_ENV]: '1' },
    });
    let child = run(invocation);
    let retried = false;
    // npm can trust a cached version list from before the pin was published and answer ETARGET
    // without asking the registry. Nothing ran then: ask the registry once.
    if (npmLogs && pinned.delegateVersion && child.status !== 0 && npmVersionNotFound(npmLogs, pinned.delegateVersion)) {
      const online = pinnedNpx(pinned.delegateVersion, { offline: false });
      if (online) {
        process.stderr.write(`npm’s cached version list predates somewhere CLI ${pinned.delegateVersion}; fetching it from the registry.\n`);
        child = run(online);
        retried = true;
      }
    }
    // Keep npm's log only when its own error message points the user at it.
    if (npmLogs && (retried || !npmReportedError(npmLogs))) rmSync(npmLogs, { recursive: true, force: true });
    if (child.error) {
      process.stderr.write(`Could not start the pinned CLI: ${child.error.message}\n`);
      process.exitCode = 1;
      return;
    }
    if (child.signal) process.kill(process.pid, child.signal);
    process.exit(child.status ?? 1);
  }

  // First, before any command, help, version or usage error can run: remove a run
  // record an older CLI may have filled with argument values.
  removeStaleRunRecord();

  const pkg = JSON.parse(
    readFileSync(join(CLI_PACKAGE_ROOT, 'package.json'), 'utf8'),
  ) as { version: string };

  installFetchTrace();
  const program = new Command()
    .name(cliInvocation())
    .description(`CLI for somewhere.cloud. Run ${cliInvocation()} init first, then read generated AGENTS.md: call shapes and access patterns for a typical app; docs are for exceptions.`)
    .version(pkg.version);
  program.configureOutput({
    outputError: (message, write) => write(unknownCommandHint(message, program.args[0])),
  });

  recordLastRun(pkg.version);
  const jsonOutputRequested = process.argv.includes('--json');
  setJsonOutputMode(jsonOutputRequested);

  // Local repro capture: typed fields of the failure plus registered command names
  // only. The support group's own failures never replace the record it reports on.
  const startedAt = Date.now();
  let commandNames: string[] = [];
  program.hook('preAction', (_self, action) => {
    noteLastRunCommand(action);
    const names: string[] = [];
    for (let at: Command | null = action; at && at.parent; at = at.parent) names.unshift(at.name());
    commandNames = names;
    configureContractWarning(names[0] ?? '', API_BASE_URL);
  });
  setFailureHook((cause) => {
    const command = commandPath(commandNames);
    if (command?.split(' ')[0] === 'support') return;
    writeLastError(buildRecord(cause, { cliVersion: pkg.version, command, projectId: loadProjectConfig()?.project_id, startedAt }));
  });

  // First output of every interactive command — see lib/startup-notice.ts.
  const notice = startupNotice(pkg.version, {
    isTTY: Boolean(process.stdout.isTTY),
    jsonOutput: jsonOutputRequested,
    passThrough: false,
  });
  if (notice) process.stderr.write(notice + '\n');
  if (jsonOutputRequested) {
    program.exitOverride();
    program.configureOutput({ writeErr: () => {} });
  }

  registerAuth(program);
  registerLogins(program);
  registerInit(program);
  registerLink(program);
  registerProject(program);
  registerDeploy(program);
  registerDeploys(program);
  registerPrivacy(program);
  registerPull(program);
  registerTypecheck(program);
  registerLint(program);
  registerHooks(program);
  registerPromote(program);
  registerRollback(program);
  registerRestore(program);
  registerDb(program);
  registerGroups(program);
  registerPostgres(program);
  registerDocs(program);
  registerAdvisor(program);
  registerCatalog(program);
  registerLogs(program);
  registerErrors(program);
  registerEnv(program);
  registerRun(program);
  registerStatus(program);
  registerOpen(program);
  registerClaim(program);
  registerDev(program);
  registerPreview(program);
  registerBrowser(program);
  registerVerify(program);
  registerTestUsers(program);
  registerTest(program);
  registerData(program);
  registerSupport(program);
  registerCheck(program);
  registerApi(program);
  registerFs(program);
  registerMcp(program);
  registerUpdate(program);
  registerUpgrade(program);
  registerCall(program);
  registerTasks(program);
  registerFeedback(program);
  registerGrep(program);
  registerUsage(program);
  registerGit(program);
  registerCron(program);
  registerEmail(program);
  registerSkills(program);
  registerAi(program);
  program.commands.forEach(acceptYes);

  // Configure only the root after registration: command help keeps its full contract.
  program.configureHelp({
    subcommandDescription: (command) => command.summary() || helpSummary(command.description()),
  });
  program.addHelpText('after', `\nRun ${cliInvocation()} <command> --help for full command details.`);

  // User-notification pipeline (update-available, advisories, announcements…).
  // Centrally gated to interactive, non-CI, non-pass-through commands and emitted to
  // STDERR as a parting line AFTER the command, never stdout or agent output.
  // Fail-open: collectNotices swallows all errors.
  //
  // Do NOT await this before parsing — the once-a-day cache-refresh fetch would add
  // startup latency to every command. Kick it off, parse immediately; if it resolves
  // before the process exits (the common cache-hit path is instant) it prints on
  // exit, otherwise it silently lags to the next invocation.
  // A reader that closed stdout early (`somewhere docs | head -1`) is a local
  // closed pipe, not a failure of the command: stop quietly, as Unix tools do.
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') process.exit(0);
    throw err;
  });
  process.on('exit', () => printAppCliNotice(process.argv));
  collectNotices(process.argv)
    .then((notices) => {
      if (notices.length) process.on('exit', () => printExitNotices(notices));
    })
    .catch(() => {});
  try {
    const command = process.argv[2] || '';
    // file --version selects the deployed version.
    if (command === 'file') program.enablePositionalOptions();
    // Help, version and update never wait on, or fail because of, an API call.
    const skipRecovery = ['lint', 'upgrade', 'update', 'login', 'signup', 'logout', 'docs', 'help', '--help', '-h', '--version', '-V'].includes(command);
    const replacesCredential = command === 'auth' && ['login', 'set'].includes(process.argv[3] || '');
    const recovery = skipRecovery || replacesCredential ? { kind: 'none' as const } : await recoverClaimHandoff();
    if (recovery.kind === 'recovered' && recovery.message) {
      if (jsonOutputRequested || command === 'file') console.error(recovery.message);
      else info(recovery.message);
    }
    if (recovery.kind === 'stale' && recovery.message) {
      if (jsonOutputRequested || command === 'file') console.error(recovery.message);
      else info(recovery.message);
    }
    if (recovery.kind === 'manual' && recovery.message && !['login', 'signup', 'logout', 'docs'].includes(command)) {
      throw new Error(recovery.message);
    }
    await program.parseAsync();
  } catch (err) {
    if (jsonOutputRequested && err instanceof CommanderError) {
      if (err.code !== 'commander.helpDisplayed' && err.code !== 'commander.version') {
        const message = unknownCommandHint(err.message, program.args[0]);
        printJsonError('USAGE_ERROR', stripAnsi(message.replace(/^error:\s*/i, '').trimEnd()));
        process.exitCode = err.exitCode || 1;
      }
    } else if (err instanceof Error) {
      error(err.message, err);
      process.exitCode = 1;
    } else {
      throw err;
    }
  }
}

if (import.meta.main) void runCli();

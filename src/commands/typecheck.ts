import { publicContractVerdict } from '../lib/platform-contract.js';
import { cliInvocation } from '../lib/cli-invocation.js';
import { roleMethodHints } from '../lib/role-method-hints.js';
import { Command, Option } from 'commander';
import chokidar from 'chokidar';
import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ora from '../lib/spinner.js';
import { announceDeployCheckFetch, runDeployCheck, type DeployCheckResult } from '../lib/deploy-check.js';
import { IGNORE } from '../lib/files.js';
import { AGENT_HOSTS, isAgentHost, runAgentHook } from '../lib/agent-hooks.js';
import { bold, dim, error, info, printJson, red, success, teal, warn } from '../lib/output.js';
import { announceNpxTypeScriptFetch, missingProjectDependencies, missingTypecheckDependenciesMessage, runTypecheck, typecheckCompilerSource, type TypecheckResult } from '../lib/typecheck.js';
import { lintProject } from '../lib/source-lint.js';
import { printLintFindings } from './lint.js';
import { reportUnseenFiles } from '../lib/unseen-files.js';
import { TYPECHECK_TYPESCRIPT_VERSION } from '../lib/typecheck-version.js';

export const MISSING_TSCONFIG_GUIDANCE =
  `No tsconfig.json here to typecheck against. Add a local tsconfig.json for a new app, or run \`${cliInvocation()} pull\` for an existing deployed app.`;

export function registerTypecheck(program: Command) {
  program
    .command('typecheck [dir]')
    .description(
      'Run the same local TypeScript check as deploy. Install project dependencies first. '
        + 'Use --project to check the whole project, or --deploy for the platform reference check on deployable files.',
    )
    .option('--json', 'Print typecheck and platform source findings as JSON')
    .option('--deploy', 'Only run the platform reference check on deployable files')
    .addOption(new Option('--project', 'Only check the project using its tsconfig.json and compiler').conflicts('deploy'))
    .option('--hook <host>', `With --deploy: run as an agent after-edit hook (${AGENT_HOSTS.join(', ')}), reading the host's event on stdin. Installed by \`${cliInvocation()} hooks install\``)
    .option('--watch', 'Keep running and re-check after each save while this command is open. It is not installed into your editor or agent; start it yourself. Never deploys or touches live data')
    .action(async (dirArg: string | undefined, opts) => {
      const dir = resolve(process.cwd(), dirArg ?? '.');
      for (const hint of roleMethodHints(dir)) console.error(hint);

      if (opts.hook !== undefined) {
        if (!opts.deploy || !isAgentHost(opts.hook)) {
          error(`--hook needs --deploy and one of: ${AGENT_HOSTS.join(', ')}.`);
          process.exit(1);
        }
        const stdin = await new Promise<string>((done) => {
          let text = '';
          process.stdin.setEncoding('utf8');
          process.stdin.on('data', (chunk) => (text += chunk));
          process.stdin.on('end', () => done(text));
          process.stdin.on('error', () => done(text));
        });
        const outcome = await runAgentHook(opts.hook, stdin, { check: runDeployCheck });
        if (outcome.stdout) process.stdout.write(outcome.stdout);
        if (outcome.stderr) process.stderr.write(outcome.stderr);
        process.exit(outcome.exitCode);
      }

      let deployFetchAnnounced = false;
      const announceDeployFetch = () => {
        if (deployFetchAnnounced) return;
        deployFetchAnnounced = true;
        announceDeployCheckFetch(dir);
      };

      if (opts.deploy) {
        const check = async () => {
          const result = await runDeployCheck(dir, announceDeployFetch);
          if (opts.json) printJson(result);
          else reportDeployCheck(result);
          return result;
        };
        if (opts.watch) return watchAndRun(dir, check);
        const result = await check();
        process.exit(result.ok ? 0 : 1);
      }

      if (!existsSync(join(dir, 'tsconfig.json'))) {
        const message = opts.project ? MISSING_TSCONFIG_GUIDANCE
          : `${MISSING_TSCONFIG_GUIDANCE} To run the platform reference check without a tsconfig, use \`${cliInvocation()} typecheck --deploy\`.`;
        if (opts.json) {
          printJson({
            ok: false,
            errors: [],
            via: typecheckCompilerSource(dir),
            raw: '',
            spawnError: message,
          });
          process.exit(1);
        }
        error(message);
        process.exit(1);
      }

      // Read-only: a project whose dependencies are missing is
      // not checked (tsc would report the missing tree as code errors), and the
      // command never installs them itself.
      // Fetching TypeScript with npx is a network step: say so (on stderr)
      // right before a check that will fetch it.
      let announced = false;
      const check = async () => {
        const projectVia = typecheckCompilerSource(dir);
        const refused: TypecheckResult | null = missingProjectDependencies(dir).length
          ? { ok: false, errors: [], via: projectVia, raw: '', spawnError: missingTypecheckDependenciesMessage() }
          : null;
        if (!refused && !announced && projectVia === 'npx') {
          announced = true;
          announceNpxTypeScriptFetch(TYPECHECK_TYPESCRIPT_VERSION);
        }
        const spinner = opts.json || refused || opts.watch ? null
          : ora('Checking project types...').start();
        const result = refused ?? await runTypecheck(dir, { deploy: !opts.project });
        spinner?.stop();
        const sourceLint = await lintProject(dir).then(report => ({
          ...report,
          // Both passes can report the same parser diagnostic. Keep it in the
          // failed typecheck and leave independent lint findings visible.
          findings: report.findings.filter(finding => finding.rule !== 'somewhere/schema-declaration'
            || !result.errors.some(error => error.code === 'SCHEMA_DECLARATION_INVALID'
              && error.file === finding.file
              && (error.message.includes(finding.message) || result.raw.includes(finding.message)))),
        })).catch((failure: unknown) => ({
          ok: false as const,
          error: failure instanceof Error ? failure.message : String(failure),
        }));
        // Equality-only data filters fail every time they run, so typecheck fails on them too.
        const refusedFilters = 'error' in sourceLint ? 0 : sourceLint.findings.filter((finding) => finding.rule === 'somewhere/data-filter').length;
        if (refusedFilters) result.ok = false;
        // What deploy refuses from the source alone, in its words, before it changes anything.
        const refusal = 'error' in sourceLint ? null : sourceLint.deploy_refusal;
        if (refusal) result.ok = false;
        if (opts.json) {
          const lintOutput = 'error' in sourceLint ? sourceLint : { ...sourceLint, contract: publicContractVerdict(sourceLint.contract) };
          printJson({ ...result, contract: publicContractVerdict(result.contract), sourceLint: lintOutput });
        }
        else {
          // --project checks more files than a deploy does.
          reportTypecheck(result, { sameAsDeploy: !opts.project });
          if ('error' in sourceLint) warn(`Source lint failed: ${sourceLint.error}`);
          else printLintFindings(sourceLint, result.errors.some(error => error.code === 'SCHEMA_DECLARATION_INVALID'));
          if (refusedFilters) error(`${refusedFilters} data filter${refusedFilters === 1 ? '' : 's'} the platform refuses live (somewhere/data-filter above).`);
          if (refusal) {
            error(`\`${cliInvocation()} deploy\` refuses this source before it changes anything (${refusal.code}):`);
            console.log(`  ${teal(refusal.file)}:${refusal.line} ${refusal.message}`);
          }
        }
        return result;
      };
      if (opts.watch) return watchAndRun(dir, check);
      const result = await check();
      process.exit(result.ok ? 0 : 1);
    });
}

/** Print the local TypeScript check verdict. */
export function reportTypecheck(result: TypecheckResult, options: { sameAsDeploy?: boolean } = {}): void {
  // An unknown platform contract is said once, never presented as a match.
  if (result.contract?.status === 'unknown') {
    const version = result.contract.cli?.version;
    info(dim(`Using bundled platform rules${version === undefined ? '' : ` (contract ${version})`}. Deploy checks against the platform.`));
  }
  if (result.spawnError) {
    // A refusal (missing type packages) or a stopped run says what happened in
    // its own words; the install hint is only for a compiler that could not start.
    const couldNotStart = /ENOENT|EACCES|not found/i.test(result.spawnError);
    error(couldNotStart ? `Could not run the typechecker: ${result.spawnError}` : result.spawnError);
    if (couldNotStart) info(dim('Install TypeScript (`npm i -D typescript`) or ensure `npx` is on PATH.'));
    return;
  }

  if (result.ok) {
    success(`Typecheck clean ${dim(`(via ${result.via} tsc)`)}.${options.sameAsDeploy ? ` \`${cliInvocation()} deploy\` runs this same check before it uploads.` : ''}`);
    return;
  }

  if (result.errors.length === 0) {
    // tsc failed but we couldn't parse structured diagnostics — show raw.
    error('Typecheck failed.');
    if (result.raw.trim()) console.error(result.raw.trim());
    return;
  }

  const undefinedSymbols = result.errors.filter((e) => e.code === 'TS2304');
  const n = result.errors.length;
  error(
    `${bold(String(n))} type error${n === 1 ? '' : 's'} ${dim(`(via ${result.via} tsc)`)} — exit 1. \`${cliInvocation()} deploy\` stops before upload.`,
  );
  if (undefinedSymbols.length) {
    warn(
      `${undefinedSymbols.length} undefined symbol${undefinedSymbols.length === 1 ? '' : 's'} (likely a dropped import) — exactly the bug that 500s production.`,
    );
  }
  console.log('');
  for (const e of result.errors) {
    const loc = `${teal(e.file)}:${e.line}:${e.column}`;
    const tag = e.code === 'TS2304' ? red(e.code) : dim(e.code);
    console.log(`  ${loc} ${tag} ${e.message}`);
  }
  console.log('');
}

/** Print the deploy reference check's verdict. */
export function reportDeployCheck(result: DeployCheckResult, label = 'Deploy check'): void {
  if (result.error) {
    error(`Could not run the deploy check (TypeScript ${result.typescript}): ${result.error}`);
    return;
  }
  if (result.ok) {
    success(`${label} clean ${dim(`(${result.checkedFiles} file${result.checkedFiles === 1 ? '' : 's'}, TypeScript ${result.typescript})`)}.`);
    return;
  }
  const references = result.findings.filter((f) => f.kind === 'reference').length;
  const n = result.findings.length;
  error(
    `${bold(String(n))} deploy finding${n === 1 ? '' : 's'} ${dim(`(TypeScript ${result.typescript})`)} — ` +
      `fix these before running \`${cliInvocation()} deploy-check\`${references ? `. Found ${references} undefined name${references === 1 ? '' : 's'}` : ''}.`,
  );
  console.log('');
  for (const f of result.findings) {
    const tag = f.kind === 'reference' ? red(f.code) : dim(f.code);
    console.log(`  ${teal(f.file)}:${f.line}:${f.column} ${tag} ${f.message}`);
  }
  console.log('');
}

const WATCH_DEBOUNCE_MS = 300;

/**
 * Run `check` once file watching is ready, then after each burst of saved edits.
 * One run at a time: edits during a run trigger exactly one more run afterwards.
 */
function watchAndRun(dir: string, check: () => Promise<unknown>): void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let again = false;
  const run = async () => {
    if (running) { again = true; return; }
    running = true;
    try {
      await check();
    } catch (failure) {
      // One failed check (a save mid-rename, an unreadable file) is reported;
      // the watcher keeps going and the next save checks again.
      error(`Check failed: ${failure instanceof Error ? failure.message : String(failure)}`, failure);
    } finally {
      running = false;
    }
    if (again) { again = false; void run(); }
  };
  const ignored = (path: string) => {
    const rel = relative(dir, path);
    if (!rel || rel.startsWith('..')) return false;
    // Dot paths hold the checks' own temporary files; __somewhere_* are the
    // editor declarations plain typecheck regenerates. Neither is an edit.
    return rel.split(/[\\/]/).some((seg) => IGNORE.has(seg) || seg.startsWith('.') || seg.startsWith('__somewhere_'));
  };
  const watcher = chokidar.watch(dir, { ignoreInitial: true, ignored });
  watcher.on('all', () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void run(), WATCH_DEBOUNCE_MS);
  }).on('ready', () => {
    reportUnseenFiles(watcher, dir, ignored);
    void run();
  });
  // Ctrl-C with no check running exits here. A check in flight is stopped by
  // its own runner first (its tree, then its temporary files), which exits 130.
  process.once('SIGINT', () => { if (!running) process.exit(130); });
  info(dim(`Watching ${dir} — checks re-run after each save while this command runs. Ctrl-C to stop.`));
}

import { Command } from 'commander';
import { ApiClient } from '../lib/client.js';
import { getToken, loadProjectConfig } from '../lib/config.js';
import { printJsonLine } from '../lib/output.js';
import { unlinkedFolderHint } from '../lib/link-hint.js';
import { prepareRunner, runTests } from '../lib/test-run.js';
import { mark, markProcessStart } from '../lib/test-timeline.js';
import { referenceCheckNote } from '../lib/reference-check-note.js';
import { checksJsonReport, deployChecksSummary, formatChecksReport, partialCheckUnavailable, runChecksNow, type AccessCheck } from '../lib/deploy-checks.js';
import { checkSummaryExitCode } from '../lib/check-summary.js';
import { accessCheckNow, accessGrid, accessOnly, accessSummary, formatAccessReport } from '../lib/access-grid.js';
import { describeScriptResults, expandScriptFolders, hasSpecFiles, isScript, lastFailedScripts, listScripts, recordScriptResults, runScripts, scriptBrowserEnv } from '../lib/test-scripts.js';
import { TEST_PREVIEW_ENV } from '../lib/test-preview-env.js';

export function registerTest(program: Command): void {
  program.command('test [files...]')
    .description("Run the deployed app's checks: your check lists in checks/*.json (requests as named test users the platform makes), saved browser flows, and the platform's own access and page checks. Prints PASS or FAIL per step with the request ID. A named file runs that script; a named folder runs every .mjs and .cjs script in it.")
    .option('--preview', 'Test this folder\'s open preview (its own users, data copy and captured mail), pinned to the version saved when the run starts. Production is never touched.')
    .option('--workers <count>', 'Parallel workers', '5')
    .option('--again', 'Start a fresh run of the checks on the live release instead of reading the result of the last deploy\'s run')
    .option('--only <check>', 'Run just access, crawl, or one saved check, e.g. checks/add-note.json. --only access prints, per declared table, what a signed-in stranger and a signed-out visitor could read, create, update and delete against the schema; it reads the live release\'s after-deploy run unless --again')
    .option('--failed', 'Rerun what failed last time: each failed tests/*.mjs or *.cjs script, all its checks (specs: only the failed tests)')
    .option('--fail-fast', 'Stop app-check scripts at their first failed check')
    .option('--grep <name>', 'Filter test names (subset)')
    .option('--url <url>', 'Unsupported in phase 1')
    .option('--phone', 'Run every test again in a 390x844 phone viewport ([phone] in results)')
    .option('--json', 'Print structured results')
    .option('--verbose', 'Also print where the full result file is when everything passed')
    .addHelpText('after', '\nWrite what to prove as a check list in checks/<name>.json: {"users": ["alice", "bob"], "steps": [{"as": "bob", "delete": "/api/tasks/{task}", "expect": 403}]}. The platform runs every checks/*.json after each deploy and `somewhere test` reads the latest result; --again starts a fresh run and --only checks/<name>.json runs one. See somewhere docs test. The last line of a platform run is JSON with outcome and counts.\n')
    .action(async (named: string[], opts: { workers: string; again?: boolean; only?: string; failed?: boolean; failFast?: boolean; grep?: string; url?: string; json?: boolean; phone?: boolean; preview?: boolean; verbose?: boolean }) => {
      markProcessStart('cli');
      mark('cli:action');
      if (opts.url) throw new Error('--url is unsupported: tests use the linked project canonical production origin only.');
      if (!/^[1-9]\d*$/.test(opts.workers)) throw new Error('--workers must be a positive integer');
      const root = process.cwd();
      const files = expandScriptFolders(root, named);
      const projectId = loadProjectConfig()?.project_id;
      if (!projectId) throw new Error('Run somewhere test from a linked project folder.' + unlinkedFolderHint());
      if (opts.only !== undefined && (files.length || opts.preview || opts.failed)) {
        throw new Error('--only runs a single part of the hosted smoke check. Use it without file arguments, --preview, or --failed.');
      }
      if (opts.only !== undefined && opts.only !== 'access' && opts.only !== 'crawl' && !/^checks\/[^/\\\x00-\x1f\x7f]+\.json$/.test(opts.only)) {
        throw new Error('Choose --only access, --only crawl, or a saved check path like --only checks/add-note.json.');
      }
      // No file, no specs, no preview: the platform runs the live release's checks in its own browser.
      if (opts.only !== undefined || (!files.length && !opts.preview && !opts.failed && !hasSpecFiles(root))) {
        const unsupported = [opts.phone && '--phone', opts.grep && '--grep', opts.workers !== '5' && '--workers', opts.failFast && '--fail-fast'].filter(Boolean);
        if (unsupported.length) throw new Error(`${unsupported.join(', ')} apply to Playwright specs and scripts; the platform runs checks/*.json as saved.`);
        if (opts.only === 'access') {
          let result: Awaited<ReturnType<typeof accessCheckNow>>;
          try {
            result = await accessCheckNow(new ApiClient(getToken(), projectId), projectId, { again: opts.again === true });
          } catch (cause) {
            const sentence = cause instanceof Error ? cause.message : 'The platform could not start the access check.';
            result = { check: partialCheckUnavailable('access', sentence), source: opts.again ? 'run_now' : 'after_deploy' };
          }
          mark('cli:exit');
          if (opts.json) printJsonLine({ ...checksJsonReport(accessOnly(result.check)), access: accessGrid(result.check, result.source) });
          else process.stdout.write(formatAccessReport(result.check, result.source).join('\n') + '\n');
          process.exitCode = checkSummaryExitCode(accessSummary(result.check));
          return;
        }
        let check: AccessCheck | null;
        try {
          check = await runChecksNow(new ApiClient(getToken(), projectId), projectId, { again: opts.again === true, only: opts.only });
        } catch (cause) {
          const sentence = cause instanceof Error ? cause.message : 'The platform could not start the checks.';
          check = opts.only ? partialCheckUnavailable(opts.only, sentence) : { status: 'unavailable', sentence };
        }
        mark('cli:exit');
        const summary = deployChecksSummary(check);
        if (opts.json) printJsonLine(checksJsonReport(check));
        else process.stdout.write(formatChecksReport(check).join('\n') + '\n');
        process.exitCode = checkSummaryExitCode(summary);
        return;
      }
      // The last deploy's background reference check: one line when it is not clean, printed as soon as it is read.
      // Production runs only (a preview has its own saved version). The read takes about a second, so the tests do not
      // wait for it; the results do.
      const note = (opts.preview ? Promise.resolve(null) : referenceCheckNote(() => new ApiClient(getToken()), projectId))
        .then((line) => { if (line) process.stderr.write(line + '\n'); });
      // No specs: the project's tests are ordinary scripts, each its own verdict.
      if (files.length ? files.every(isScript) : !hasSpecFiles(root)) {
        const unsupported = [opts.phone && '--phone', opts.grep && '--grep', opts.workers !== '5' && '--workers'].filter(Boolean);
        if (unsupported.length) throw new Error(`Only Playwright specs (tests/**/*.spec.ts) support ${unsupported.join(', ')}. A test script chooses its own checks.`);
        const scripts = opts.failed ? lastFailedScripts(root) : listScripts(root, files);
        if (opts.failed && !scripts.length) throw new Error('No failed scripts are recorded from the last run here; run somewhere test.');
        if (opts.failFast) process.env.SW_TEST_FAIL_FAST = '1';
        // A script tests the preview when SOMEWHERE_TEST_PREVIEW=1, which openTestApp() reads.
        const env = scriptBrowserEnv(root);
        const results = await runScripts(root, scripts, [], opts.preview ? { ...env, [TEST_PREVIEW_ENV]: '1' } : env);
        await note;
        if (results.length) recordScriptResults(root, results, Boolean(opts.failed));
        mark('cli:exit');
        const failed = results.filter((result) => !result.ok).length;
        if (opts.json) printJsonLine({ passed: results.length - failed, failed, scripts: results });
        else process.stdout.write('\n' + describeScriptResults(results, { verbose: Boolean(opts.verbose) }).join('\n') + '\n');
        process.exitCode = failed || !results.length ? 1 : 0;
        return;
      }
      if (opts.failFast) throw new Error('--fail-fast applies to app-check scripts (tests/*.mjs or *.cjs).');
      // A preview run carries only the preview's own credential: your sign-in is not read at all.
      const outcome = await runTests({ root, ...(opts.preview ? {} : { client: new ApiClient(getToken(), projectId) }), projectId, prepared: prepareRunner(root), options: { ...opts, files } });
      await note;
      mark('cli:exit');
      process.exitCode = outcome.exitCode;
    });
}

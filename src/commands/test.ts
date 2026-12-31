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
import { describeScriptResults, expandScriptFolders, hasSpecFiles, isScript, lastFailedScripts, lastRunWasScripts, describeTimes, listScripts, recordScriptResults, runScripts, scriptBrowserEnv, SCRIPTS_AT_ONCE } from '../lib/test-scripts.js';
import { TEST_PREVIEW_ENV } from '../lib/test-preview-env.js';

export function registerTest(program: Command): void {
  program.command('test [files...]')
    .description("Run app checks. The default target is the live app. Without file arguments, Playwright specs take priority over hosted checks. A named file runs that script and a named folder runs its .mjs and .cjs scripts.")
    .option('--preview', 'Target this folder\'s open preview. With no filename, run Playwright specs if present, otherwise test scripts. Hosted check lists are skipped. Hard-coded URLs and external services can still receive real requests.')
    .option('--workers <count>', `Tests to run at once: Playwright specs default to 5, test scripts to ${SCRIPTS_AT_ONCE}, or 1 with --preview or --failed; 1 runs them one after another. Users made by newUser() count toward the limit on an app\'s live test users, shared by all runs; preview users do not.`)
    .option('--again', 'Start fresh hosted checks on the live release, even when saved results are available.')
    .option('--only <check>', 'Run access, crawl, or one saved list such as checks/add-note.json. --only access shows what a signed-in stranger and a signed-out visitor can do on each declared table. It uses a complete saved access result when available, or runs the access check now. --again always requests a fresh check.')
    .option('--failed', 'Rerun failed scripts on the same target. Add --preview for preview failures. Name files to narrow the rerun. Playwright specs rerun only failed tests.')
    .option('--fail-fast', 'Stop app-check scripts at their first failed check')
    .option('--grep <name>', 'Filter test names (subset)')
    .option('--url <url>', 'Unsupported in phase 1')
    .option('--phone', 'Run every test again in a 390x844 phone viewport ([phone] in results)')
    .option('--json', 'Print structured results')
    .option('--verbose', 'Also print where the full result file is when everything passed')
    .addHelpText('after', '\nWrite what to prove as a check list in checks/<name>.json: {"users": ["alice", "bob"], "steps": [{"as": "bob", "delete": "/api/tasks/{task}", "expect": 403}]}. Hosted checks can run now when results are missing or a list was skipped after deploy. This can write live data and run schedules. To inspect saved results only, read access_check in GET /v1/deploy/log?project_id=<id>. Use --only checks/<name>.json to run one list. See somewhere docs test. The last line of a platform run is JSON with outcome and counts.\n')
    .action(async (named: string[], opts: { workers?: string; again?: boolean; only?: string; failed?: boolean; failFast?: boolean; grep?: string; url?: string; json?: boolean; phone?: boolean; preview?: boolean; verbose?: boolean }) => {
      markProcessStart('cli');
      mark('cli:action');
      if (opts.url) throw new Error('--url is unsupported: tests use the linked project canonical production origin only.');
      if (opts.workers !== undefined && !/^[1-9]\d*$/.test(opts.workers)) throw new Error('--workers must be a positive integer');
      const root = process.cwd();
      const files = expandScriptFolders(root, named);
      if (named.length && !files.length) throw new Error('No .mjs or .cjs scripts in the selected folders. No tests ran.');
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
        const unsupported = [opts.phone && '--phone', opts.grep && '--grep', (opts.workers ?? '5') !== '5' && '--workers', opts.failFast && '--fail-fast'].filter(Boolean);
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
      const useScripts = files.length ? files.every(isScript) : (opts.failed && lastRunWasScripts(root)) || !hasSpecFiles(root);
      const preview = Boolean(opts.preview || (useScripts && process.env[TEST_PREVIEW_ENV] === '1'));
      const scripts = !useScripts ? null : opts.failed
        ? lastFailedScripts(root, projectId, preview, files)
        : listScripts(root, files);
      // The last deploy's background reference check: one line when it is not clean, printed as soon as it is read.
      // Production runs only (a preview has its own saved version). The read takes about a second, so the tests do not
      // wait for it; the results do.
      const note = (preview ? Promise.resolve(null) : referenceCheckNote(() => new ApiClient(getToken()), projectId))
        .then((line) => { if (line) process.stderr.write(line + '\n'); });
      if (scripts) {
        const unsupported = [opts.phone && '--phone', opts.grep && '--grep'].filter(Boolean);
        if (unsupported.length) throw new Error(`Only Playwright specs (tests/**/*.spec.ts) support ${unsupported.join(', ')}. A test script chooses its own checks.`);
        if (opts.failFast) process.env.SW_TEST_FAIL_FAST = '1';
        // A script tests the preview when SOMEWHERE_TEST_PREVIEW=1, which openTestApp() reads.
        const started = performance.now();
        const env = scriptBrowserEnv(root);
        const atOnce = Math.min(scripts.length, Number(opts.workers ?? (preview || opts.failed ? 1 : SCRIPTS_AT_ONCE)));
        const results = await runScripts(root, scripts, [], preview ? { ...env, [TEST_PREVIEW_ENV]: '1' } : env, atOnce);
        const totalMs = performance.now() - started;
        await note;
        if (results.length) recordScriptResults(root, results, Boolean(opts.failed), projectId);
        mark('cli:exit');
        const failed = results.filter((result) => !result.ok).length;
        if (opts.json) printJsonLine({ passed: results.length - failed, failed, scripts: results.map(({ preview: _preview, ...result }) => result) });
        else process.stdout.write('\n' + [...describeScriptResults(results, { verbose: Boolean(opts.verbose), atOnce }), ...describeTimes(results, totalMs, atOnce)].join('\n') + '\n');
        process.exitCode = failed || !results.length ? 1 : 0;
        return;
      }
      if (opts.failFast) throw new Error('--fail-fast applies to app-check scripts (tests/*.mjs or *.cjs).');
      // A preview run carries only the preview's own credential: your sign-in is not read at all.
      const outcome = await runTests({ root, ...(opts.preview ? {} : { client: new ApiClient(getToken(), projectId) }), projectId, prepared: prepareRunner(root), options: { ...opts, workers: opts.workers ?? '5', files } });
      await note;
      mark('cli:exit');
      process.exitCode = outcome.exitCode;
    });
}

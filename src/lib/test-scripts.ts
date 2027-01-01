import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { describeReport, TEST_COMMAND, type Leftover, type ReportCheck } from './test-report.js';
import { readHandOver, type StepTimes } from './test-left-behind.js';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { testImportEnv } from './test-run.js';
import { TEST_PREVIEW_ENV } from './test-preview-env.js';
import { cliConfigDir } from './config.js';

// `somewhere test <file>` (and --failed) for a project with no tests/**/*.spec.ts: run each named tests/*.mjs or
// tests/*.cjs script (an ordinary Playwright script) with node, a few side by side, with the
// project's Playwright and a browser it can launch, and report each script's result. A script is its own test:
// its exit code is the verdict.

/** Live test scripts that run at once unless --workers says otherwise. The limits are the platform's: an app has room for
 *  50 live test users, so four scripts fit while they make 12 each (runScripts covers the ones that make more), and 30
 *  server runs a minute, which app.deleteRow uses one of per row. */
export const SCRIPTS_AT_ONCE = 4;

export interface ScriptResult { script: string; ok: boolean; exitCode: number; ms: number; times?: StepTimes; reason: string | null; checks?: ReportCheck[]; resultFile?: string | null; leftBehind?: Leftover[]; browserCrashed?: boolean; preview?: boolean }

/** Chromium's own words when it cannot read its files (seen on macOS when the volume it is on is refused). */
const BROWSER_CRASH = /icudtl\.dat not found|GPU process isn't usable/;
export const BROWSER_CRASH_REASON = 'the browser could not read its own files ("icudtl.dat not found", "GPU process isn\'t usable") and closed. '
  + 'On macOS this is the disk-access permission for the volume it is on: give the app that runs this command access to removable volumes '
  + '(System Settings > Privacy & Security > Files and Folders), or start it as node node_modules/@somewhere-cloud/cli/bin/somewhere.js test.';

/** Whether a folder contains a Playwright spec, including in subfolders. */
export function hasSpecFiles(root: string, folder = 'tests'): boolean {
  const walk = (dir: string): boolean => {
    if (!existsSync(dir)) return false;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory() ? walk(path) : /\.spec\.ts$/.test(entry.name)) return true;
    }
    return false;
  };
  return walk(resolve(root, folder));
}

export const isScript = (file: string): boolean => /\.[cm]js$/.test(file);

/** Named files as given, with a named folder replaced by the .mjs and .cjs scripts directly in it, in name order:
 *  `somewhere test tests` (the starter's npm test) runs every test file without the shell expanding a wildcard. */
export function expandScriptFolders(root: string, files: string[]): string[] {
  return files.flatMap((file) => {
    const dir = resolve(root, file);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return [file];
    const scripts = readdirSync(dir).filter((name) => isScript(name) && statSync(join(dir, name)).isFile()).sort();
    if (scripts.length) return scripts.map((name) => join(file, name));
    if (!hasSpecFiles(root, file)) throw new Error(`No tests in ${file}. No tests ran.`);
    // Playwright treats arguments as regular expressions against absolute paths.
    // Match the literal directory including its separator, so checkout-old stays out.
    return ['^' + (dir + sep).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')];
  });
}

/** The scripts to run: the named ones, or every tests/*.mjs and tests/*.cjs, in name order. */
export function listScripts(root: string, files: string[]): string[] {
  if (files.length) return files.map((file) => relative(root, resolve(root, file)));
  const dir = join(root, 'tests');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => isScript(name) && statSync(join(dir, name)).isFile()).sort().map((name) => join('tests', name));
}

/** Playwright's own Chromium, which a script's plain chromium.launch() needs: used where it already is, otherwise
 *  installed once into the CLI cache. Returns the environment the scripts run with. A project without
 *  @playwright/test (the starter) runs its scripts as they are; a script that opens a page says what to install. */
export function scriptBrowserEnv(root: string): NodeJS.ProcessEnv {
  const require = createRequire(join(root, 'package.json'));
  let cli: string;
  try { cli = require.resolve('@playwright/test/cli'); }
  catch { return { ...process.env }; }
  const env: NodeJS.ProcessEnv = { ...process.env, PLAYWRIGHT_NO_COPY_PROMPT: '1' };
  const probe = spawnSync(process.execPath, ['-e', 'require(process.argv[1]).chromium.launch().then(b => b.close()).then(() => process.exit(0), () => process.exit(3))', require.resolve('@playwright/test')], { env, stdio: 'ignore' });
  if (probe.status === 0) return env;
  env.PLAYWRIGHT_BROWSERS_PATH ??= join(cliConfigDir(), 'cache', 'playwright');
  process.stderr.write('Installing Playwright Chromium in the CLI cache (once).\n');
  const install = spawnSync(process.execPath, [cli, 'install', 'chromium'], { stdio: 'inherit', env });
  if (install.status !== 0) throw new Error('Playwright Chromium installation failed');
  return env;
}

/** The line that says why a script failed: its first "FAIL ..." line, else its first error header, else the last line. */
export function failureReason(output: string): string | null {
  // A browser that could not read its own files says so in its own log lines; name that, not the error it caused later.
  if (BROWSER_CRASH.test(output)) return BROWSER_CRASH_REASON;
  // Node's own frames (a source line, its ^ marker, stack lines, the version footer, warnings) never name the reason.
  const frame = (line: string) => /^\s*\^+\s*$|^\s+at |^Node\.js v\d|node:internal|triggerUncaughtException|^\s*throw |^\(Use `node --trace-|^\s*Warning: |^Warning: /.test(line)
    || /^file:\/\/\S+:\d+$/.test(line.trim());
  const lines = output.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.trim() && !frame(line));
  const fail = lines.find((line) => /^(FAIL\b|✗|not ok\b)/.test(line.trimStart()));
  if (fail) return fail.trim().replace(/^(FAIL\b|✗|not ok\b)\s*/, '');
  // A passing check's own line never says why the script failed, even when its name contains "refused" or "Timeout".
  const detail = lines.filter((line) => !/^\s*(?:hint:|Usage details:|Platform bug reports:|PASS\b)/i.test(line));
  const error = detail.find((line) => /^\s*(?:[\w.]*Error|[\w.]*Exception)(?: \[[^\]]+\])?:/.test(line))
    ?? detail.find((line) => /(?:assert|Timeout|refused|ECONN|closed)/i.test(line));
  // Node stops a script (exit 13) whose top-level await never finishes. Its warning names the line; nothing else does.
  const unsettled = /Detected unsettled top-level await at \S*?([^/\s]+:\d+)/.exec(output);
  if (!error && unsettled) return `the script ended while still waiting at ${unsettled[1]}: that await never finished`;
  return (error ?? detail.at(-1) ?? null)?.trim().slice(0, 300) ?? null;
}

type Chunk = { text: string; to: NodeJS.WriteStream };

/** Run one script and return its result. `write` gets its output as it comes. */
async function runScript(root: string, script: string, index: number, extraArgs: string[], env: NodeJS.ProcessEnv, write: (chunk: Chunk) => void): Promise<{ result: ScriptResult; told: string[]; noRoom: boolean }> {
  const started = performance.now();
  let output = '';
  // A script using openAppTest hands its checks over here instead of printing its own summary, and either kit
  // hands over what its clean-up left behind.
  const handOver = join(root, '.somewhere', 'tests', `report-${index}.json`);
  mkdirSync(dirname(handOver), { recursive: true });
  rmSync(handOver, { force: true });
  // Playwright writes the browser's own log only under DEBUG=pw:browser. It is turned on so a browser that
  // dies can be named, and kept off the screen unless the person asked for it themselves.
  const askedForBrowserLog = /(^|,)\s*(pw:browser|pw:\*|\*)\s*(,|$)/.test(env.DEBUG ?? '');
  const childEnv = { ...env, SW_TEST_REPORT: handOver, DEBUG: askedForBrowserLog ? env.DEBUG : [env.DEBUG, 'pw:browser'].filter(Boolean).join(',') };
  const child = spawn(process.execPath, [script, ...extraArgs], { cwd: root, env: childEnv, stdio: ['inherit', 'pipe', 'pipe'] });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let browserCrashed = false;
  const keep = (text: string, to: NodeJS.WriteStream) => { write({ text, to }); output = (output + text).slice(-20_000); };
  let partial = '';
  const stderrLines = (text: string, flush = false) => {
    const lines = (partial + text).split('\n');
    partial = flush ? '' : lines.pop() ?? '';
    for (const line of lines) {
      if (BROWSER_CRASH.test(line)) browserCrashed = true;
      if (!askedForBrowserLog && /\bpw:browser\b/.test(line)) continue;
      keep(line + '\n', process.stderr);
    }
  };
  child.stdout.on('data', (text: string) => keep(text, process.stdout));
  child.stderr.on('data', (text: string) => stderrLines(text));
  const exitCode = await new Promise<number>((done) => child.on('close', (code) => done(code ?? 1)));
  if (partial) stderrLines('', true);
  const report = readHandOver(handOver);
  rmSync(handOver, { force: true });
  return { told: report.told, noRoom: report.noRoom, result: { script, ok: exitCode === 0, exitCode, ms: Math.round(performance.now() - started), ...(report.times ? { times: report.times } : {}),
    reason: exitCode === 0 ? null : browserCrashed ? BROWSER_CRASH_REASON : failureReason(output),
    checks: report.checks, resultFile: report.resultFile ?? null, leftBehind: report.leftBehind, ...(browserCrashed ? { browserCrashed } : {}),
    // What the script says it tested; one that stopped before saying so tested what it was started for.
    ...(report.preview ?? env[TEST_PREVIEW_ENV] === '1' ? { preview: true } : {}) } };
}

/** The lines either kit prints to name the app it tests. */
const TARGET_LINE = /^Testing the (?:live app|preview) at .*\n/gm;

/** Run each script once, `atOnce` at a time, and return one result per script, in the order given. One at a time
 *  streams its output; side by side, a script's output is printed whole when it ends. */
export async function runScripts(root: string, scripts: string[], extraArgs: string[], env: NodeJS.ProcessEnv = scriptBrowserEnv(root), atOnce = 1): Promise<ScriptResult[]> {
  env = { ...testImportEnv(root, env) };
  const results: ScriptResult[] = [];
  const sideBySide = Math.min(atOnce, scripts.length) > 1;
  const seen = new Set<string>();
  const runAgain: number[] = [];
  const run = async (index: number, alone: boolean) => {
    const script = scripts[index];
    if (!existsSync(join(root, script))) { results[index] = { script, ok: false, exitCode: 1, ms: 0, reason: 'no such file' }; return; }
    if (!sideBySide) {
      process.stdout.write(`\n▶ ${script}\n`);
      const { result, told } = await runScript(root, script, index, extraArgs, env, ({ text, to }) => { to.write(text); });
      // Which app is tested is said once per run, not by every script.
      if (told.length) env.SW_TEST_TOLD = [env.SW_TEST_TOLD, ...told].filter(Boolean).join(',');
      results[index] = result;
      return;
    }
    process.stdout.write(`▶ ${script} started\n`);
    const chunks: Chunk[] = [];
    const { result, noRoom } = await runScript(root, script, index, extraArgs, env, (chunk) => {
      const last = chunks.at(-1);
      if (last?.to === chunk.to) last.text += chunk.text; else chunks.push(chunk);
    });
    // The scripts beside it held the app's live test users. Alone it has the room it has one after another; waiting
    // inside the script instead could leave two scripts waiting for each other's users.
    if (!result.ok && noRoom && !alone) {
      results[index] = result;
      runAgain.push(index);
      process.stdout.write(`▶ ${script} found no room for its test users beside the other scripts. It runs again when they have finished.\n`);
      return;
    }
    const before = alone ? results[index].leftBehind ?? [] : [];
    results[index] = { ...result, leftBehind: [...before, ...result.leftBehind ?? []] };
    process.stdout.write(`\n▶ ${script} ${result.ok ? 'passed' : 'failed'} in ${seconds(result.ms)}\n`);
    for (const { text, to } of chunks) {
      to.write(to === process.stdout ? text.replace(TARGET_LINE, (line) => (seen.has(line) ? '' : (seen.add(line), line))) : text);
    }
  };
  let next = 0;
  await Promise.all(Array.from({ length: sideBySide ? atOnce : 1 }, async () => { while (next < scripts.length) await run(next++, false); }));
  for (const index of runAgain) await run(index, true);
  return results;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** Where one script's time went, in words: "users made in 0.2 s, clean-up 5.1 s (4.4 s deleting rows, in 3 calls), the rest 1.7 s". */
function timeSpent({ ms, times }: ScriptResult): string {
  if (!times) return '';
  const { users, browser, email, cleanUp, rowDeletes, rowDeleteCalls = 0 } = times;
  const rest = ms - [users, browser, email, cleanUp].reduce<number>((sum, step) => sum + (step ?? 0), 0);
  return [
    users !== undefined && `users made in ${seconds(users)}`,
    browser !== undefined && `browser started in ${seconds(browser)}`,
    email !== undefined && `waiting for email ${seconds(email)}`,
    cleanUp !== undefined && `clean-up ${seconds(cleanUp)}${rowDeletes === undefined ? '' : ` (${seconds(rowDeletes)} deleting rows, in ${rowDeleteCalls} call${rowDeleteCalls === 1 ? '' : 's'})`}`,
    `the rest ${seconds(Math.max(0, rest))}`,
  ].filter(Boolean).join(', ');
}

/** The run's time, then each script's, slowest first. */
export function describeTimes(results: ScriptResult[], totalMs: number, atOnce: number): string[] {
  if (!results.length) return [];
  if (results.length === 1) { const spent = timeSpent(results[0]); return [`Time: ${seconds(totalMs)}${spent && `. The script took ${seconds(results[0].ms)}: ${spent}`}`]; }
  return [`Time: ${seconds(totalMs)} for ${results.length} scripts, ${atOnce > 1 ? `up to ${atOnce} at once` : 'one after another'}`,
    ...[...results].sort((a, b) => b.ms - a.ms).map((result) => { const spent = timeSpent(result); return `  ${result.script} ${seconds(result.ms)}${spent && `: ${spent}`}`; })];
}

/** The result for the whole run: every check that ran, failures first, one line each, then one summary line.
 *  A script that reports no checks (an ordinary script without openAppTest) counts as one check named by its file. */
export function describeScriptResults(results: ScriptResult[], options: { verbose?: boolean; atOnce?: number } = {}): string[] {
  if (!results.length) return [`No tests found: add a Playwright script as tests/<name>.mjs or .cjs, then run it with ${TEST_COMMAND} tests/<name>.mjs.`];
  const lines = describeReport(results.map((result) => {
    const checks = result.checks ?? [{ name: result.script, ok: result.ok, ...(result.ok ? {} : { error: result.reason ?? `exit ${result.exitCode}` }) }];
    // A script that failed after reporting only passes (it crashed after finish) still fails, by its own name;
    // so does one whose browser could not start, whatever its checks said.
    const crashed = !result.ok && (result.browserCrashed || !checks.some((check) => !check.ok));
    return { script: result.script, preview: result.preview, browserCrashed: result.browserCrashed, resultFile: result.resultFile ?? null, counted: result.checks !== undefined, leftBehind: result.leftBehind,
      checks: crashed ? [{ name: result.script, ok: false, error: result.reason ?? `exit ${result.exitCode}` }, ...checks] : checks };
  }), options);
  if (options.atOnce && options.atOnce > 1 && results.length > 1 && results.some((result) => !result.ok)) {
    lines.push('The scripts ran side by side. If they change the same data in the app, add --workers 1 to run them one after another.');
  }
  return lines;
}

const LAST = join('.somewhere', 'tests', 'scripts-last.json');

/** In a mixed project use the latest runner for an unqualified --failed.
 * Playwright writes results.json for both test and deploy --test. */
export function lastRunWasScripts(root: string): boolean {
  const scripts = statSync(join(root, LAST), { throwIfNoEntry: false });
  const specs = statSync(join(root, '.somewhere', 'tests', 'results.json'), { throwIfNoEntry: false });
  return Boolean(scripts && (!specs || scripts.mtimeMs > specs.mtimeMs));
}

function savedScripts(root: string, projectId: string): ScriptResult[] {
  const path = join(root, LAST);
  if (!existsSync(path)) return [];
  const saved = JSON.parse(readFileSync(path, 'utf8')) as { projectId?: string; results?: ScriptResult[] };
  return saved.projectId === projectId ? saved.results ?? [] : [];
}

/** Restrict the last run, never expand a named selection or switch targets. */
export function lastFailedScripts(root: string, projectId = '', preview = false, files: string[] = []): string[] {
  const selected = new Set(files.length ? listScripts(root, files) : []);
  const failed = savedScripts(root, projectId).filter((r) => !r.ok && (!selected.size || selected.has(r.script)));
  const matching = failed.filter((r) => Boolean(r.preview) === preview);
  if (matching.length) return matching.map((r) => r.script);
  if (failed.length) throw new Error(preview
    ? 'The selected failures were on the live app. No preview scripts ran.'
    : 'The selected failures were on the preview. Add --preview to rerun them. No live scripts ran.');
  throw new Error('No matching failed scripts for this project. Run the test file by name first.');
}

export function recordScriptResults(root: string, results: ScriptResult[], rerunOnly: boolean, projectId = ''): void {
  // A --failed run updates only the scripts it reran; every other script keeps its last result.
  const previous = rerunOnly ? savedScripts(root, projectId) : [];
  const merged = [...previous.filter((p) => !results.some((r) => r.script === p.script)), ...results];
  mkdirSync(join(root, '.somewhere', 'tests'), { recursive: true });
  writeFileSync(join(root, LAST), JSON.stringify({ projectId, finished: new Date().toISOString(), results: merged }, null, 2) + '\n');
}

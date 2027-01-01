import { explainReadRules } from './read-rule-hints.js';
import { CLI_PACKAGE_ROOT } from './package-root.js';
import { cliInvocation } from './cli-invocation.js';
/**
 * The "is this safe to deploy?" gate: run `tsc --noEmit` over a pulled tree
 * and surface file:line errors — especially TS2304 ("X is not defined"), the
 * dropped-import class that 500s production when nothing typechecks it.
 *
 * tsc resolution order (first that exists wins):
 *   1. the project's own node_modules/.bin/tsc (if they ran `npm install`)
 *   2. a pinned TypeScript version through npx (cached by npm)
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, relative } from 'node:path';
import { SCAFFOLD_TSCONFIG_FILENAME } from './scaffold.js';
import { TYPECHECK_TYPESCRIPT_VERSION } from './typecheck-version.js';
import { API_BASE_URL } from './client.js';
import { platformContractVerdict, type ContractVerdict } from './platform-contract.js';
import { prepareDeclaredData, type LocalDeclaredData } from './declared-data.js';
import { classifyKey, collectFiles, MAX_INLINE_DEPLOY_BYTES } from './files.js';
import { CLI_VERSION } from './version.js';

export interface TypeError {
  file: string;
  line: number;
  column: number;
  code: string; // e.g. "TS2304"
  message: string;
}

/**
 * Diagnostics about bare npm imports that can't be resolved LOCALLY but resolve
 * fine on deploy (esm.sh pins them from package.json). Reporting them would
 * drown the real "undefined symbol" signal and falsely fail clean code, so they
 * are dropped from the verdict:
 *   TS2307  Cannot find module 'X' or its corresponding type declarations
 *   TS7016  Could not find a declaration file for module 'X' (implicit any)
 *   TS2306  File is not a module
 *   TS2875  JSX runtime package can't be resolved locally
 * This is intentional and bounded: TS2304 (undefined name — the dropped-import
 * bug we're chasing) is NOT in this set and is always reported.
 */
const UNRESOLVED_DEP_CODES = new Set(['TS2307', 'TS7016', 'TS2306', 'TS2875']);

function isGeneratedApiImport(e: TypeError): boolean {
  return e.code === 'TS2307' && /^Cannot find module ['"]somewhere:api['"]/.test(e.message);
}

/** A bare npm specifier that resolves on deploy. A relative or absolute import
 *  ('./x', '../x', '/x') names a project file: when it is missing, the deploy
 *  is missing it too, so that diagnostic is a real error and is kept. */
function isUnresolvedBareImport(e: TypeError): boolean {
  if (!UNRESOLVED_DEP_CODES.has(e.code)) return false;
  const specifier = /['"]([^'"]+)['"]/.exec(e.message)?.[1];
  if (specifier === undefined) return true;
  if (specifier === 'somewhere:api') return isGeneratedApiImport(e);
  if (/^somewhere(?::data|:files|\/db)$/.test(specifier)) return false;
  return !/^(?:\.{1,2}(?:[\\/]|$)|[\\/]|[A-Za-z]:[\\/])/.test(specifier);
}

export interface TypecheckResult {
  /** true = no type errors. */
  ok: boolean;
  errors: TypeError[];
  /** How tsc was located, for a one-line "ran via …" note. */
  via: 'project' | 'npx';
  /** Raw combined stdout+stderr — shown when we couldn't parse structured errors. */
  raw: string;
  /** Set when tsc itself couldn't be run at all. */
  spawnError?: string;
  /** This CLI's consumer contract against the platform's last announced one. */
  contract?: ContractVerdict;
}

interface TscInvocation {
  command: string;
  args: string[];
  via: TypecheckResult['via'];
}

export function npxTscInvocation(
  platform: NodeJS.Platform = process.platform,
): TscInvocation {
  return {
    command: platform === 'win32' ? 'npx.cmd' : 'npx',
    args: ['-y', '-p', `typescript@${TYPECHECK_TYPESCRIPT_VERSION}`, 'tsc'],
    via: 'npx',
  };
}

/**
 * Load the pulled tree's project config explicitly. TypeScript 7 reports
 * TS5112 when source files are passed because that would ignore tsconfig.json;
 * this project-wide invocation needs neither source-file args nor
 * --ignoreConfig.
 */
export function typecheckArgs(prefixArgs: readonly string[] = []): string[] {
  return [
    ...prefixArgs,
    '--project',
    SCAFFOLD_TSCONFIG_FILENAME,
    '--noEmit',
    '--pretty',
    'false',
  ];
}

/** Prefer the project's compiler, otherwise ask npx for the pinned version. */
function resolveTsc(projectDir: string): TscInvocation {
  const projectBin = join(
    projectDir,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'tsc.cmd' : 'tsc',
  );
  if (existsSync(projectBin)) {
    return { command: projectBin, args: [], via: 'project' };
  }

  return npxTscInvocation();
}

/**
 * A type package declared in package.json but absent from node_modules is not a
 * mistake in the code — it is a tree that has not been installed yet. tsc has no
 * way to tell those apart, so the first check on a fresh pull failed with
 * TS2503 ("Cannot find namespace 'JSX'") and every agent lost a couple of
 * minutes installing by hand before re-running. Resolving the DECLARED packages
 * first makes the first check mean what it says.
 *
 * Deliberately narrow, so this can never mask a real bug:
 *   - only `@types/*` entries, only ones the project itself declares, only ones
 *     actually missing from node_modules. An UNDECLARED import still fails with
 *     its real diagnostic — that is the bug the gate exists to catch.
 *   - a warm tree plans nothing and spawns nothing.
 * Mirrors the prerequisite the platform's deploy-check container already
 * provides for the same tree.
 */
export interface DeclaredTypesPlan {
  /** Install specs (`@types/react@^18.3.0`) for declared-but-missing packages. */
  specs: string[];
  /** Bare package names, for messaging. */
  missing: string[];
}

export type TypePackageInstaller = (specs: string[], projectDir: string) => void;

function declaredDependencies(projectDir: string): Record<string, string> {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(join(projectDir, 'package.json'), 'utf8'));
  } catch {
    return {}; // no manifest, nothing declared
  }
  if (!manifest || typeof manifest !== 'object') return {};
  const record = manifest as Record<string, unknown>;
  const declared: Record<string, string> = Object.create(null);
  for (const field of ['dependencies', 'devDependencies']) {
    const group = record[field];
    if (!group || typeof group !== 'object') continue;
    for (const [name, range] of Object.entries(group as Record<string, unknown>)) {
      if (/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) && typeof range === 'string' && range) declared[name] = range;
    }
  }

  const optional = record.optionalDependencies;
  if (optional && typeof optional === 'object') {
    for (const name of Object.keys(optional)) delete declared[name];
  }
  return declared;
}

function dependencyInstalled(projectDir: string, name: string): boolean {
  // Check package manifests rather than resolving an entry point: type-only and
  // export-restricted packages have no public Node entry point. Walk up for workspace hoists.
  for (let dir = projectDir; ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'node_modules', name, 'package.json'))) return true;
    if (dirname(dir) === dir) return false;
  }
}

export function missingProjectDependencies(projectDir: string): string[] {
  return Object.keys(declaredDependencies(projectDir)).filter((name) => !dependencyInstalled(projectDir, name));
}

export const INSTALL_PROJECT_DEPENDENCIES = 'Run `npm install` in this directory, then try again.';

export function planDeclaredTypePackages(projectDir: string): DeclaredTypesPlan {
  const specs: string[] = [];
  const missing: string[] = [];
  for (const [name, range] of Object.entries(declaredDependencies(projectDir))) {
    if (!name.startsWith('@types/') || dependencyInstalled(projectDir, name)) continue;
    missing.push(name);
    // `name@range` is npm's spec form for a semver range, a file:/link: path,
    // and a git/URL range alike, so one shape covers every declaration.
    specs.push(`${name}@${range}`);
  }
  return { specs, missing };
}

/**
 * Resolve declared-but-missing type packages with a caller-supplied installer.
 * The CLI's own commands never install into a project (,
 * ): they refuse with missingTypePackagesMessage instead.
 * Fail-open: an installer that throws never blocks the check.
 */
export function ensureDeclaredTypePackages(
  projectDir: string,
  install: TypePackageInstaller,
): DeclaredTypesPlan & { installed: boolean } {
  const plan = planDeclaredTypePackages(projectDir);
  if (plan.specs.length === 0) return { ...plan, installed: false };
  try {
    install(plan.specs, projectDir);
    return { ...plan, installed: true };
  } catch {
    return { ...plan, installed: false };
  }
}

export function missingTypecheckDependenciesMessage(): string {
  return `Types were not checked because project dependencies are not installed. ${INSTALL_PROJECT_DEPENDENCIES}`;
}

/** Longest a typecheck child may run before it and its children are stopped.
 *  SOMEWHERE_TYPECHECK_TIMEOUT_MS overrides it. */
export function typecheckTimeoutMs(): number {
  const parsed = Number(process.env.SOMEWHERE_TYPECHECK_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 300_000;
}

export interface BoundedResult {
  code: number | null; out: string; stdout: string; error?: Error; timedOut: boolean;
  /** Set when a stopped run's process group still had members after the
   *  final wait: some of its processes may still be running. */
  stopIncomplete?: { pid: number };
}

/** Runs TypeScript with tsc command-line arguments in projectDir and answers as a tsc run would (exit code and
 *  output), in place of spawning tsc. For tools that check many projects in one process, such as the
 *  platform docs-example check; everything else about the check is unchanged. */
export type TypecheckCompiler = (args: string[], projectDir: string) => Promise<BoundedResult>;

/** How long a stopped child tree gets after TERM before KILL, and after KILL
 *  before the run is reported. */
const STOP_GRACE_MS = 2_000;

/**
 * Run a typecheck child (tsc, or npx fetching it) with a deadline.
 *
 * POSIX: the child leads its own process group. A timeout, Ctrl-C or TERM
 * sends TERM to that group, waits (bounded) for it to empty, sends KILL to
 * what remains, and waits (bounded) again. This reaches descendants that stay
 * in the group; one that moved to another group or session is not reached.
 * If the group still has members after the final wait, the run reports that
 * some processes may still be running instead of claiming they stopped.
 * The group is signalled only after a membership check and no timer outlives
 * the run, which narrows (does not eliminate) the chance of signalling a
 * recycled group id. Windows: `taskkill /T /F` (not exercised by this CLI's
 * tests). `onAbort` runs before the CLI exits on Ctrl-C/TERM, for the
 * caller's temporary files.
 */
export function runBounded(
  command: string,
  args: string[],
  cwd: string,
  options: { timeoutMs?: number; onAbort?: () => void } = {},
): Promise<BoundedResult> {
  const timeoutMs = options.timeoutMs ?? typecheckTimeoutMs();
  return new Promise((resolve) => {
    const posixGroup = process.platform !== 'win32';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], detached: posixGroup,
        // Windows: tsc.cmd / npx.cmd are batch shims, and since Node 18.20/20.12
        // (CVE-2024-27980) spawning a .cmd/.bat without a shell throws EINVAL.
        shell: /\.(cmd|bat)$/i.test(command),
      });
    } catch (err) {
      resolve({ code: null, out: '', stdout: '', error: err instanceof Error ? err : new Error(String(err)), timedOut: false });
      return;
    }
    let out = '', stdout = '', timedOut = false, closed = false, settled = false, aborting = false, stopping: Promise<boolean> | null = null, stopIncomplete = false;
    let closeCode: number | null = null, spawnError: Error | undefined;
    const pid = child.pid;
    const treeAlive = (): boolean => {
      if (!pid) return false;
      if (!posixGroup) return !closed;
      try { process.kill(-pid, 0); return true; }
      catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
    };
    const signalTree = (signal: NodeJS.Signals) => {
      if (!pid || !treeAlive()) return;
      if (posixGroup) {
        try { process.kill(-pid, signal); } catch { /* emptied meanwhile */ }
      } else {
        spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      }
    };
    const waitEmpty = async (ms: number): Promise<boolean> => {
      const until = Date.now() + ms;
      while (treeAlive() && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
      return !treeAlive();
    };
    /** Resolves false when the group still had members after the final wait. */
    const stopTree = (): Promise<boolean> => {
      stopping ??= (async () => {
        signalTree('SIGTERM');
        if (await waitEmpty(STOP_GRACE_MS)) return true;
        signalTree('SIGKILL');
        return waitEmpty(STOP_GRACE_MS);
      })();
      return stopping;
    };
    const finish = () => {
      // An interrupted run never reports: the CLI exits from onSignal once the
      // tree is stopped and temporary files are removed.
      if (settled || aborting) return;
      settled = true;
      clearTimeout(timer);
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
      resolve({ code: closeCode, out, stdout, timedOut, ...(spawnError ? { error: spawnError } : {}),
        ...(stopIncomplete && pid ? { stopIncomplete: { pid } } : {}) });
    };
    const onSignal = (exitCode: number) => {
      if (aborting) return;
      aborting = true;
      clearTimeout(timer);
      void stopTree().then((gone) => {
        if (!gone && pid) process.stderr.write(`${stopIncompleteMessage(pid)}\n`);
        try { options.onAbort?.(); } finally { process.exit(exitCode); }
      });
    };
    const onInt = () => onSignal(130);
    const onTerm = () => onSignal(143);
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    const timer = setTimeout(() => {
      timedOut = true;
      void stopTree().then(async (gone) => {
        stopIncomplete = !gone;
        // A descendant holding the output pipes can delay 'close'; the tree is
        // gone, so report after a bounded wait either way.
        const until = Date.now() + STOP_GRACE_MS;
        while (!closed && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
        finish();
      });
    }, timeoutMs);
    child.stdout?.on('data', (d: Buffer) => { out += d.toString(); stdout += d.toString(); });
    child.stderr?.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', (error: Error) => { spawnError = error; closed = true; if (!timedOut) finish(); });
    child.on('close', (code: number | null) => {
      closed = true;
      closeCode = code;
      // A timed-out run reports once its tree is stopped (above).
      if (!timedOut) finish();
    });
  });
}

/** Said instead of "stopped" when processes may have survived the stop. */
export function stopIncompleteMessage(pid: number): string {
  return `Some typecheck processes did not stop and may still be running (process group ${pid}); check with \`ps -g ${pid}\` and stop them if they are.`;
}

export function timedOutMessage(via: TscInvocation['via'], run?: Pick<BoundedResult, 'stopIncomplete'>): string {
  const seconds = Math.round(typecheckTimeoutMs() / 1000);
  const stopped = run?.stopIncomplete ? `was stopped, but ${stopIncompleteMessage(run.stopIncomplete.pid).replace(/^Some/, 'some')}` : 'was stopped.';
  return `The typecheck did not finish within ${seconds}s and ${stopped}${via === 'npx' ? ' (Fetching TypeScript with npx needs the npm registry.)' : ''} `
    + 'Set SOMEWHERE_TYPECHECK_TIMEOUT_MS to allow longer.';
}

/**
 * Parse tsc's default (non-pretty) diagnostic lines:
 *   path/to/file.ts(12,5): error TS2304: Cannot find name 'sanitizeForSpeech'.
 */
export function parseTscOutput(output: string): TypeError[] {
  const errors: TypeError[] = [];
  const re = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.+)$/;
  const lines = output.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const m = re.exec(line.trim());
    if (!m) {
      const last = errors[errors.length - 1];
      if (last && /^\s/.test(line)) {
        last.message = explainPageLimit(last.message, lines[index - 1] ?? '', line);
        if (/Did you mean to write ['"].+['"]\?$/.test(line.trim()) && !last.message.includes(line.trim())) last.message += `\n${line.trim()}`;
        for (const hint of diagnosticHints(line)) if (!last.message.includes(hint)) last.message += `\n${hint}`;
      }
      continue;
    }
    errors.push({
      file: m[1],
      line: Number(m[2]),
      column: Number(m[3]),
      code: m[4],
      message: m[5] + firstCause(lines, index),
    });
  }
  return errors;
}

/** The first cause tsc prints under the diagnostic at `index`: its indented lines while each nests
 * deeper than the last. Overload headings are left out (they repeat a whole signature), and so is a
 * list-limit mismatch, which explainPageLimit words instead. */
export function firstCause(lines: readonly string[], index: number): string {
  let cause = '';
  let depth = 0;
  for (let at = index + 1; at < lines.length && /^\s+\S/.test(lines[at]); at++) {
    const line = lines[at].trimEnd();
    if (/ gave the following error\.$/.test(line)) continue;
    const indent = line.search(/\S/);
    if (indent <= depth || explainPageLimit('', lines[at - 1], line)) break;
    cause += `\n${line}`;
    depth = indent;
  }
  return cause;
}

/** Recognize a generated table list overload whose limit is out of range and its
 * numeric limit diagnostic together. Every table's list() prints
 * `limit?: undefined; after?: string` there (`number` for an integer key),
 * whatever its access rule. Other overloads forbid limit too (e.g. auth
 * lookups); they have no `after`. */
export const PAGE_LIMIT_EXPLANATION =
  'A data list call reads at most 100 rows: limit must be a number from 1 to 100. Read further pages with { after: page.next } while page.has_more is true.';
export function explainPageLimit(message: string, overload: string, detail: string): string {
  if (message.includes(PAGE_LIMIT_EXPLANATION)
    || !/\blimit\?: undefined; after\?: (?:string|number)\b/.test(overload)
    || !/Type '(?:number|[\d.]+)' is not assignable to type 'undefined'\./.test(detail)) return message;
  return `${message} ${PAGE_LIMIT_EXPLANATION}`;
}

export function diagnosticHints(message: string): string[] {
  if (!/\b(?:SomewhereDb(?:Caller)?WriteIntent|__SomewhereDbIntentFor)\b/.test(message)) return [];
  return [`hint: Pass write intents as an array, e.g. sw.db.tx([{ op: "insert", table: "notes", values: { title } }]). For a separately declared array, use satisfies Parameters<typeof sw.db.tx>[0] to check the operation, table and columns where you declare it. An inline array or an explicit as const also preserves literal operation and table names. Use the type of sw.db.server.tx for server writes. ${cliInvocation()} docs sw.db --section swdbtxintents-all-or-nothing-composed-writes`];
}

/** Default checks skip foreign function directories. Explicit project checks cover the full tree. */
export function deployTypecheckExclusions(projectDir: string): string[] {
  return ['supabase/functions/', 'netlify/functions/', '.netlify/functions/', '.vercel/']
    .filter(path => existsSync(join(projectDir, path)));
}

/**
 * Run a typecheck against `projectDir`. Assumes a tsconfig.json is present
 * (pull scaffolds one); without it, tsc errors loudly and we surface that.
 */
export function runTypecheck(
  projectDir: string,
  options: { installTypePackages?: TypePackageInstaller | false; apiBase?: string; deploy?: boolean; publishedFiles?: readonly string[]; compiler?: TypecheckCompiler } = {},
): Promise<TypecheckResult> {
  // Contract drift is advisory; code diagnostics determine success.
  const contract = platformContractVerdict(options.apiBase ?? API_BASE_URL);
  const withContract = (result: TypecheckResult): TypecheckResult => ({ ...result, contract,
    errors: result.errors.map(error => ({ ...error, message: [error.message, ...diagnosticHints(`${error.code} ${error.message}`).filter(hint => !error.message.includes(hint))].join('\n') })),
  });
  let declaredData: LocalDeclaredData | undefined;
  try { declaredData = prepareDeclaredData(projectDir); }
  catch (error) {
    const raw = (error instanceof Error ? error.message : String(error)).replace(/^Invalid db\/schema\.ts:\s*/, '');
    const diagnostic = raw.replace(/^db\/schema\.ts(?: could not be read:|:)\s*|^db\/schema\.ts (?=line \d+:)/, '');
    const located = /^line (\d+):\s*([\s\S]*)$/.exec(diagnostic);
    const message = located?.[2] ?? diagnostic;
    return Promise.resolve(withContract({
      ok: false,
      errors: [{ file: 'db/schema.ts', line: located ? Number(located[1]) : 1, column: 1, code: 'SCHEMA_DECLARATION_INVALID', message }],
      via: typecheckCompilerSource(projectDir),
      raw,
    }));
  }
  // Only a caller-supplied installer resolves declared type packages; the
  // default never installs into the project.
  if (options.installTypePackages) {
    ensureDeclaredTypePackages(projectDir, options.installTypePackages);
  }
  const { command, args, via } = resolveTsc(projectDir);
  return runTypecheckWith(projectDir, command, args, via, declaredData, options.deploy === true, options.publishedFiles, options.compiler).then(withContract);
}

/** Announce, on stderr so JSON on stdout is untouched, that TypeScript is
 *  about to be fetched with npx: a network step that also writes npm's cache.
 *  The project's own dependencies are never installed. */
export function announceNpxTypeScriptFetch(version: string): void {
  process.stderr.write(`TypeScript is not installed in this project; fetching typescript@${version} with npx (needs the npm registry; npm keeps it in its cache). Nothing is installed into the project. To skip this fetch on every check: npm install -D typescript@${version}\n`);
}

/** How this project's typecheck will get its compiler: 'npx' means a
 *  network fetch of TypeScript, which commands announce before running. */
export function typecheckCompilerSource(projectDir: string): TscInvocation['via'] {
  return resolveTsc(projectDir).via;
}

async function runTypecheckWith(
  projectDir: string,
  command: string,
  args: string[],
  via: TscInvocation['via'],
  declaredData: LocalDeclaredData | undefined,
  deploy: boolean,
  publishedFiles: readonly string[] | undefined,
  compiler: TypecheckCompiler | undefined,
): Promise<TypecheckResult> {
  const tsc = (tscArgs: string[], options?: { onAbort?: () => void }) =>
    compiler ? compiler(tscArgs, projectDir) : runBounded(command, [...args, ...tscArgs], projectDir, options);
  // --pretty false → stable, parseable one-line diagnostics regardless of TTY.
  const fullArgs = typecheckArgs(args);
  let overlay: string | undefined;
  const foreignDirectories = deploy ? deployTypecheckExclusions(projectDir) : [];
  const viteClient = 'node_modules/vite/client.d.ts';
  const viteTypes = deploy && existsSync(join(projectDir, viteClient)) ? [viteClient] : [];
  // The deploy check with the project's own tsc remembers its last pass: when
  // no input it reads has changed since, the verdict is already known.
  const cache = deploy && via === 'project' ? join(projectDir, 'node_modules', '.cache', 'somewhere') : undefined;
  let passKey: string | undefined;
  if (deploy || declaredData) {
    // TypeScript resolves JSONC, inherited configs and explicit files itself.
    // For deploy, check the app and its functions and leave provider folders out.
    const config = await tsc(['--project', SCAFFOLD_TSCONFIG_FILENAME, '--showConfig']);
    if (config.timedOut) return { ok: false, errors: [], via, raw: config.out, spawnError: timedOutMessage(via, config) };
    if (config.error || config.code !== 0) {
      return { ok: false, errors: [], via, raw: config.out,
        ...(config.error ? { spawnError: config.error.message } : {}) };
    }
    try {
      const parsed = JSON.parse(config.stdout) as {
        files?: unknown;
        compilerOptions?: { allowJs?: boolean; checkJs?: boolean };
      };
      if (!Array.isArray(parsed.files) || !parsed.files.every((file): file is string => typeof file === 'string')) {
        throw new Error('TypeScript did not return the project file list.');
      }
      // The project's include list often covers src only. Add the functions
      // the deploy actually uploads, using their original paths for diagnostics.
      const allowJs = parsed.compilerOptions?.allowJs ?? parsed.compilerOptions?.checkJs;
      const script = allowJs ? /\.(?:[cm]?[jt]s|[jt]sx)$/i : /\.(?:[cm]?ts|tsx)$/i;
      const available = deploy
        ? publishedFiles ?? collectFiles(projectDir, { readBinary: false, inlineFileLimitBytes: MAX_INLINE_DEPLOY_BYTES }).published
        : [];
      const functions = available.filter(file => script.test(file) && classifyKey(file).kind === 'function');
      const files = [...new Set([
        ...[...parsed.files, ...functions].filter(file => !foreignDirectories.some(dir => file.replaceAll('\\', '/').replace(/^\.\//, '').startsWith(dir))),
        ...viteTypes,
        ...(declaredData ? [relative(projectDir, declaredData.declarationPath)] : []),
        ...(declaredData?.filesDeclarationPath ? [relative(projectDir, declaredData.filesDeclarationPath)] : []),
        ...(declaredData?.schemaPath ? [relative(projectDir, declaredData.schemaPath)] : []),
      ])];
      if (cache) {
        passKey = deployCheckInputKey(projectDir, config.stdout, files);
        if (readDeployCheckPass(cache) === passKey) {
          process.stderr.write('No file the type check reads changed since it last passed; types were not checked again.\n');
          return { ok: true, errors: [], via, raw: '' };
        }
      }
      if (declaredData || foreignDirectories.length || viteTypes.length || functions.length) {
        overlay = join(projectDir, `.__somewhere_typecheck_${randomUUID()}.json`);
        writeFileSync(overlay, JSON.stringify({ extends: './' + SCAFFOLD_TSCONFIG_FILENAME, files, include: [], exclude: [] }));
        fullArgs[args.length + 1] = relative(projectDir, overlay);
      }
    } catch (error) {
      if (overlay) rmSync(overlay, { force: true });
      return { ok: false, errors: [], via, raw: error instanceof Error ? error.message : String(error) };
    }
  }
  // TypeScript owns invalidation for source, config and dependency types. Use
  // its build info only for the shared deploy project check and installed tsc.
  if (cache) {
    try {
      mkdirSync(cache, { recursive: true });
      fullArgs.push('--incremental', '--tsBuildInfoFile', join(cache, 'deploy.tsbuildinfo'));
    } catch {
      // A read-only dependency directory still supports a full check.
    }
  }
  const cleanup = () => { if (overlay) rmSync(overlay, { force: true }); };

  const run = await tsc(fullArgs.slice(args.length), { onAbort: cleanup });
  cleanup();
  if (run.timedOut) return { ok: false, errors: [], via, raw: run.out, spawnError: timedOutMessage(via, run) };
  if (run.error) return { ok: false, errors: [], via, raw: run.out, spawnError: run.error.message };
  const allErrors = parseTscOutput(run.out);
  // Drop locally-unresolvable bare-import diagnostics (they resolve on
  // deploy via esm.sh) so they don't bury the real bugs. Undefined symbols
  // (TS2304) survive the filter.
  if (allErrors.some(isGeneratedApiImport)) {
    process.stderr.write('The somewhere:api import is checked at deploy, where its client is generated.\n');
  }
  const errors = allErrors.filter((e) => !isUnresolvedBareImport(e));
  if (declaredData?.tables) explainReadRules(projectDir, declaredData.tables, errors);
  // tsc exits non-zero whenever it emits diagnostics. If it failed but we
  // parsed NONE (a config/crash failure, not type errors), don't claim
  // "clean" — surface it via raw output so the user sees something's wrong.
  const unexplainedFailure = run.code !== 0 && allErrors.length === 0;
  const ok = errors.length === 0 && !unexplainedFailure;
  if (cache && passKey) writeDeployCheckPass(cache, ok ? passKey : undefined);
  return { ok, errors, via, raw: run.out };
}

const DEPLOY_CHECK_PASS = 'deploy-typecheck-pass';

/** Everything the deploy check reads, as one hash: this CLI, the resolved
 *  config TypeScript printed, each checked file, the installed compiler and
 *  the dependency manifests (which pin the type packages under node_modules). */
export function deployCheckInputKey(projectDir: string, resolvedConfig: string, files: readonly string[]): string {
  const hash = createHash('sha256').update(`${CLI_VERSION}\0${resolvedConfig}\0`);
  const read = (path: string) => {
    hash.update(path).update('\0');
    try { hash.update(readFileSync(join(projectDir, path))); } catch { hash.update('\u0001missing'); }
    hash.update('\0');
  };
  for (const file of [...files].sort()) read(file);
  for (const file of ['node_modules/typescript/package.json', 'package.json', 'package-lock.json']) read(file);
  return hash.digest('hex');
}

function readDeployCheckPass(cache: string): string | undefined {
  try { return readFileSync(join(cache, DEPLOY_CHECK_PASS), 'utf8').trim(); } catch { return undefined; }
}

/** Record the inputs of a passing check; any other verdict clears the record. */
function writeDeployCheckPass(cache: string, key: string | undefined): void {
  try {
    if (key) writeFileSync(join(cache, DEPLOY_CHECK_PASS), key + '\n');
    else rmSync(join(cache, DEPLOY_CHECK_PASS), { force: true });
  } catch {
    // A read-only dependency directory still supports a full check.
  }
}

/** Where this module lives — used by tests that need the CLI package root. */
export function cliPackageRoot(): string {
  return CLI_PACKAGE_ROOT;
}

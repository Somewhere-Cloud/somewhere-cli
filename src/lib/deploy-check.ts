import { explainReadRules } from './read-rule-hints.js';
import { CLI_PACKAGE_ROOT } from './package-root.js';
/**
 * The deploy's reference check, run locally: the files a deploy uploads, the
 * declarations the compiler generates for them, its compiler options and
 * TypeScript version, and its filtering and classification. All of that is
 * vendored from the platform (runtime/declared-data.cjs), not restated here.
 *
 * Where it can still differ from a deploy:
 * - Installed packages. Both read automatic @types only from the project's
 *   own node_modules/@types (or the tsconfig's own types/typeRoots). The deploy
 *   installs from the project's lockfile, or only the declared @types/* without
 *   one; a local run reads whatever node_modules holds, so a type package that
 *   is installed locally but not declared can apply here and not on deploy.
 * Measured on four real apps against the deploy's own check roots, findings
 * were identical; that is evidence for those apps, not a guarantee for all.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { TYPECHECK_TYPESCRIPT_VERSION } from './typecheck-version.js';
import { collectFiles } from './files.js';
import { explainPageLimit, firstCause, runBounded, timedOutMessage } from './typecheck.js';

export interface DeployCheckFinding {
  /** 'reference': an undefined name; 'type': an advisory shape mistake. */
  kind: 'reference' | 'type';
  code: string;
  file: string;
  line: number;
  column: number;
  message: string;
}

export interface DeployCheckResult {
  /** true = the deploy's reference check would report nothing. */
  ok: boolean;
  findings: DeployCheckFinding[];
  /** The TypeScript version that ran (always the deploy's). */
  typescript: string;
  checkedFiles: number;
  /** Set when the check could not run; findings are then not a verdict. */
  error?: string;
}

interface CheckerContract {
  isReferenceSource(path: string): boolean;
  localCheckCompilerOptions(projectCompilerOptions: unknown): Record<string, unknown>;
  isIgnoredDiagnostic(code: string): boolean;
  classifyDiagnostic(code: string): 'reference' | 'type' | null;
}
interface ReferenceCheckVendor {
  checkerContract: CheckerContract;
  referenceCheckDeclarations(graphFiles: Record<string, string>): Record<string, string>;
  isPlainPageScript(file: string, functions: Record<string, string> | undefined): boolean;
  isRuntimeEndpointGlobal(
    diag: { file?: string; line?: number; column?: number; message: string },
    functions: Record<string, string> | undefined,
  ): boolean;
}

const require = createRequire(CLI_PACKAGE_ROOT);
const vendor = require('./runtime/declared-data.cjs') as ReferenceCheckVendor;
const contract = vendor.checkerContract;

/** The deploy's TypeScript version. */
export const DEPLOY_CHECK_TYPESCRIPT_VERSION = TYPECHECK_TYPESCRIPT_VERSION;

interface TscInvocation { command: string; args: string[] }

/** The project's own TypeScript when it is exactly the deploy's version,
 *  otherwise that version through npx. Never a different version. */
/** The TypeScript version installed in the project, if any. */
export function projectTypeScriptVersion(projectDir: string): string | null {
  try {
    const version = (JSON.parse(readFileSync(join(projectDir, 'node_modules', 'typescript', 'package.json'), 'utf8')) as { version?: unknown }).version;
    return typeof version === 'string' && version ? version : null;
  } catch { return null; }
}

/** The deploy check runs the deploy's own pinned TypeScript; when the project
 *  does not have exactly that version it is fetched with npx. Said on stderr,
 *  and true whether or not the project has another TypeScript
 *. */
export function announceDeployCheckFetch(projectDir: string): void {
  const own = projectTypeScriptVersion(projectDir);
  process.stderr.write(`The deploy check uses TypeScript ${DEPLOY_CHECK_TYPESCRIPT_VERSION}, the version deploys check with; `
    + `${own ? `this project has ${own}` : 'this project has no TypeScript installed'}, so typescript@${DEPLOY_CHECK_TYPESCRIPT_VERSION} is fetched with npx (needs the npm registry; npm keeps it in its cache).\n`);
}

export function deployCheckTsc(projectDir: string, platform: NodeJS.Platform = process.platform): TscInvocation {
  const runner = join(CLI_PACKAGE_ROOT, 'bin', 'deploy-check.cjs');
  if (projectTypeScriptVersion(projectDir) === DEPLOY_CHECK_TYPESCRIPT_VERSION) {
    return { command: process.execPath, args: [runner] };
  }
  return {
    command: platform === 'win32' ? 'npx.cmd' : 'npx',
    args: ['-y', '-p', `typescript@${DEPLOY_CHECK_TYPESCRIPT_VERSION}`, '--', 'node', runner],
  };
}

/**
 * tsconfig.json text → its compilerOptions, read as the deploy reads it:
 * comments and trailing commas allowed, `extends` not followed, anything
 * unreadable treated as no options.
 */
export function projectCompilerOptions(tsconfigText: string | undefined): unknown {
  if (tsconfigText === undefined) return {};
  let out = '';
  for (let i = 0; i < tsconfigText.length; i++) {
    const ch = tsconfigText[i];
    if (ch === '"') {
      const start = i;
      for (i++; i < tsconfigText.length && tsconfigText[i] !== '"'; i++) if (tsconfigText[i] === '\\') i++;
      out += tsconfigText.slice(start, i + 1);
    } else if (ch === '/' && tsconfigText[i + 1] === '/') {
      while (i < tsconfigText.length && tsconfigText[i] !== '\n') i++;
      out += '\n';
    } else if (ch === '/' && tsconfigText[i + 1] === '*') {
      const end = tsconfigText.indexOf('*/', i + 2);
      i = end < 0 ? tsconfigText.length : end + 1;
    } else out += ch;
  }
  try {
    const parsed = JSON.parse(out.replace(/,(\s*[}\]])/g, '$1')) as { compilerOptions?: unknown };
    return parsed && typeof parsed === 'object' ? parsed.compilerOptions ?? {} : {};
  } catch {
    return {};
  }
}

const DIAGNOSTIC = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.+)$/;
const GLOBAL_ERROR = /^error (TS\d+): (.+)$/;

export interface DeployCheckOutput {
  findings: DeployCheckFinding[];
  /** Errors that are not about the checked source: a config or global error
   *  (unknown option, missing type library). tsc may stop before checking
   *  source when one occurs, so any of these means the check did not run. */
  problems: string[];
}

/** tsc --pretty false output → the findings the deploy reports, and any
 *  error that means the check itself did not run. */
export function parseDeployOutput(
  output: string,
  projectDir: string,
  functions: Record<string, string>,
): DeployCheckOutput {
  const root = realpathSync(projectDir);
  const findings: DeployCheckFinding[] = [];
  const problems: string[] = [];
  // Detail lines (indented) belong to the diagnostic above them.
  let current: DeployCheckFinding | null = null;
  const lines = output.split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (current && /^\s/.test(raw) && !DIAGNOSTIC.test(line)) {
      current.message = explainPageLimit(current.message, lines[index - 1] ?? '', raw);
      continue;
    }
    current = null;
    const global = GLOBAL_ERROR.exec(line);
    if (global) {
      if (!contract.isIgnoredDiagnostic(global[1])) problems.push(line);
      continue;
    }
    const match = DIAGNOSTIC.exec(line);
    if (!match) continue;
    const [, rawFile, lineText, columnText, code, message] = match;
    const absolute = isAbsolute(rawFile) ? rawFile : resolve(root, rawFile);
    const file = relative(root, existsSync(absolute) ? realpathSync(absolute) : absolute).split('\\').join('/');
    // A located error in something other than checked source (the generated
    // config) is a configuration failure, not a finding.
    if (!contract.isReferenceSource(file.split('/').pop() ?? file)) {
      problems.push(line);
      continue;
    }
    if (contract.isIgnoredDiagnostic(code)) continue;
    const kind = contract.classifyDiagnostic(code);
    if (!kind || (kind === 'type' && vendor.isPlainPageScript(file, functions))) continue;
    const finding = { kind, code, file, line: Number(lineText), column: Number(columnText), message: message + firstCause(lines, index) };
    if (vendor.isRuntimeEndpointGlobal(finding, functions)) continue;
    findings.push(finding);
    current = finding;
  }
  return { findings, problems };
}

/** Temporary files of checks still running, removed if the process exits first. */
const pendingCleanups = new Set<() => void>();
process.once('exit', () => { for (const cleanup of pendingCleanups) cleanup(); });

/** Run the deploy's reference check over `projectDir`. Writes only a
 *  uniquely named dot-prefixed config and directory in the project root
 *  (outside the deploy's file set), removed when the check ends. */
export async function runDeployCheck(projectDir: string, onFetch?: () => void): Promise<DeployCheckResult> {
  try {
    return await startDeployCheck(projectDir, onFetch);
  } catch (error) {
    // Reading the project or writing the temporary files failed (a file
    // renamed mid-walk, an unreadable tsconfig): the check did not run.
    return {
      ok: false, findings: [], typescript: DEPLOY_CHECK_TYPESCRIPT_VERSION, checkedFiles: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function startDeployCheck(projectDir: string, onFetch?: () => void): Promise<DeployCheckResult> {
  const typescript = DEPLOY_CHECK_TYPESCRIPT_VERSION;
  const collected = collectFiles(projectDir);
  const graph: Record<string, string> = {};
  for (const [path, text] of Object.entries({ ...collected.files, ...collected.functions })) {
    if (contract.isReferenceSource(path)) graph[path] = text;
  }
  const checked = Object.keys(graph);
  if (checked.length === 0) return { ok: true, findings: [], typescript, checkedFiles: 0 };

  const { command, args } = deployCheckTsc(projectDir);
  const tsconfigPath = join(projectDir, 'tsconfig.json');
  const own = projectCompilerOptions(existsSync(tsconfigPath) ? readFileSync(tsconfigPath, 'utf8') : undefined);
  // The config sits in the project root so `paths`/`baseUrl` resolve from
  // where the deploy's do, and the generated declarations sit under it so any
  // resolution from them walks the same node_modules ancestry as the deploy's
  // check root. Dot-prefixed: never uploaded, never watched.
  const id = randomUUID();
  const config = join(projectDir, `.__somewhere_deploy_check_${id}.json`);
  const declarationsDir = join(projectDir, `.__somewhere_deploy_check_${id}`);
  const cleanup = () => {
    rmSync(config, { force: true });
    rmSync(declarationsDir, { recursive: true, force: true });
    pendingCleanups.delete(cleanup);
  };
  let tableTypes = '';
  pendingCleanups.add(cleanup);
  try {
    mkdirSync(declarationsDir);
    const declarations = Object.entries(vendor.referenceCheckDeclarations(graph)).map(([name, text]) => {
      if (text.includes('    branchOnly: ')) tableTypes = text;
      writeFileSync(join(declarationsDir, name), text);
      return relative(projectDir, join(declarationsDir, name));
    });
    writeFileSync(config, JSON.stringify({
      compilerOptions: contract.localCheckCompilerOptions(own),
      files: [...checked, ...declarations],
      somewhereFunctionFiles: Object.keys(collected.functions),
    }));
    if (command !== process.execPath) onFetch?.();
  } catch (error) {
    cleanup();
    throw error;
  }

  // Bounded, with its process group stopped on timeout or Ctrl-C: an npx
  // fetch of TypeScript never hangs or outlives the command.
  const run = await runBounded(command, [...args, config], projectDir, { onAbort: cleanup });
  cleanup();
  const out = run.out;
  if (run.timedOut) return { ok: false, findings: [], typescript, checkedFiles: checked.length, error: timedOutMessage('npx', run) };
  if (run.error) return { ok: false, findings: [], typescript, checkedFiles: checked.length, error: run.error.message };
  const { findings, problems } = parseDeployOutput(out, projectDir, collected.functions);
  explainReadRules(projectDir, tableTypes, findings);
  // A config/global error, or a non-zero exit with no located diagnostic
  // at all, is a failure to run, never a verdict, even beside findings.
  if (problems.length > 0) {
    return { ok: false, findings, typescript, checkedFiles: checked.length, error: problems.join('\n') };
  }
  if (run.code !== 0 && !out.split(/\r?\n/).some((line) => DIAGNOSTIC.test(line.trim()))) {
    return { ok: false, findings, typescript, checkedFiles: checked.length, error: out.trim() || `tsc exited ${run.code}` };
  }
  return { ok: findings.length === 0, findings, typescript, checkedFiles: checked.length };
}


import { CLI_PACKAGE_ROOT } from './package-root.js';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { performance } from 'node:perf_hooks';
import { genericLint, type GenericLintResult } from './generic-lint.js';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { collectFiles } from './files.js';
import { API_BASE_URL } from './client.js';
import { platformContractVerdict, type ContractVerdict } from './platform-contract.js';

export interface LintFinding {
  rule: string;
  severity: 'warning';
  file: string;
  line: number;
  message: string;
  fix: string;
  docs: string;
}
export interface SourceLintSnapshot {
  version: string;
  findings: LintFinding[];
  source_sha256: string;
  schema_sha256: string | null;
  coverage: {
    schema: 'checked' | 'absent';
    /** Present from source lint v2: the request-to-ownership trace on server writes. */
    request_ownership?: 'checked' | 'partial' | 'skipped' | 'not-applicable';
    authorization: 'not-assessed';
  };
}
interface SourceLintVendor {
  lintSourceSnapshot(files: Record<string, string>, functions: Record<string, string>): Promise<SourceLintSnapshot>;
}
interface DeployRefusalVendor {
  /** The deploy's source-only refusals (platform static-release-refusal.ts), in the deploy's words. */
  localSourceRefusal?(schemaSource: string | undefined, functions: Record<string, string>, written?: Record<string, string>): { code: string; message: string } | null;
}
/** A refusal `deploy` gives this source before it changes anything, found locally with the same rules. */
export interface DeployRefusal {
  code: string;
  message: string;
  file: string;
  line: number;
}
export interface LocalLintResult extends SourceLintSnapshot {
  ok: boolean;
  duration_ms: number;
  checked_files: number;
  skipped: Array<{ path: string; reason: string }>;
  generic: GenericLintResult;
  /** This CLI's consumer contract against the platform's last announced one. */
  contract: ContractVerdict;
  /** What `deploy` would refuse from this source alone (live lists, private tables, bindings); null when nothing. */
  deploy_refusal: DeployRefusal | null;
  /** Why that pass did not run over this source, when it did not. */
  deploy_refusal_skipped?: string;
}

/** Same collector as deploy, same rule source as the platform. No installs,
 * network, generated-file writes or automatic fixes. Optional generic rules
 * run the project's installed linter in a child process. */
export async function lintProject(directory: string, options: { generic?: boolean; apiBase?: string } = {}): Promise<LocalLintResult> {
  const started = performance.now();
  // Lint rules come from the vendored platform bundle: a CLI known to be out of date is not ok.
  const contract = platformContractVerdict(options.apiBase ?? API_BASE_URL);
  // Lint reads text only; skipping binary reads keeps asset-heavy projects fast.
  const collected = collectFiles(directory, { readBinary: false });
  const require = createRequire(CLI_PACKAGE_ROOT);
  const vendor = require('./runtime/source-lint.cjs') as SourceLintVendor;
  const report = await vendor.lintSourceSnapshot(collected.files, collected.functions);
  const refusal = deployRefusal(require('./runtime/declared-data.cjs') as DeployRefusalVendor, collected.files['db/schema.ts'], collected.functions);
  const generic: GenericLintResult = options.generic ? genericLint(directory) : { status: 'not-requested', findings: [] };
  return {
    ...report,
    findings: [...report.findings, ...dataFilterFindings({ ...collected.files, ...collected.functions, ...readHeldBackTests(directory, collected.excluded.map((entry) => entry.path)) })],
    ok: report.coverage.request_ownership !== 'skipped' && collected.skipped.length === 0
      && !['failed', 'unavailable'].includes(generic.status),
    duration_ms: Math.round((performance.now() - started) * 1000) / 1000,
    checked_files: Object.keys(collected.files).length + Object.keys(collected.functions).length,
    skipped: collected.skipped,
    generic,
    contract,
    ...refusal,
  };
}

/**
 * The deploy refuses some sources before it changes anything, from the source alone. Run that pass here with
 * the platform's rules: functions as the deploy compiles them (types removed) and as written, so the refusal
 * names the same file and line.
 */
function deployRefusal(vendor: DeployRefusalVendor, schemaSource: string | undefined, functions: Record<string, string>): Pick<LocalLintResult, 'deploy_refusal' | 'deploy_refusal_skipped'> {
  if (!vendor.localSourceRefusal) return { deploy_refusal: null, deploy_refusal_skipped: 'this CLI\'s platform rules predate the deploy\'s source pass' };
  if (schemaSource === undefined) return { deploy_refusal: null };
  const compiled: Record<string, string> = {};
  for (const [path, source] of Object.entries(functions)) {
    if (!/\.ts$/i.test(path)) { compiled[path] = source; continue; }
    // A file that does not parse is the type check's to report.
    try { compiled[path] = quietly(() => stripTypeScriptTypes(source, { mode: 'transform' })); }
    catch (failure) { return { deploy_refusal: null, deploy_refusal_skipped: `${path}: ${failure instanceof Error ? failure.message : String(failure)}` }; }
  }
  const refusal = vendor.localSourceRefusal(schemaSource, compiled, functions);
  if (!refusal) return { deploy_refusal: null };
  // The first place the refusal names (a refusal of several live lists names each, in order).
  const at = / \(([^,()]+), line (\d+)\)/.exec(refusal.message);
  return { deploy_refusal: { ...refusal, file: at?.[1] ?? 'db/schema.ts', line: at ? Number(at[2]) : 1 } };
}

/** Node marks its type stripper experimental and says so once on stderr; that note is not the user's to read. */
function quietly<T>(run: () => T): T {
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const kind = typeof rest[0] === 'string' ? rest[0] : (rest[0] as { type?: string } | undefined)?.type;
    if (kind === 'ExperimentalWarning') return;
    (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try { return run(); } finally { process.emitWarning = emit; }
}


/**
 * The app data endpoint (browser `data.<table>.list/aggregate` from 'somewhere:data', and the
 * test helpers' `.data(table, { operation: 'list', where })`) filters by equality only. Anything
 * else is refused live with 400 DATA_INPUT_INVALID. The generated types refuse an operator in a
 * literal, but a cast or a loosely typed variable hides it until the app runs, and test scripts
 * are not type-checked at all. Server code (sw.db.from) accepts these operators and is not checked.
 */
const OPERATORS = new Set(['in', 'ne', 'gt', 'gte', 'lt', 'lte', 'like', 'contains', 'startsWith', 'endsWith', 'not']);
const CALL = /\bdata\.[A-Za-z_$][\w$]*\.(?:list|aggregate)\s*\(|\.data\s*\(/g;
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;

/** The text from an opening bracket to its match, skipping strings and comments; null when unbalanced. */
function balanced(text: string, start: number): string | null {
  const open = text[start];
  const close = open === '(' ? ')' : open === '{' ? '}' : ']';
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === '\\') i++;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') { i = text.indexOf('\n', i); if (i < 0) return null; continue; }
    if (c === '/' && text[i + 1] === '*') { i = text.indexOf('*/', i + 2); if (i < 0) return null; i++; continue; }
    if (c === open) depth++;
    else if (c === close && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

/** The first operator used as a column's condition in a `where` object literal. */
function operatorIn(where: string): { column: string; operator: string } | null {
  const pattern = /([A-Za-z_$][\w$]*|"[^"]+"|'[^']+')\s*:\s*\{\s*([A-Za-z_$][\w$]*|"[^"]+"|'[^']+')\s*:/g;
  for (let m; (m = pattern.exec(where));) {
    const operator = m[2].replace(/^["']|["']$/g, '');
    if (OPERATORS.has(operator)) return { column: m[1].replace(/^["']|["']$/g, ''), operator };
  }
  return null;
}

export function dataFilterFindings(files: Record<string, string>): LintFinding[] {
  const findings: LintFinding[] = [];
  for (const [file, text] of Object.entries(files)) {
    if (!SOURCE.test(file) || file.endsWith('.d.ts') || file.startsWith('node_modules/')) continue;
    if (!text.includes('somewhere:data') && !text.includes('@somewhere-cloud/cli/testing') && !text.includes('/__sw/data')) continue;
    for (const call of text.matchAll(CALL)) {
      const args = balanced(text, call.index! + call[0].length - 1);
      if (!args) continue;
      const key = /\bwhere\s*(:\s*)?/.exec(args);
      if (!key) continue;
      let where: string | null = null;
      const after = args.slice(key.index + key[0].length);
      if (key[1] && after.startsWith('{')) where = balanced(after, 0);
      else {
        // `{ where }` or `{ where: filter }`: follow a same-file `const filter = { … }`.
        const name = key[1] ? /^[A-Za-z_$][\w$]*/.exec(after)?.[0] : 'where';
        const declared = name ? new RegExp(`\\b(?:const|let|var)\\s+${name}\\b[^=]*=\\s*\\{`).exec(text) : null;
        if (declared) where = balanced(text, declared.index + declared[0].length - 1);
      }
      const hit = where && operatorIn(where);
      if (!hit) continue;
      findings.push({
        rule: 'somewhere/data-filter',
        severity: 'warning',
        file,
        line: text.slice(0, call.index).split('\n').length,
        message: `where.${hit.column} uses { ${hit.operator}: … }. The app data endpoint filters by equality only, so this call is refused live with 400 DATA_INPUT_INVALID.`,
        fix: `Filter with equal values (one list per value), or move the read into a server function: sw.db.from() accepts ${hit.operator}.`,
        docs: 'https://somewhere.cloud/docs/declared-data.txt',
      });
    }
  }
  return findings;
}

/** Test files deploy leaves out (tests/, *.test.ts, …) still call the app: read them for this rule only. */
export function readHeldBackTests(root: string, paths: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (rel: string) => {
    if (Object.keys(out).length >= 500 || rel.split('/').includes('node_modules')) return;
    const full = join(root, rel);
    const stat = statSync(full, { throwIfNoEntry: false });
    if (stat?.isDirectory()) { for (const name of readdirSync(full)) visit(rel.replace(/\/$/, '') + '/' + name); return; }
    if (stat?.isFile() && SOURCE.test(rel) && stat.size <= 1024 * 1024) out[rel] = readFileSync(full, 'utf8');
  };
  for (const path of paths) visit(path);
  return out;
}

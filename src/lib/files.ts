import { spawnSync } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { cliInvocation } from './cli-invocation.js';
import { operationalExclusionReason, operationalReferenceMatcher } from './operational-files.js';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, posix, relative } from 'node:path';
import { DATA_DECLARATION_FILE, FILES_DECLARATION_FILE, GENERATED_DATA_HEADER } from './declared-data.js';
import {
  excludedRootFileReason,
  isAppSurfaceRootFile,
  isReferenceCorpusPath,
} from './publish-surface.js';
import { isDatabaseFilePath, isRootDatabaseProjectPath } from './vendor/serve-guard.js';
import { isSensitiveDeployPath } from './vendor/deploy-paths.js';
import { shellQuote } from './next-actions.js';

// Directories / files never uploaded. Mirrors the deploy collector.
export const IGNORE = new Set([
  'node_modules',
  '.git',
  '.somewhere.json',
  '.mcp.json',
  '.env',
  '.DS_Store',
  'dist',
  '.next',
  '.vercel',
]);

export const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB per file
export const MAX_DEPLOY_BLOB_BYTES = 25 * 1024 * 1024;
/** The platform's inline deploy limit (RELEASE_DEPLOY_PAYLOAD_LIMIT_BYTES in the platform worker's
 *  utils/deploy-payload-limit.ts): above it, deploy sends static files by hash. */
export const MAX_INLINE_DEPLOY_BYTES = 8 * 1024 * 1024;

/**
 * The file types a deploy sends as text; every other type goes as its bytes (tsk_f8e122bc). These are the types the
 * platform reads as text, to compile and to hand source back (TEXT_SOURCE_EXT in the platform repository, somewhere-tech:
 * worker/src/utils/release/release-source-read.ts). A file goes as text only when its type is here AND it decodes as
 * UTF-8 (classifyInto). The platform accepts any other type as bytes, so a type missing here costs nothing; what must
 * stay here is what it reads as text only: source it compiles (ts/tsx/js/jsx/css/json/html) and db/schema.ts.
 */
export const TEXT_EXTS: ReadonlySet<string> = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts',
  '.css', '.json', '.html', '.htm', '.svg', '.txt', '.md', '.markdown',
  '.xml', '.webmanifest', '.map', '.yml', '.yaml', '.toml', '.csv',
]);

// Mirror of worker/src/routes/deploy.ts:isFunctionPath. Files matching these
// patterns must ship in `functions`/`update_functions`, not `files` — otherwise
// the worker writes them to static storage and never invokes the bundler, so
// the routes never register.
/** A test runner's source file by name: `<name>.test.<ext>` or
 *  `<name>.spec.<ext>` with a JS/TS source extension. Data files
 *  (`openapi.spec.json`) and plain names (`testimonials.ts`, `api/test.ts`)
 *  are app files. */
const TEST_SOURCE_NAME = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;

export function isTestSourcePath(relPath: string): boolean {
  return TEST_SOURCE_NAME.test(relPath.slice(relPath.lastIndexOf('/') + 1));
}

/** The folders held back by default, matched by name at any depth. */
export const TEST_FOLDERS: readonly string[] = ['tests', '__tests__'];

/** The first folder of relPath that is a test folder, e.g. `src/__tests__`. */
export function testFolderOf(relPath: string): string | null {
  const segments = relPath.split('/');
  for (let i = 0; i < segments.length - 1; i++) {
    if (TEST_FOLDERS.includes(segments[i].toLowerCase())) return segments.slice(0, i + 1).join('/');
  }
  return null;
}

/**
 * Why a collected file is held back as a test, or null when it publishes.
 * `optedIn(path, isDirectory)` answers whether an explicit opt-in names that
 * path. A folder default is lifted by an opt-in for the file or any folder
 * above it; the file-name default only by an opt-in for the file itself.
 */
export function testExclusionReason(
  relPath: string,
  optedIn: (path: string, isDirectory: boolean) => boolean,
): string | null {
  const fileOptIn = optedIn(relPath, false);
  const folder = testFolderOf(relPath);
  if (folder && !fileOptIn) {
    const segments = relPath.split('/');
    const ancestors = segments.slice(0, -1).map((_, i) => segments.slice(0, i + 1).join('/'));
    if (!ancestors.some((dir) => optedIn(dir, true))) {
      return `in the ${folder}/ test folder — publish it with \`${cliInvocation()} deploy --include ${folder}\` or a "!${folder}/" line in .somewhereignore`;
    }
  }
  if (isTestSourcePath(relPath) && !fileOptIn) {
    return `test file — publish it with \`${cliInvocation()} deploy --include ${relPath}\` or a "!${relPath}" line in .somewhereignore`;
  }
  return null;
}

export function isFunctionPath(p: string): boolean {
  if (!/\.(ts|js|mjs)$/i.test(p)) return false;
  if (p.startsWith('api/') || p.startsWith('_lib/')) return true;
  if (/^\[[^/]+\]\.(ts|js|mjs)$/.test(p)) return true;
  return false;
}

export function isTextPath(p: string): boolean {
  return TEXT_EXTS.has(extname(p).toLowerCase());
}

export interface CollectedFiles {
  /** True when the walk left out at least one dotfile or dot-directory (other than .well-known). */
  dotfilesLeftOut: boolean;
  cliCredentialFiles: string[];
  files: Record<string, string>;
  binaryFiles: Record<string, string>;
  functions: Record<string, string>;
  /** Files intentionally NOT uploaded (too big / symlink). A deploy is a full
   *  replacement, so a silent skip DELETES the file from production — the caller
   *  must surface these, not drop them quietly. */
  skipped: Array<{ path: string; reason: string }>;
  /** Files that would be published but exceed MAX_FILE_SIZE (also listed in
   *  `skipped`). Deploy and preview refuse on these before any request
   *  (oversizeRefusal): uploading without them would delete the live copy. */
  oversize: Array<{ path: string; bytes: number }>;
  /** Opt-ins that changed nothing: an --include entry or a "!" line in
   *  .somewhereignore that cannot publish what it names. Said, never silent
   *; the upload policy itself is unchanged. */
  notes: Array<{ source: string; reason: string }>;
  /** Root files held back because they are not part of the app (notes, logs,
   *  transcripts). Always printed by name — see printExcludedFiles. */
  excluded: Array<{ path: string; reason: string; /** Held back by the root publish rule (publish-surface.ts). */ rootRule?: boolean }>;
  /** Files the deploy API's sensitive-path policy names
   *  (src/lib/vendor/deploy-paths.ts). Never read, never uploaded, and no
   *  opt-in reopens them. `referencedBy` lists published source files whose
   *  text contains the file's name: a filename match, not import analysis. */
  sensitive: Array<{ path: string; reason: string; referencedBy: string[] }>;
  /** Relative paths a deploy of this folder would upload (the publish rules'
   *  verdict, oversize files excluded). `somewhere pull` only ever removes
   *  files in this set. */
  published: string[];
  blobs?: Map<string, number>;
}

export const SENSITIVE_FILE_REASON = 'blocked by the sensitive-path policy — never uploaded';

export interface CollectOptions {
  /** Root files to publish on purpose (`somewhere deploy --include NOTES.md`). */
  include?: string[];
  localScaffolds?: ReadonlySet<string>;
  /** Read binary assets into base64 (deploy needs them). Lint only reads
   * text, so it passes false and binaries are recorded with empty content. */
  readBinary?: boolean;
  deployBlobs?: boolean;
  checkCliCredentials?: boolean;
  inlineFileLimitBytes?: number;
  /**
   * The folder is the site (`deploy --prebuilt <folder>`, tsk_24706ca5): publish everything in it except the
   * never-publish set (SITE_NEVER_PUBLISH, dotfiles other than .well-known, the sensitive-path policy, database files,
   * CLI credentials), and record each file held back with its reason. The publish rules for a project folder (root
   * notes, tests, operational folders) do not apply: they exist because a test run once published a tester's notes
   * file from a project root, and a build folder the person names holds the built site, not their notes.
   */
  siteFolder?: boolean;
}

/** Names never published from a site folder. The CLI's own link files are left out without being listed. */
const SITE_NEVER_PUBLISH = new Set(['node_modules', '.git', '.somewhere.json', '.somewhere', '.mcp.json', '.env']);
const SITE_UNLISTED = new Set(['.somewhere.json', '.somewhere', '.DS_Store']);

/** A browser URL in JSX is served by the site; only module and CSS dependencies
 * need their bytes during compilation. Resolve local references from the file
 * containing them, and retain possible alias imports conservatively. */
function compilerAssetMatcher(sources: ReadonlyArray<readonly [string, string]>): (path: string) => boolean {
  const resolved = new Set<string>();
  const aliasedNames = new Set<string>();
  const scriptImports = /\b(?:import\s*(?:\(\s*|(?=['"])|[^;"'`]*?\bfrom\s*)|export\s+[^;"'`]*?\bfrom\s*|require\s*\(\s*|new\s+URL\s*\(\s*)(['"])([^'"\r\n]+)\1/g;
  const cssImports = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^\s)]+))|@import\s+["']([^"']+)["']/g;
  for (const [file, source] of sources) {
    const stylesheet = /\.(?:css|scss|sass|less)$/i.test(file);
    const imports = stylesheet
      ? Array.from(source.matchAll(cssImports), match => match[1] ?? match[2] ?? match[3] ?? match[4])
      : Array.from(source.matchAll(scriptImports), match => match[2]);
    for (const specifier of imports) {
      const path = specifier.split(/[?#]/, 1)[0];
      if (!path || path.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(path)) continue;
      if (path.startsWith('/')) resolved.add(posix.normalize(path).slice(1));
      else if (stylesheet || path.startsWith('.')) resolved.add(posix.normalize(posix.join(posix.dirname(file), path)));
      else aliasedNames.add(posix.basename(path));
    }
  }
  return path => {
    const stem = path.slice(0, path.length - posix.extname(path).length);
    return resolved.has(path) || resolved.has(stem)
      || aliasedNames.has(posix.basename(path)) || aliasedNames.has(posix.basename(stem));
  };
}

/** Walk a directory tree and bucket every file into static / binary / function,
 *  applying the same path remapping the deploy command uses. */
export function collectFiles(baseDir: string, options: CollectOptions = {}): CollectedFiles {
  const out: CollectedFiles = { dotfilesLeftOut: false, cliCredentialFiles: [], files: {}, binaryFiles: {}, functions: {}, skipped: [], oversize: [], notes: [], excluded: [], sensitive: [], published: [] };
  const ignore = loadDeployIgnore(baseDir);
  const candidates: string[] = [];
  const sizes = new Map<string, number>();
  walk(baseDir, baseDir, out, ignore, candidates, sizes, options.checkCliCredentials ? Buffer.alloc(512) : null, options.siteFolder === true);

  const gitIgnored = ignore.gitIgnored(baseDir, candidates);

  // ── Root publish surface ─────────────────────────────────
  // Split the candidates into "definitely the app" and "root files nothing
  // vouches for yet", then let the definite half vouch for the rest. A deploy
  // is a full replacement, so getting this wrong DELETES a live file — hence
  // the reference pass, which is deliberately generous: a bare filename
  // anywhere in the published source is enough to publish it.
  const optIn = new Set(
    (options.include ?? []).map((p) => toDeployPath(p.trim()).replace(/^\.\//, '').replace(/\/+$/, '')).filter(Boolean),
  );
  const publish: string[] = [];
  const deferred: string[] = [];
  const operational = new Map<string, string>();
  for (const relPath of candidates) {
    if (gitIgnored.has(relPath)) continue;
    if (options.localScaffolds?.has(relPath) && !optIn.has(relPath) && !ignore.reincludes(relPath)) continue;
    if (options.siteFolder) { publish.push(relPath); continue; }
    // Tests are not part of the app (, ): a test
    // source file (`*.test.ts`, `*.spec.tsx`, …) under api/ would deploy as a
    // live route, and anything in a `tests/` or `__tests__/` folder is held back
    // by default. An app that imports helpers from a test folder publishes them
    // explicitly: `--include tests` or a `!tests/` line re-includes the folder,
    // and an opt-in naming the file re-includes one file. Both run after the
    // ignore, dotfile and size rules, so they never reopen what those keep out.
    const testReason = testExclusionReason(relPath, (path, isDirectory) =>
      optIn.has(path) || ignore.reincludes(path, isDirectory));
    if (testReason) {
      out.excluded.push({ path: relPath, reason: testReason });
      continue;
    }
    const operationalReason = operationalExclusionReason(relPath, (path, directory) => optIn.has(path) || ignore.reincludes(path, directory));
    if (operationalReason) { operational.set(relPath, operationalReason); continue; }
    const isRootFile = !relPath.includes('/');
    if (
      !isRootFile ||
      isAppSurfaceRootFile(relPath) ||
      optIn.has(relPath) ||
      ignore.reincludes(relPath)
    ) {
      publish.push(relPath);
    } else {
      deferred.push(relPath);
    }
  }

  const inlineFileLimit = options.inlineFileLimitBytes ?? MAX_FILE_SIZE;
  // Published text files only; a sensitive file is never a candidate, so its
  // contents are never read here.
  const corpusFiles = (paths: string[]) => paths.filter((relPath) => isReferenceCorpusPath(relPath) && (sizes.get(relPath) ?? 0) <= inlineFileLimit).map((relPath) => {
    try {
      return [relPath, readFileSync(join(baseDir, relPath), 'utf-8')] as const;
    } catch {
      return [relPath, ''] as const;
    }
  });
  if (deferred.length > 0) {
    const corpus = corpusFiles(publish).map(([, text]) => text).join('\n');
    for (const relPath of deferred) {
      if (corpus.includes(relPath)) publish.push(relPath);
      else out.excluded.push({ path: relPath, reason: excludedRootFileReason(relPath), rootRule: true });
    }
  }
  // Retain operational-looking files that this app actually names, including
  // transitive imports from a retained script. Everything else stays local.
  let retained = true;
  while (retained && operational.size) {
    retained = false;
    const referenced = operationalReferenceMatcher(corpusFiles(publish));
    for (const [path] of operational) {
      if (referenced(path)) {
        publish.push(path); operational.delete(path); retained = true;
      }
    }
  }
  for (const [path, reason] of operational) out.excluded.push({ path, reason });
  out.excluded.sort((a, b) => a.path.localeCompare(b.path));

  if (out.sensitive.length > 0) {
    const published = corpusFiles(publish);
    for (const entry of out.sensitive) {
      const name = entry.path.slice(entry.path.lastIndexOf('/') + 1);
      entry.referencedBy = published.filter(([, text]) => text.includes(name)).map(([relPath]) => relPath);
    }
    out.sensitive.sort((a, b) => a.path.localeCompare(b.path));
  }

  const collision = handlerCollision(publish);
  if (collision) throw new Error(collision);

  if (options.deployBlobs && (
    publish.reduce((total, path) => total + (sizes.get(path) ?? 0), 0) > MAX_INLINE_DEPLOY_BYTES
    || publish.some(path => (sizes.get(path) ?? 0) > MAX_FILE_SIZE)
  )) {
    const compilerSources = corpusFiles(publish.filter(path => /\.(?:[cm]?[jt]sx?|css|scss|sass|less)$/i.test(path)));
    const isCompilerAsset = compilerAssetMatcher(compilerSources);
    out.blobs = new Map();
    for (const path of publish) {
      const size = sizes.get(path) ?? 0;
      const served = path.replace(/^public\//, '');
      if (classifyKey(path).kind === 'function'
        || /^(?:api|db|_lib|_compiled|_internal|_source)\//i.test(served)
        || /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|tsconfig[^/]*\.json)$/i.test(path)
        || /\.(?:[cm]?[jt]sx?|css|scss|sass|less|html?|wasm)$/i.test(path)
        || !(/^(?:public|static)\//.test(path) || !isTextPath(path) || /\.(?:svg|json|csv)$/i.test(path))
        || isCompilerAsset(path)) continue;
      out.blobs.set(path, size);
    }
  }

  // Size is judged only for files that would be published, after the ignore,
  // privacy and test rules: a large note or log that stays local is not refused.
  for (const relPath of publish) {
    const bytes = sizes.get(relPath) ?? 0;
    if (out.blobs?.has(relPath) && bytes <= MAX_DEPLOY_BLOB_BYTES) {
      out.published.push(relPath);
      continue;
    }
    if (bytes > inlineFileLimit) {
      out.oversize.push({ path: relPath, bytes });
      out.skipped.push({ path: relPath, reason: `${formatBytes(bytes)} exceeds the ${formatBytes(inlineFileLimit)} per-file limit` });
      continue;
    }
    classifyInto(out, baseDir, relPath, options.readBinary !== false);
    out.published.push(relPath);
  }
  out.oversize.sort((a, b) => a.path.localeCompare(b.path));

  for (const raw of options.include ?? []) {
    const reason = includeHadNoEffect(baseDir, raw.trim(), publish);
    if (reason) out.notes.push({ source: `--include ${raw.trim()}`, reason });
  }
  for (const line of ignore.unreachableReincludes) {
    out.notes.push({ source: `.somewhereignore line "${line}"`, reason: 'a "!" line cannot publish a dotfile or a file blocked by the sensitive-path policy, so this line has no effect' });
  }
  return out;
}

function looksLikeCliCredential(path: string, bytes: number, header: Buffer): boolean {
  if (bytes === 0 || bytes > MAX_DEPLOY_BLOB_BYTES) return false;
  const fd = openSync(path, 'r');
  try {
    const size = readSync(fd, header, 0, header.length, 0);
    const prefix = header.toString('utf8', 0, size).trimStart();
    if (!prefix.startsWith('{') && !/^(?:smt|smtr)_/i.test(prefix)) return false;
  } finally {
    closeSync(fd);
  }
  const text = readFileSync(path, 'utf8').trim();
  const cliKey = /^(?:smt|smtr)_[a-z0-9_-]+$/i;
  if (cliKey.test(text)) return true;
  if (!text.startsWith('{')) return false;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null) return false;
    return ('token' in value && typeof value.token === 'string' && cliKey.test(value.token))
      || ('refresh_token' in value && typeof value.refresh_token === 'string' && cliKey.test(value.refresh_token));
  } catch {
    return false;
  }
}

function walk(
  baseDir: string,
  currentDir: string,
  out: CollectedFiles,
  ignore: DeployIgnoreMatcher,
  candidates: string[],
  sizes: Map<string, number>,
  credentialHeader: Buffer | null,
  siteFolder = false,
) {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const fullPath = join(currentDir, entry.name);
    const relPath = toDeployPath(relative(baseDir, fullPath));
    if (siteFolder) {
      const dot = entry.name.startsWith('.') && entry.name !== '.well-known';
      if (SITE_NEVER_PUBLISH.has(entry.name) || dot) {
        if (!SITE_UNLISTED.has(entry.name)) {
          out.excluded.push({ path: entry.isDirectory() ? `${relPath}/` : relPath, reason: dot ? 'dotfiles and dot-folders are never published' : `${entry.name} is never published` });
        }
        continue;
      }
    } else if (!IGNORE.has(entry.name) && entry.name.startsWith('.') && entry.name !== '.well-known') out.dotfilesLeftOut = true;
    if (
      (!siteFolder && IGNORE.has(entry.name)) ||
      (entry.name.startsWith('.') && entry.name !== '.well-known') ||
      ignore.ignores(relPath, entry.isDirectory())
    ) {
      continue;
    }

    // Symlinks are neither isFile() nor isDirectory() (lstat), so they'd fall
    // through silently — record and skip (we never follow them: they can escape
    // the project root).
    if (entry.isSymbolicLink()) {
      out.skipped.push({ path: relPath, reason: 'symlink (not followed)' });
      continue;
    }
    if (entry.isDirectory()) {
      walk(baseDir, fullPath, out, ignore, candidates, sizes, credentialHeader, siteFolder);
      continue;
    }
    if (!entry.isFile()) continue;
    if (isDatabaseFilePath(relPath) || isRootDatabaseProjectPath(relPath)) {
      out.excluded.push({ path: relPath, reason: 'database files and project folders stay private' });
      continue;
    }
    // The deploy API refuses these paths in any folder; hold them back here,
    // before their contents are read or any request is made.
    if (isSensitiveDeployPath(relPath)) {
      out.sensitive.push({ path: relPath, reason: SENSITIVE_FILE_REASON, referencedBy: [] });
      continue;
    }
    // Editor declarations are regenerated from source by the deploy compiler.
    // Uploading a local copy would introduce duplicate or stale client types.
    if ((entry.name === DATA_DECLARATION_FILE || entry.name === FILES_DECLARATION_FILE)
      && readFileSync(fullPath, 'utf8').startsWith(GENERATED_DATA_HEADER)) continue;
    const bytes = statSync(fullPath).size;
    if (credentialHeader && looksLikeCliCredential(fullPath, bytes, credentialHeader)) {
      out.cliCredentialFiles.push(relPath);
      continue;
    }
    sizes.set(relPath, bytes);
    candidates.push(relPath);
  }
}

export type FileKind = 'static' | 'binary' | 'function';

/** The deploy key + bucket a relative path maps to. `functions/`-prefixed paths
 *  are stripped to their route; root-level api/_lib/[param] paths are functions. */
export function classifyKey(relPath: string): { kind: FileKind; key: string } {
  // Deploy keys are always POSIX/forward-slash. The worker's function detection
  // (api/, _lib/), the `functions/` prefix strip, and the bundler's index.html
  // entry matching all key off '/'. On Windows node:path hands back backslashes
  // (relative()/readdir join), so a raw win32 key ships as `src\App.jsx` /
  // `api\login.ts` → functions upload as static, entries never match →
  // DEPLOY_BLANK_PAGE. Normalize here: the single chokepoint every collector
  // (deploy, check, dev live-sync) routes its keys through. Disk reads still use
  // the original path via join(), which is win32-safe.
  relPath = toDeployPath(relPath);
  if (relPath.startsWith('functions/')) {
    return { kind: 'function', key: relPath.slice('functions/'.length) };
  }
  if (isFunctionPath(relPath)) {
    return { kind: 'function', key: relPath };
  }
  const staticPath = relPath;
  if (!isTextPath(staticPath)) {
    return { kind: 'binary', key: staticPath };
  }
  return { kind: 'static', key: staticPath };
}

/** Each handler key can carry only one source, even when the contents match. */
export function handlerCollision(paths: Iterable<string>): string | null {
  const sources = new Map<string, string>();
  for (const path of paths) {
    const { kind, key } = classifyKey(path);
    if (kind !== 'function') continue;
    const previous = sources.get(key);
    if (previous && previous !== path) {
      return `${previous} and ${path} both publish as ${key}. Rename one file or exclude it in .somewhereignore.`;
    }
    sources.set(key, path);
  }
  return null;
}

/** Read one file off disk and place it in the right bucket of `out`. */
export function classifyInto(
  out: Pick<CollectedFiles, 'files' | 'functions' | 'binaryFiles'>,
  baseDir: string,
  relPath: string,
  readBinary = true,
) {
  const { kind, key } = classifyKey(relPath);
  const bytes = kind === 'binary' && !readBinary ? Buffer.alloc(0) : readFileSync(join(baseDir, relPath));
  const binary = kind === 'binary' || !isUtf8(bytes);
  if (binary) {
    if (kind === 'function') throw new Error(`Function ${relPath} must contain UTF-8 source text.`);
    out.binaryFiles[key] = readBinary ? bytes.toString('base64') : '';
  } else if (kind === 'function') {
    out.functions[key] = bytes.toString('utf8');
  } else {
    out.files[key] = bytes.toString('utf8');
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function toDeployPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '');
}

interface DeployIgnoreRule {
  negate: boolean;
  directoryOnly: boolean;
  anchored: boolean;
  hasSlash: boolean;
  regex: RegExp;
}

class DeployIgnoreMatcher {
  constructor(
    private readonly rules: DeployIgnoreRule[],
    private readonly deployRules: DeployIgnoreRule[],
    /** "!" lines in .somewhereignore naming a dotfile or sensitive file. */
    readonly unreachableReincludes: string[] = [],
  ) {}

  // Ask Git once per collection for local excludes, nested ignore files and linked
  // worktrees. Never send a partial result if Git cannot check the whole batch.
  gitIgnored(baseDir: string, paths: string[]): Set<string> {
    if (!paths.length) return new Set();
    let dir = realpathSync(baseDir);
    while (!existsSync(join(dir, '.git'))) {
      if (dirname(dir) === dir) return new Set();
      dir = dirname(dir);
    }
    const env = { ...process.env };
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
    const input = paths.join('\0') + '\0';
    const result = spawnSync('git', ['-c', 'core.fsmonitor=false', 'check-ignore', '-z', '--stdin'], {
      cwd: baseDir, env, input, encoding: 'utf8', maxBuffer: Math.max(Buffer.byteLength(input), 1024 * 1024),
    });
    if (result.error || (result.status !== 0 && result.status !== 1)) {
      throw new Error('Could not check which files Git ignores. Run git status in the app folder and fix any errors before retrying.');
    }
    // Only an explicit deployment rule can opt a Git-ignored file back in.
    return new Set(result.stdout.split('\0').filter(path => path &&
      !this.deployRules.some(rule => rule.negate && matchesIgnoreRule(rule, path, false))));
  }

  ignores(relPath: string, isDirectory: boolean): boolean {
    let ignored = false;
    const normalized = toDeployPath(relPath);
    for (const rule of this.rules) {
      if (!matchesIgnoreRule(rule, normalized, isDirectory)) continue;
      ignored = !rule.negate;
    }
    return ignored;
  }

  /** A `!<pattern>` line naming this path — the explicit "publish it anyway"
   *  opt-in the platform already documents for .somewhereignore. */
  reincludes(relPath: string, isDirectory = false): boolean {
    const normalized = toDeployPath(relPath);
    return this.rules.some(
      (rule) => rule.negate && matchesIgnoreRule(rule, normalized, isDirectory),
    );
  }
}

function loadDeployIgnore(baseDir: string): DeployIgnoreMatcher {
  const rules: DeployIgnoreRule[] = [];
  const deployRules: DeployIgnoreRule[] = [];
  const unreachable: string[] = [];
  for (const fileName of ['.gitignore', '.somewhereignore']) {
    const path = join(baseDir, fileName);
    if (!existsSync(path)) continue;
    const lines = readFileSync(path, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const rule = parseIgnoreRule(raw);
      if (!rule) continue;
      rules.push(rule);
      if (fileName === '.somewhereignore') deployRules.push(rule);
      if (fileName === '.somewhereignore' && rule.negate) {
        const named = raw.trim().slice(1).trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
        const last = named.split('/').pop() ?? '';
        if ((last.startsWith('.') && last !== '.well-known') || isSensitiveDeployPath(named)) unreachable.push(raw.trim());
      }
    }
  }
  return new DeployIgnoreMatcher(rules, deployRules, unreachable);
}

function parseIgnoreRule(raw: string): DeployIgnoreRule | null {
  let pattern = raw.trim();
  if (!pattern || pattern.startsWith('#')) return null;

  let escapedLeadingMarker = false;
  if (pattern.startsWith('\\#') || pattern.startsWith('\\!')) {
    pattern = pattern.slice(1);
    escapedLeadingMarker = true;
  }

  const negate = !escapedLeadingMarker && pattern.startsWith('!');
  if (negate) pattern = pattern.slice(1).trim();
  if (!pattern) return null;

  pattern = pattern.replace(/\\/g, '/');
  const anchored = pattern.startsWith('/');
  pattern = pattern.replace(/^\/+/, '');
  const directoryOnly = pattern.endsWith('/');
  pattern = pattern.replace(/\/+$/, '');
  if (!pattern) return null;

  const hasSlash = pattern.includes('/');
  return {
    negate,
    directoryOnly,
    anchored,
    hasSlash,
    regex: globToRegExp(pattern),
  };
}

function matchesIgnoreRule(
  rule: DeployIgnoreRule,
  relPath: string,
  isDirectory: boolean,
): boolean {
  if (rule.directoryOnly && !isDirectory) return false;
  if (rule.anchored || rule.hasSlash) return rule.regex.test(relPath);
  return relPath.split('/').some((segment) => rule.regex.test(segment));
}

function globToRegExp(pattern: string): RegExp {
  let source = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      const next = pattern[i + 1];
      if (next === '*') {
        if (pattern[i + 2] === '/') {
          source += '(?:.*/)?';
          i += 2;
        } else {
          source += '.*';
          i++;
        }
      } else {
        source += '[^/]*';
      }
      continue;
    }
    if (ch === '?') {
      source += '[^/]';
      continue;
    }
    source += escapeRegExp(ch);
  }
  source += '$';
  return new RegExp(source);
}

function escapeRegExp(ch: string): string {
  return /[\\^$+?.()|[\]{}]/.test(ch) ? `\\${ch}` : ch;
}

/** Refusal text when published source names a held-back credentials file, or
 *  null. Names paths only; never the file's contents. */
/** A file that would be published is over the per-file limit. Deploying
 *  without it would remove the live copy, so nothing is sent (,
 *  ). Deliberate exclusions (.somewhereignore, .gitignore)
 *  are how a large local file stays out. */
export function oversizeRefusal(collected: Pick<CollectedFiles, 'oversize'>, limitBytes = MAX_FILE_SIZE): string | null {
  if (collected.oversize.length === 0) return null;
  const limit = limitBytes === MAX_INLINE_DEPLOY_BYTES ? `${MAX_INLINE_DEPLOY_BYTES / 1024 ** 2} MiB inline deploy` : `${formatBytes(limitBytes)} per-file`;
  return [
    `Nothing was sent. ${collected.oversize.length === 1 ? 'This file is' : 'These files are'} over the ${limit} limit and would be left out, which removes any copy already live:`,
    ...collected.oversize.map((entry) => `  ${entry.path} (${formatBytes(entry.bytes)})`),
    ...fileStorageRecovery(collected.oversize),
  ].join('\n');
}

function fileStorageRecovery(entries: ReadonlyArray<{ path: string }>): string[] {
  return [
    'Make the file smaller, or upload it to file storage and add its local path to .somewhereignore before retrying.',
    ...entries.map(({ path }) => {
      const remote = path.replace(/^public\//, '');
      return `  ${cliInvocation()} fs put ${shellQuote(path)} ${shellQuote(remote)}`;
    }),
  ];
}

/** Why an --include entry published nothing, or null when it did. */
function includeHadNoEffect(baseDir: string, raw: string, published: string[]): string | null {
  const path = toDeployPath(raw).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!path || isAbsolute(raw) || path === '..' || path.startsWith('../')) return 'it is outside this project folder; --include takes a path inside it';
  if (!existsSync(join(baseDir, path))) return 'there is no such file or folder in this project';
  if (published.some((p) => p === path || p.startsWith(`${path}/`))) return null;
  if (isSensitiveDeployPath(path)) return 'it is blocked by the sensitive-path policy, which --include does not override';
  if (path.split('/').some((seg) => IGNORE.has(seg) || (seg.startsWith('.') && seg !== '.well-known'))) return 'dotfiles and tool folders are never published, and --include does not override that';
  return 'it is kept out by .gitignore or .somewhereignore, which --include does not override';
}

/**
 * Preview's save loop uploads changed files one batch at a time. Judge each
 * batch the way a deploy judges the tree: files the project's .gitignore or
 * .somewhereignore keeps out are not uploaded, and an uploaded file over the
 * per-file limit refuses the whole batch before anything is read or sent
 *. `paths` are relative to `baseDir`.
 */
export function previewBatchCheck(baseDir: string, paths: string[]): { upload: string[]; ignored: string[]; oversize: Array<{ path: string; bytes: number }> } {
  const ignore = loadDeployIgnore(baseDir);
  const gitIgnored = ignore.gitIgnored(baseDir, paths.map(toDeployPath));
  const upload: string[] = [], ignored: string[] = [], oversize: Array<{ path: string; bytes: number }> = [];
  for (const raw of paths) {
    const rel = toDeployPath(raw);
    const parts = rel.split('/');
    const kept = parts.some((_, i) => ignore.ignores(parts.slice(0, i + 1).join('/'), i < parts.length - 1));
    if (kept || gitIgnored.has(rel)) { ignored.push(rel); continue; }
    let bytes = 0;
    try { bytes = statSync(join(baseDir, raw)).size; } catch { /* vanished: the caller skips it */ }
    if (bytes > MAX_FILE_SIZE) oversize.push({ path: rel, bytes });
    upload.push(raw);
  }
  return { upload, ignored, oversize };
}

/** The save-loop form of oversizeRefusal: nothing in this save was sent. */
export function previewOversizeRefusal(oversize: Array<{ path: string; bytes: number }>): string {
  return [
    `Nothing in this save was sent: ${oversize.length === 1 ? 'this file is' : 'these files are'} over the ${formatBytes(MAX_FILE_SIZE)} per-file limit:`,
    ...oversize.map((entry) => `  ${entry.path} (${formatBytes(entry.bytes)})`),
    ...fileStorageRecovery(oversize),
    'The last successful preview is still served. Save an app file again to send the held changes.',
  ].join('\n');
}

export function sensitiveReferenceRefusal(collected: Pick<CollectedFiles, 'sensitive'>): string | null {
  const referenced = collected.sensitive.filter((entry) => entry.referencedBy.length > 0);
  if (referenced.length === 0) return null;
  const example = referenced[0];
  const envName = example.path.slice(example.path.lastIndexOf('/') + 1).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase() || 'SECRET';
  return [
    'Nothing was sent. Your source references a file blocked by the sensitive-path policy, which is never uploaded:',
    ...referenced.map((entry) => `  ${entry.referencedBy.join(', ')} mentions ${entry.path}`),
    'This is a filename match in your source, not an import analysis. Code that loads the file would fail once deployed, because the file is not published.',
    `To use it, keep it out of your source: save it as a project secret (${cliInvocation()} env set ${envName} --stdin < ${shellQuote(example.path)}) and read it inside a function with sw.env.${envName}.`,
    'If nothing loads it (for example, only a comment mentions it), add it to .somewhereignore or move it out of this folder, then run the command again.',
  ].join('\n');
}

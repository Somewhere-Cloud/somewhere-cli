/**
 * Local-typecheck scaffolding for a pulled project tree.
 *
 * `somewhere pull` brings down raw source but no tsconfig.json / package.json,
 * so a local `tsc --noEmit` has nothing to run against — a dropped import
 * (TS2304 "X is not defined") sails through and only 500s in production. This
 * writes the two files a typecheck needs, lenient enough that untyped esm.sh
 * deps don't drown the real "undefined symbol" signal:
 *   - skipLibCheck            — don't typecheck dep .d.ts (and most deps ship none)
 *   - noImplicitAny: false    — untyped imports become `any`, not errors
 *   - moduleResolution bundler + jsx react-jsx — match the deploy compiler
 *
 * Both files are written ONLY when absent. A project that ships its own
 * tsconfig.json / package.json keeps it untouched.
 */

import { lstatSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { sha256, type BaseFiles } from './base-files.js';
import { TYPECHECK_TYPESCRIPT_VERSION } from './typecheck-version.js';

export const SCAFFOLD_TSCONFIG_FILENAME = 'tsconfig.json';
export const STARTER_VITE_VERSION = '7.2.2';
export const SCAFFOLD_PACKAGE_FILENAME = 'package.json';
export const SCAFFOLD_GITIGNORE_FILENAME = '.gitignore';

/**
 * The starters' .gitignore ( item 8). Deploys skip dotfiles, so a
 * pulled app never brings one down, and `somewhere typecheck`/`dev` then leave
 * the generated schema declarations (thousands of lines under src/) untracked
 * in git. The `somewhere init` starters ship this same text (they call this
 * function); a test pins them.
 */
export function buildScaffoldGitignore(): string {
  return 'node_modules\ndist\nbuild\n.env\n# Generated from db/schema.ts by somewhere typecheck, dev and deploy.\n__somewhere_data.d.ts\n__somewhere_files.d.ts\n'
    // This folder's own CLI state: its deploy base, test results and test accounts. Never shared.
    + '.somewhere/\n';
}

/**
 * The lenient tsconfig that catches undefined symbols (TS2304) without
 * flagging every untyped dependency import. Returned as a pretty JSON string.
 */
export function buildScaffoldTsconfig(): string {
  const config = {
    // Written by `somewhere pull` so `tsc --noEmit` / `somewhere typecheck`
    // can catch undefined symbols before deploy. Edit freely — it's yours now.
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      lib: ['ES2022', 'DOM', 'DOM.Iterable'],
      jsx: 'react-jsx',
      strict: true,
      // Lenient where untyped esm.sh deps would otherwise create noise that
      // buries the real "undefined symbol" errors we care about.
      noImplicitAny: false,
      skipLibCheck: true,
      allowJs: true,
      checkJs: false,
      esModuleInterop: true,
      resolveJsonModule: true,
      forceConsistentCasingInFileNames: true,
      noEmit: true,
    },
    // TypeScript 5.9.3 and 7.1-dev both returned TS18003 for a fresh Vite
    // src/main.tsx when this was the bare directory string ".".
    include: ['**/*'],
    exclude: ['node_modules', 'dist', 'build'],
  };
  return JSON.stringify(config, null, 2) + '\n';
}

/**
 * A minimal package.json carrying whatever deps we could recover. `deps` comes
 * from a pulled package.json if the project shipped one; otherwise empty (the
 * lenient tsconfig treats unresolved imports as `any`, so a typecheck still
 * runs and still catches local undefined-symbol bugs).
 */
export function buildScaffoldPackageJson(
  projectName: string,
  deps: Record<string, string>,
): string {
  const pkg = {
    name: sanitizePackageName(projectName),
    private: true,
    version: '0.0.0',
    type: 'module',
    // Scaffolded by `somewhere pull` for local typechecking. Your deployed
    // dependency versions live on the platform; this mirrors them when known.
    dependencies: deps,
    devDependencies: {
      typescript: TYPECHECK_TYPESCRIPT_VERSION,
    },
  };
  return JSON.stringify(pkg, null, 2) + '\n';
}

/** npm package names: lowercase, no spaces, safe charset. */
export function sanitizePackageName(name: string): string {
  const cleaned = String(name || 'somewhere-project')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '');
  return cleaned || 'somewhere-project';
}

/**
 * Pull a `dependencies` map out of a pulled package.json's raw text, if one
 * was in the project source. Returns {} on anything unparseable — the
 * scaffold stays lenient by design, so a missing/garbled deps map is fine.
 */
export function extractDeps(packageJsonText: string | undefined): Record<string, string> {
  if (!packageJsonText) return {};
  try {
    const parsed = JSON.parse(packageJsonText) as {
      dependencies?: Record<string, string>;
    };
    const deps = parsed.dependencies;
    if (deps && typeof deps === 'object') {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(deps)) {
        if (typeof v === 'string') out[k] = v;
      }
      return out;
    }
  } catch {
    // unparseable — fall through to empty
  }
  return {};
}

/** A pulled folder can keep its local tooling without publishing it as app source. */
export function unchangedPullScaffolds(dir: string, base: BaseFiles | null): Record<string, string> {
  const hashes: Record<string, string> = {};
  if (!base) return hashes;
  const defaults = {
    [SCAFFOLD_PACKAGE_FILENAME]: buildScaffoldPackageJson(basename(dir), {}),
    [SCAFFOLD_TSCONFIG_FILENAME]: buildScaffoldTsconfig(),
  };
  for (const [path, generated] of Object.entries(defaults)) {
    if (Object.hasOwn(base.files, path)) continue;
    const local = join(dir, path);
    if (!lstatSync(local, { throwIfNoEntry: false })?.isFile()) continue;
    const hash = sha256(readFileSync(local));
    if (hash === (base.scaffolds ? base.scaffolds[path] : sha256(generated))) hashes[path] = hash;
  }
  return hashes;
}

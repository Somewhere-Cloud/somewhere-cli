import { DEPLOY_CHECK_TYPESCRIPT_VERSION } from '../dist/lib/deploy-check.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
const typecheckModule = process.env.SOMEWHERE_TEST_SOURCE
  ? '../src/lib/typecheck.ts'
  : '../dist/lib/typecheck.js';
const scaffoldModule = process.env.SOMEWHERE_TEST_SOURCE
  ? '../src/lib/scaffold.ts'
  : '../dist/lib/scaffold.js';
const typecheckCommandModule = process.env.SOMEWHERE_TEST_SOURCE
  ? '../src/commands/typecheck.ts'
  : '../dist/commands/typecheck.js';
const {
  ensureDeclaredTypePackages,
  npxTscInvocation,
  parseTscOutput,
  planDeclaredTypePackages,
  runTypecheck,
  typecheckArgs,
} = await import(typecheckModule);
const { buildScaffoldPackageJson, buildScaffoldTsconfig } = await import(scaffoldModule);
const { MISSING_TSCONFIG_GUIDANCE, reportTypecheck } = await import(typecheckCommandModule);

test('missing-config guidance distinguishes new source from an existing deployed app', () => {
  assert.equal(
    MISSING_TSCONFIG_GUIDANCE,
    'No tsconfig.json here to typecheck against. Add a local tsconfig.json for a new app, or run `somewhere pull` for an existing deployed app.',
  );
});

test('typecheck verdict is advisory on errors and keeps the clean summary unchanged', (t) => {
  const stdout = [];
  const stderr = [];
  t.mock.method(console, 'log', (...args) => stdout.push(args.join(' ')));
  t.mock.method(console, 'error', (...args) => stderr.push(args.join(' ')));

  reportTypecheck({
    ok: false,
    errors: [
      {
        file: 'src/one.ts',
        line: 1,
        column: 2,
        code: 'TS2322',
        message: 'Type number is not assignable to type string.',
      },
      {
        file: 'src/two.ts',
        line: 3,
        column: 4,
        code: 'TS2304',
        message: "Cannot find name 'missing'.",
      },
    ],
    via: 'npx',
    raw: '',
  });

  assert.equal(
    stderr[0],
    '✗ 2 type errors (via npx tsc) — exit 1. `somewhere deploy` stops before upload.',
  );
  assert.ok(stdout.includes(
    '  src/one.ts:1:2 TS2322 Type number is not assignable to type string.',
  ));
  assert.ok(stdout.includes(
    "  src/two.ts:3:4 TS2304 Cannot find name 'missing'.",
  ));

  stdout.length = 0;
  stderr.length = 0;
  reportTypecheck({
    ok: true,
    errors: [],
    via: 'project',
    raw: '',
  });

  assert.deepEqual(stdout, ['✓ Typecheck clean (via project tsc).']);
  assert.deepEqual(stderr, []);
});

test('npx fallback installs the typescript package before invoking tsc', () => {
  assert.deepEqual(npxTscInvocation('linux'), {
    command: 'npx',
    args: ['-y', '-p', `typescript@${DEPLOY_CHECK_TYPESCRIPT_VERSION}`, 'tsc'],
    via: 'npx',
  });
  assert.equal(npxTscInvocation('win32').command, 'npx.cmd');
});

test('typecheck explicitly loads the scaffolded project config without file args', () => {
  assert.deepEqual(typecheckArgs(), [
    '--project',
    'tsconfig.json',
    '--noEmit',
    '--pretty',
    'false',
  ]);
});

test('parseTscOutput extracts file:line:col, code, message', () => {
  const out = [
    "functions/api/tts.ts(4,16): error TS2304: Cannot find name 'sanitizeForSpeech'.",
    'src/App.tsx(12,3): error TS2322: Type number is not assignable to type string.',
    'noise line that is not a diagnostic',
  ].join('\n');
  const errors = parseTscOutput(out);
  assert.equal(errors.length, 2);
  assert.deepEqual(errors[0], {
    file: 'functions/api/tts.ts',
    line: 4,
    column: 16,
    code: 'TS2304',
    message: "Cannot find name 'sanitizeForSpeech'.",
  });
  assert.equal(errors[1].code, 'TS2322');
});

test('parseTscOutput keeps the first cause tsc prints under an error', () => {
  const errors = parseTscOutput([
    'src/a.ts(2,7): error TS2322: Type A is not assignable to type B.',
    '  Types of property q are incompatible.',
    '    Type string is not assignable to type number.',
    'src/b.ts(3,9): error TS2769: No overload matches this call.',
    "  Overload 1 of 2, '(a: string): void', gave the following error.",
    '    Argument of type boolean is not assignable to parameter of type string.',
    "  Overload 2 of 2, '(a: number): void', gave the following error.",
    '    Argument of type boolean is not assignable to parameter of type number.',
    "src/c.ts(4,1): error TS2304: Cannot find name 'gone'.",
  ].join('\n'));
  assert.deepEqual(errors.map(({ file, line, column, message }) => [file, line, column, message]), [
    ['src/a.ts', 2, 7, 'Type A is not assignable to type B.\n  Types of property q are incompatible.\n    Type string is not assignable to type number.'],
    ['src/b.ts', 3, 9, 'No overload matches this call.\n    Argument of type boolean is not assignable to parameter of type string.'],
    ["src/c.ts", 4, 1, "Cannot find name 'gone'."],
  ]);
});

function fixture(files) {
  const dir = mkdtempSync(join(tmpdir(), 'sw-tc-'));
  writeFileSync(join(dir, 'tsconfig.json'), buildScaffoldTsconfig());
  writeFileSync(join(dir, 'package.json'), buildScaffoldPackageJson('fresh-pull', {}));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

test('a fresh pull scaffold is clean via somewhere typecheck and bare tsc', async () => {
  const dir = fixture({
    'src/main.ts': 'export const answer: number = 42;\n',
  });

  const cliResult = await runTypecheck(dir);
  assert.equal(cliResult.ok, true, cliResult.raw);

  const require = createRequire(import.meta.url);
  const tscBin = require.resolve('typescript/bin/tsc');
  const bareResult = spawnSync(
    process.execPath,
    [tscBin, '--noEmit', '--pretty', 'false'],
    { cwd: dir, encoding: 'utf8' },
  );
  const bareOutput = `${bareResult.stdout ?? ''}${bareResult.stderr ?? ''}`;
  assert.equal(bareResult.status, 0, bareOutput);
});

test('runTypecheck catches a dropped import (TS2304) with file:line', async () => {
  const dir = fixture({
    'api/tts.ts':
      'export default async function (req, sw) {\n' +
      '  const t = sanitizeForSpeech("hi");\n' +
      '  return Response.json({ t });\n' +
      '}\n',
  });
  const r = await runTypecheck(dir);
  assert.equal(r.ok, false);
  const undef = r.errors.find((e) => e.code === 'TS2304');
  assert.ok(undef, 'TS2304 reported');
  assert.equal(undef.file.replace(/\\/g, '/').endsWith('api/tts.ts'), true);
  assert.equal(undef.line, 2);
});

test('runTypecheck is clean once the symbol is defined', async () => {
  const dir = fixture({
    'api/tts.ts':
      'function sanitizeForSpeech(s) { return s; }\n' +
      'export default async function (req, sw) {\n' +
      '  const t = sanitizeForSpeech("hi");\n' +
      '  return Response.json({ t });\n' +
      '}\n',
  });
  const r = await runTypecheck(dir);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.errors.length, 0);
});

test('runTypecheck ignores unresolved bare-import noise (TS2307/TS2875) but keeps TS2304', async () => {
  const dir = fixture({
    'api/tts.ts':
      "import { z } from 'zod';\n" +
      'export default async function (req, sw) {\n' +
      '  z.object({});\n' +
      '  const t = sanitizeForSpeech("hi");\n' +
      '  return Response.json({ t });\n' +
      '}\n',
  });
  const r = await runTypecheck(dir);
  assert.equal(r.ok, false);
  assert.ok(r.errors.every((e) => e.code !== 'TS2307'), 'no module-resolution noise');
  assert.ok(r.errors.some((e) => e.code === 'TS2304'), 'dropped import still caught');
});

test('parseTscOutput names the 100-row rule when a list limit is out of range', async () => {
  const { parseTscOutput, PAGE_LIMIT_EXPLANATION } = await import('../dist/lib/typecheck.js');
  const out = [
    'src/notes.ts(3,40): error TS2769: No overload matches this call.',
    "  Overload 1 of 2, '(options: { limit?: undefined; after?: string | undefined; where?: unknown; ownerOnly?: true | undefined; can: true; }): Promise<{ data: Row[] }>', gave the following error.",
    "    Type 'number' is not assignable to type 'undefined'.",
    'src/other.ts(1,1): error TS2322: Type string is not assignable to type number.',
  ].join('\n');
  const errors = parseTscOutput(out);
  assert.equal(errors.length, 2);
  assert.ok(errors[0].message.includes(PAGE_LIMIT_EXPLANATION), errors[0].message);
  assert.ok(!errors[1].message.includes(PAGE_LIMIT_EXPLANATION));
  const auth = parseTscOutput([
    'api/users.ts(2,45): error TS2769: No overload matches this call.',
    "  Overload 1 of 2, '(options: { emails: readonly string[]; limit?: undefined; cursor?: undefined; }): Promise<...>', gave the following error.",
    "    Type 'number' is not assignable to type 'undefined'.",
    "    Object literal may only specify known properties, but 'email' does not exist in type 'Options'. Did you mean to write 'emails'?",
  ].join('\n'));
  assert.equal(auth.length, 1);
  assert.doesNotMatch(auth[0].message, /data list|Browser list/);
  assert.match(auth[0].message, /Did you mean to write 'emails'/);

});

test('schema diagnostics put the parser line in the location and name the file once', async () => {
  const dir = fixture({
    'db/schema.ts': [
      "import { schema, table, owner } from 'somewhere/db';",
      '',
      'export default schema({',
      '  notes: table({ id: mystery() }, { scope: owner() }),',
      '});',
    ].join('\n'),
  });
  const result = await runTypecheck(dir);
  assert.equal(result.ok, false);
  const [error] = result.errors;
  assert.equal(error.file, 'db/schema.ts');
  assert.equal(error.line, 4);
  assert.equal(error.code, 'SCHEMA_DECLARATION_INVALID');
  assert.match(error.message, /unknown column type "mystery"/);
  assert.ok(!error.message.includes('db/schema.ts'));
  assert.equal(result.raw.split('db/schema.ts').length, 2);
});

test('runTypecheck keeps a missing relative import: the deploy is missing that file too', async () => {
  const dir = fixture({
    'api/tts.ts':
      "import { helper } from './does-not-exist';\n" +
      'export default async function (req, sw) {\n' +
      '  return Response.json({ ok: helper() });\n' +
      '}\n',
  });
  const r = await runTypecheck(dir);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'TS2307' && e.message.includes('./does-not-exist')), JSON.stringify(r.errors));
});

test('runTypecheck treats a tree with only unresolved imports as ok', async () => {
  const dir = fixture({
    'api/tts.ts':
      "import { z } from 'zod';\n" +
      'export default async function (req, sw) {\n' +
      '  return Response.json({ ok: true, s: z.string() });\n' +
      '}\n',
  });
  const r = await runTypecheck(dir);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
});

test('typecheck defers generated API imports to deploy and prints one notice', async (t) => {
  const dir = fixture({
    'api/echo.ts': `export const typed = 'somewhere:v1';
export type Contract = { input: { text: string }; output: { text: string } };
export default async (request: Request) => Response.json(await request.json());
`,
    'src/main.ts': "import { api } from 'somewhere:api'; void api;\n",
    'src/other.ts': "import { api } from 'somewhere:api'; void api;\n",
  });
  const stderr = [];
  t.mock.method(process.stderr, 'write', (chunk) => { stderr.push(String(chunk)); return true; });
  const local = await runTypecheck(dir);
  assert.equal(local.ok, true, JSON.stringify(local.errors));
  assert.deepEqual(stderr.filter(line => line.includes('somewhere:api')), [
    'The somewhere:api import is checked at deploy, where its client is generated.\n',
  ]);
});

test('runTypecheck accepts a fresh Vite-shaped scaffold', async () => {
  const dir = fixture({
    'package.json': JSON.stringify({
      type: 'module',
      dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0', vite: '^7.0.0' },
    }),
    'index.html': '<div id="root"></div>',
    'src/main.tsx':
      "import React from 'react';\n" +
      "import { createRoot } from 'react-dom/client';\n" +
      "createRoot(document.getElementById('root')).render(<React.StrictMode><main>Hello</main></React.StrictMode>);\n",
  });
  const r = await runTypecheck(dir);
  assert.equal(r.ok, true, r.raw);
});

//  — a type package declared in package.json but not yet installed
// is a missing tree, not a code error, and the first check on a fresh pull said
// otherwise. These fixtures pin both directions: declared-but-missing resolves
// and passes; genuinely undeclared still fails with the real diagnostic.
function typesFixture(files) {
  const dir = mkdtempSync(join(tmpdir(), 'sw-declared-types-'));
  for (const [name, body] of Object.entries(files)) {
    const target = join(dir, name);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, body);
  }
  return dir;
}

test('a declared but uninstalled type package is planned for resolution', () => {
  const dir = typesFixture({
    'package.json': JSON.stringify({
      name: 'fixture',
      devDependencies: { '@types/react': '^18.3.0', typescript: '5.9.2' },
      dependencies: { '@types/node': '^22.0.0', react: '^18.3.1' },
    }),
  });
  const plan = planDeclaredTypePackages(dir);
  assert.deepEqual(plan.missing.sort(), ['@types/node', '@types/react']);
  assert.deepEqual(plan.specs.sort(), ['@types/node@^22.0.0', '@types/react@^18.3.0']);
  // Narrow by design: only @types/* the project declares. Runtime deps and the
  // compiler itself are never dragged in by this step.
  assert.ok(!plan.specs.some((spec) => spec.startsWith('react@') || spec.startsWith('typescript@')));
});

test('an already installed type package plans nothing, so a warm tree pays no cost', () => {
  const dir = typesFixture({
    'package.json': JSON.stringify({ devDependencies: { '@types/react': '^18.3.0' } }),
    'node_modules/@types/react/index.d.ts': 'export {};',
    'node_modules/@types/react/package.json': '{}',
  });
  assert.deepEqual(planDeclaredTypePackages(dir), { specs: [], missing: [] });

  let invoked = false;
  const result = ensureDeclaredTypePackages(dir, () => { invoked = true; });
  assert.equal(invoked, false, 'no installer should be spawned for a warm tree');
  assert.equal(result.installed, false);
});

test('a project that declares no type packages plans nothing', () => {
  const bare = typesFixture({
    'package.json': JSON.stringify({ dependencies: { react: '^18.3.1' } }),
  });
  assert.deepEqual(planDeclaredTypePackages(bare), { specs: [], missing: [] });
  // No manifest at all is a no-op too, never a throw.
  assert.deepEqual(planDeclaredTypePackages(typesFixture({})), { specs: [], missing: [] });
});

test('resolving declared types makes the FIRST check clean without a manual install', async () => {
  const dir = typesFixture({
    'package.json': JSON.stringify({ devDependencies: { '@types/fixture-globals': '^1.0.0' } }),
    'tsconfig.json': buildScaffoldTsconfig(),
    'index.ts': 'export const seats: FixtureSeatCount = 4;\n',
  });

  // Before resolution the declared package is simply absent from the tree.
  assert.deepEqual(planDeclaredTypePackages(dir).missing, ['@types/fixture-globals']);
  const cold = await runTypecheck(dir, { installTypePackages: false });
  assert.equal(cold.ok, false, 'an unresolved declared type should not pass');
  assert.ok(cold.errors.some((e) => e.code === 'TS2304'), JSON.stringify(cold.errors));

  // Resolution stands in for npm here so the fixture stays offline; the specs it
  // receives are the real ones the CLI would hand npm.
  const seen = [];
  const resolved = ensureDeclaredTypePackages(dir, (specs, cwd) => {
    seen.push({ specs, cwd });
    mkdirSync(join(dir, 'node_modules', '@types', 'fixture-globals'), { recursive: true });
    writeFileSync(
      join(dir, 'node_modules', '@types', 'fixture-globals', 'index.d.ts'),
      'declare type FixtureSeatCount = number;\n',
    );
    writeFileSync(
      join(dir, 'node_modules', '@types', 'fixture-globals', 'package.json'),
      JSON.stringify({ name: '@types/fixture-globals', version: '1.0.0', types: 'index.d.ts' }),
    );
  });
  assert.deepEqual(seen, [{ specs: ['@types/fixture-globals@^1.0.0'], cwd: dir }]);
  assert.equal(resolved.installed, true);

  const warm = await runTypecheck(dir, { installTypePackages: false });
  assert.equal(warm.ok, true, `expected a clean first check, got ${warm.raw}`);
});

test('a genuinely undeclared symbol still fails with its real diagnostic', async () => {
  const dir = typesFixture({
    'package.json': JSON.stringify({ devDependencies: {} }),
    'tsconfig.json': buildScaffoldTsconfig(),
    'index.ts': 'export const value = sanitizeForSpeech("hi");\n',
  });
  // Nothing to resolve, and resolution must never invent a package to silence this.
  assert.deepEqual(planDeclaredTypePackages(dir), { specs: [], missing: [] });
  const result = await runTypecheck(dir);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((e) => e.code === 'TS2304' && /sanitizeForSpeech/.test(e.message)),
    JSON.stringify(result.errors),
  );
});

test('resolution fails open: an installer that throws never blocks the check', async () => {
  const dir = typesFixture({
    'package.json': JSON.stringify({ devDependencies: { '@types/never-there': '^1.0.0' } }),
    'tsconfig.json': buildScaffoldTsconfig(),
    'index.ts': 'export const ok = 1;\n',
  });
  const outcome = ensureDeclaredTypePackages(dir, () => {
    throw new Error('offline');
  });
  assert.equal(outcome.installed, false);
  assert.deepEqual(outcome.missing, ['@types/never-there']);

  const result = await runTypecheck(dir, { installTypePackages: false });
  assert.equal(result.ok, true, `the check must still run and report: ${result.raw}`);
});

test('deploy checks Vite env types and Somewhere api without checking foreign functions', async () => {
  const dir = fixture({
    'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'esnext', types: [] }, include: ['**/*.ts'] }),
    'node_modules/vite/client.d.ts': 'interface ImportMeta { readonly env: { readonly VITE_URL: string } }',
    'src/main.ts': 'export const url: string = import.meta.env.VITE_URL;',
    'supabase/functions/hello/index.ts': 'Deno.serve(() => new Response());',
    'api/hello.ts': 'export const GET = () => missingHandler();',
  });
  const result = await runTypecheck(dir, { deploy: true });
  assert.deepEqual(result.errors.map(error => error.file), ['api/hello.ts'], result.raw);
});

test('default CLI typecheck skips provider functions and --project checks them', () => {
  const dir = fixture({
    'package.json': '{"private":true}',
    'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'esnext', types: [] }, include: ['**/*.ts'] }),
    'src/main.ts': 'export const active = true;',
    'supabase/functions/hello/index.ts': 'Deno.serve(() => new Response());',
  });
  const typescript = dirname(createRequire(import.meta.url).resolve('typescript/package.json'));
  mkdirSync(join(dir, 'node_modules'));
  symlinkSync(typescript, join(dir, 'node_modules', 'typescript'), 'junction');
  const cli = join(import.meta.dirname, '../dist/index.js');
  const config = mkdtempSync(join(tmpdir(), 'sw-tc-config-'));
  const run = (args) => spawnSync(process.execPath, [cli, 'typecheck', ...args], {
    cwd: dir,
    env: { ...process.env, SOMEWHERE_CONFIG_DIR: config },
    encoding: 'utf8',
  });
  const normal = run([]);
  assert.equal(normal.status, 0, normal.stdout + normal.stderr);
  assert.match(normal.stdout, /Typecheck clean \(via \w+ tsc\)\. `[^`]+ deploy` runs this same check before it uploads\./);
  const full = run(['--project']);
  assert.equal(full.status, 1, full.stdout + full.stderr);
  assert.match(full.stdout + full.stderr, /supabase\/functions\/hello\/index\.ts.*TS2304/);
});

// The verdict line and the exit code agree (tsk_48c09b04): CLI 0.38.202 printed "Typecheck clean" over a
// data filter the platform refuses and exited 1.
test('a refused data filter fails typecheck in words and exit code, never "clean"', () => {
  const dir = fixture({
    'src/main.ts': 'export const active = true;',
    'tests/list.mjs': "import { openTestApp } from '@somewhere-cloud/cli/testing';\n"
      + 'const app = await openTestApp();\n'
      + "await app.data.items.list({ where: { due: { gte: '2026-01-01' } } });\n",
  });
  const typescript = dirname(createRequire(import.meta.url).resolve('typescript/package.json'));
  mkdirSync(join(dir, 'node_modules'));
  symlinkSync(typescript, join(dir, 'node_modules', 'typescript'), 'junction');
  const result = spawnSync(process.execPath, [join(import.meta.dirname, '../dist/index.js'), 'typecheck'], {
    cwd: dir,
    env: { ...process.env, SOMEWHERE_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'sw-tc-config-')) },
    encoding: 'utf8',
  });
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 1, output);
  assert.doesNotMatch(output, /clean/i);
  assert.match(output, /Typecheck failed\./);
  assert.match(output, /1 data filter the platform refuses live/);
});

test('the deploy project cache is reused and changed source is still checked', { skip: process.platform === 'win32' }, async () => {
  const dir = fixture({ 'src/main.ts': 'export const answer: number = 42;\n' });
  const compiler = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  const bin = join(dir, 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'tsc'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(compiler)} "$@"\n`, { mode: 0o755 });
  const check = () => runTypecheck(dir, { deploy: true });
  assert.equal((await check()).ok, true);
  assert.equal(existsSync(join(dir, 'node_modules', '.cache', 'somewhere', 'deploy.tsbuildinfo')), true);
  assert.equal((await check()).ok, true);
  writeFileSync(join(dir, 'src/main.ts'), 'export const answer: number = "changed";\n');
  const changed = await check();
  assert.equal(changed.ok, false);
  assert.ok(changed.errors.some(error => error.code === 'TS2322'));
});

test('the deploy check skips tsc only while nothing it reads changed since it last passed', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fixture({ 'src/main.ts': 'export const answer: number = 42;\n', 'README.md': 'one\n' });
  const compiler = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  const bin = join(dir, 'node_modules', '.bin');
  const runs = join(dir, 'tsc-runs');
  mkdirSync(bin, { recursive: true });
  // Counts only the check itself, not the --showConfig read every deploy check makes.
  writeFileSync(join(bin, 'tsc'), `#!/bin/sh\ncase "$*" in *--showConfig*) ;; *) echo run >> ${JSON.stringify(runs)} ;; esac\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(compiler)} "$@"\n`, { mode: 0o755 });
  const stderr = [];
  t.mock.method(process.stderr, 'write', (chunk) => { stderr.push(String(chunk)); return true; });
  const count = () => existsSync(runs) ? readFileSync(runs, 'utf8').split('\n').filter(Boolean).length : 0;
  const check = async () => (await runTypecheck(dir, { deploy: true })).ok;

  assert.equal(await check(), true);
  assert.equal(count(), 1);
  assert.equal(await check(), true, 'unchanged: the recorded pass stands');
  assert.equal(count(), 1);
  assert.ok(stderr.some(line => line.includes('types were not checked again')), 'and says so');
  writeFileSync(join(dir, 'README.md'), 'two\n');
  assert.equal(await check(), true, 'a file the check does not read');
  assert.equal(count(), 1);

  writeFileSync(join(dir, 'src/main.ts'), 'export const answer: number = "changed";\n');
  assert.equal(await check(), false, 'a checked file changed: tsc runs and fails');
  assert.equal(count(), 2);
  assert.equal(await check(), false, 'a failure is never remembered');
  assert.equal(count(), 3);
  writeFileSync(join(dir, 'src/main.ts'), 'export const answer: number = 42;\n');
  assert.equal(await check(), true);
  assert.equal(count(), 4);

  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, module: 'esnext', types: [] }, include: ['**/*.ts'] }));
  assert.equal(await check(), true, 'the config changed');
  assert.equal(count(), 5);
  writeFileSync(join(dir, 'package-lock.json'), '{"lockfileVersion":3}');
  assert.equal(await check(), true, 'the dependency lock changed');
  assert.equal(count(), 6);
  writeFileSync(join(dir, 'src/extra.ts'), 'export const more = 1;\n');
  assert.equal(await check(), true, 'a new checked file');
  assert.equal(count(), 7);
  assert.equal((await runTypecheck(dir, {})).ok, true, 'the full project check never uses the record');
  assert.equal(count(), 8);
});

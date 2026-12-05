import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { lintProject } from '../dist/lib/source-lint.js';
import { genericLint } from '../dist/lib/generic-lint.js';
import { collectFiles } from '../dist/lib/files.js';
import { collectNotices } from '../dist/lib/notify/index.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const vendor = require('../runtime/source-lint.cjs');
const fixtures = JSON.parse(readFileSync(new URL('fixtures/source-lint.json', import.meta.url), 'utf8'));
function project(files, functions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'source-lint-'));
  for (const [file, source] of Object.entries({ ...files, ...functions })) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), source);
  }
  return dir;
}

for (const fixture of fixtures) test(fixture.name, async () => {
  const dir = project(fixture.files, fixture.functions);
  const result = await lintProject(dir);
  assert.deepEqual(result.findings.map(({ rule, file, line }) => ({ rule, file, line })), fixture.expected);
  const declarationFailed = fixture.expected.some(({ rule }) => rule === 'somewhere/schema-declaration');
  assert.equal(result.ok, !declarationFailed, 'advisory findings pass, but a schema that prevents a check fails');
  assert.equal(result.generic.status, 'not-requested');
  assert.equal(result.coverage.authorization, 'not-assessed');
  const collected = collectFiles(dir);
  const shared = await vendor.lintSourceSnapshot(collected.files, collected.functions);
  for (const key of Object.keys(shared)) assert.deepEqual(result[key], shared[key], key);
  assert.ok(!JSON.stringify(result).includes('sk_live_Fx7Qm2Lp9Rz4Kd8Wn3Ty6Hv1Bc5'));
});

test('offline CLI needs no account, makes no network attempt and leaves source unchanged', () => {
  const dir = project({ 'src/main.ts': 'export const n = 1;' });
  const scratch = mkdtempSync(join(tmpdir(), 'source-lint-offline-'));
  const marker = join(scratch, 'network-attempts');
  const preload = join(scratch, 'offline.mjs');
  writeFileSync(preload, `import { appendFileSync } from 'node:fs';\nimport net from 'node:net';\nimport tls from 'node:tls';\nimport { syncBuiltinESMExports } from 'node:module';\nconst fail = () => { appendFileSync(${JSON.stringify(marker)}, 'attempt\\n'); throw new Error('Network forbidden during lint'); };\nglobalThis.fetch = fail; net.connect = fail; net.createConnection = fail; net.Socket.prototype.connect = fail; tls.connect = fail; syncBuiltinESMExports();\n`);
  const run = spawnSync(process.execPath, ['--import', preload, join(root, 'dist/index.js'), 'lint', dir, '--json'], {
    encoding: 'utf8', env: { ...process.env, SOMEWHERE_CONFIG_DIR: join(scratch, 'config'), SOMEWHERE_NO_NOTIFICATIONS: '', CI: '' }, timeout: 10_000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).ok, true);
  assert.ok(!readdirSync(scratch).includes('network-attempts'));
  assert.deepEqual(readdirSync(dir), ['src']);
  assert.equal(readFileSync(join(dir, 'src/main.ts'), 'utf8'), 'export const n = 1;');
});

test('typecheck reports the platform lint warning alongside a clean TypeScript result', () => {
  const source = 'export default function handler() { return Response.json({ ok: true }); }';
  const dir = project({
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ['api'] }),
    'api/docs/index.ts': source,
    'api/docs.ts': source,
  });
  mkdirSync(join(dir, 'node_modules'));
  symlinkSync(join(root, 'node_modules/.bin'), join(dir, 'node_modules/.bin'));
  const config = mkdtempSync(join(tmpdir(), 'typecheck-lint-config-'));
  const run = spawnSync(process.execPath, [join(root, 'dist/index.js'), 'typecheck', dir, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, SOMEWHERE_CONFIG_DIR: config },
    timeout: 10_000,
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const result = JSON.parse(run.stdout);
  assert.equal(result.ok, true);
  const warning = result.sourceLint.findings.find(({ rule }) => rule === 'somewhere/index-route');
  assert.ok(warning?.fix);
});

test('typecheck prints a declaration diagnostic once and keeps independent lint findings', () => {
  const handler = 'export default () => Response.json({ ok: true });';
  const dir = project({
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true }, include: ['api', 'db'] }),
    'db/schema.ts': `
      import { schema, table, id, text, owner, parent } from 'somewhere/db';
      export default schema({
        posts: table({ id: id() }, { scope: owner() }),
        comments: table({ id: id(), post_id: text({ references: 'posts', onDelete: 'cascade' }), author_id: text() }, {
          scope: parent({ via: 'post_id', author: 'author_id', update: ['author'] }),
        }),
      });
    `,
    'api/help.ts': handler,
    'api/help/index.ts': handler,
  });
  const config = mkdtempSync(join(tmpdir(), 'typecheck-schema-dedup-'));
  const command = (...args) => spawnSync(process.execPath, [join(root, 'dist/index.js'), 'typecheck', dir, ...args], {
    encoding: 'utf8', env: { ...process.env, SOMEWHERE_CONFIG_DIR: config }, timeout: 10_000,
  });
  const text = command();
  assert.equal(text.status, 1, text.stdout + text.stderr);
  assert.equal(text.stdout.match(/must name a declared text/g)?.length, 1);
  assert.doesNotMatch(text.stdout, /declaration only/);
  assert.match(text.stdout, /somewhere\/index-route/);
  const json = command('--json');
  assert.equal(json.status, 1);
  const report = JSON.parse(json.stdout);
  assert.equal(report.errors.length, 1);
  assert.equal(report.errors[0].code, 'SCHEMA_DECLARATION_INVALID');
  assert.deepEqual(report.sourceLint.findings.map(finding => finding.rule), ['somewhere/index-route']);
});

test('unreadable advisory source preserves the compiler verdict in text and JSON', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, () => {
  const dir = project({
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, files: ['src/main.ts'] }),
    'src/main.ts': 'export const n = 1;',
    'unreadable/other.ts': 'export const other = 1;',
  });
  mkdirSync(join(dir, 'node_modules'));
  symlinkSync(join(root, 'node_modules/.bin'), join(dir, 'node_modules/.bin'));
  const config = mkdtempSync(join(tmpdir(), 'typecheck-lint-failure-'));
  const unreadable = join(dir, 'unreadable');
  chmodSync(unreadable, 0o000);
  try {
    const run = (...args) => spawnSync(process.execPath, [join(root, 'dist/index.js'), 'typecheck', '--project', dir, ...args], {
      encoding: 'utf8',
      env: { ...process.env, SOMEWHERE_CONFIG_DIR: config },
      timeout: 10_000,
    });
    const text = run();
    assert.equal(text.status, 0, text.stderr + text.stdout);
    assert.match(text.stdout, /Typecheck clean/);
    assert.match(text.stdout + text.stderr, /Source lint failed: .*EACCES.*unreadable/);
    const json = run('--json');
    assert.equal(json.status, 0, json.stderr + json.stdout);
    const result = JSON.parse(json.stdout);
    assert.equal(result.ok, true);
    assert.deepEqual(result.errors, []);
    assert.equal(result.sourceLint.ok, false);
    assert.match(result.sourceLint.error, /EACCES.*unreadable/);
    writeFileSync(join(dir, 'src/main.ts'), 'export const n: number = "wrong";');
    const failed = run('--json');
    assert.equal(failed.status, 1, failed.stderr + failed.stdout);
    const failedResult = JSON.parse(failed.stdout);
    assert.equal(failedResult.ok, false);
    assert.equal(failedResult.errors[0].code, 'TS2322');
    assert.match(failedResult.sourceLint.error, /EACCES.*unreadable/);
  } finally {
    chmodSync(unreadable, 0o700);
  }
});

test('lint suppresses update checks on a terminal too', async () => {
  let calls = 0;
  assert.deepEqual(await collectNotices(['node', 'somewhere', 'lint'], { isTTY: true, outdatedWarning: async () => { calls++; return 'unexpected'; } }), []);
  assert.equal(calls, 0);
});

test('incomplete source collection and missing requested generic checker are not clean checks', async () => {
  const dir = project({ 'src/main.ts': 'export const n = 1;' });
  symlinkSync(join(dir, 'src/main.ts'), join(dir, 'src/alias.ts'));
  const result = await lintProject(dir, { generic: true });
  assert.equal(result.ok, false);
  assert.equal(result.skipped[0].path, 'src/alias.ts');
  assert.equal(result.generic.status, 'unavailable');
});

test('installed generic checker diagnostics are warnings; crashes and malformed output fail visibly', () => {
  const dir = project({ 'src/main.ts': 'const unused = 1;' });
  const launcher = join(dir, 'node_modules/oxlint/bin/oxlint');
  mkdirSync(dirname(launcher), { recursive: true });
  const diagnostics = [{ code: 'eslint(no-unused-vars)', message: 'Unused variable', filename: 'src/main.ts', labels: [{ span: { line: 1 } }], help: 'Remove it.', url: 'https://oxc.rs/docs/guide/usage/linter/rules/eslint/no-unused-vars' }];
  writeFileSync(launcher, `console.log(${JSON.stringify(JSON.stringify({ diagnostics }))}); process.exitCode = 1;`);
  const good = genericLint(dir);
  assert.equal(good.status, 'completed');
  assert.deepEqual(good.findings.map(({ file, line, severity }) => ({ file, line, severity })), [{ file: 'src/main.ts', line: 1, severity: 'warning' }]);
  writeFileSync(launcher, 'process.exitCode = 2;');
  assert.equal(genericLint(dir).status, 'failed');
  writeFileSync(launcher, 'console.log("not JSON");');
  assert.equal(genericLint(dir).status, 'failed');
});

test('lint does not read binary assets, while deploy collection still does', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-lint-binary-'));
  mkdirSync(join(dir, 'public'));
  writeFileSync(join(dir, 'index.html'), '<script type="module" src="/main.js"></script>');
  writeFileSync(join(dir, 'main.js'), 'console.log(1);');
  writeFileSync(join(dir, 'public', 'hero.png'), Buffer.alloc(4096, 7));
  const deploy = collectFiles(dir);
  const lintOnly = collectFiles(dir, { readBinary: false });
  const key = Object.keys(deploy.binaryFiles).find((name) => name.endsWith('hero.png'));
  assert.ok(key, 'the asset is collected as binary');
  assert.equal(deploy.binaryFiles[key], Buffer.alloc(4096, 7).toString('base64'));
  assert.equal(lintOnly.binaryFiles[key], '');
  assert.deepEqual(lintOnly.files, deploy.files);
  assert.deepEqual(lintOnly.skipped, deploy.skipped);
  const result = await lintProject(dir);
  assert.equal(result.ok, true);
  assert.equal(result.checked_files, Object.keys(deploy.files).length + Object.keys(deploy.functions).length);
});

// The help text names every rule the vendored lint can report, so it cannot
// fall behind a re-vendor that adds one.
test('lint --help names every vendored source-lint rule', () => {
  const fixtures = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'source-lint.json'), 'utf8'));
  const rules = [...new Set(fixtures.flatMap((f) => f.expected.map((e) => e.rule)))].sort();
  const help = spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js'), 'lint', '--help'], { encoding: 'utf8', env: { ...process.env, SOMEWHERE_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'sw-lint-help-')) } }).stdout.replace(/\s+/g, ' ');
  const words = {
    'somewhere/source-secret': 'credentials in source',
    'somewhere/schema-declaration': 'schema declarations',
    'somewhere/index-route': 'directory index routes',
    'somewhere/request-ownership': 'row ownership',
    'somewhere/sequential-email': 'awaited inside a loop',
    'somewhere/user-email-scan': 'scanned for one email',
  };
  assert.deepEqual(rules, Object.keys(words).sort(), 'a new vendored rule needs a help phrase');
  for (const [rule, phrase] of Object.entries(words)) assert.ok(help.includes(phrase), `help mentions ${rule}`);
});


test('lint reports independent findings and exits nonzero when the schema prevents ownership lint', () => {
  const dir = project({
    'db/schema.ts': "import { schema, table, id, owner } from 'somewhere/db'; export default schema({ notes: table({ id: id(), body: typo() }, { scope: owner() }) });",
    'api/notes.ts': 'export default async function (req, sw) { const body = await req.json(); await sw.db.server.insert("notes", { user_id: body.user_id }); return Response.json({}); }',
    'api/notes/index.ts': 'export default () => Response.json({});',
  });
  const config = mkdtempSync(join(tmpdir(), 'incomplete-lint-config-'));
  const run = (...args) => spawnSync(process.execPath, [join(root, 'dist/index.js'), 'lint', dir, ...args], {
    encoding: 'utf8', env: { ...process.env, SOMEWHERE_CONFIG_DIR: config }, timeout: 10_000,
  });
  const text = run();
  assert.equal(text.status, 2, text.stdout + text.stderr);
  assert.match(text.stdout, /warning somewhere\/index-route/);
  assert.match(text.stdout, /warning somewhere\/schema-declaration/);
  assert.equal(text.stdout.match(/Not checked until db\/schema.ts has no errors: whether a server write lets the caller choose whose row it is \(somewhere\/request-ownership\)/g)?.length, 1);
  const json = run('--json');
  assert.equal(json.status, 2, json.stdout + json.stderr);
  const report = JSON.parse(json.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.coverage.request_ownership, 'skipped');
});

// `somewhere typecheck` refuses what deploy refuses from the source alone, with the platform's own pass
// (localSourceRefusal in the vendored declared-data bundle) and in its words: functions with their types removed, as
// the deploy compiles them, and as written for the line.
const LIVE_SCHEMA = `import { id, owner, schema, table, text, timestamp } from 'somewhere/db';
export default schema({ notes: table({ id: id(), title: text(), created_at: timestamp({ default: 'now' }) }, { scope: owner(), client: { read: ['id', 'title', 'created_at'], create: ['title'] } }) });`;
const liveFn = (order, columns = `['id', 'title']`) => `import type { SomewhereRuntimeContext } from 'somewhere';
interface Row { id: string }
export default async function (_req: Request, sw: SomewhereRuntimeContext): Promise<Response> {
  const rows = await sw.rooms.live('notes.recent', sw.db.from('notes', { columns: ${columns}, order: ${order}, limit: 20 }) as never);
  return Response.json(rows as Row[]);
}`;

test('typecheck: a live list deploy refuses is refused locally, in the deploy\'s words', async () => {
  const dir = project({ 'db/schema.ts': LIVE_SCHEMA }, { 'api/recent.ts': liveFn(`'created_at'`) });
  const result = await lintProject(dir);
  const expected = require('../runtime/declared-data.cjs').localSourceRefusal(LIVE_SCHEMA, {
    'api/recent.ts': `export default async function (_req, sw) {\n  const rows = await sw.rooms.live('notes.recent', sw.db.from('notes', { columns: ['id', 'title'], order: 'created_at', limit: 20 }));\n  return Response.json(rows);\n}`,
  });
  assert.equal(expected.code, 'LIVE_VIEW_DECLARATION_INVALID');
  assert.match(expected.message, /order must end with primary key id/);
  assert.deepEqual(result.deploy_refusal, { code: expected.code, message: expected.message.replace('line 2', 'line 4'), file: 'api/recent.ts', line: 4 },
    'the same refusal as over plain JavaScript, naming the line as written');
  const run = spawnSync(process.execPath, [join(root, 'dist/index.js'), 'lint', dir, '--json'], {
    encoding: 'utf8', env: { ...process.env, SOMEWHERE_CONFIG_DIR: join(dir, '.config'), SOMEWHERE_NO_NOTIFICATIONS: '1' }, timeout: 20_000,
  });
  assert.equal(JSON.parse(run.stdout).deploy_refusal?.code, 'LIVE_VIEW_DECLARATION_INVALID');
  assert.doesNotMatch(run.stderr, /ExperimentalWarning|stripTypeScriptTypes/, 'Node\'s note about its type stripper stays out of the output');
});

test('typecheck: the deploy refusal pass is quiet on a valid list and without db/schema.ts, and says when it skips', async () => {
  assert.equal((await lintProject(project({ 'db/schema.ts': LIVE_SCHEMA }, { 'api/recent.ts': liveFn(`[['created_at', 'desc'], ['id', 'desc']]`, `['id', 'title', 'created_at']`) }))).deploy_refusal, null);
  assert.equal((await lintProject(project({}, { 'api/recent.ts': liveFn(`'created_at'`) }))).deploy_refusal, null, 'the deploy checks against the live schema');
  const broken = await lintProject(project({ 'db/schema.ts': LIVE_SCHEMA }, { 'api/recent.ts': liveFn(`'created_at'`), 'api/broken.ts': 'export default async function (: Request) {' }));
  assert.equal(broken.deploy_refusal, null, 'a file that does not parse is the type check\'s to report');
  assert.match(broken.deploy_refusal_skipped ?? '', /^api\/broken\.ts: /);
});

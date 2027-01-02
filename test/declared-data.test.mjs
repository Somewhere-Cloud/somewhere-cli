import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DATA_VIRTUAL_ID, DATA_DECLARATION_FILE, declaredDataPlugin, prepareDeclaredData } from '../dist/lib/declared-data.js';
import { FRONTEND_DATA_PATH, frontendProxy } from '../dist/lib/frontend-dev.js';
import { runDeployCheck } from '../dist/lib/deploy-check.js';
import { runTypecheck } from '../dist/lib/typecheck.js';
import { collectFiles } from '../dist/lib/files.js';

const schema = `export default schema({
  notes: table({ id: id({ uuid: false }), title: text(), optional: text({ nullable: true }), enabled: boolean({ default: true }), secret: text({ default: 'hidden' }) }, {
    scope: owner(), client: { read: ['id', 'title', 'optional', 'enabled'], create: ['title', 'optional'], update: ['title'], delete: true },
  }),
  inbox: table({ id: id({ uuid: false }), message: text() }, { scope: shared(), client: { create: ['message'] } }),
  internal: table({ id: id({ uuid: false }), secret: text() }, { scope: serverOnly() }),
});`;
const compilerOptions = { strict: true, skipLibCheck: false, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler' };
test('deploy carries schema source without generated editor declarations, preserving authored declarations', t => {
  const root = fixture(t);
  prepareDeclaredData(root);
  let collected = collectFiles(root);
  assert.equal(collected.files['db/schema.ts'], schema);
  assert.equal(collected.files['src/' + DATA_DECLARATION_FILE], undefined);
  writeFileSync(join(root, 'src', DATA_DECLARATION_FILE), 'declare const authored: string;');
  collected = collectFiles(root);
  assert.equal(collected.files['src/' + DATA_DECLARATION_FILE], 'declare const authored: string;');
});
function fixture(t, files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sw-declared-data-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, value] of Object.entries({ 'tsconfig.json': JSON.stringify({ compilerOptions, include: ['src'] }), 'db/schema.ts': schema, 'src/main.ts': 'export {};', ...files })) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), value);
  }
  return root;
}
const check = root => runTypecheck(root, { installTypePackages: false });

test('local typecheck catches branch-only read filters, sort keys and write filters', async t => {
  const root = fixture(t, {
    'db/schema.ts': `import { schema, table, id, text, anyOf, owner, appRole } from 'somewhere/db';
      export default schema({
        items: table({ id: id({ uuid: false }), title: text(), note: text() }, {
          scope: anyOf(owner(), appRole({ roles: { read: ['staff'] }, read: ['id', 'title'] })),
        }),
      }, { appRoles: { staff: { grantableBy: [] } } });`,
    'api/update.ts': `export default async function (req: Request, sw: SomewhereRuntimeContext) {
      await sw.db.from('items', { order: 'title' });
      await sw.db.count('items', { where: { title: 'old' } });
      await sw.db.server.from('items', { where: { note: 'old' }, order: 'note' });
      return sw.db.update('items', { where: { id: 1 }, set: { note: 'changed' } });
    }`,
  });
  const good = await runTypecheck(root, { installTypePackages: false, deploy: true });
  assert.equal(good.ok, true, good.raw);
  const file = join(root, 'api/update.ts');
  writeFileSync(file, readFileSync(file, 'utf8')
    .replace("order: 'title'", "order: 'note'")
    .replace("title: 'old'", "note: 'old'")
    .replace('id: 1', "id: 1, note: 'old'"));
  const bad = await runTypecheck(root, { installTypePackages: false, deploy: true });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.errors.map(error => error.line).sort((a, b) => a - b), [2, 3, 5], bad.raw);
});

test('the project and deploy checks explain hidden filter and order keys only at the failing call', async t => {
  const root = fixture(t, {
    'db/schema.ts': `import { schema, table, id, text, anyOf, owner, grant, appRole } from 'somewhere/db';
      export default schema({
        items: table({ id: id(), title: text(), note: text() }, {
          scope: anyOf(owner(), appRole({ roles: { read: ['staff'] }, read: ['id', 'title'] })),
        }),
        shares: table({ id: id(), grantee: text() }, { scope: owner(), unique: [['user_id', 'grantee']] }),
        posts: table({ id: id(), note: text(), feedback: text() }, {
          scope: anyOf(owner({ read: ['id', 'note'] }), grant({ table: 'shares', grantee: 'grantee', operations: ['read'], read: ['id', 'feedback'] })),
        }),
      }, { appRoles: { staff: { grantableBy: [] } } });`,
    'api/example.ts': `export default async function (req: Request, sw: SomewhereRuntimeContext) {
      await sw.db.from('items', { order: 'note' });
      await sw.db.count('items', { where: { note: 'x' } });
      await sw.db.update('items', { where: { id: 'a', note: 'old' }, set: { note: 'new' } });
      await sw.db.tx([{ op: 'remove', table: 'items', where: { $or: [{ 'note': 'x' }] } }]);
      await sw.db.from('items', { order: [['title'], ['note', 'desc']] });
      const where = { id: 'a', note: 'old' };
      await sw.db.delete('items', { where });
      await sw.db.from('posts', { ownerOnly: true, order: 'feedback' });
      await sw.db.count('posts', { where: { note: 'x' } });
      await sw.db.from('posts', { ownerOnly: true, order: 'note' });
      await sw.db.server.from('items', { where, order: 'note' });
      await sw.db.from('items', { asServer: true, where, order: 'note' });
      await sw.db.from('items', { order: 'noet' });
      await sw.db.from('items', { order: ['title', 'note'] });
      await sw.db.update('items', { where: { id: 'a' }, set: { note: 1 } });
      const other: { where: { note?: never } } = { where: { note: 'x' } };
    }`,
  });
  const installed = createRequire(import.meta.url).resolve('typescript/package.json');
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(join(installed, '..'), join(root, 'node_modules/typescript'), 'junction');
  const project = await runTypecheck(root, { installTypePackages: false, deploy: true });
  const deploy = await runDeployCheck(root);
  for (const errors of [project.errors, deploy.findings]) {
    assert.deepEqual(errors.map(e => e.line), [2, 3, 4, 5, 6, 8, 9, 10, 14, 15, 16, 17], deploy.error ?? project.raw);
    for (const { line, message } of errors) {
      const hints = message.split('\n').filter(s => s.includes('The read rules'));
      if (line >= 14) { assert.equal(hints.length, 0, message); continue; }
      assert.equal(hints.length, 1, message);
      assert.ok(hints[0].includes(`"${line >= 9 ? 'posts' : 'items'}" hide "${line === 9 ? 'feedback' : 'note'}"`), message);
      assert.match(hints[0], [2, 6, 9].includes(line) ? /Sort by/ : /Filter by/);
      // The hint names the server call that replaces the failing one; the server side has remove, not delete.
      const call = { 3: 'count', 4: 'update', 5: 'tx', 8: 'remove', 10: 'count' }[line] ?? 'from';
      assert.ok(hints[0].endsWith(`or check the caller's permission, then call sw.db.server.${call}.`), message);
    }
  }
});

test('project and deploy explain hidden sort keys in overload errors', async t => {
  const root = fixture(t, {
    'db/schema.ts': `import { schema, table, id, text, anyOf, owner, appRole } from 'somewhere/db';
      export default schema({
        items: table({ id: id(), title: text(), note: text() }, {
          scope: anyOf(owner(), appRole({ roles: { read: ['staff'] }, read: ['id', 'title'] })),
        }),
      }, { appRoles: { staff: { grantableBy: [] } } });`,
    'api/example.ts': `export default async function (req: Request, sw: SomewhereRuntimeContext) {
      await sw.db.from('items', { order: 'note' });
      await sw.db.from('items', { order: ['note', 'desc'] });
      await sw.db.from('items', { order: [['note', 'desc']] });
      await sw.db.from('items', { order: ['title', 'down'] });
      await sw.db.from('items', { can: 'yes', order: 'title' });
      await sw.db.from('items', { order: [['title', 'asc'], ['note', 'desc']] });
      await sw.db.from('items', { order: [['titel', 'desc']] });
      await sw.db.from('items', { asServer: true, order: [['note', 'desc']] });
    }`,
  });
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(join(createRequire(import.meta.url).resolve('typescript/package.json'), '..'), join(root, 'node_modules/typescript'), 'junction');
  const project = await runTypecheck(root, { installTypePackages: false, deploy: true });
  const deploy = await runDeployCheck(root);
  // Exercise the project's check and the default deploy check without a tsconfig.
  const config = join(root, 'tsconfig.json');
  writeFileSync(config, JSON.stringify({ compilerOptions: { ...compilerOptions, strictNullChecks: false }, include: ['src'] }));
  const loose = await runTypecheck(root, { installTypePackages: false, deploy: true });
  rmSync(config);
  const reference = await runDeployCheck(root);
  for (const errors of [project.errors, deploy.findings, loose.errors, reference.findings]) {
    assert.deepEqual(errors.map(e => e.line), [2, 3, 4, 5, 6, 7, 8]);
    for (const { line, column, message, code } of errors) {
      assert.equal(code, 'TS2769', message);
      if (line <= 4 || line === 7) {
        assert.match(message, /"id" \| "title" \| "user_id"/);
        // Without strict null checks, TypeScript points at the opening bracket of the second pair.
        if (line === 7 && (errors === loose.errors || errors === reference.findings)) assert.equal(column, 61);
        assert.equal(message.match(/The read rules/g)?.length, 1, message);
        assert.match(message, /The read rules for "items" hide "note" from some readers\. Sort by/);
      } else {
        assert.doesNotMatch(message, /The read rules/);
        if (line === 5) assert.match(message, /A sort direction is 'asc' or 'desc'\./);
        if (line === 8) assert.match(message, /"id" \| "title" \| "user_id"/);
      }
    }
  }
});

test('local typecheck resolves declared relation reads and parent-authorized moves', async t => {
  const relationalSchema = `import { anyOf, parent } from 'somewhere/db';
  export default schema({
    projects: table({ id: id({ uuid: false }), title: text() }, {
      scope: anyOf(owner(), member({ group: 'id', membership: 'project_members', member_user: 'user_id', member_group: 'project_id' })),
      relations: { tasks: hasMany('tasks', 'project_id') },
      client: { read: ['id', 'title'], create: ['title'] },
    }),
    project_members: table({ id: id({ uuid: false }), project_id: integer({ references: 'projects' }), user_id: text() }, { scope: serverOnly() }),
    tasks: table({ id: id({ uuid: false }), project_id: integer({ references: 'projects' }), title: text(), secret: text({ default: 'private' }) }, {
      scope: parent({ via: 'project_id' }),
      client: { read: ['id', 'title'], create: ['project_id', 'title'], update: ['project_id', 'title'] },
    }),
  });`;
  const root = fixture(t, {
    'db/schema.ts': relationalSchema,
    'src/main.ts': `import { data } from 'somewhere:data';
const first = await data.projects.relations.tasks.list(1, { limit: 2, where: { title: 'Draft' } });
const title: string | undefined = first.data[0]?.title;
if (first.next !== null) await data.projects.relations.tasks.list(1, { after: first.next });
await data.tasks.update(1, { project_id: 2, title: 'Moved' });
export { title };`,
  });
  const good = await check(root);
  assert.equal(good.ok, true, good.raw);
  writeFileSync(join(root, 'src', 'bad.ts'), `import { data } from 'somewhere:data';
const page = await data.projects.relations.tasks.list(1);
page.data[0].project_id;
page.data[0].secret;
data.projects.relations.tasks.list(1, { where: { secret: 'private' } });
data.projects.relations.tasks.create({ title: 'No relation writes' });
data.projects.create({ title: 'No owner assignment', user_id: 'another-user' });
`);
  const bad = await check(root);
  assert.equal(bad.ok, false);
  assert.equal(bad.errors.length, 5, bad.raw);
});

test('local typecheck accepts allOf(gate, who) and refuses owner assignment on it', async t => {
  const boardSchema = `import { allOf, anyOf, group } from 'somewhere/db';
  export default schema({
    cards: table({ id: id({ uuid: false }), group_id: text(), body: text() }, {
      scope: allOf(
        group({ roles: { read: ['member', 'admin'], create: ['member', 'admin'], update: ['member', 'admin'], delete: ['member', 'admin'] } }),
        anyOf(owner(), group({ roles: { read: ['member', 'admin'], update: ['admin'], delete: ['admin'] } })),
      ),
      client: { read: true, create: ['group_id', 'body'], update: ['body'], delete: true },
    }),
  });`;
  const root = fixture(t, {
    'db/schema.ts': boardSchema,
    'src/main.ts': `import { data } from 'somewhere:data';
const page = await data.cards.list({ limit: 10 });
const body: string | undefined = page.data[0]?.body;
await data.cards.create({ group_id: 'G1', body: 'card' });
await data.cards.update(1, { body: 'edited' });
await data.cards.delete(1);
export { body };`,
  });
  const good = await check(root);
  assert.equal(good.ok, true, good.raw);
  writeFileSync(join(root, 'src', 'bad.ts'), `import { data } from 'somewhere:data';
data.cards.create({ group_id: 'G1', body: 'x', user_id: 'someone-else' });
data.cards.update(1, { group_id: 'G2' });
`);
  const bad = await check(root);
  assert.equal(bad.ok, false);
  assert.equal(bad.errors.length, 2, bad.raw);
});

test('vendored parser/generator artifact is pinned and its bytes match provenance', () => {
  const manifest = JSON.parse(readFileSync(new URL('../runtime/DECLARED-DATA-VENDOR.json', import.meta.url), 'utf8'));
  const artifact = readFileSync(new URL('../runtime/declared-data.cjs', import.meta.url));
  assert.equal(manifest.sha256, createHash('sha256').update(artifact).digest('hex'));
  for (const part of ['client-contract-source.ts', 'extract-schema-ts.ts', 'extract-schema-files.ts', 'typed-data.cjs', 'typed-files.cjs', 'schema-types.cjs', 'runtime-types.cjs']) {
    assert.ok(Object.keys(manifest.source_files).some(file => file.endsWith('/' + part)));
  }
  assert.equal(manifest.esbuild, '0.24.0');
});

test('same compiler context types server writes without widening browser operations', async t => {
  const root = fixture(t, { 'src/server.ts': `
export type Contract = { input: { id: string }; output: { changes: number } };
export default (async (req, sw) => {
  const { id } = await req.json();
  await sw.db.server.insert('notes', { user_id: id, title: 'hello' });
  await sw.db.server.insert('inbox', { _sw_author_id: null, message: 'system' });
  const results = await sw.db.server.tx([
    { op: 'update', table: 'notes', set: { user_id: id }, where: { id } },
    { op: 'remove', table: 'notes', where: { id: 'old' } },
  ]);
  return { changes: results[0].changes };
}) satisfies ServerFunction<Contract>;
` });
  assert.equal((await check(root)).ok, true);
  writeFileSync(join(root, 'src', 'bad.ts'), `
import { data } from 'somewhere:data';
declare const sw: SomewhereRuntimeContext;
sw.db.server.tx([{ op: 'query', sql: 'DELETE FROM notes' }]);
sw.db.server.tx(async () => []);
sw.db.server.from('notes', { asServer: true });
sw.db.server.query('DELETE FROM notes', [], { asServer: true });
sw.db.from('notes', { asServer: false });
sw.db.count('notes', { asServer: false });
data.server;
`);
  const bad = await check(root);
  assert.equal(bad.ok, false);
  assert.equal(bad.errors.length, 7, bad.raw);
});

test('named operations and schema helpers typecheck with src-only configuration', async t => {
  const root = fixture(t, { 'src/main.ts': `import { data } from 'somewhere:data';
async function example() {
  const page = await data.notes.list({ limit: 20, where: { enabled: true } });
  const title: string = page.data[0].title;
  const optional: string | null = page.data[0].optional;
  await data.notes.create({ title, optional });
  await data.notes.update(1, { title });
  await data.notes.delete(1);
  await data.inbox.create({ message: title });
}` });
  const before = readFileSync(join(root, 'tsconfig.json'), 'utf8');
  const result = await check(root);
  assert.equal(result.ok, true, result.raw);
  assert.match(readFileSync(join(root, 'src', DATA_DECLARATION_FILE), 'utf8'), /declare module "somewhere:data"/);
  assert.equal(readFileSync(join(root, 'tsconfig.json'), 'utf8'), before);
  assert.ok(!readdirSync(root).some(name => name.startsWith('.__somewhere_typecheck_')));
});

test('wrong values, undeclared fields, hidden rows and disabled operations fail the real typechecker', async t => {
  const root = fixture(t, { 'src/main.ts': `import { data } from 'somewhere:data';
data.notes.create({ title: 123 });
data.notes.create({ title: 'hello', secret: 'forged' });
data.notes.update(1, { enabled: true });
data.notes.list({ where: { secret: 'hidden' } });
data.inbox.list();
data.internal;
data.notes.get(1).then(result => result.data?.secret);
` });
  const result = await check(root);
  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 7, result.raw);
  assert.ok(result.errors.every(error => error.file === 'src/main.ts'));
  assert.match(result.raw, /number.*string/);
});

test('config inheritance and explicit files preserve original diagnostics and add the declaration', async t => {
  const root = fixture(t, {
    'config/base.json': JSON.stringify({ compilerOptions, files: ['../src/extra.ts'] }),
    'tsconfig.json': '// customer JSONC\n' + JSON.stringify({ extends: './config/base.json', files: ['src/main.ts', 'src/extra.ts'] }),
    'src/extra.ts': `const broken: string = 1;`,
    'src/main.ts': `import { data } from 'somewhere:data'; data.notes.create({ title: 'ok' });`,
  });
  const result = await check(root);
  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 1, result.raw);
  assert.equal(result.errors[0].file, 'src/extra.ts');
  writeFileSync(join(root, 'src/extra.ts'), `const fixed: string = 'ok';`);
  const fixed = await check(root);
  assert.equal(fixed.ok, true, fixed.raw);
});

test('imported DSL and changed schema regenerate the actual field types before checking', async t => {
  const root = fixture(t, {
    'db/schema.ts': `import { schema, table, id, text, owner, boolean, shared, serverOnly } from 'somewhere/db';\n${schema}`,
    'src/main.ts': `import { data } from 'somewhere:data'; data.notes.create({ title: 'ok' });`,
  });
  const first = await check(root);
  assert.equal(first.ok, true, first.raw);
  const oldDigest = prepareDeclaredData(root).client.contract_digest;
  writeFileSync(join(root, 'db/schema.ts'), schema.replace('title: text()', 'title: number()'));
  const changed = await check(root);
  assert.equal(changed.ok, false);
  assert.match(changed.raw, /string.*number/);
  assert.notEqual(prepareDeclaredData(root).client.contract_digest, oldDigest);
});

test('no schema declares runtime types only, and unresolved somewhere:data is never filtered away', async t => {
  const root = fixture(t);
  rmSync(join(root, 'db/schema.ts'));
  const prepared = prepareDeclaredData(root);
  assert.equal(prepared.client, undefined);
  assert.equal(prepared.schemaPath, undefined);
  const declaration = readFileSync(join(root, 'src', DATA_DECLARATION_FILE), 'utf8');
  assert.match(declaration, /runtime types only/);
  assert.doesNotMatch(declaration, /declare module "somewhere:data"|declare module 'somewhere\/db'/);
  assert.equal((await check(root)).ok, true);
  writeFileSync(join(root, 'src/main.ts'), `import { data } from 'somewhere:data'; data.notes.list();`);
  const missing = await check(root);
  assert.equal(missing.ok, false);
  assert.equal(missing.errors[0].code, 'TS2307');
  assert.match(missing.errors[0].message, /somewhere:data/);
});

test('static schema rejection stops checking and removes stale declarations without executing source', async t => {
  const root = fixture(t);
  prepareDeclaredData(root);
  writeFileSync(join(root, 'db/schema.ts'), `globalThis.__somewhere_bad_schema = true;\n${schema}`);
  const bad = await check(root);
  assert.equal(bad.ok, false);
  assert.equal(bad.errors[0].code, 'SCHEMA_DECLARATION_INVALID');
  assert.equal(globalThis.__somewhere_bad_schema, undefined);
  assert.equal(existsSync(join(root, 'src', DATA_DECLARATION_FILE)), false);
});

test('Vite regenerates and invalidates named data operations on add/change/unlink, failing closed on malformed schema', t => {
  const root = fixture(t);
  const plugin = declaredDataPlugin(root);
  assert.equal(plugin.resolveId('somewhere:data'), DATA_VIRTUAL_ID);
  assert.equal(plugin.resolveId('somewhere:data/unsafe'), undefined);
  const first = plugin.load(DATA_VIRTUAL_ID);
  assert.match(first, /\/__sw\/data/);
  const watcher = new EventEmitter(); watcher.add = () => {};
  const invalidations = [], events = [], module = {};
  plugin.configureServer({ watcher, moduleGraph: { getModuleById: () => module, invalidateModule: value => invalidations.push(value) }, ws: { send: event => events.push(event) } });
  writeFileSync(join(root, 'db/schema.ts'), schema.replace("update: ['title']", 'update: false'));
  watcher.emit('change', join(root, 'db/schema.ts'));
  assert.notEqual(plugin.load(DATA_VIRTUAL_ID), first);
  assert.equal(events.at(-1).type, 'full-reload');
  assert.equal(invalidations.length, 1);
  writeFileSync(join(root, 'db/schema.ts'), 'invalid');
  watcher.emit('change', join(root, 'db/schema.ts'));
  assert.throws(() => plugin.load(DATA_VIRTUAL_ID), /Invalid db\/schema.ts/);
  assert.equal(events.at(-1).type, 'error');
  rmSync(join(root, 'db/schema.ts'));
  watcher.emit('unlink', join(root, 'db/schema.ts'));
  assert.throws(() => plugin.load(DATA_VIRTUAL_ID), /requires db\/schema.ts/);
  writeFileSync(join(root, 'db/schema.ts'), schema);
  watcher.emit('add', join(root, 'db/schema.ts'));
  assert.equal(plugin.load(DATA_VIRTUAL_ID), first);
  plugin.closeBundle();
  assert.equal(watcher.listenerCount('change'), 0);
});

test('only the exact declared data endpoint crosses the same-origin proxy', () => {
  const selector = new RegExp(FRONTEND_DATA_PATH);
  for (const path of ['/__sw/data', '/__sw/data?q=1']) assert.equal(selector.test(path), true);
  for (const path of ['/__sw/data/', '/__sw/database', '/__sw/data/anything', '/__sw/data%2fother', '/__sw/auth', '/v1/db/query']) assert.equal(selector.test(path), false);
  const proxy = frontendProxy('https://fixture.somewhere.site', 'http://localhost:8787');
  const res = { writeHead(status) { this.status = status; }, end() { this.ended = true; } };
  const foreign = { url: '/__sw/data', headers: { host: 'localhost:8787', origin: 'https://foreign.invalid' } };
  proxy.bypass(foreign, res);
  assert.equal(res.status, 403);
  const local = { url: '/__sw/data', headers: { host: 'localhost:8787', origin: 'http://localhost:8787', cookie: 'app=synthetic', 'x-forwarded-origin': 'forged' } };
  assert.equal(proxy.bypass(local, res), undefined);
  assert.equal(local.headers.origin, 'https://fixture.somewhere.site');
  assert.equal(local.headers.cookie, 'app=synthetic');
  assert.equal(local.headers.authorization, undefined);
  assert.equal(local.headers['x-forwarded-origin'], undefined);
});

for (const operation of ['update', 'delete']) test(`member ${operation} cannot borrow read from a restricted branch`, t => {
  const relation = "group: 'team_id', membership: 'team_members', member_user: 'user_id', member_group: 'team_id'";
  const source = `export default schema({
    team_members: table({ id: id(), team_id: text(), user_id: text(), role: text() }, { scope: serverOnly() }),
    tasks: table({ id: id(), team_id: text(), body: text() }, { scope: anyOf(owner(),
      member({ ${relation}, operations: ['${operation}'] }),
      member({ ${relation}, where: { role: 'owner' }, operations: ['read'] })),
      client: { read: true, update: ['body'], delete: true } }),
  });`;
  const root = fixture(t, { 'db/schema.ts': source });
  assert.throws(() => prepareDeclaredData(root), /unrestricted.*independently include unrestricted read/);
});

// `somewhere db dump` with no --plane (tsk_fa3ab020): an app whose tables are all declared in db/schema.ts has an
// empty raw SQL database, and the dump printed "0 tables, 0 rows" and pointed nowhere. Now, with no --plane: an
// empty raw database and declared tables dump the declared tables (as --plane managed) and say so in one line;
// both planes holding tables dump the raw one as before and name the other plane's flag in one line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOKEN = 'smt_db_dump_plane_fixture';
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const distIndex = join(repoRoot, 'dist', 'index.js');
const sourceIndex = join(repoRoot, 'src', 'index.ts');

function run(args, env) {
  return new Promise((resolvePromise) => {
    const sourceRunner = process.env.SOMEWHERE_TEST_SOURCE_RUNNER;
    const child = spawn(sourceRunner ?? process.execPath, sourceRunner ? [sourceIndex, ...args] : [distIndex, ...args], {
      cwd: repoRoot,
      env: { ...process.env, ...env, SOMEWHERE_TOKEN: '', SOMEWHERE_NO_NOTIFICATIONS: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

function home() {
  const dir = mkdtempSync(join(tmpdir(), 'sw-db-dump-plane-home-'));
  mkdirSync(join(dir, '.somewhere'), { recursive: true });
  writeFileSync(join(dir, '.somewhere', 'config.json'), JSON.stringify({ token: TOKEN, user: { email: 'owner@example.test' } }) + '\n');
  return dir;
}

const RAW_SQL = 'CREATE TABLE notes (id TEXT);\nINSERT INTO notes VALUES (\'n1\');\n';
const MANAGED_SQL = 'CREATE TABLE tasks (id TEXT);\nINSERT INTO tasks VALUES (\'t1\');\n';

/** A platform stub: raw dump with `rawTables` tables, the manifest (or a refusal), the managed dump. */
async function dump(args, { rawTables, managedTables, manifest = 'owner', shared = false }) {
  const dir = home();
  const requests = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      requests.push(body.format ? 'manifest' : body.plane ?? 'default');
      if (body.format === 'manifest') {
        if (manifest !== 'owner') {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'EXPORT_OWNER_REQUIRED', message: 'Only the project owner can export declared tables.' }));
        }
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ ok: true, data: { version: 1, planes: {
          managed: { tables: Array.from({ length: managedTables }, (_, i) => ({ table: `t${i}` })) },
          raw: { shares_database_with_managed: shared, tables: Array.from({ length: rawTables }, (_, i) => `r${i}`) },
        } } }));
      }
      const managed = body.plane === 'managed';
      res.writeHead(200, {
        'Content-Type': 'application/sql',
        'X-Tables': String(managed ? managedTables : rawTables),
        'X-Rows': String(managed ? managedTables : rawTables),
        ...(managed ? { 'X-Dump-Plane': 'managed' } : {}),
      });
      res.end(managed ? MANAGED_SQL : rawTables ? RAW_SQL : '');
    });
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  try {
    const apiUrl = `http://127.0.0.1:${server.address().port}/v1`;
    const result = await run(['db', 'dump', '--project', 'p-1', ...args.map((a) => a.replace('$HOME', dir))],
      { HOME: dir, USERPROFILE: dir, SOMEWHERE_CONFIG_DIR: join(dir, '.somewhere'), SOMEWHERE_API_URL: apiUrl });
    return { ...result, requests, dir };
  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }
}

test('an empty raw database with declared tables dumps the declared tables and says so', async () => {
  const r = await dump([], { rawTables: 0, managedTables: 2 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, MANAGED_SQL, 'stdout is exactly the declared tables\' SQL');
  assert.match(r.stderr, /The raw SQL database has no tables, so this is the 2 tables declared in db\/schema\.ts \(as --plane managed\)\./);
  assert.deepEqual(r.requests, ['default', 'manifest', 'managed']);
});

test('--output writes the declared tables to a private file; --json names the plane', async () => {
  const r = await dump(['--output', '$HOME/backup.sql'], { rawTables: 0, managedTables: 1 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(r.dir, 'backup.sql'), 'utf8'), MANAGED_SQL);
  assert.equal(statSync(join(r.dir, 'backup.sql')).mode & 0o777, 0o600);
  assert.match(r.stdout + r.stderr, /so this is the 1 table declared/);
  const j = await dump(['--json'], { rawTables: 0, managedTables: 1 });
  assert.equal(j.status, 0, j.stderr);
  const out = JSON.parse(j.stdout);
  assert.equal(out.plane, 'managed');
  assert.equal(out.sql, MANAGED_SQL);
  assert.match(out.notice, /raw SQL database has no tables/);
});

test('both planes holding tables: the raw dump as before, and one line naming --plane managed', async () => {
  const r = await dump([], { rawTables: 3, managedTables: 2 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, RAW_SQL);
  assert.match(r.stderr, /This is the raw SQL database\. The 2 tables declared in db\/schema\.ts are a separate export: --plane managed\./);
  assert.deepEqual(r.requests, ['default', 'manifest']);
});

test('not the owner (no manifest): an empty raw dump still points at --plane managed; a full one says nothing extra', async () => {
  const empty = await dump([], { rawTables: 0, managedTables: 2, manifest: 'refused' });
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout, '');
  assert.match(empty.stderr, /The raw SQL database has no tables\. Tables declared in db\/schema\.ts are exported with --plane managed \(project owner only\)\./);
  const full = await dump([], { rawTables: 3, managedTables: 2, manifest: 'refused' });
  assert.equal(full.stdout, RAW_SQL);
  assert.doesNotMatch(full.stderr, /--plane managed/);
});

test('nothing declared, a legacy project, or a named plane: the dump as before, no extra line', async () => {
  for (const [label, args, state, requests] of [
    ['nothing declared', [], { rawTables: 0, managedTables: 0 }, ['default', 'manifest']],
    ['legacy: declared tables are in the raw dump', [], { rawTables: 3, managedTables: 2, shared: true }, ['default', 'manifest']],
    ['--plane raw', ['--plane', 'raw'], { rawTables: 0, managedTables: 2 }, ['raw']],
  ]) {
    const r = await dump(args, state);
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    assert.doesNotMatch(r.stderr, /--plane managed|raw SQL database/, label);
    assert.deepEqual(r.requests, requests, label);
  }
});

test('the summary counts in the singular for one table and one row', async () => {
  const one = await dump([], { rawTables: 1, managedTables: 0, manifest: 'none' });
  assert.equal(one.status, 0, one.stderr);
  assert.match(one.stderr, /\b1 table, 1 row\b/);
  const two = await dump([], { rawTables: 2, managedTables: 0, manifest: 'none' });
  assert.match(two.stderr, /\b2 tables, 2 rows\b/);
});

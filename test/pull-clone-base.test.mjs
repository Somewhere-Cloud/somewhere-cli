// A clone has the committed .somewhere.json (naming its base release) but not the git-ignored
// .somewhere/base-files.json. Pull reads that release's file list from the platform and does the same
// file-level three-way as with a saved base, then saves the base as usual (tsk_3c6f664e).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = join(dirname(fileURLToPath(import.meta.url)), '../dist/index.js');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const v1 = {
  project_id: 'proj_clone', env: 'prod', version: 1, active_release_id: 'rel_v1',
  static_files: { 'index.html': '<p>v1</p>', 'src/value.ts': 'export const value = 1;\n' },
  binary_files: { 'logo.png': Buffer.from([137, 80, 78, 71]).toString('base64') },
  functions: { 'api/read.ts': 'export default () => new Response("v1");\n' },
  counts: { static_files: 2, binary_files: 1, functions: 1 },
};
const hashesOf = (s) => ({
  project_id: s.project_id, release_id: s.active_release_id, version: s.version,
  static_files: Object.fromEntries(Object.entries(s.static_files).map(([p, c]) => [p, sha(Buffer.from(c))])),
  binary_files: Object.fromEntries(Object.entries(s.binary_files).map(([p, c]) => [p, sha(Buffer.from(c, 'base64'))])),
  functions: Object.fromEntries(Object.entries(s.functions).map(([p, c]) => [p, sha(Buffer.from(c))])),
});

function run(args, cwd, env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, env: { ...process.env, ...env, CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1' } });
    let output = '';
    child.stdout.on('data', c => output += c);
    child.stderr.on('data', c => output += c);
    child.on('close', status => resolve({ status, output }));
  });
}

async function fixture(fn) {
  const root = mkdtempSync(join(tmpdir(), 'sw-pull-clone-'));
  const app = join(root, 'app'); const config = join(root, 'config');
  mkdirSync(app); mkdirSync(config);
  writeFileSync(join(config, 'config.json'), JSON.stringify({ token: 'smt_fixture', user: { email: 'test@example.com', username: 'test' } }));
  const state = { live: v1, releases: { rel_v1: v1 }, hashReads: [], hashesAvailable: true };
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const url = new URL(req.url, 'http://localhost');
      const send = data => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true, data })); };
      if (url.pathname.endsWith('/deploy/source')) return send(state.live);
      if (url.pathname.endsWith('/deploy/source/hashes')) {
        const id = url.searchParams.get('release_id');
        state.hashReads.push([url.searchParams.get('project_id'), id]);
        if (state.hashesAvailable && state.releases[id]) return send(hashesOf(state.releases[id]));
      }
      res.statusCode = 404; res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND', message: 'Not found.' }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const env = { SOMEWHERE_CONFIG_DIR: config, SOMEWHERE_API_URL: `http://127.0.0.1:${server.address().port}/v1` };
  try { await fn({ app, env, state }); } finally { await new Promise(r => server.close(r)); }
}

// Folder A pulls v1 and commits it; a clone of that commit has everything but the ignored .somewhere/.
async function cloneAtV1(app, env) {
  const r = await run(['pull', 'proj_clone'], app, env);
  assert.equal(r.status, 0, r.output);
  assert.equal(JSON.parse(readFileSync(join(app, '.somewhere.json'), 'utf8')).source_base.release_id, 'rel_v1');
  rmSync(join(app, '.somewhere'), { recursive: true });
}

function moveLiveToV2(state) {
  const v2 = JSON.parse(JSON.stringify(v1));
  v2.active_release_id = 'rel_v2'; v2.version = 2;
  v2.static_files['index.html'] = '<p>v2</p>';
  v2.functions['api/read.ts'] = 'export default () => new Response("v2");\n';
  state.live = v2; state.releases.rel_v2 = v2;
  return v2;
}

test('pull in a clone reads the base release file list: unedited files move to live, local edits stay, the base is saved', async () => {
  await fixture(async ({ app, env, state }) => {
    await cloneAtV1(app, env);
    writeFileSync(join(app, 'src/value.ts'), 'export const value = 10; // clone edit\n');
    const v2 = moveLiveToV2(state);
    const r = await run(['pull', 'proj_clone'], app, env);
    assert.equal(r.status, 0, r.output);
    assert.deepEqual(state.hashReads, [['proj_clone', 'rel_v1']], 'one read of the marker\'s base release');
    assert.equal(readFileSync(join(app, 'index.html'), 'utf8'), v2.static_files['index.html'], 'unedited here: brought to live');
    assert.equal(readFileSync(join(app, 'api/read.ts'), 'utf8'), v2.functions['api/read.ts'], 'functions keyed as the export keys them');
    assert.equal(readFileSync(join(app, 'src/value.ts'), 'utf8'), 'export const value = 10; // clone edit\n', 'edited here only: kept');
    assert.match(r.output, /Kept your local edits.*src\/value\.ts/);
    const saved = JSON.parse(readFileSync(join(app, '.somewhere/base-files.json'), 'utf8'));
    assert.equal(saved.release_id, 'rel_v2', 'base saved as usual');
    assert.equal(JSON.parse(readFileSync(join(app, '.somewhere.json'), 'utf8')).source_base.release_id, 'rel_v2');
  });
});

test('pull in a clone: a file changed both here and on live stops and says so', async () => {
  await fixture(async ({ app, env, state }) => {
    await cloneAtV1(app, env);
    writeFileSync(join(app, 'index.html'), '<p>v2</p><p>and a clone edit</p>');
    moveLiveToV2(state);
    const r = await run(['pull', 'proj_clone'], app, env);
    assert.equal(r.status, 1, r.output);
    assert.match(r.output, /changed both in this folder and on live: index\.html/);
    assert.doesNotMatch(r.output, /deploy --force/, 'pull never advises overwriting live');
    assert.equal(readFileSync(join(app, 'api/read.ts'), 'utf8'), v1.functions['api/read.ts'], 'nothing written');
  });
});

test('pull in a clone when the base list cannot be read says so and compares with live as before', async () => {
  await fixture(async ({ app, env, state }) => {
    await cloneAtV1(app, env);
    state.hashesAvailable = false;
    moveLiveToV2(state);
    const r = await run(['pull', 'proj_clone'], app, env);
    assert.equal(r.status, 1, r.output);
    assert.match(r.output, /Could not read the files of this folder's base release rel_v1/);
    assert.match(r.output, /this folder has no saved base: .*index\.html/);
    assert.ok(!existsSync(join(app, '.somewhere/base-files.json')));
  });
});

for (const mode of ['kept', 'conflict', 'no hashes']) {
  test('pull after a scoped deploy protects unsent source (' + mode + ')', async () => {
    await fixture(async ({app, env, state}) => {
      await cloneAtV1(app, env);
      mkdirSync(join(app, '.somewhere'));
      const ledger = join(app, '.somewhere/base-files.json');
      writeFileSync(ledger, JSON.stringify({project_id:'proj_clone', release_id:'rel_v1', files:{}, partial:true}));
      const local = 'export const value = 17; // unsent edit\n';
      writeFileSync(join(app, 'src/value.ts'), local);
      const live = moveLiveToV2(state);
      if (mode === 'conflict') live.static_files['src/value.ts'] = 'export const value = 20;\n';
      state.hashesAvailable = mode !== 'no hashes';
      const pulled = await run(['pull','proj_clone'], app, env);
      assert.deepEqual(state.hashReads, [['proj_clone','rel_v1']]);
      assert.equal(readFileSync(join(app, 'src/value.ts'), 'utf8'), local);
      const base = JSON.parse(readFileSync(ledger, 'utf8'));
      if (mode === 'kept') {
        assert.equal(pulled.status, 0, pulled.output);
        assert.equal(base.release_id, 'rel_v2');
        assert.equal(base.partial, undefined);
        assert.equal(base.files['src/value.ts'], sha(v1.static_files['src/value.ts']));
      } else {
        assert.equal(pulled.status, 1, pulled.output);
        assert.match(pulled.output, mode === 'conflict' ? /changed both/ : /no saved base/);
        assert.equal(base.release_id, 'rel_v1');
        assert.equal(readFileSync(join(app,'index.html'),'utf8'), v1.static_files['index.html']);
      }
    });
  });
}

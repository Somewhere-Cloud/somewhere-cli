import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

// The edit loop: preview continues the folder's open preview (--new opens a
// fresh one), list and close, link --json, a stale folder base refused before
// any upload, and promote moving the folder's base so the next preview works.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const distIndex = join(repoRoot, 'dist', 'index.js');
const PROJECT = 'loop-project';
const sampleNotice = 'Sample data: orders 50,000 of 60,000 rows. Counts, totals and searches on these tables are incomplete. Links without a declared foreign key may point to rows that were left out.';

function run(args, cwd, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [distIndex, ...args], {
      cwd,
      env: { ...process.env, ...env, CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1', SOMEWHERE_NO_UPDATE_CHECK: '1' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (status) => resolve({ status, stdout, stderr, all: stdout + stderr }));
  });
}

const sha = (text) => createHash('sha256').update(text).digest('hex');

/** A fake platform holding one live release and its open previews. */
async function fakePlatform({ checkNoticeOverlap = false, projectAnswer } = {}) {
  let releaseProjectRead;
  let noticesOverlappedProject = false;
  const state = {
    active: 'rel_live_1',
    seq: 1,
    previews: new Map(), // session -> { previewId, base, created }
    requests: [],
    preserveOnPromote: [],
  };
  const statusData = () => ({
    published: true,
    active_release_id: state.active,
    prod_version: state.seq,
    previews: [...state.previews].map(([session, p]) => ({
      preview_session_id: session,
      preview_id: p.previewId,
      base_release_id: p.base,
      created_at: new Date(p.created).toISOString(),
      last_updated_at: new Date(p.created).toISOString(),
      expires_at: new Date(p.created + 24 * 3600_000).toISOString(),
    })),
  });
  const json = (res, payload, status = 200) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(payload));
  };
  let n = 0;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://local');
      const body = raw ? JSON.parse(raw) : null;
      state.requests.push({ method: req.method, path: url.pathname, body });
      if (req.method === 'GET' && url.pathname.startsWith('/v1/projects/') && !url.pathname.endsWith('/notices') && projectAnswer) return json(res, projectAnswer[1], projectAnswer[0]);
      if (req.method === 'GET' && url.pathname === `/v1/projects/${PROJECT}`) {
        if (!checkNoticeOverlap || noticesOverlappedProject) return json(res, { ok: true, data: { cloud_dev_allowed: true } });
        const reply = () => json(res, { ok: true, data: { cloud_dev_allowed: true } });
        const timer = setTimeout(() => { releaseProjectRead = undefined; reply(); }, 2_000);
        releaseProjectRead = () => { clearTimeout(timer); releaseProjectRead = undefined; reply(); };
        return;
      }
      if (url.pathname.endsWith('/notices')) {
        if (releaseProjectRead) {
          noticesOverlappedProject = true;
          releaseProjectRead();
        }
        return json(res, { ok: true, data: { notices: [] } });
      }
      if (req.method === 'GET' && url.pathname === '/v1/deploy/status'
          && url.searchParams.get('project_id') === PROJECT) return json(res, { ok: true, data: statusData() });
      if (req.method === 'POST' && url.pathname === '/v1/deploy/prestart' && body.project_id === PROJECT) {
        return json(res, { ok: true, data: { prestarted: true } }, 202);
      }
      if (url.pathname === '/mcp') {
        if (body.method === 'initialize') {
          return json(res, { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'loop', version: '1' } } });
        }
        if (body.method === 'tools/call') {
          const data = body.params.name === 'project_get' ? { cloud_dev_allowed: true } : statusData();
          return json(res, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, data }) }] } });
        }
        return json(res, { jsonrpc: '2.0', id: body.id, result: {} });
      }
      if (req.method === 'POST' && url.pathname === '/v1/deploy' && body.preview) {
        const refusal = state.onSync?.(body);
        if (refusal) return json(res, refusal, 400);
        const session = body.preview_session_id;
        const existing = state.previews.get(session);
        if (body.expected_preview_id === null) {
          if (body.base_release_id !== state.active) {
            return json(res, { ok: false, error: { code: 'STALE_RELEASE_BASE', message: 'stale' } }, 409);
          }
          state.previews.set(session, { previewId: `rel_prev_${++n}`, base: state.active, created: Date.now() - 5 * 60_000 });
        } else {
          if (!existing || existing.previewId !== body.expected_preview_id) {
            return json(res, { ok: false, error: { code: 'DRAFT_CANDIDATE_CONFLICT', message: 'conflict' } }, 409);
          }
          existing.previewId = `rel_prev_${++n}`;
        }
        const p = state.previews.get(session);
        return json(res, { ok: true, data: { preview_session_id: session, preview_id: p.previewId, preview_url: 'https://loop-dev.example.test/', warnings: [sampleNotice] } });
      }
      if (req.method === 'POST' && url.pathname === '/v1/deploy/patch') {
        const answer = state.onPatch(body);
        if (answer) return json(res, answer, 422);
        const p = state.previews.get(body.preview_session_id);
        p.previewId = `rel_prev_${++n}`;
        return json(res, { ok: true, data: { preview_session_id: body.preview_session_id, preview_id: p.previewId } });
      }
      if (req.method === 'GET' && url.pathname === '/v1/deploy/source') return json(res, { ok: true, data: state.source });
      if (req.method === 'GET' && url.pathname === '/v1/preview-tools/target') {
        const [session, p] = [...state.previews][0];
        return json(res, { ok: true, data: { project_id: PROJECT, preview_session_id: session, preview_id: p.previewId, origin: `http://${req.headers.host}`, contract_digest: null } });
      }
      if (req.method === 'POST' && url.pathname === `/v1/projects/${PROJECT}/preview/mint`) {
        return json(res, { ok: true, data: { preview_url: `https://loop-dev.example.test/__sw_cap?t=tok${++n}` } });
      }
      if (req.method === 'POST' && url.pathname === '/v1/deploy/preview/close') {
        if (!state.previews.delete(body.preview_session_id)) return json(res, { ok: false, error: { code: 'DRAFT_NOT_FOUND', message: 'Preview not found.' } }, 404);
        return json(res, { ok: true, data: { preview_session_id: body.preview_session_id, status: 'closed', idempotent_replay: false } });
      }
      if (req.method === 'POST' && url.pathname === '/v1/promote') {
        const p = state.previews.get(body.preview_session_id);
        if (!p || p.previewId !== body.preview_id) return json(res, { ok: false, error: { code: 'DRAFT_VERSION_MISMATCH', message: 'mismatch' } }, 409);
        state.previews.delete(body.preview_session_id);
        state.seq += 1;
        state.active = `rel_live_${state.seq}`;
        return json(res, { ok: true, data: {
          version: state.seq, release_id: state.active, active_release_id: state.active,
          preview_session_id: body.preview_session_id, preview_id: body.preview_id,
          files_promoted: 1, has_functions: false, preserved_functions: state.preserveOnPromote,
          counts: { static: 1, binary: 0, functions: 0 }, url: 'https://loop.example.test',
        } });
      }
      if (url.pathname === '/v1/pricing') return json(res, { ok: true, data: { tiers: [] } });
      json(res, { ok: false, error: { code: 'NOT_FOUND', message: url.pathname } }, 404);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    state,
    get noticesOverlappedProject() { return noticesOverlappedProject; },
    env: (home) => ({ HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`, USERPROFILE: home, SOMEWHERE_API_URL: `http://127.0.0.1:${port}/v1`, SOMEWHERE_MCP_URL: `http://127.0.0.1:${port}/mcp` }),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function folder(base = 'rel_live_1') {
  const home = mkdtempSync(join(tmpdir(), 'sw-preview-loop-home-'));
  const dir = mkdtempSync(join(tmpdir(), 'sw-preview-loop-src-'));
  mkdirSync(join(home, '.somewhere'), { recursive: true });
  writeFileSync(join(home, '.somewhere', 'config.json'), JSON.stringify({ token: 'smt_loop', user: { email: 'loop@example.com' } }) + '\n');
  writeFileSync(join(dir, 'index.html'), '<h1>v1</h1>\n');
  writeFileSync(join(dir, '.somewhere.json'), JSON.stringify({
    project_id: PROJECT, name: PROJECT, subdomain: 'loop',
    source_base: { project_id: PROJECT, release_id: base, at: new Date().toISOString() },
  }) + '\n');
  return { home, dir };
}

const previewDeploys = (state) => state.requests.filter((r) => r.path === '/v1/deploy' && r.body?.preview);
const record = (dir) => JSON.parse(readFileSync(join(dir, '.somewhere', 'preview.json'), 'utf8'));

test('preview continues the folder\'s open preview, --new opens another, list/close/link work', async () => {
  const platform = await fakePlatform({ checkNoticeOverlap: true });
  const { home, dir } = folder();
  const env = platform.env(home);
  try {
    const first = await run(['preview', '--once'], dir, env);
    assert.equal(first.status, 0, first.all);
    assert.ok(first.stderr.includes(sampleNotice), first.all);
    assert.match(first.stdout, /Preview capability:/);
    assert.equal(platform.state.requests.filter((request) => request.path.endsWith('/preview/mint')).length, 1);
    assert.equal(platform.state.requests.filter((request) => request.path === '/v1/deploy/status').length, 1);
    assert.equal(platform.state.requests.filter((request) => request.path === '/v1/deploy/prestart').length, 1);
    assert.ok(platform.state.requests.findIndex((request) => request.path === '/v1/deploy/prestart')
      < platform.state.requests.findIndex((request) => request.path === '/v1/deploy'));
    assert.ok(!platform.state.requests.some((request) => request.path === '/mcp'));
    assert.equal(platform.noticesOverlappedProject, true);
    assert.match(first.all, /Opened preview draft_[0-9a-f-]+ for this folder/);
    const session = record(dir).preview_session_id;
    assert.equal(record(dir).files['index.html'], sha('<h1>v1</h1>\n'), 'the record holds the files as sent');

    writeFileSync(join(dir, 'index.html'), '<h1>v2</h1>\n');
    const second = await run(['preview', '--once'], dir, env);
    assert.equal(second.status, 0, second.all);
    assert.match(second.all, new RegExp(`Continuing this folder's preview ${session} \\(opened 5 min ago, closes in 23 h 55 min if unused\\)`));
    assert.match(second.all, /--new/);
    const sent = previewDeploys(platform.state);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].body.preview_session_id, session, 'the same session');
    assert.equal(sent[0].body.expected_preview_id, null);
    assert.equal(sent[1].body.expected_preview_id, 'rel_prev_1', 'continues from the preview\'s current version');
    assert.equal(sent[1].body.base_release_id, undefined, 'a continued preview carries no base');
    assert.equal(platform.state.previews.size, 1, 'no second copy of production');
    assert.equal(record(dir).files['index.html'], sha('<h1>v2</h1>\n'));

    const fresh = await run(['preview', '--once', '--new'], dir, env);
    assert.equal(fresh.status, 0, fresh.all);
    assert.equal(platform.state.previews.size, 2, '--new opens a fresh preview');
    assert.notEqual(record(dir).preview_session_id, session);

    const listed = await run(['preview', 'list', '--json'], dir, env);
    assert.equal(listed.status, 0, listed.all);
    const list = JSON.parse(listed.stdout);
    assert.equal(list.previews.length, 2);
    assert.ok(list.previews.every((p) => p.promotable === true && typeof p.age_seconds === 'number' && typeof p.expires_in_seconds === 'number'));
    assert.deepEqual(list.previews.filter((p) => p.this_folder).map((p) => p.preview_session_id), [record(dir).preview_session_id]);
    const human = await run(['preview', 'list'], dir, env);
    assert.match(human.stdout, /CLOSES IN/i);
    assert.match(human.stdout, /rel_prev_\d+/, 'the preview id needed to promote is shown');
    assert.match(human.stdout, /this folder/);
    assert.match(human.stdout, /copy of production data/);

    const link = await run(['preview', 'link', '--json'], dir, env);
    assert.equal(link.status, 0, link.all);
    const linked = JSON.parse(link.stdout);
    assert.equal(linked.preview_session_id, record(dir).preview_session_id, 'link defaults to this folder\'s preview');
    assert.match(linked.url, /__sw_cap\?t=/);

    const closedOld = await run(['preview', 'close', session], dir, env);
    assert.equal(closedOld.status, 0, closedOld.all);
    assert.match(closedOld.all, new RegExp(`Closed preview ${session}\\. Its copy of the production data and files is deleted afterwards\\.`));
    const closedMine = await run(['preview', 'close', '--json'], dir, env);
    assert.equal(closedMine.status, 0, closedMine.all);
    assert.deepEqual(Object.keys(JSON.parse(closedMine.stdout).closed[0]).sort(), ['preview_session_id', 'status']);
    assert.equal(JSON.parse(closedMine.stdout).closed[0].status, 'closed');
    assert.equal(platform.state.previews.size, 0);
    assert.equal(existsSync(join(dir, '.somewhere', 'preview.json')), false, 'closing the folder\'s preview forgets it');
    const none = await run(['preview', 'close'], dir, env);
    assert.equal(none.status, 1);
    assert.match(none.all, /No open preview for this project; nothing was closed/);
  } finally {
    await platform.close();
  }
});

test('a stale folder base is refused before any upload, naming somewhere pull', async () => {
  const platform = await fakePlatform();
  platform.state.active = 'rel_live_9';
  const { home, dir } = folder('rel_live_1');
  try {
    const result = await run(['preview', '--once'], dir, platform.env(home));
    assert.equal(result.status, 1);
    assert.match(result.all, /Production changed since this folder was last pulled or deployed/);
    assert.match(result.all, /somewhere pull/);
    assert.equal(previewDeploys(platform.state).length, 0, 'nothing uploaded');
  } finally {
    await platform.close();
  }
});

test('a linked folder uploads no preview until --project is confirmed to be the linked project', async () => {
  for (const [answer, says] of [
    [[503, { ok: false, error: 'AUTHORITY_UNAVAILABLE', message: 'Try again.' }], /Try again\. Nothing was uploaded\. This folder is linked to project loop-project.*without --project/],
    [[200, { ok: true, data: { cloud_dev_allowed: true } }], /could not classify.*Nothing was uploaded\./],
    [[200, { ok: true, data: { id: 'other-project', cloud_dev_allowed: true } }], /names a different project \(other-project\)\. Nothing was uploaded and no preview was opened\./],
  ]) {
    const platform = await fakePlatform({ projectAnswer: answer });
    const { home, dir } = folder();
    // Even a preview this folder already has open is not continued for an unconfirmed target.
    platform.state.previews.set('draft_open', { previewId: 'rel_prev_open', base: 'rel_live_1', created: Date.now() });
    mkdirSync(join(dir, '.somewhere'), { recursive: true });
    writeFileSync(join(dir, '.somewhere', 'preview.json'), JSON.stringify({ project_id: PROJECT, preview_session_id: 'draft_open', preview_id: 'rel_prev_open', base_release_id: 'rel_live_1', files: {} }));
    const link = readFileSync(join(dir, '.somewhere.json'), 'utf8');
    try {
      const result = await run(['preview', '--project', PROJECT, '--once', '--publish-first', '--json'], dir, platform.env(home));
      assert.equal(result.status, 1, result.all);
      assert.match(JSON.parse(result.stdout).message, says);
      assert.deepEqual(platform.state.requests.filter((r) => r.method !== 'GET'), [], 'only reads reached the platform');
      assert.equal(readFileSync(join(dir, '.somewhere.json'), 'utf8'), link);
    } finally {
      await platform.close();
    }
  }
});

test('--project naming the linked project by its slug previews it with this folder\'s own base', async () => {
  const platform = await fakePlatform({ projectAnswer: [200, { ok: true, data: { id: PROJECT, cloud_dev_allowed: true } }] });
  const { home, dir } = folder();
  try {
    const result = await run(['preview', '--project', 'loop', '--once'], dir, platform.env(home));
    assert.equal(result.status, 0, result.all);
    const [sent] = previewDeploys(platform.state);
    assert.equal(sent.body.project_id, PROJECT);
    assert.equal(sent.body.base_release_id, 'rel_live_1');
  } finally {
    await platform.close();
  }
});

test('a recorded preview that production moved past is not continued', async () => {
  const platform = await fakePlatform();
  const { home, dir } = folder();
  const env = platform.env(home);
  try {
    assert.equal((await run(['preview', '--once'], dir, env)).status, 0);
    const old = record(dir).preview_session_id;
    // A deploy from this folder moved production; the folder's base moved with it.
    platform.state.active = 'rel_live_2';
    const config = JSON.parse(readFileSync(join(dir, '.somewhere.json'), 'utf8'));
    config.source_base.release_id = 'rel_live_2';
    writeFileSync(join(dir, '.somewhere.json'), JSON.stringify(config));
    const listed = JSON.parse((await run(['preview', 'list', '--json'], dir, env)).stdout);
    assert.equal(listed.previews[0].promotable, false);
    const next = await run(['preview', '--once'], dir, env);
    assert.equal(next.status, 0, next.all);
    assert.match(next.all, new RegExp(`preview ${old} was opened from an older production version, so it can no longer be promoted`));
    assert.match(next.all, new RegExp(`somewhere preview close ${old}`));
    assert.notEqual(record(dir).preview_session_id, old);
  } finally {
    await platform.close();
  }
});

test('promote of this folder\'s preview moves the folder base; the next preview needs no pull', async () => {
  const platform = await fakePlatform();
  const { home, dir } = folder();
  const env = platform.env(home);
  try {
    assert.equal((await run(['preview', '--once'], dir, env)).status, 0);
    const { preview_session_id: session, preview_id: previewId, files } = record(dir);
    const before = platform.state.requests.length;
    const promoted = await run(['promote', session, previewId, '--yes'], dir, env);
    assert.equal(promoted.status, 0, promoted.all);
    assert.match(promoted.all, /This folder now starts from v2/);
    assert.match(promoted.all, /Promoted v2 \(1 static file\)/);
    assert.match(promoted.all, /Production at https:\/\/loop\.example\.test/);
    const afterPromote = platform.state.requests.slice(before).map((request) => request.path);
    assert.ok(!afterPromote.some((path) => path === '/mcp' || path.endsWith('/urls')), `no reads after the promote answer: ${afterPromote.join(', ')}`);
    const config = JSON.parse(readFileSync(join(dir, '.somewhere.json'), 'utf8'));
    assert.equal(config.source_base.release_id, 'rel_live_2');
    const base = JSON.parse(readFileSync(join(dir, '.somewhere', 'base-files.json'), 'utf8'));
    assert.deepEqual([base.release_id, base.files], ['rel_live_2', files], 'pull sees the promoted files as unedited');
    assert.equal(existsSync(join(dir, '.somewhere', 'preview.json')), false);

    const again = await run(['preview', '--once'], dir, env);
    assert.equal(again.status, 0, again.all);
    assert.equal(previewDeploys(platform.state).at(-1).body.base_release_id, 'rel_live_2');
  } finally {
    await platform.close();
  }
});

test('promote of a preview this folder did not make, or with kept functions, leaves the base alone and says so', async () => {
  const platform = await fakePlatform();
  const { home, dir } = folder();
  const env = platform.env(home);
  try {
    assert.equal((await run(['preview', '--once'], dir, env)).status, 0);
    const { preview_session_id: session, preview_id: previewId } = record(dir);
    platform.state.preserveOnPromote = ['api/old.ts'];
    const promoted = await run(['promote', session, previewId, '--yes'], dir, env);
    assert.equal(promoted.status, 0, promoted.all);
    assert.match(promoted.all, /somewhere pull/);
    assert.equal(JSON.parse(readFileSync(join(dir, '.somewhere.json'), 'utf8')).source_base.release_id, 'rel_live_1');
  } finally {
    await platform.close();
  }
});

// A static page, a handler and an image: each is sent in its own part of the request.
const SAVED = {
  'index.html': ['<h1>v1</h1>\n', '<h1>edited while sending</h1>\n'],
  'api/hello.ts': ['export default 1;\n', 'export default 2;\n'],
  'public/dot.png': [Buffer.from([0x89, 0x50, 0xff, 1]), Buffer.from([0x89, 0x50, 0xff, 2])],
};
const write = (dir, version) => {
  for (const [path, contents] of Object.entries(SAVED)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), contents[version]);
  }
};
const recorded = (dir) => Object.fromEntries(Object.keys(SAVED).map((path) => [path, record(dir).files[path]]));
const hashes = (version) => Object.fromEntries(Object.entries(SAVED).map(([path, contents]) => [path, sha(contents[version])]));

test('a file saved while preview --once is sending is recorded as sent, named by a preview test script, and kept by pull after promote', async () => {
  const platform = await fakePlatform();
  const { home, dir } = folder();
  const env = platform.env(home);
  try {
    write(dir, 0);
    platform.state.onSync = () => write(dir, 1);
    const synced = await run(['preview', '--once'], dir, env);
    assert.equal(synced.status, 0, synced.all);
    const [{ body: sent }] = previewDeploys(platform.state);
    assert.equal(sent.files['index.html'], SAVED['index.html'][0], 'the sync carried the first contents');
    assert.deepEqual(recorded(dir), hashes(0), 'the record holds what was sent, not what is on disk');

    // The test script refuses before it opens a browser.
    const { preview_session_id: session, preview_id: previewId } = record(dir);
    mkdirSync(join(home, '.somewhere', 'previews'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, '.somewhere', 'previews', `${PROJECT}__${session}.json`), JSON.stringify({
      credential: 'swpv_fixture', project_id: PROJECT, preview_session_id: session, minted_at: new Date().toISOString(),
    }), { mode: 0o600 });
    mkdirSync(join(dir, 'node_modules', '@somewhere-cloud'), { recursive: true });
    symlinkSync(repoRoot, join(dir, 'node_modules', '@somewhere-cloud', 'cli'), 'junction');
    for (const name of ['@playwright', 'playwright', 'playwright-core']) {
      symlinkSync(join(repoRoot, 'node_modules', name), join(dir, 'node_modules', name), 'junction');
    }
    mkdirSync(join(dir, 'tests'));
    writeFileSync(join(dir, 'tests', 'check.mjs'), "import { openAppTest } from '@somewhere-cloud/cli/script';\nawait openAppTest({ preview: true });\n");
    const tested = await run(['test', '--preview', 'tests/check.mjs'], dir, env);
    assert.notEqual(tested.status, 0, tested.all);
    assert.match(tested.all, /This folder has changes its preview does not have \(api\/hello\.ts, index\.html, public\/dot\.png\)/);
    assert.match(tested.all, /Next: if the app changed, run npx @somewhere-cloud\/cli preview first\. Rerun failed scripts with npx @somewhere-cloud\/cli test --preview --failed/);
    assert.doesNotMatch(tested.all, /cli deploy/);

    const promoted = await run(['promote', session, previewId, '--yes'], dir, env);
    assert.match(promoted.all, /This folder now starts from v2/);
    platform.state.source = {
      project_id: PROJECT, version: 2, active_release_id: 'rel_live_2', source_release_id: 'rel_live_2', base_release_id: 'rel_live_2',
      static_files: sent.files, binary_files: sent.binary_files, functions: sent.functions,
      counts: { static_files: 1, binary_files: 1, functions: 1 },
    };
    const pulled = await run(['pull'], dir, env);
    assert.equal(pulled.status, 0, pulled.all);
    for (const [path, contents] of Object.entries(SAVED)) {
      assert.deepEqual(readFileSync(join(dir, path)), Buffer.from(contents[1]), `${path} keeps the edit`);
    }
    assert.match(pulled.all, /Kept your local edits/);
  } finally {
    await platform.close();
  }
});

/** `preview --watch` in `dir`; `patches` collects each save the platform is sent. */
function startWatch(platform, home, dir, answer = () => undefined, nodeArgs = []) {
  const patches = [];
  platform.state.onPatch = (body) => { patches.push(body); return answer(patches.length); };
  const child = spawn(process.execPath, [...nodeArgs, distIndex, 'preview', '--watch'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, ...platform.env(home), CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1', SOMEWHERE_NO_UPDATE_CHECK: '1',
    SOMEWHERE_PREVIEW_POLL_MS: '600000', BROWSER: '/usr/bin/false',
  } });
  let out = '';
  child.stdout.on('data', (chunk) => (out += chunk)); child.stderr.on('data', (chunk) => (out += chunk));
  const closed = new Promise((resolve) => child.on('close', resolve));
  return {
    patches,
    get out() { return out; },
    async until(check, what) {
      for (const end = Date.now() + 15_000; !check(); await new Promise((r) => setTimeout(r, 50))) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${out}`);
      }
    },
    async stop() { child.kill('SIGKILL'); await closed; },
  };
}
const refused = { ok: false, error: { code: 'INVALID_REQUEST', message: 'refused' } };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('a compile error in a preview says the preview was not updated, and never to deploy', async () => {
  const platform = await fakePlatform();
  const { home, dir } = folder();
  try {
    platform.state.onSync = () => ({ ok: false, error: 'BUILD_ERROR', message: 'Build failed', data: { file: 'index.html', line: 1, column: 1, error: 'Unexpected token' } });
    const result = await run(['preview', '--once'], dir, platform.env(home));
    assert.equal(result.status, 1, result.all);
    assert.match(result.all, /Build failed/);
    assert.match(result.all, /The preview was not updated\. Fix the error, then run `somewhere preview` again\./);
    assert.doesNotMatch(result.all, /deploy/i);
  } finally {
    await platform.close();
  }
});

test('preview --watch records each save as sent, also when the file is saved again while it is sending', { skip: process.platform === 'win32' }, async () => {
  const platform = await fakePlatform();
  const { home, dir } = folder();
  write(dir, 0);
  // The first save goes through; the files change meanwhile, and that second save is refused.
  const watching = startWatch(platform, home, dir, (n) => { if (n > 1) return refused; write(dir, 1); });
  try {
    await watching.until(() => /Watching/.test(watching.out), 'the first sync');
    writeFileSync(join(dir, 'index.html'), '<h1>first save</h1>\n');
    await watching.until(() => watching.patches.length > 1 && /✗ failed/.test(watching.out), 'the refused second save');
    assert.equal(record(dir).files['index.html'], sha('<h1>first save</h1>\n'), 'the preview holds the first save');
    assert.deepEqual({ ...recorded(dir), 'index.html': null }, { ...hashes(0), 'index.html': null }, 'files whose save was refused stay as last sent');
  } finally {
    await watching.stop();
    await platform.close();
  }
});

test('preview --watch sends a new file, and later edits to it, when no folder event arrives', { skip: process.platform === 'win32' }, async () => {
  const platform = await fakePlatform();
  const { home, dir } = folder();
  write(dir, 0);
  const watching = startWatch(platform, home, dir, undefined, ['--import', new URL('./no-folder-events.mjs', import.meta.url).href]);
  const sent = () => watching.patches.map((patch) => patch.update_functions);
  try {
    await watching.until(() => /Watching/.test(watching.out), 'the watch line');
    writeFileSync(join(dir, 'api', 'new.ts'), 'export default 1;\n');
    await watching.until(() => watching.patches.length === 1, 'a new file in a folder that was there');
    writeFileSync(join(dir, 'api', 'new.ts'), 'export default 2;\n');
    await watching.until(() => watching.patches.length === 2, 'an edit to the new file');
    mkdirSync(join(dir, 'api', 'more'));
    writeFileSync(join(dir, 'api', 'more', 'deep.ts'), 'export default 3;\n');
    await watching.until(() => watching.patches.length === 3, 'a new file in a new folder');
    rmSync(join(dir, 'api', 'new.ts'));
    await watching.until(() => watching.patches.length === 4, 'the new file deleted');
    assert.deepEqual(sent().slice(0, 3), [{ 'api/new.ts': 'export default 1;\n' }, { 'api/new.ts': 'export default 2;\n' }, { 'api/more/deep.ts': 'export default 3;\n' }], 'each save is sent once');
    assert.equal(record(dir).files['api/new.ts'], undefined);
  } finally {
    await watching.stop();
    await platform.close();
  }
});

test('preview --watch sends what was saved, added or deleted during the first sync before it says it is watching', { skip: process.platform === 'win32' }, async () => {
  const platform = await fakePlatform();
  const { home, dir } = folder();
  write(dir, 0);
  writeFileSync(join(dir, 'public', 'old.css'), 'a{}\n');
  platform.state.onSync = () => {
    write(dir, 1);
    writeFileSync(join(dir, 'api', 'new.ts'), 'export default 3;\n');
    rmSync(join(dir, 'public', 'old.css'));
  };
  const watching = startWatch(platform, home, dir);
  try {
    await watching.until(() => /Watching/.test(watching.out), 'the watch line');
    assert.equal(watching.patches.length, 1, watching.out);
    const [patch] = watching.patches;
    assert.deepEqual(patch.update_files, { 'index.html': SAVED['index.html'][1] });
    assert.deepEqual(patch.update_functions, { 'api/hello.ts': SAVED['api/hello.ts'][1], 'api/new.ts': 'export default 3;\n' });
    assert.deepEqual(patch.update_binary_files, { 'public/dot.png': SAVED['public/dot.png'][1].toString('base64') });
    assert.deepEqual(patch.delete_files, ['public/old.css']);
    assert.deepEqual(recorded(dir), hashes(1));
    assert.equal(record(dir).files['public/old.css'], undefined);
    assert.ok(watching.out.indexOf('✓ preview') < watching.out.indexOf('Watching'), 'sent before the watch line');
  } finally {
    await watching.stop();
    await platform.close();
  }
});

test('preview --watch sends a save of any published file, and nothing for a file a deploy keeps back', { skip: process.platform === 'win32' }, async () => {
  const platform = await fakePlatform();
  const { home, dir } = folder();
  const published = ['src/theme.scss', 'public/terms.pdf', 'public/data.csv', '.well-known/security.txt'];
  const keptBack = ['tests/page.spec.ts', 'server.log', 'public/ignored.txt', 'app.sqlite'];
  const save = (paths, text) => {
    for (const path of paths) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
  };
  writeFileSync(join(dir, '.somewhereignore'), 'public/ignored.txt\n');
  save([...published, ...keptBack], 'one\n');
  const watching = startWatch(platform, home, dir);
  try {
    await watching.until(() => /Watching/.test(watching.out), 'the watch line');
    assert.equal(watching.patches.length, 0, 'an unchanged folder sends nothing');
    await pause(1000);
    const before = platform.state.requests.length;
    save(keptBack, 'two\n');
    await pause(1500);
    assert.equal(platform.state.requests.length, before, 'a file that is not published costs no request');
    save(published, 'two\n');
    const sent = () => watching.patches.flatMap((patch) => [...Object.keys(patch.update_files ?? {}), ...Object.keys(patch.update_binary_files ?? {})]);
    await watching.until(() => new Set(sent()).size === published.length, 'every published file');
    assert.deepEqual([...new Set(sent())].sort(), [...published].sort());

    // A log written without pause does not hold a save back.
    const log = setInterval(() => writeFileSync(join(dir, 'server.log'), String(Date.now())), 100);
    try {
      await pause(300);
      writeFileSync(join(dir, 'index.html'), '<h1>beside a busy log</h1>\n');
      await watching.until(() => sent().includes('index.html'), 'the save beside a busy log');
    } finally { clearInterval(log); }
  } finally {
    await watching.stop();
    await platform.close();
  }
});

test('a save the platform refused goes out with the next save', { skip: process.platform === 'win32' }, async () => {
  const platform = await fakePlatform();
  const { home, dir } = folder();
  write(dir, 0);
  const watching = startWatch(platform, home, dir, (n) => (n === 1 ? refused : undefined));
  // Both saves reach the first request through the scan, so they are one batch.
  platform.state.onSync = () => write(dir, 1);
  try {
    await watching.until(() => /Watching/.test(watching.out), 'the watch line');
    assert.match(watching.out, /✗ failed/);
    writeFileSync(join(dir, 'api/hello.ts'), 'export default 4;\n');
    await watching.until(() => /✓ preview/.test(watching.out), 'the next save');
    assert.deepEqual(watching.patches[1].update_functions, { 'api/hello.ts': 'export default 4;\n' });
    assert.deepEqual(watching.patches[1].update_files, { 'index.html': SAVED['index.html'][1] }, 'the other file of the refused save');
  } finally {
    await watching.stop();
    await platform.close();
  }
});

test('an unknown word after preview is refused, never a new preview', async () => {
  const platform = await fakePlatform();
  const { home, dir } = folder();
  try {
    const result = await run(['preview', 'lsit'], dir, platform.env(home));
    assert.notEqual(result.status, 0);
    assert.match(result.all, /too many arguments|unknown command/i);
    assert.equal(previewDeploys(platform.state).length, 0, 'nothing uploaded, no copy of production made');
  } finally {
    await platform.close();
  }
});

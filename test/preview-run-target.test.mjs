// `somewhere test --preview` tests the preview whichever helper a test uses: openAppTest() with any options, in a
// script or a Playwright spec, and data(). A live app and a preview, each counting its writes: in a preview run the
// live app gets no request at all, and the developer sign-in is never used.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashFiles } from '../dist/lib/base-files.js';
import { collectFiles } from '../dist/lib/files.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const PROJECT = '00000000-0000-4000-8000-0000000000f7';
const DRAFT = 'draft_ffffffff-ffff-4fff-8fff-ffffffffffff';
const CREDENTIAL = `swpt.${PROJECT}.${DRAFT}.fixture0000000000000000`;
const SIGN_IN = ['smt', 'fixture', 'developer'].join('_');
const folders = [];
const seen = { live: [], preview: [], signIn: [] };
const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const listen = async (server) => { await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); return `http://127.0.0.1:${server.address().port}`; };
const live = createServer((req, res) => { seen.live.push(`${req.method} ${req.url}`); json(res, 200, { data: [], changes: 1 }); });
// As the web gate does, the preview shows itself only to the run's own session.
const preview = createServer((req, res) => {
  if (!/sw_draft_cap=pinned/.test(req.headers.cookie ?? '')) { res.writeHead(404); return res.end('Not found'); }
  seen.preview.push(`${req.method} ${req.url}`); json(res, 200, { data: [], changes: 1 });
});
let origins;
const platform = createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://platform');
  const ok = (data) => json(res, 200, { ok: true, data });
  if (req.headers.authorization === `Bearer ${CREDENTIAL}`) {
    if (pathname === '/v1/preview-tools/target') return ok({ project_id: PROJECT, preview_session_id: DRAFT, preview_id: 'rel_preview_1', origin: origins.preview, contract_digest: 'digest-preview' });
    if (req.method === 'POST' && pathname === '/v1/preview-tools/browser-session') return ok({ session_id: 's-1', preview_id: 'rel_preview_1', expires_at: Date.now() + 7200_000, cookie: { name: 'sw_draft_cap', value: 'pinned' } });
    return ok({ ended: true });
  }
  seen.signIn.push(`${req.method} ${pathname}`);
  if (pathname.endsWith('/urls')) return ok({ prod_fallback: origins.live, active_release_id: 'rel_live_1' });
  if (pathname === '/v1/db/access-map') return ok({ release: { id: 'rel_live_1' }, browser_data: { contract_digest: 'digest-live' } });
  return json(res, 404, { ok: false, error: 'NOT_FOUND', message: pathname });
});

before(async () => { origins = { live: await listen(live), preview: await listen(preview), platform: await listen(platform) }; });
beforeEach(() => { for (const list of Object.values(seen)) list.length = 0; });
after(() => { for (const server of [live, preview, platform]) server.close(); for (const dir of folders) rmSync(dir, { recursive: true, force: true }); });

const folder = (name) => { const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), name)); folders.push(dir); return dir; };
/** A linked folder with an open preview. `live`: the page the last deploy published, or null for a folder without a
 *  deploy record (a fresh clone). `saved`: the page the preview holds. `page`: the page on disk. */
function project({ live: deployed = 'one', saved = 'one', page = 'one', tests }) {
  const dir = folder('preview-target-');
  const write = (path, text) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
  write('.somewhere.json', JSON.stringify({ project_id: PROJECT, name: 'f7', subdomain: 'f7' }));
  write('package.json', JSON.stringify({ name: 'f7', private: true, type: 'module' }));
  for (const [path, text] of Object.entries(tests)) write(path, text);
  const holding = (text) => { write('index.html', text); return hashFiles(dir, collectFiles(dir).published); };
  if (deployed) { const files = holding(deployed); write('.somewhere/base-files.json', JSON.stringify({ project_id: PROJECT, release_id: 'rel_live_1', files })); }
  const files = holding(saved);
  write('.somewhere/preview.json', JSON.stringify({ project_id: PROJECT, preview_session_id: DRAFT, preview_id: 'rel_preview_1', files, saved_at: new Date().toISOString() }));
  write('index.html', page);
  for (const name of ['@playwright', 'playwright', 'playwright-core']) { mkdirSync(join(dir, 'node_modules', '@somewhere-cloud'), { recursive: true }); symlinkSync(join(repoRoot, 'node_modules', name), join(dir, 'node_modules', name), 'junction'); }
  symlinkSync(repoRoot, join(dir, 'node_modules', '@somewhere-cloud', 'cli'), 'junction');
  return dir;
}
function config() {
  const dir = folder('preview-target-config-');
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ token: SIGN_IN, api_key: SIGN_IN }), { mode: 0o600 });
  mkdirSync(join(dir, 'previews'), { mode: 0o700 });
  writeFileSync(join(dir, 'previews', `${PROJECT}__${DRAFT}.json`), JSON.stringify({ credential: CREDENTIAL, project_id: PROJECT, preview_session_id: DRAFT, minted_at: new Date().toISOString() }), { mode: 0o600 });
  return dir;
}
function somewhere(dir, args) {
  const env = { ...process.env, SOMEWHERE_API_URL: `${origins.platform}/v1`, SOMEWHERE_CONFIG_DIR: config(), CI: '1', NO_COLOR: '1', SOMEWHERE_NO_NOTIFICATIONS: '1', SOMEWHERE_NO_UPDATE_CHECK: '1', SOMEWHERE_NO_BROWSER: '1' };
  for (const name of Object.keys(env)) if (/^SW_TEST_|^SOMEWHERE_TEST_PREVIEW$/.test(name)) delete env[name];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(repoRoot, 'dist', 'index.js'), 'test', ...args], { cwd: dir, env });
    let all = '';
    child.stdout.on('data', (chunk) => (all += chunk)); child.stderr.on('data', (chunk) => (all += chunk));
    child.on('close', (status) => resolve({ status, all }));
  });
}

// A browser context as far as the kit uses one: its cookies go with its requests. No browser is needed to write a row.
const CONTEXT = `const jar = [];
const context = { newPage() {}, addCookies: async (cookies) => { jar.push(...cookies); }, storageState: async () => ({ cookies: [], origins: [] }) };
context.request = { ...context, newPage: undefined, post: async (url, options) => { const r = await fetch(url, { method: 'POST', headers: { ...options.headers, cookie: jar.map((c) => c.name + '=' + c.value).join('; ') }, body: JSON.stringify(options.data) }); return { status: () => r.status, json: () => r.json() }; } };`;
const writes = (options, more = '') => `import { openAppTest } from '@somewhere-cloud/cli/script';
${CONTEXT}
const app = await openAppTest(${options});
await app.check('a row is written', async () => { const r = await app.data(context, { table: 'notes', operation: 'create', values: {} }); if (r.kind !== 'ok') throw new Error('HTTP ' + r.status); });
${more}await app.finish();
`;
const ONLY_PREVIEW = { live: [], preview: ['POST /__sw/data'], signIn: [] };
const told = (all) => all.split('\n').filter((line) => line.startsWith('Testing the '));

for (const [name, state, options] of [
  ['the folder is the same as the live release', {}, ''],
  ['a change is saved to the preview and the folder has no deploy record', { live: null, saved: 'two', page: 'two' }, ''],
  ["a change is saved to the preview, with undeployed: 'allow'", { saved: 'two', page: 'two' }, "{ undeployed: 'allow' }"],
  ['a change is saved to the preview and the folder has a deploy record', { saved: 'two', page: 'two' }, ''],
  ['the script asks for the preview itself', { saved: 'two', page: 'two' }, '{ preview: true }'],
]) {
  test(`openAppTest(${options}) under --preview writes to the preview only: ${name}`, async () => {
    const result = await somewhere(project({ ...state, tests: { 'tests/a.mjs': writes(options) } }), ['--preview', 'tests/a.mjs']);
    assert.equal(result.status, 0, result.all);
    assert.deepEqual(seen, ONLY_PREVIEW, result.all);
    assert.deepEqual(told(result.all), [`Testing the preview at ${origins.preview}; call app.prepare(context) on each browser context before opening a page, or the page answers 404.`]);
  });
}

test('an unsaved change under --preview is refused before any write, and nothing in the output says to deploy', async () => {
  const dir = project({ page: 'two', tests: { 'tests/a.mjs': writes('') } });
  const result = await somewhere(dir, ['--preview', 'tests/a.mjs']);
  assert.equal(result.status, 1, result.all);
  assert.match(result.all, /This folder has changes its preview does not have \(index\.html\)\. Save them with `somewhere preview`/);
  assert.match(result.all, /cli preview first\. Rerun failed scripts with npx @somewhere-cloud\/cli test --preview --failed/);
  assert.doesNotMatch(result.all.replace(/^.*bundle\.js.*\n.*\n/m, ''), /deploy/i);
  assert.deepEqual([seen.live, seen.preview, seen.signIn], [[], [], []]);
});

test('a script that chose its preview itself and stopped before finish() is still told to save the preview', async () => {
  const result = await somewhere(project({ page: 'two', tests: { 'tests/a.mjs': writes('{ preview: true }') } }), ['tests/a.mjs']);
  assert.match(result.all, /Next: .*cli preview first\. Rerun failed scripts with npx @somewhere-cloud\/cli test --preview --failed/);
});

test('openAppTest({ preview: false }) under --preview is refused before any request', async () => {
  const result = await somewhere(project({ tests: { 'tests/a.mjs': writes('{ preview: false }') } }), ['--preview', 'tests/a.mjs']);
  assert.equal(result.status, 1, result.all);
  assert.match(result.all, /openAppTest\(\{ preview: false \}\) would test the live app\. Run without --preview/);
  assert.deepEqual(seen, { live: [], preview: [], signIn: [] });
});

test('data() in a plain script under --preview goes to the preview, with the preview\'s contract', async () => {
  const script = `import { data } from '@somewhere-cloud/cli/testing';
const client = { storageState: async () => ({ cookies: [], origins: [] }), post: async (url, options) => { console.log('CALLED', url, options.data.contract); return {}; } };
await data(client, 'notes', { operation: 'create', values: {} });
`;
  const result = await somewhere(project({ tests: { 'tests/a.mjs': script } }), ['--preview', 'tests/a.mjs']);
  assert.equal(result.status, 0, result.all);
  assert.match(result.all, new RegExp(`CALLED ${origins.preview}/__sw/data digest-preview`));
  assert.deepEqual(seen, { live: [], preview: [], signIn: [] });
});

test('an unprepared request fails in the preview and reaches nothing; the line saying why is printed once for all scripts', async () => {
  const unprepared = writes('', "await app.check('without access', async () => { const r = await fetch(app.origin); if (r.status !== 200) throw new Error('HTTP ' + r.status); });\n");
  const result = await somewhere(project({ tests: { 'tests/a.mjs': unprepared, 'tests/b.mjs': writes('') } }), ['--preview', 'tests/a.mjs', 'tests/b.mjs']);
  assert.equal(result.status, 1, result.all);
  assert.match(result.all, /HTTP 404/);
  assert.equal(told(result.all).length, 1, result.all);
  assert.deepEqual(seen.live, []);
});

test('without --preview the live app is tested as before, and the run says so once', async () => {
  const result = await somewhere(project({ tests: { 'tests/a.mjs': writes(''), 'tests/b.mjs': writes('{ preview: false }') } }), ['tests/a.mjs', 'tests/b.mjs']);
  assert.equal(result.status, 0, result.all);
  assert.deepEqual([seen.live, seen.preview], [['POST /__sw/data', 'POST /__sw/data'], []]);
  assert.deepEqual(told(result.all), [`Testing the live app at ${origins.live}.`]);
});

test('openAppTest() in Playwright specs under --preview writes to the preview only; failures name the target once', { timeout: 120_000 }, async () => {
  const spec = (fails) => `import { test } from '@playwright/test';
import { openAppTest } from '@somewhere-cloud/cli/script';
test('writes a row', async ({ browser }) => {
  const app = await openAppTest({ undeployed: 'allow' });
  const context = await browser.newContext();
  const answer = await app.data(context, { table: 'notes', operation: 'create', values: {} });
  await context.close();
  if (answer.kind !== 'ok') throw new Error('HTTP ' + answer.status);
  await app.finish();
  if (${fails}) throw new Error('fails on purpose');
});
`;
  const result = await somewhere(project({ live: null, tests: { 'tests/a.spec.ts': spec(true), 'tests/b.spec.ts': spec(true), 'tests/c.spec.ts': spec(false) } }), ['--preview', '--workers', '1']);
  assert.equal(result.status, 1, result.all);
  assert.match(result.all, /1 passed, 2 failed/);
  assert.deepEqual(seen, { live: [], preview: Array(3).fill('POST /__sw/data'), signIn: [] });
  assert.equal(result.all.match(/Testing the preview at /g)?.length, 1, result.all);
});

test('a spec-only folder runs its nested Playwright tests without matching a sibling', { timeout: 120_000 }, async () => {
  const spec = (fails) => `import { test } from '@playwright/test';
test('checkout', () => { if (${fails}) throw new Error('unexpected sibling'); });`;
  const dir = project({ live: null, tests: {
    'tests/checkout.v2/cards/pay.spec.ts': spec(false),
    'tests/checkout.v2-old/pay.spec.ts': spec(true),
    'tests/checkout-v2/pay.spec.ts': spec(true),
  } });
  const result = await somewhere(dir, ['--preview', 'tests/checkout.v2', '--workers', '1']);
  assert.equal(result.status, 0, result.all);
  assert.match(result.all, /1 passed, 0 failed/);
  assert.deepEqual(seen.live, []);
});

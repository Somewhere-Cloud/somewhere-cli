/**
 * The platform's deploy nudges reach the person reading the CLI (tsk_fc6bdea0 follow-up).
 *
 * The deploy answer carries `nudges`: the sentences its next_step carries after the live line, one per entry (for
 * example, on a first release, the docs nudge and "findable is off …"). `somewhere deploy` prints each as its own
 * line right after "Live at". An older platform without the field prints nothing extra, and `--json` stdout stays
 * the raw platform answer.
 *
 * PRINT_DEPLOY_OUTPUT=1 prints each human transcript (for review).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const distIndex = join(repoRoot, 'dist', 'index.js');

// The platform's sentences, as worker/src/routes/deploy/next-step.ts, utils/search-listing.ts and
// utils/browser-frames.ts write them. The frames hint is in next_step only, never in nudges.
const DOCS_NUDGE = "`docs({ topic: 'deploy' })` is the workflow manual for building here, and `docs({ topic })` covers any surface such as db, auth or fs (CLI: somewhere docs deploy, somewhere docs <topic>).";
const FINDABLE_NUDGE = 'findable is off, so this app asks search engines not to list it; to list it, set findable: true with project_update (CLI: somewhere project findable on).';
const FRAMES_HINT = 'To see motion or a transition, browser actions [{"frames":{"count":6,"interval_ms":400}}] return one contact sheet with measured change; capture {"full_page":true} shows below the first screen.';

function run(args, { cwd, env }) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [distIndex, ...args], {
      cwd,
      env: { ...process.env, ...env, CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

async function withStubPlatform(deployData, fn) {
  const server = createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true, data: deployData }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND', message: req.url }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}/v1`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

function linkedFixture() {
  const home = mkdtempSync(join(tmpdir(), 'sw-nudges-home-'));
  const dir = mkdtempSync(join(tmpdir(), 'sw-nudges-fixture-'));
  mkdirSync(join(home, '.somewhere'), { recursive: true });
  writeFileSync(join(home, '.somewhere', 'config.json'), JSON.stringify({ token: 'smt_nudges', user: { email: 'nudges@example.com' } }) + '\n');
  writeFileSync(join(dir, '.somewhere.json'), JSON.stringify({ project_id: 'proj_nudges', name: 'nudges-app', subdomain: 'nudges-app' }) + '\n');
  writeFileSync(join(dir, 'index.html'), '<html><body>hi</body></html>\n');
  return { home, dir };
}

function answer(version, nudges, { frames = false } = {}) {
  const live = 'Live at https://nudges-app.somewhere.site.';
  const tail = [...(nudges ?? []), ...(frames ? [FRAMES_HINT] : [])];
  return {
    project_id: 'proj_nudges', url: 'https://nudges-app.somewhere.site', version,
    release_id: `rel_nudges_${version}`, active_release_id: `rel_nudges_${version}`,
    files_deployed: 1, has_functions: false, warnings: [], status: 'success',
    next_step: tail.length ? `${live} ${tail.join(' ')}` : live,
    ...(nudges ? { nudges } : {}),
  };
}

async function deploy(data, args = ['deploy']) {
  const { home, dir } = linkedFixture();
  return withStubPlatform(data, (apiUrl) => run(args, {
    cwd: dir,
    env: { HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`, USERPROFILE: home, SOMEWHERE_API_URL: apiUrl },
  }));
}

function show(label, result) {
  if (process.env.PRINT_DEPLOY_OUTPUT) console.log(`\n----- ${label} -----\n${result.stdout}${result.stderr ? `----- stderr -----\n${result.stderr}` : ''}`);
}

/** The lines after "Live at", up to the CLI's own suggestions. */
function linesAfterLive(stdout) {
  const lines = stdout.split('\n');
  const live = lines.findIndex((line) => /Live at https:\/\/nudges-app\.somewhere\.site/.test(line));
  assert.ok(live >= 0, stdout);
  return lines.slice(live + 1);
}

test('a first deploy prints each platform nudge on its own line right after the Live line', async () => {
  const result = await deploy(answer(1, [DOCS_NUDGE, FINDABLE_NUDGE]));
  show('first deploy', result);
  assert.equal(result.status, 0, result.stderr);
  const after = linesAfterLive(result.stdout);
  assert.equal(after[0].trim(), DOCS_NUDGE);
  assert.equal(after[1].trim(), FINDABLE_NUDGE);
  assert.match(result.stdout, /somewhere project findable on/);
});

test('a later CSS/JS deploy prints no nudge: the frames hint stays in next_step', async () => {
  const result = await deploy(answer(2, [], { frames: true }));
  show('second deploy', result);
  assert.equal(result.status, 0, result.stderr);
  assert.match(linesAfterLive(result.stdout)[0], /^ {2}somewhere test /);
  assert.doesNotMatch(result.stdout, /findable is off|"frames"|workflow manual/);
});

test('an older platform answer without nudges prints nothing extra and is not an error', async () => {
  const withField = await deploy(answer(2, []));
  const without = await deploy(answer(2, undefined));
  assert.equal(without.status, 0, without.stderr);
  assert.equal(without.stdout, withField.stdout);
  assert.doesNotMatch(without.stdout, /undefined|null/);
});

test('--json stdout is the platform answer, nudges included, unchanged', async () => {
  const data = answer(1, [DOCS_NUDGE, FINDABLE_NUDGE]);
  const result = await deploy(data, ['deploy', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const printed = JSON.parse(result.stdout);
  for (const key of Object.keys(data)) assert.deepEqual(printed[key], data[key], key);
});

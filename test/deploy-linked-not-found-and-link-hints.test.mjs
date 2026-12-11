import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

//  items 14 and 15 (CLI wording only). A folder linked to a
// project the sign-in cannot open is told how to relink, without the CLI
// guessing which of not-found / no-access / expired it was; commands that need
// a project in an unlinked folder name the linking commands. Nothing here
// links, creates, deletes or rewrites a link on its own.
const distIndex = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');

let answer = { status: 404, body: { ok: false, error: 'PROJECT_NOT_FOUND', message: 'Project not found.' } };
const requests = [];
let sessionAnswer;
const server = createServer((req, res) => {
  requests.push(`${req.method} ${req.url}`);
  const selected = req.url.endsWith('/auth/whoami') && sessionAnswer ? sessionAnswer : answer;
  res.statusCode = selected.status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(selected.body));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const apiUrl = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

function run(args, cwd, configDir) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [distIndex, ...args], {
      cwd,
      env: { ...process.env, NO_COLOR: '1', SOMEWHERE_API_URL: apiUrl, SOMEWHERE_CONFIG_DIR: configDir },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

const account = { token: 'smt_account', user: { email: 'dev@example.com', username: 'dev' } };
const link = { project_id: 'proj_old_temp', name: 'old-temp', subdomain: 'old-temp' };

function fixture({ config, withLink }) {
  const root = mkdtempSync(join(tmpdir(), 'sw-linked-not-found-'));
  const configDir = join(root, 'config');
  const app = join(root, 'app');
  mkdirSync(configDir);
  mkdirSync(app);
  if (config) writeFileSync(join(configDir, 'config.json'), JSON.stringify(config));
  writeFileSync(join(app, 'index.html'), '<html><body>hi</body></html>\n');
  if (withLink) writeFileSync(join(app, '.somewhere.json'), JSON.stringify(link));
  return { app, configDir };
}

const notFound = { status: 404, body: { ok: false, error: 'PROJECT_NOT_FOUND', message: 'Project not found.' } };

test('signed in, linked project not found: gives one adoption command and keeps the link file', async () => {
  answer = notFound;
  requests.length = 0;
  const { app, configDir } = fixture({ config: account, withLink: true });
  const before = readFileSync(join(app, '.somewhere.json'), 'utf8');
  const r = await run(['deploy'], app, configDir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /Check whether the folder was linked with a different account or CLI configuration\. To publish a new project instead and update \.somewhere\.json, run `somewhere deploy --new`\./);
  assert.doesNotMatch(r.stderr, /Deploy failed|Project not found|init --link/);
  assert.equal(readFileSync(join(app, '.somewhere.json'), 'utf8'), before, 'the link file is never rewritten');
  assert.ok(!requests.some((x) => x.startsWith('POST /projects')), requests.join(', '));
});

test('signed in, linked project not found, --json: same code plus linked_project_id and next_steps', async () => {
  answer = notFound;
  const { app, configDir } = fixture({ config: account, withLink: true });
  const r = await run(['deploy', '--json'], app, configDir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.error, 'PROJECT_NOT_FOUND');
  assert.equal(out.linked_project_id, 'proj_old_temp');
  assert.equal(out.deployed, false);
  assert.deepEqual(out.next_steps, ['somewhere deploy --new']);
});

test('a linked deploy with an excluded grant explains the scope without inferring existence', async () => {
  answer = notFound;
  // whoami names the calling login's own scope; a limited login may not list the account's logins.
  sessionAnswer = { status: 200, body: { ok: true, data: {
    user: { email: 'dev@example.com' }, session: { id: 'key_this', scope: { projects: ['fixture-granted-id'] } },
  } } };
  try {
    const { app, configDir } = fixture({ config: account, withLink: true });
    const result = await run(['deploy', '--json'], app, configDir);
    const out = JSON.parse(result.stdout);
    assert.equal(result.status, 1);
    assert.equal(out.error, 'PROJECT_NOT_FOUND');
    assert.match(out.message, /session.s grant does not include the project this folder is linked to/i);
    assert.match(out.message, /somewhere login/);
    assert.doesNotMatch(out.message, /fixture-granted-id|publish a new project/i);
    assert.deepEqual(out.next_steps, ['somewhere login']);
  } finally {
    sessionAnswer = undefined;
  }
});

test('--project named by the caller: plain not-found, no link advice', async () => {
  answer = notFound;
  const { app, configDir } = fixture({ config: account, withLink: true });
  const r = await run(['deploy', '--project', 'someone-elses', '--json'], app, configDir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.error, 'PROJECT_NOT_FOUND');
  assert.equal(out.linked_project_id, undefined);
  assert.equal(out.next_steps, undefined);
});

test('--project naming the linked id itself: the caller chose it, so still no link advice', async () => {
  answer = notFound;
  const { app, configDir } = fixture({ config: account, withLink: true });
  const r = await run(['deploy', '--project', 'proj_old_temp', '--json'], app, configDir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.error, 'PROJECT_NOT_FOUND');
  assert.equal(out.next_steps, undefined);
});

test('view-only access on a linked folder gives the adoption command', async () => {
  answer = { status: 403, body: { ok: false, error: 'FORBIDDEN', message: 'Deploying requires editor access.' } };
  const { app, configDir } = fixture({ config: account, withLink: true });
  const r = await run(['deploy'], app, configDir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /This folder is linked to a project this account cannot deploy to\. Run `somewhere deploy --new`/);
});

const projectCommands = [
  ['logs'], ['errors'], ['env', 'list'], ['project', 'view'], ['open'], ['verify'],
  ['db', 'query', 'select 1'], ['status'], ['pull'],
];

test('signed in, unlinked: each project command names how to link or create, and sends nothing', async () => {
  answer = { status: 500, body: { ok: false, error: 'UNEXPECTED', message: 'no request expected' } };
  for (const args of projectCommands) {
    requests.length = 0;
    const { app, configDir } = fixture({ config: account, withLink: false });
    const r = await run(args, app, configDir);
    const out = r.stdout + r.stderr;
    assert.notEqual(r.status, 0, `${args.join(' ')}: ${out}`);
    assert.match(out, /somewhere init --link --project <name-or-id>/, args.join(' '));
    assert.match(out, /somewhere init --bare --name <name>/, args.join(' '));
    assert.doesNotMatch(out, /or run `somewhere init`\./, args.join(' '));
    assert.deepEqual(requests, [], `${args.join(' ')} sent ${requests.join(', ')}`);
  }
});

test('logged out, unlinked: sign in comes first and nothing is minted', async () => {
  answer = { status: 500, body: { ok: false, error: 'UNEXPECTED', message: 'no request expected' } };
  for (const args of [['logs'], ['status'], ['env', 'list']]) {
    requests.length = 0;
    const { app, configDir } = fixture({ config: null, withLink: false });
    const r = await run(args, app, configDir);
    const out = r.stdout + r.stderr;
    assert.notEqual(r.status, 0, out);
    // Sign-in is the first step either way; linking advice never comes before it.
    assert.match(out, /somewhere login/, args.join(' '));
    assert.doesNotMatch(out, /init --bare --name/, args.join(' '));
    assert.deepEqual(requests, [], `${args.join(' ')} sent ${requests.join(', ')}`);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// tsk_6761bbf4 / tsk_b1f02412: `somewhere usage --account` shows the account's shared file and database usage from
// the one bounded usage_summary view:'account' read, in a linked folder too. The file allowance refuses uploads only on
// Free: the platform also sends write_blocking for paid plans, which continue past it, so room left and the refusal note
// appear only for tier 'free'. The database measurement is advisory and may be incomplete, and then no percentage or
// remaining room is shown.

const distIndex = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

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

function home() {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-usage-account-home-'));
  mkdirSync(join(HOME, '.somewhere'), { recursive: true });
  writeFileSync(join(HOME, '.somewhere', 'config.json'), JSON.stringify({
    token: 'smt_usage_account_test',
    user: { email: 'owner@example.com', username: 'owner' },
  }) + '\n');
  return HOME;
}

function linkedDir() {
  const dir = mkdtempSync(join(tmpdir(), 'sw-usage-account-linked-'));
  writeFileSync(join(dir, '.somewhere.json'), JSON.stringify({
    project_id: 'proj_linked', name: 'linked-app', subdomain: 'linked-app',
  }) + '\n');
  return dir;
}

/** The fields usage_summary view:'account' answers with (worker/src/routes/usage.ts GET /usage/summary). The platform
 *  currently sends enforcement 'write_blocking' for every tier, Builder included. */
function accountSummary(database, tier = 'builder') {
  return {
    ok: true,
    data: {
      tier,
      view: 'account',
      project_count: 3,
      project_count_scope: 'owned_projects_excluding_deleting',
      account_files: {
        used_bytes: 1 * GiB, limit_bytes: 5 * GiB, usage_percent: 20,
        level: 'ok', level_label: 'OK', scope: 'account', enforcement: 'write_blocking',
      },
      account_database: database,
      emails_this_month: { sent: 1234, limit: 100000 },
      background_runs: null,
    },
  };
}

const COMPLETE = {
  used_bytes: 40 * MiB, limit_bytes: 500 * MiB, usage_percent: 8,
  project_count: 3, measured_project_count: 3, unknown_project_count: 0,
  complete: true, warning: false, level: 'ok', level_label: 'OK', enforcement: 'warning_only',
};
const INCOMPLETE = {
  used_bytes: 40 * MiB, limit_bytes: 500 * MiB, usage_percent: null,
  project_count: 3, measured_project_count: 2, unknown_project_count: 1,
  complete: false, warning: true, level: 'warning', level_label: 'Usage measurement incomplete', enforcement: 'warning_only',
};
const SCOPED = {
  error: 'SESSION_SCOPE_FORBIDDEN',
  message: 'This CLI session is scoped to specific projects and cannot read the account-wide usage summary.',
  http_status: 403,
};

/** One fake MCP endpoint. `answer` is the usage_summary result for the next calls; every call is recorded. */
async function withPlatform(fn) {
  const calls = [];
  const state = { answer: accountSummary(COMPLETE), isError: false };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const rpc = JSON.parse(body);
      const reply = (result) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
      };
      if (rpc.method === 'initialize') {
        reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'usage-account', version: '1.0.0' } });
        return;
      }
      if (rpc.method === 'tools/call') {
        calls.push({ tool: rpc.params.name, arguments: rpc.params.arguments });
        reply({ ...(state.isError ? { isError: true } : {}), content: [{ type: 'text', text: JSON.stringify(state.answer) }] });
        return;
      }
      reply({});
    });
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const HOME = home();
  const env = {
    HOME, USERPROFILE: HOME, SOMEWHERE_CONFIG_DIR: join(HOME, '.somewhere'),
    SOMEWHERE_MCP_URL: `http://127.0.0.1:${server.address().port}/mcp`,
  };
  try {
    await fn({ calls, env, state });
  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }
}

const row = (stdout, label) => (stdout.split('\n').find((line) => line.trim().startsWith(label)) ?? '').trimEnd();

test('usage --account in a linked folder on Builder reads the account view once and shows usage against the allowances without predicting a refusal', async () => {
  await withPlatform(async ({ calls, env }) => {
    const out = await run(['usage', '--account'], { cwd: linkedDir(), env });
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(calls, [{ tool: 'usage_summary', arguments: { view: 'account' } }], 'one bounded read, no project and no period');
    assert.match(row(out.stdout, 'Scope'), /Every app you own \(not a total for linked-app\)/);
    assert.match(row(out.stdout, 'Apps'), /Apps\s+3$/);
    assert.match(row(out.stdout, 'Files'), /1\.0 GB of 5\.0 GB \(20%\)$/, 'Builder continues past the allowance despite write_blocking');
    assert.match(row(out.stdout, 'Database'), /40\.0 MB of 500\.0 MB \(8%\)$/);
    assert.match(row(out.stdout, 'Emails'), /1,234 of 100,000 this month \(UTC\)$/);
    assert.doesNotMatch(out.stdout, /Background runs/, 'no line for a plan without a monthly number');
    assert.doesNotMatch(out.stdout, /left|refused|On Free/, 'no room left and no refusal on a paid plan');
    assert.match(out.stdout, /Exceeding the 500\.0 MB database allowance triggers a warning only\./);
    assert.match(out.stdout, /Per-app breakdown: somewhere call usage_summary '\{"view":"projects"\}' --all-projects/);
  });
});

test('usage --account on Free shows the room left and that an upload over the file allowance is refused', async () => {
  await withPlatform(async ({ calls, env, state }) => {
    state.answer = accountSummary(COMPLETE, 'free');
    const out = await run(['usage', '--account'], { cwd: linkedDir(), env });
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(calls, [{ tool: 'usage_summary', arguments: { view: 'account' } }]);
    assert.match(row(out.stdout, 'Files'), /1\.0 GB of 5\.0 GB \(20%\), 4\.0 GB left$/);
    assert.match(out.stdout, /On Free, an upload that would take file usage over the 5\.0 GB allowance is refused\./);
    assert.match(out.stdout, /Exceeding the 500\.0 MB database allowance triggers a warning only\./);
  });
});

test('usage --account with an unknown tier and no measured database shows usage only and no lower bound', async () => {
  await withPlatform(async ({ env, state }) => {
    const answer = accountSummary({ ...INCOMPLETE, used_bytes: 0, measured_project_count: 0, unknown_project_count: 3 });
    delete answer.data.tier;
    delete answer.data.emails_this_month;
    state.answer = answer;
    const out = await run(['usage', '--account'], { cwd: linkedDir(), env });
    assert.equal(out.status, 0, out.stderr);
    assert.match(row(out.stdout, 'Files'), /1\.0 GB of 5\.0 GB \(20%\)$/);
    assert.doesNotMatch(out.stdout, /left|refused|On Free/);
    assert.match(row(out.stdout, 'Database'), /3 apps not measured, so the total is not known$/);
    assert.doesNotMatch(out.stdout, /At least/);
    assert.match(row(out.stdout, 'Emails'), /Not reported$/);
  });
});

test('usage --account with an incomplete database reading says so and gives no percentage or remaining', async () => {
  await withPlatform(async ({ calls, env, state }) => {
    state.answer = accountSummary(INCOMPLETE);
    const out = await run(['usage', '--account'], { cwd: mkdtempSync(join(tmpdir(), 'sw-usage-account-bare-')), env });
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(calls, [{ tool: 'usage_summary', arguments: { view: 'account' } }]);
    assert.match(row(out.stdout, 'Scope'), /Every app you own\s*$/);
    const database = row(out.stdout, 'Database');
    assert.match(database, /At least 40\.0 MB measured across 2 of 3 apps\. 1 app not measured, so the total is not known$/);
    assert.doesNotMatch(database, /%|of 500|left/);
    assert.match(row(out.stdout, 'Files'), /1\.0 GB of 5\.0 GB \(20%\)$/, 'the file total stays known');
  });
});

test('usage --account tells a plan with no limit from a limit that was not reported, with no allowance notes', async () => {
  await withPlatform(async ({ env, state }) => {
    const answer = accountSummary({ ...COMPLETE, usage_percent: null });
    answer.data.account_files = { ...answer.data.account_files, limit_bytes: null, usage_percent: null };
    delete answer.data.account_database.limit_bytes;
    answer.data.emails_this_month = { sent: 7, limit: null };
    state.answer = answer;
    const out = await run(['usage', '--account'], { cwd: linkedDir(), env });
    assert.equal(out.status, 0, out.stderr);
    assert.match(row(out.stdout, 'Files'), /1\.0 GB used, no file limit$/);
    assert.match(row(out.stdout, 'Database'), /40\.0 MB used; the database allowance was not reported$/);
    assert.match(row(out.stdout, 'Emails'), /7 sent this month \(UTC\), no monthly limit$/);
    assert.doesNotMatch(out.stdout, /refused|warning/, 'no enforcement note without an applicable limit');
  });
});

test('usage --account shows the month’s background runs against the plan’s number, and no line from a platform without the field', async () => {
  await withPlatform(async ({ env, state }) => {
    const answer = accountSummary(COMPLETE, 'free');
    answer.data.background_runs = {
      used: 1250, limit: 5000, usage_percent: 25, level: 'ok', level_label: 'Within your plan',
      resets_at: '2027-02-01T00:00:00.000Z', scope: 'account', enforcement: 'new_runs_refused',
    };
    state.answer = answer;
    const shown = await run(['usage', '--account'], { cwd: linkedDir(), env });
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(row(shown.stdout, 'Background runs'), /1,250 of 5,000 this month \(UTC\), starts again 2027-02-01$/);
    delete answer.data.background_runs;
    const older = await run(['usage', '--account'], { cwd: linkedDir(), env });
    assert.equal(older.status, 0, older.stderr);
    assert.doesNotMatch(older.stdout, /Background runs/);
  });
});

test('usage --account --json prints the platform response unchanged', async () => {
  await withPlatform(async ({ calls, env, state }) => {
    state.answer = accountSummary(INCOMPLETE);
    const out = await run(['usage', '--account', '--json'], { cwd: linkedDir(), env });
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(JSON.parse(out.stdout), accountSummary(INCOMPLETE));
    assert.deepEqual(calls, [{ tool: 'usage_summary', arguments: { view: 'account' } }]);
  });
});

test('usage --account in a project-limited session shows the refusal and reads nothing else', async () => {
  await withPlatform(async ({ calls, env, state }) => {
    state.answer = SCOPED;
    state.isError = true;
    const out = await run(['usage', '--account'], { cwd: linkedDir(), env });
    assert.equal(out.status, 1);
    assert.match(out.stdout + out.stderr, /SESSION_SCOPE_FORBIDDEN/);
    assert.doesNotMatch(out.stdout, /Files|Database/);
    assert.deepEqual(calls, [{ tool: 'usage_summary', arguments: { view: 'account' } }], 'no fallback to the linked project');
  });
});

test('usage --account refuses a project or an explicit --period before any request', async () => {
  await withPlatform(async ({ calls, env }) => {
    const cwd = linkedDir();
    const withProject = await run(['usage', 'other-app', '--account'], { cwd, env });
    assert.equal(withProject.status, 1);
    assert.match(withProject.stderr + withProject.stdout, /--account covers every app you own and takes no project/);
    // The default period is 30d: naming it is still a conflict.
    const withPeriod = await run(['usage', '--account', '--period', '30d', '--json'], { cwd, env });
    assert.equal(withPeriod.status, 1);
    assert.match(JSON.parse(withPeriod.stdout).message, /--account shows current account usage and takes no --period/);
    assert.equal(calls.length, 0, 'nothing is sent for a conflicting request');
  });
});

test('usage --help names --account', async () => {
  const HOME = home();
  const env = { HOME, USERPROFILE: HOME, SOMEWHERE_CONFIG_DIR: join(HOME, '.somewhere') };
  const out = await run(['usage', '--help'], { cwd: mkdtempSync(join(tmpdir(), 'sw-usage-account-help-')), env });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /--account\s+Show\s+file,\s+database,\s+email\s+and\s+background\s+run\s+usage\s+across\s+every\s+app\s+you\s+own/);
  assert.match(out.stdout, /somewhere usage --account/);
});

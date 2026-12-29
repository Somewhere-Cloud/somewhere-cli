//  — `cron create --help` documented every expression as UTC and
// exposed no way to say otherwise, while the platform had accepted an optional
// IANA timezone since #33. These fixtures pin the flag, the help copy, and the
// exact request body in both directions: named zone forwarded verbatim, omitted
// zone absent so the platform default (UTC) still decides.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const distIndex = join(repoRoot, 'dist', 'index.js');

function credentialHome(prefix) {
  const home = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(home, '.somewhere'), { recursive: true });
  writeFileSync(join(home, '.somewhere', 'config.json'), JSON.stringify({
    token: 'smt_cron_timezone_test',
    user: { email: 'cron@example.com', username: 'cron' },
  }) + '\n');
  return home;
}

function run(args, env, cwd = repoRoot) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [distIndex, ...args], {
      cwd,
      env: { ...process.env, ...env, CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

function sendJson(res, payload) {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}

async function withFixture(callTool, fn) {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const rpc = JSON.parse(body);
      if (rpc.method === 'initialize') {
        sendJson(res, {
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'cron-timezone-test', version: '1.0.0' },
          },
        });
        return;
      }
      if (rpc.method === 'notifications/initialized') {
        sendJson(res, { jsonrpc: '2.0', id: rpc.id, result: {} });
        return;
      }
      if (rpc.method === 'tools/call') {
        sendJson(res, { jsonrpc: '2.0', id: rpc.id, result: callTool(rpc.params) });
        return;
      }
      res.statusCode = 404;
      res.end();
    });
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const { port } = server.address();
  try {
    await fn(`http://127.0.0.1:${port}/mcp`);
  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }
}

function toolSuccess(data) {
  return { content: [{ type: 'text', text: JSON.stringify({ ok: true, data }) }] };
}

test('cron create --help documents the timezone flag, its IANA example, and the UTC default', async () => {
  const home = credentialHome('sw-cron-tz-help-');
  const help = await run(['cron', 'create', '--help'], { HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`, USERPROFILE: home });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--timezone <iana>/);
  assert.match(help.stdout, /America\/Los_Angeles/);
  assert.match(help.stdout, /Omit for UTC/);
  assert.match(help.stdout, /For refreshes, consider a webhook or a cached read\./);
  assert.match(help.stdout, /next 30 days' scheduled starts before creating.*Nothing is saved/);
  // The estimate example and the create example use the same schedule and time zone.
  assert.match(help.stdout, /somewhere cron estimate (".+") --timezone (\S+)\n\s*somewhere cron create \1 \/\S+ --timezone \2\n/);
  assert.match(help.stdout, /--disabled saves .*still counts toward the project's schedule limit/);
  // The old copy called every expression UTC full stop, which is what hid the flag.
  assert.doesNotMatch(help.stdout, /5-field UTC cron expression/);
});

test('a named timezone is forwarded verbatim and omitting it leaves the field absent', async () => {
  const home = credentialHome('sw-cron-tz-body-');
  const calls = [];
  await withFixture((params) => {
    calls.push({ name: params.name, arguments: params.arguments });
    return toolSuccess({ cron_id: 'cron_new' });
  }, async (url) => {
    const env = { HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`, USERPROFILE: home, SOMEWHERE_MCP_URL: url };

    const zoned = await run([
      'cron', 'create', '0 9 * * *', '/api/daily-digest',
      '--project', 'platform', '--timezone', 'America/Los_Angeles',
    ], env);
    assert.equal(zoned.status, 0, zoned.stderr);

    const plain = await run([
      'cron', 'create', '0 9 * * *', '/api/daily-digest', '--project', 'platform',
    ], env);
    assert.equal(plain.status, 0, plain.stderr);
  });

  // Forwarded exactly as typed — no client-side offset conversion, no normalizing.
  assert.deepEqual(calls[0], {
    name: 'cron_create',
    arguments: {
      project_id: 'platform',
      schedule: '0 9 * * *',
      handler: '/api/daily-digest',
      timezone: 'America/Los_Angeles',
    },
  });
  // Other direction: no flag, no field, so the platform default still applies.
  assert.deepEqual(calls[1], {
    name: 'cron_create',
    arguments: {
      project_id: 'platform',
      schedule: '0 9 * * *',
      handler: '/api/daily-digest',
    },
  });
  assert.ok(!('timezone' in calls[1].arguments));
});

test('platform timezone validation errors reach the user unchanged', async () => {
  const home = credentialHome('sw-cron-tz-error-');
  await withFixture(() => ({
    isError: true,
    content: [{
      type: 'text',
      text: JSON.stringify({
        ok: false,
        error: 'VALIDATION_ERROR',
        message: 'timezone must be an IANA time zone name, e.g. America/Los_Angeles.',
      }),
    }],
  }), async (url) => {
    const result = await run([
      'cron', 'create', '0 9 * * *', '/api/daily-digest',
      '--project', 'platform', '--timezone', 'Mars/Olympus', '--json',
    ], { HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`, USERPROFILE: home, SOMEWHERE_MCP_URL: url });
    assert.equal(result.status, 1);
    const parsed = JSON.parse(result.stdout);
    // The CLI does not validate zone names itself, so the platform's own
    // wording is what the user reads — verbatim, not a CLI paraphrase.
    assert.match(parsed.message, /timezone must be an IANA time zone name/);
    assert.match(parsed.message, /America\/Los_Angeles/);
  });
});


test('cron create uses the linked project and explicit project overrides it', async () => {
  const home = credentialHome('sw-cron-linked-');
  const project = mkdtempSync(join(tmpdir(), 'sw-cron-project-'));
  writeFileSync(join(project, '.somewhere.json'), JSON.stringify({project_id: 'linked-project'}));
  const calls = [];
  await withFixture((params) => {
    calls.push(params.arguments);
    return toolSuccess({cron_id: 'cron_new'});
  }, async (url) => {
    const env = {HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`, USERPROFILE: home, SOMEWHERE_MCP_URL: url};
    const inferred = await run(['cron', 'create', '0 9 * * *', '/api/tick'], env, project);
    assert.equal(inferred.status, 0, inferred.stderr);
    assert.match(inferred.stdout, /somewhere cron run cron_new --project linked-project --wait/);
    assert.match(inferred.stdout, /manual run.*production/i);
    const explicit = await run(['cron', 'create', '0 9 * * *', '/api/tick', '-p', 'explicit-project'], env, project);
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.match(explicit.stdout, /somewhere cron run cron_new --project explicit-project --wait/);
    const missing = await run(['cron', 'create', '0 9 * * *', '/api/tick'], env, home);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /No project/);
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].project_id, 'linked-project');
  assert.equal(calls[1].project_id, 'explicit-project');
});

test('cron creation leaves JSON unchanged and never queues a run', async () => {
  const home = credentialHome('sw-cron-breadcrumb-json-');
  const calls = [];
  const receipt = { cron_id: 'cron_actual', schedule: '0 9 * * *', timezone: 'UTC', next_run: '2026-10-08T09:00:00Z' };
  await withFixture((params) => {
    calls.push(params.name);
    return toolSuccess(receipt);
  }, async (url) => {
    const result = await run(['cron', 'create', '0 9 * * *', '/api/tick', '--project', 'platform', '--json'],
      { HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`, USERPROFILE: home, SOMEWHERE_MCP_URL: url });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { ok: true, data: receipt });
    assert.doesNotMatch(result.stdout, /somewhere cron run|Run it now/);
  });
  assert.deepEqual(calls, ['cron_create']);
});

test('cron create points to a runnable immediate check only when it received a trigger ID', async () => {
  const home = credentialHome('sw-cron-immediate-');
  const calls = [];
  let receipt = { cron_id: 'cron_new', runs_if_active_30d: 30 };
  await withFixture((params) => {
    calls.push(params.name);
    return toolSuccess(receipt);
  }, async (url) => {
    const env = { HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`, USERPROFILE: home, SOMEWHERE_MCP_URL: url };
    const args = ['cron', 'create', '0 9 * * *', '/api/tick', '--project', 'platform'];
    const result = await run(args, env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /requests 30 runs in the next 30 days/);
    const suggestion = result.stdout.match(/^  somewhere (cron run cron_new --project platform --wait)$/m);
    assert.ok(suggestion, result.stdout);
    const help = await run([...suggestion[1].split(' '), '--help'], env);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--wait/);

    const disabled = await run([...args, '--disabled'], env);
    assert.equal(disabled.status, 0, disabled.stderr);
    assert.match(disabled.stdout, /requests 30 runs in the next 30 days/);
    assert.match(disabled.stdout, /schedule is disabled/i);
    assert.doesNotMatch(disabled.stdout, /cron run|Run it now/);
    receipt = { cron_id: 'cron_new', runs_if_active_30d: null };
    const unknown = await run([...args, '--disabled'], env);
    assert.equal(unknown.status, 0, unknown.stderr);
    assert.match(unknown.stdout, /30-day run estimate is unavailable/);
    assert.doesNotMatch(unknown.stdout, /cron run|Run it now/);
    receipt = {};
    const missing = await run(args, env);
    assert.equal(missing.status, 0, missing.stderr);
    assert.doesNotMatch(missing.stdout, /cron run/);
  });
  assert.deepEqual(calls, Array(4).fill('cron_create'), 'create never runs the handler');
});

test('cron update distinguishes a saved edit from resuming a schedule after ownership changes', async () => {
  const home = credentialHome('sw-cron-blocked-');
  const calls = [];
  await withFixture((params) => {
    calls.push(params.name);
    return toolSuccess({ cron_id: 'cron_old', enabled: true, blocked_reason: 'owner_changed', runs_if_active_30d: 30 });
  }, async (url) => {
    const result = await run(['cron', 'update', 'cron_old', '--enable'], {
      HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`, USERPROFILE: home, SOMEWHERE_MCP_URL: url,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /updated.*cron_old/);
    assert.match(result.stdout, /previous owner/i);
    assert.doesNotMatch(result.stdout, /requests 30 runs|cron run/);
  });
  assert.deepEqual(calls, ['cron_update']);
});

test('cron update prints the warning about a schedule that uses more than the month of background runs', async () => {
  const home = credentialHome('sw-cron-month-');
  const warning = "On its own this schedule runs about 8,640 times in 30 days. The Free plan includes 5,000 background runs a month, across all the account's apps.";
  await withFixture(() => toolSuccess({ cron_id: 'cron_often', enabled: true, runs_if_active_30d: 8640, background_runs_per_month: 5000, warning }), async (url) => {
    const result = await run(['cron', 'update', 'cron_often', '--enable'], {
      HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`, USERPROFILE: home, SOMEWHERE_MCP_URL: url,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok((result.stdout + result.stderr).includes(warning));
  });
});

//  item 3: `cron list` labelled every schedule UTC and `cron update
// --help` called the expression UTC, while a trigger keeps the zone it was
// created in. The list now shows each stored zone; update documents and can
// change it.
test('cron list shows each trigger\'s stored time zone, never a blanket UTC label', async () => {
  const home = credentialHome('sw-cron-tz-list-');
  let output;
  await withFixture(() => toolSuccess({ crons: [
    { cron_id: 'cron_la', name: 'reminder', schedule: '0 9 * * *', timezone: 'America/Los_Angeles', handler: '/api/remind', enabled: true },
    { cron_id: 'cron_utc', name: 'cleanup', schedule: '0 3 * * *', timezone: 'UTC', handler: '/api/cleanup', enabled: true },
    { cron_id: 'cron_old', name: 'legacy', schedule: '0 4 * * *', handler: '/api/legacy', enabled: true },
  ] }), async (url) => {
    output = await run(['cron', 'list', '--project', 'platform'], { HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`, USERPROFILE: home, SOMEWHERE_MCP_URL: url });
  });
  assert.equal(output.status, 0, output.stderr);
  assert.doesNotMatch(output.stdout, /Schedule \(UTC\)/i);
  assert.match(output.stdout, /Time zone/i);
  const line = (id) => output.stdout.split('\n').find((l) => l.includes(id)) ?? '';
  assert.match(line('cron_la'), /America\/Los_Angeles/);
  assert.match(line('cron_utc'), /UTC/);
  // No zone in the response: shown as unknown, not assumed to be UTC.
  assert.doesNotMatch(line('cron_old'), /UTC/);
});

test('cron update --help reads the schedule in the stored zone and offers --timezone', async () => {
  const home = credentialHome('sw-cron-tz-update-help-');
  const help = await run(['cron', 'update', '--help'], { HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`, USERPROFILE: home });
  assert.equal(help.status, 0, help.stderr);
  assert.doesNotMatch(help.stdout, /5-field UTC cron expression/);
  assert.match(help.stdout, /stored time zone/);
  assert.match(help.stdout, /--timezone <iana>/);
});

test('cron update forwards --timezone verbatim and omits it otherwise', async () => {
  const home = credentialHome('sw-cron-tz-update-');
  const calls = [];
  await withFixture((params) => { calls.push(params.arguments); return toolSuccess({ cron_id: 'cron_la' }); }, async (url) => {
    const env = { HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`, USERPROFILE: home, SOMEWHERE_MCP_URL: url };
    assert.equal((await run(['cron', 'update', 'cron_la', '--timezone', 'Europe/Paris'], env)).status, 0);
    assert.equal((await run(['cron', 'update', 'cron_la', '--schedule', '0 8 * * *'], env)).status, 0);
  });
  assert.deepEqual(calls[0], { cron_id: 'cron_la', timezone: 'Europe/Paris' });
  assert.deepEqual(calls[1], { cron_id: 'cron_la', schedule: '0 8 * * *' });
});


test('cron update and delete resolve names to IDs in the chosen project', async () => {
  const home = credentialHome('sw-cron-mutation-name-');
  const cwd = mkdtempSync(join(tmpdir(), 'sw-cron-mutation-app-'));
  writeFileSync(join(cwd, '.somewhere.json'), JSON.stringify({ project_id: 'proj_linked', name: 'Linked' }));
  const calls = [];
  await withFixture(params => {
    calls.push(params);
    if (params.name === 'cron_list') {
      const project = params.arguments.project_id;
      return toolSuccess([{ cron_id: project === 'proj_linked' ? 'cron_linked' : 'cron_explicit', name: 'tick' }]);
    }
    return toolSuccess({ cron_id: params.arguments.cron_id });
  }, async (url) => {
    const env = { HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`, USERPROFILE: home, SOMEWHERE_MCP_URL: url };
    const update = await run(['cron', 'update', 'tick', '--disable', '--json'], env, cwd);
    assert.equal(update.status, 0, update.stderr);
    assert.equal(JSON.parse(update.stdout).data.cron_id, 'cron_linked');
    const remove = await run(['cron', 'delete', 'tick', '--project', 'other', '--json'], env, cwd);
    assert.equal(remove.status, 0, remove.stderr);
    assert.equal(JSON.parse(remove.stdout).data.cron_id, 'cron_explicit');
    const byId = await run(['cron', 'rm', 'cron_direct', '--json'], env, cwd);
    assert.equal(byId.status, 0, byId.stderr);
    const noUpdate = await run(['cron', 'update', 'tick', '--json'], env, cwd);
    assert.equal(noUpdate.status, 1, noUpdate.stdout);
  });
  assert.deepEqual(calls, [
    { name: 'cron_list', arguments: { project_id: 'proj_linked' } },
    { name: 'cron_update', arguments: { cron_id: 'cron_linked', enabled: false } },
    { name: 'cron_list', arguments: { project_id: 'other' } },
    { name: 'cron_delete', arguments: { cron_id: 'cron_explicit' } },
    { name: 'cron_delete', arguments: { cron_id: 'cron_direct' } },
  ]);
});

test('cron mutations refuse missing and duplicate names without sending a write', async () => {
  const home = credentialHome('sw-cron-mutation-ambiguous-');
  const cwd = mkdtempSync(join(tmpdir(), 'sw-cron-mutation-unlinked-'));
  const calls = [];
  await withFixture(params => {
    calls.push(params.name);
    return toolSuccess([{ cron_id: 'cron_first', name: 'tick' }, { cron_id: 'cron_second', name: 'tick' }]);
  }, async (url) => {
    const env = { HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`, USERPROFILE: home, SOMEWHERE_MCP_URL: url };
    const ambiguous = await run(['cron', 'delete', 'tick', '--json'], env, cwd);
    assert.equal(ambiguous.status, 1, ambiguous.stdout);
    assert.equal(JSON.parse(ambiguous.stdout).error, 'CRON_NAME_AMBIGUOUS');
    const missing = await run(['cron', 'update', 'no-such-job', '--disable', '--json'], env, cwd);
    assert.equal(missing.status, 1, missing.stdout);
    assert.equal(JSON.parse(missing.stdout).error, 'CRON_NOT_FOUND');
  });
  assert.deepEqual(calls, ['cron_list', 'cron_list']);
});

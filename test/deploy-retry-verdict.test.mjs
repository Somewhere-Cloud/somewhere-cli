import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { formatErrorReference, unclassifiedResponseMessage } from '../dist/lib/client.js';

// . Two failures one screen apart on the same deploy: the platform
// answered "retry, nothing changed" and the CLI stopped anyway, and an error
// body it could not classify was rendered as the bare word "Unknown error"
// with no id anyone could look up afterwards.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const distIndex = join(repoRoot, 'dist', 'index.js');
const sourceIndex = join(repoRoot, 'src', 'index.ts');

function run(args, { cwd = repoRoot, env }) {
  return new Promise((resolvePromise) => {
    const sourceRunner = process.env.SOMEWHERE_TEST_SOURCE_RUNNER;
    const child = spawn(
      sourceRunner ?? process.execPath,
      sourceRunner ? [sourceIndex, ...args] : [distIndex, ...args],
      { cwd, env: { ...process.env, ...env, CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1' } },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

function fixture(name) {
  const HOME = mkdtempSync(join(tmpdir(), `sw-${name}-home-`));
  const dir = mkdtempSync(join(tmpdir(), `sw-${name}-fixture-`));
  mkdirSync(join(HOME, '.somewhere'), { recursive: true });
  writeFileSync(
    join(HOME, '.somewhere', 'config.json'),
    JSON.stringify({ token: 'smt_verdict_test', user: { email: 'v@example.com', username: 'v' } }) + '\n',
  );
  writeFileSync(
    join(dir, '.somewhere.json'),
    JSON.stringify({ project_id: `proj_${name}`, name, subdomain: name }) + '\n',
  );
  writeFileSync(join(dir, 'index.html'), `<html><body>${name}</body></html>\n`);
  return { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, dir };
}

async function withServer(handler, fn) {
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}/v1`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

function sendJson(res, status, payload, headers = {}) {
  if (res.destroyed || res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(JSON.stringify(payload));
}

test('a deploy the platform marks retry:true is sent again, and the second attempt lands', async () => {
  const { HOME, dir } = fixture('retryverdict');
  let deployCalls = 0;
  let code = 'SCHEMA_READ_FAILED';

  await withServer(
    (req, res) => {
      if (req.method === 'GET') {
        sendJson(res, 200, { ok: true, data: { project_id: 'proj_retryverdict', notices: [] } });
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        deployCalls += 1;
        if (deployCalls === 1) {
          // The exact shape the worker's errorResponse produces: `retry` at the
          // TOP LEVEL, beside a `data` payload of the route's own. The CLI used
          // to fold unknown top-level fields into `data` and then drop them
          // whenever the route had sent its own — the case that matters.
          sendJson(
            res,
            503,
            {
              ok: false,
              error: code,
              message: 'The first deploy failed.',
              retry: true,
              data: { project_id: 'proj_retryverdict' },
            },
            { 'X-Request-Id': 'ray-frozen', 'X-Trace-Id': 'trace-frozen' },
          );
          return;
        }
        sendJson(res, 200, {
          ok: true,
          data: { files: 1, url: 'https://retryverdict.somewhere.cloud', has_functions: false },
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    },
    async (apiUrl) => {
      for (const json of [false, true]) {
        deployCalls = 0;
        code = json ? 'DEPLOY_INTERNAL_ERROR' : 'SCHEMA_READ_FAILED';
        const result = await run(json ? ['deploy', '--json'] : ['deploy'], {
          cwd: dir,
          env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
        });
        assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
        assert.equal(deployCalls, 2, 'the platform said retry; the CLI must retry exactly once');
        const retries = result.stderr.split('\n').filter(line => line.includes('retrying once'));
        assert.equal(retries.length, 1);
        assert.ok(retries[0].includes(code), retries[0]);
        assert.match(retries[0], /Reference: request ray-frozen · trace trace-frozen\./);
        if (json) assert.equal(JSON.parse(result.stdout).url, 'https://retryverdict.somewhere.cloud');
        else assert.match(result.stdout, /Live at https:\/\/retryverdict\.somewhere\.cloud/);
      }
    },
  );
});

test('retry:false is a refusal — the deploy is not sent twice', async () => {
  const { HOME, dir } = fixture('noretry');
  let deployCalls = 0;

  await withServer(
    (req, res) => {
      if (req.method === 'GET') {
        sendJson(res, 200, { ok: true, data: { project_id: 'proj_noretry', notices: [] } });
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        deployCalls += 1;
        sendJson(
          res,
          400,
          { ok: false, error: 'QUOTA_EXCEEDED', message: 'Out of build minutes.', retry: false },
          { 'X-Request-Id': 'ray-quota' },
        );
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    },
    async (apiUrl) => {
      const result = await run(['deploy'], {
        cwd: dir,
        env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
      });
      assert.equal(result.status, 1);
      assert.equal(deployCalls, 1, 'an explicit refusal must never be retried');
      // ...and the id is on screen even for a failure nobody retries.
      assert.match(result.stdout + result.stderr, /request ray-quota/);
    },
  );
});

test('publication pending honors Retry-After and confirms the exact release without another upload', async () => {
  const { HOME, dir } = fixture('swtest-pending');
  const bodies = [];
  const arrivals = [];
  await withServer(async (req, res) => {
    if (req.method === 'GET') {
      return sendJson(res, 200, { ok: true, data: { project_id: 'proj_swtest-pending', notices: [] } });
    }
    if (req.url !== '/v1/deploy') return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
    arrivals.push(Date.now());
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    bodies.push(Buffer.concat(chunks).toString());
    if (bodies.length <= 2) {
      const headers = bodies.length === 1 ? { 'Retry-After': '1' } : {};
      return sendJson(res, 503, {
        ok: false, error: 'EXEC_CONTROL_PUBLICATION_PENDING', message: 'Publication pending.', retry: bodies.length === 2,
        data: {
          release_id: 'rel_pending',
          confirm_publication: { project_id: 'proj_swtest-pending', release_id: 'rel_pending' },
        },
      }, headers);
    }
    sendJson(res, 200, {
      ok: true, data: { files: 1, url: 'https://swtest-pending.somewhere.site', has_functions: false },
    });
  }, async apiUrl => {
    const result = await run(['deploy'], {
      cwd: dir, env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(bodies.length, 3);
    assert.ok(Object.hasOwn(JSON.parse(bodies[0]), 'files'));
    assert.deepEqual(JSON.parse(bodies[1]), {
      project_id: 'proj_swtest-pending', confirm_publication: 'rel_pending',
    });
    assert.equal(bodies[1], bodies[2]);
    assert.ok(arrivals[1] - arrivals[0] >= 1_000);
    assert.ok(arrivals[2] - arrivals[1] >= 2_000);
    assert.match(result.stderr, /Deploy confirmation is pending\. Retrying in 1s\./);
    assert.match(result.stderr, /Deploy confirmation is pending\. Retrying in 2s\./);
  });
});

test('publication pending respects a Retry-After date beyond its retry budget', async () => {
  const { HOME, dir } = fixture('swtest-pending-budget');
  let deployCalls = 0;
  await withServer((req, res) => {
    if (req.method === 'GET') {
      return sendJson(res, 200, { ok: true, data: { project_id: 'proj_swtest-pending-budget', notices: [] } });
    }
    if (req.url !== '/v1/deploy') return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
    deployCalls++;
    sendJson(res, 503, {
      ok: false, error: 'EXEC_CONTROL_PUBLICATION_PENDING', message: 'Publication pending.', retry: false,
      data: {
        release_id: 'rel_pending',
        confirm_publication: { project_id: 'proj_swtest-pending-budget', release_id: 'rel_pending' },
      },
    }, { 'Retry-After': new Date(Date.now() + 120_000).toUTCString() });
  }, async apiUrl => {
    const result = await run(['deploy', '--json'], {
      cwd: dir, env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });
    assert.equal(result.status, 1);
    assert.equal(deployCalls, 1);
    assert.match(result.stdout + result.stderr, /EXEC_CONTROL_PUBLICATION_PENDING/);
  });
});

// A first deploy that went live while its sign-in store is still being set up: the confirm window ends still
// pending, and the CLI reports the live version and exits 0. A Retry-After beyond the window ends it at once.
function livePendingBody(name, extraData = {}, code = 'EXEC_CONTROL_PUBLICATION_PENDING') {
  return {
    ok: false, error: code, message: 'Publication pending.', retry: true, retry_after_ms: 2000,
    live: true, deployment_outcome: 'live', release_id: 'rel_live', version: 3,
    data: {
      live: true, release_id: 'rel_live', active_release_id: 'rel_live', version: 3, publication: 'pending',
      confirm_publication: { project_id: `proj_${name}`, release_id: 'rel_live' },
      ...extraData,
    },
  };
}

async function deployAgainst(name, status, body, args) {
  const { HOME, dir } = fixture(name);
  let deployCalls = 0;
  return await withServer((req, res) => {
    if (req.method === 'GET') return sendJson(res, 200, { ok: true, data: { project_id: `proj_${name}`, notices: [] } });
    if (req.url !== '/v1/deploy') return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
    deployCalls++;
    sendJson(res, status, body, { 'Retry-After': new Date(Date.now() + 120_000).toUTCString() });
  }, async apiUrl => {
    const result = await run(['deploy', ...args], {
      cwd: dir, env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });
    return { ...result, deployCalls };
  });
}

test('live with sign-in still being set up exits 0 and names the reason', async () => {
  const name = 'swtest-live-auth-pending';
  const result = await deployAgainst(name, 503, livePendingBody(name, { pending: { stage: 'store', reason: 'AUTH_STORE_READINESS_PENDING' } }), ['--json']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.deployCalls, 1);
  const out = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
  assert.equal(out.ok, true);
  assert.equal(out.deployment_outcome, 'live');
  assert.equal(out.publication, 'pending');
  assert.deepEqual(out.pending, { stage: 'store', reason: 'AUTH_STORE_READINESS_PENDING' });
  assert.equal(out.version, 3);
  assert.equal(out.release_id, 'rel_live');
  assert.equal(out.url, `https://${name}.somewhere.site`);
  assert.match(out.message, /^v3 is live\. Sign-in is still being set up and finishes on its own/);
});

test('live with setup still finishing and no data.pending exits 0 with the generic line', async () => {
  const name = 'swtest-live-pending';
  const result = await deployAgainst(name, 503, livePendingBody(name), []);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const text = result.stdout + result.stderr;
  assert.match(text, /v3 is live\. It is still finishing setup, which completes on its own/);
  assert.match(text, new RegExp(`Live at https://${name}\\.somewhere\\.site`));
  assert.doesNotMatch(text, /Sign-in/);
  assert.doesNotMatch(text, /Live, not yet confirmed|Deploy failed/);
});

test('live with another pending reason or a null reason gets the generic line', async () => {
  for (const [suffix, pending] of [['other', { stage: 'door', reason: 'SOMETHING_ELSE' }], ['null', { stage: 'store', reason: null }]]) {
    const name = `swtest-live-pending-${suffix}`;
    const result = await deployAgainst(name, 503, livePendingBody(name, { pending }), ['--json']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const out = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
    assert.match(out.message, /^v3 is live\. It is still finishing setup/);
    assert.deepEqual(out.pending, pending);
  }
});

test('a live version that failed its check still exits 1 with its own wording', async () => {
  const name = 'swtest-live-failed-check';
  const body = livePendingBody(name, {}, 'AUTO_ROLLBACK_BLOCKED');
  body.message = 'The new version rendered a blank page and the automatic switch back was not allowed.';
  body.retry = false;
  const result = await deployAgainst(name, 409, body, []);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const text = result.stdout + result.stderr;
  assert.match(text, /Live, but this version failed its check/);
  assert.match(text, /failed its check and could not be switched back automatically/);
  assert.doesNotMatch(text, /finishing setup|Sign-in is still being set up/);
});

test('a pending response without an exact confirmation target never re-uploads source', async () => {
  const { HOME, dir } = fixture('swtest-pending-legacy');
  let deployCalls = 0;
  await withServer((req, res) => {
    if (req.method === 'GET') {
      return sendJson(res, 200, { ok: true, data: { project_id: 'proj_swtest-pending-legacy', notices: [] } });
    }
    if (req.url !== '/v1/deploy') return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
    deployCalls++;
    sendJson(res, 503, {
      ok: false, error: 'EXEC_CONTROL_PUBLICATION_PENDING', message: 'Publication pending.', retry: true,
      data: { live: true, release_id: 'rel_pending' },
    });
  }, async apiUrl => {
    const result = await run(['deploy', '--json'], {
      cwd: dir, env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });
    assert.equal(result.status, 1);
    assert.equal(deployCalls, 1);
    assert.match(result.stdout + result.stderr, /EXEC_CONTROL_PUBLICATION_PENDING/);
  });
});

test('an error body the CLI cannot classify prints the status, the body and the ids', async () => {
  const { HOME, dir } = fixture('unclassified');

  await withServer(
    (req, res) => {
      if (req.method === 'GET') {
        sendJson(res, 200, { ok: true, data: { project_id: 'proj_unclassified', notices: [] } });
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        // Structured JSON with neither `error` nor `message` — the shape that
        // produced "✗ Unknown error [UNKNOWN, HTTP 503]" and nothing else.
        sendJson(res, 503, { ok: false, detail: 'upstream publisher refused', stage: 'publish' }, {
          'X-Request-Id': 'ray-503',
          'X-Trace-Id': 'trace-503',
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    },
    async (apiUrl) => {
      const result = await run(['deploy'], {
        cwd: dir,
        env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
      });
      const out = result.stdout + result.stderr;
      assert.equal(result.status, 1);
      assert.doesNotMatch(out, /Unknown error/);
      assert.match(out, /answered 503/);
      assert.match(out, /upstream publisher refused/);
      assert.match(out, /request ray-503 · trace trace-503/);
    },
  );
});

test('--json carries the correlation ids as machine-readable fields', async () => {
  const { HOME, dir } = fixture('jsonids');

  await withServer(
    (req, res) => {
      if (req.method === 'GET') {
        sendJson(res, 200, { ok: true, data: { project_id: 'proj_jsonids', notices: [] } });
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        sendJson(res, 500, { ok: false, error: 'INTERNAL_ERROR', message: 'Deploy failed.' }, {
          'X-Request-Id': 'ray-json',
          'X-Trace-Id': 'trace-json',
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    },
    async (apiUrl) => {
      const result = await run(['deploy', '--json'], {
        cwd: dir,
        env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
      });
      assert.equal(result.status, 1);
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.error, 'INTERNAL_ERROR');
      assert.equal(payload.request_id, 'ray-json');
      assert.equal(payload.trace_id, 'trace-json');
    },
  );
});

test('the unclassified message names the status and stays one line', () => {
  assert.match(unclassifiedResponseMessage(503, '{"a":1}'), /answered 503/);
  assert.match(unclassifiedResponseMessage(503, '   '), /body was empty/);
  const long = unclassifiedResponseMessage(500, JSON.stringify({ x: 'y'.repeat(1000) }));
  assert.ok(long.length < 420, `stays a line, not a dump (${long.length})`);
  assert.match(long, /…$/);
});

test('the reference names whichever ids the response carried', () => {
  assert.equal(formatErrorReference({ requestId: 'r', traceId: 't' }), 'request r · trace t');
  assert.equal(formatErrorReference({ traceId: 't' }), 'trace t');
  assert.equal(formatErrorReference({}), null);
  assert.equal(formatErrorReference(undefined), null);
});

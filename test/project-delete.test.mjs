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
const sourceIndex = join(repoRoot, 'src', 'index.ts');

function run(args, { env, input = '' }) {
  return new Promise((resolvePromise) => {
    const sourceRunner = process.env.SOMEWHERE_TEST_SOURCE_RUNNER;
    const child = spawn(sourceRunner ?? process.execPath, sourceRunner ? [sourceIndex, ...args] : [distIndex, ...args], {
      env: {
        ...process.env,
        ...env,
        SOMEWHERE_CONFIG_DIR: env.SOMEWHERE_CONFIG_DIR ?? join(env.HOME, '.somewhere'),
        CI: '',
        SOMEWHERE_NO_NOTIFICATIONS: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.stdin.end(input);
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

function writeConfig(home) {
  mkdirSync(join(home, '.somewhere'), { recursive: true });
  writeFileSync(join(home, '.somewhere', 'config.json'), JSON.stringify({
    token: 'smt_project_delete',
    user: { email: 'delete@example.com', username: 'delete' },
  }) + '\n');
}

async function withServer(handler, fn) {
  const server = createServer(handler);
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}/v1`);
  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}

function parseBody(body) {
  return body ? JSON.parse(body) : null;
}

test('delete never turns a missing address into a visible display-name match', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-delete-no-fallback-'));
  writeConfig(HOME);
  for (const addressResponse of [404, 200]) {
    const seen = [];
    await withServer((req, res) => {
      seen.push(req.method + ' ' + req.url);
      const decoy = { id: 'decoy', name: 'hidden-address', subdomain: 'different-address', is_owner: true };
      if (req.url === '/v1/projects/hidden-address') {
        sendJson(res, addressResponse, addressResponse === 200 ? { ok: true, data: decoy }
          : { ok: false, error: 'PROJECT_NOT_FOUND', message: 'Project not found.' });
      } else if (req.method === 'GET') {
        sendJson(res, 200, { ok: true, data: { projects: [decoy] } });
      } else {
        sendJson(res, 200, { ok: true, data: { status: 'needs_confirmation', confirmation_code: '123456' } });
      }
    }, async (apiUrl) => {
      const result = await run(['project', 'delete', 'hidden-address', '--json'], { env: { HOME, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl } });
      assert.deepEqual(seen, ['GET /v1/projects/hidden-address']);
      assert.equal(result.status, 1);
      assert.equal(JSON.parse(result.stdout).error, 'PROJECT_NOT_FOUND');
    });
  }
});

test('project delete prints and accepts the confirm command from a 200 needs_confirmation response', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-project-delete-home-'));
  writeConfig(HOME);

  const projectName = 'Founder Repro Delete';
  const project = {
    id: 'proj_delete_123',
    name: projectName,
    subdomain: 'founder-repro-delete',
    slug: 'founder-repro-delete',
    is_owner: true,
  };
  const requests = [];

  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      requests.push({
        method: req.method,
        pathname: url.pathname,
        query: Object.fromEntries(url.searchParams),
        body: parseBody(body),
      });

      if (req.method === 'GET' && [project.id, project.subdomain].some((ref) => url.pathname === `/v1/projects/${ref}`)) {
        sendJson(res, 200, { ok: true, data: project });
        return;
      }
      if (req.method === 'DELETE' && url.pathname === `/v1/projects/${project.id}`) {
        const parsed = parseBody(body);
        if (!parsed?.code) {
          sendJson(res, 200, {
            ok: true,
            status: 'needs_confirmation',
            code: '482917',
            data: {
              code: '482917',
              confirmation_code: '482917',
              confirmation: { expires_in_seconds: 600 },
            },
            next_call: { tool: 'project_delete_confirm' },
          });
          return;
        }
        assert.equal(parsed.code, '482917');
        sendJson(res, 200, { ok: true, data: { deleted: true, note: 'offline' } });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const first = await run(['project', 'delete', project.subdomain, '--json'], {
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });
    assert.equal(first.status, 0, `stdout:\n${first.stdout}\nstderr:\n${first.stderr}`);
    assert.deepEqual(JSON.parse(first.stdout), {
      status: 'needs_confirmation',
      confirmation_code: '482917',
      confirm_command: 'somewhere project delete proj_delete_123 --confirm-code 482917',
    });

    const second = await run(
      ['project', 'delete', project.id, '--confirm-code', '482917', '--json'],
      { env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl } },
    );
    assert.equal(second.status, 0, `stdout:\n${second.stdout}\nstderr:\n${second.stderr}`);
    assert.deepEqual(JSON.parse(second.stdout), { deleted: true, note: 'offline' });
  });

  assert.equal(
    requests.some((r) => r.pathname.endsWith('/request-delete')),
    false,
    'delete must not use the dashboard email-link route',
  );
  assert.deepEqual(
    requests
      .filter((r) => r.method === 'DELETE')
      .map((r) => ({ pathname: r.pathname, body: r.body })),
    [
      { pathname: `/v1/projects/${project.id}`, body: {} },
      { pathname: `/v1/projects/${project.id}`, body: { code: '482917' } },
    ],
  );
});

test('project delete forwards a legitimate 32-character email confirmation token', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-project-delete-email-token-home-'));
  writeConfig(HOME);
  const emailToken = '0123456789abcdef0123456789abcdef';
  let deleteCalls = 0;

  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/v1/projects/email-token') {
        sendJson(res, 200, { ok: true, data: { id: 'proj_email_token', name: 'Email Token', subdomain: 'email-token' } });
        return;
      }
      if (req.method === 'DELETE' && url.pathname === '/v1/projects/proj_email_token') {
        deleteCalls++;
        assert.deepEqual(parseBody(body), { code: emailToken });
        sendJson(res, 200, { ok: true, data: { deleted: true, note: 'offline' } });
        return;
      }
      sendJson(res, 500, { ok: false, error: 'UNEXPECTED_REQUEST', message: req.url });
    });
  }, async (apiUrl) => {
    const result = await run(
      ['project', 'delete', 'email-token', '--confirm-code', emailToken, '--json'],
      { env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl } },
    );
    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout), { deleted: true, note: 'offline' });
  });

  assert.equal(deleteCalls, 1);
});

test('project delete refuses a confirmation response with no usable code', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-project-delete-missing-code-home-'));
  writeConfig(HOME);
  let deleteCalls = 0;

  await withServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/v1/projects/missing-code') {
        sendJson(res, 200, { ok: true, data: { id: 'proj_missing', name: 'Missing Code', subdomain: 'missing-code' } });
        return;
      }
      if (req.method === 'DELETE' && url.pathname === '/v1/projects/proj_missing') {
        deleteCalls++;
        sendJson(res, 200, {
          ok: true,
          status: 'needs_confirmation',
          data: { confirmation: { expires_in_seconds: 600 } },
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const result = await run(['project', 'delete', 'missing-code', '--json'], {
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).error, 'DELETE_CONFIRMATION_MISSING');
  });

  assert.equal(deleteCalls, 1);
});

test('project delete still accepts the legacy CONFIRMATION_REQUIRED error shape', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-project-delete-legacy-home-'));
  writeConfig(HOME);
  let deleteCalls = 0;

  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/v1/projects/legacy') {
        sendJson(res, 200, { ok: true, data: { id: 'proj_legacy', name: 'Legacy', subdomain: 'legacy' } });
        return;
      }
      if (req.method === 'DELETE' && url.pathname === '/v1/projects/proj_legacy') {
        deleteCalls++;
        sendJson(res, 400, {
          ok: false,
          error: 'CONFIRMATION_REQUIRED',
          code: '591204',
          message: 'Confirmation required.',
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const result = await run(['project', 'delete', 'legacy', '--json'], {
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });
    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(
      JSON.parse(result.stdout).confirm_command,
      'somewhere project delete proj_legacy --confirm-code 591204',
    );
  });
  assert.equal(deleteCalls, 1);
});

test('project delete surfaces the server error message without adding owner-only copy', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-project-delete-error-home-'));
  writeConfig(HOME);

  await withServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/v1/projects/shared') {
        sendJson(res, 200, {
          ok: true,
          data: {
            id: 'proj_shared',
            name: 'Shared',
            subdomain: 'shared',
            slug: 'shared',
            is_owner: false,
          },
        });
        return;
      }
      if (req.method === 'DELETE' && url.pathname === '/v1/projects/proj_shared') {
        sendJson(res, 403, {
          ok: false,
          error: 'FORBIDDEN',
          message: 'Delete requires project ownership.',
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const result = await run(['project', 'delete', 'shared', '--json'], {
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });

    assert.equal(result.status, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: false,
      error: 'FORBIDDEN',
      message: 'Delete requires project ownership.',
    });
    assert.doesNotMatch(result.stdout, /owner-only/);
    assert.doesNotMatch(result.stderr, /owner-only/);
  });
});

test('project delete refuses bypass flags before contacting the platform', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sw-project-delete-flags-'));
  let requests = 0;
  await withServer((_req, res) => { requests++; sendJson(res, 500, {}); }, async (base) => {
    const env = { HOME: home, SOMEWHERE_CONFIG_DIR: join(home, '.somewhere'), SOMEWHERE_API_URL: base };
    for (const [flag, json] of [['--yes', false], ['--force', true]]) {
      const result = await run(['project', 'delete', 'fixture', flag, ...(json ? ['--json'] : [])], { env });
      assert.equal(result.status, 1);
      const message = json ? JSON.parse(result.stdout).message : result.stderr;
      assert.match(message, new RegExp('Unknown option.*' + flag));
      assert.match(message, /repeat with --confirm-code <code>/);
    }
  });
  assert.equal(requests, 0);
});

test('project delete --undo restores through POST /projects/:ref/restore, with no code and no lookup', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-project-undo-home-'));
  writeConfig(HOME);
  const requests = [];
  let second = false;
  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      requests.push({ method: req.method, path: new URL(req.url, 'http://127.0.0.1').pathname, body: parseBody(body) });
      if (req.method === 'POST' && req.url === '/v1/projects/swtest-gone/restore') {
        sendJson(res, 200, { ok: true, data: second ? { restored: false, already_restored: true, note: 'This app is not deleted. Nothing changed.' } : { restored: true, already_restored: false, project: { id: 'proj_gone', status: 'draft' }, note: 'The app is restored and offline.' } });
        second = true;
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const env = { HOME, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl };
    const first = await run(['project', 'delete', 'swtest-gone', '--undo'], { env });
    assert.equal(first.status, 0, `stdout:\n${first.stdout}\nstderr:\n${first.stderr}`);
    assert.match(first.stdout + first.stderr, /Restored\. It is offline until you deploy it again\./);
    const again = await run(['project', 'delete', 'swtest-gone', '--undo'], { env });
    assert.equal(again.status, 0);
    assert.doesNotMatch(again.stdout + again.stderr, /Restored\./, 'a repeat is never reported as a restore');
    assert.match(again.stdout + again.stderr, /Nothing changed/);
  });
  assert.deepEqual(requests.map((r) => `${r.method} ${r.path}`), ['POST /v1/projects/swtest-gone/restore', 'POST /v1/projects/swtest-gone/restore']);
  assert.deepEqual(requests[0].body, {});
});

test('project delete --undo surfaces a refusal with its code', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-project-undo-refused-'));
  writeConfig(HOME);
  await withServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => sendJson(res, 409, { ok: false, error: 'RESTORE_WINDOW_ENDED', message: 'This app can no longer be restored: its 30 days have ended, or its erasure has started or was requested straight away. Nothing changed.' }));
  }, async (apiUrl) => {
    const result = await run(['project', 'delete', 'swtest-late', '--undo', '--json'], { env: { HOME, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl } });
    assert.equal(result.status, 1);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.error, 'RESTORE_WINDOW_ENDED');
    assert.match(parsed.message, /can no longer be restored/);
  });
});

test('project delete --undo with --confirm-code is refused before contacting the platform', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sw-project-undo-flags-'));
  let requests = 0;
  await withServer((_req, res) => { requests++; sendJson(res, 500, {}); }, async (base) => {
    const env = { HOME: home, SOMEWHERE_CONFIG_DIR: join(home, '.somewhere'), SOMEWHERE_API_URL: base };
    const result = await run(['project', 'delete', 'fixture', '--undo', '--confirm-code', '123456'], { env });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /takes no confirmation code/);
  });
  assert.equal(requests, 0);
});

test('project delete prints the platform\'s own note, never its own restore promise', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-project-delete-note-'));
  writeConfig(HOME);
  const note = 'The app is deleted and offline, and its data is being erased for good; this finishes within about an hour, and it cannot be restored.';
  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/v1/projects/proj_note') {
        sendJson(res, 200, { ok: true, data: { id: 'proj_note', name: 'Note', subdomain: 'swtest-note', slug: 'swtest-note', is_owner: true } });
        return;
      }
      if (req.method === 'DELETE' && url.pathname === '/v1/projects/proj_note') {
        sendJson(res, 200, { ok: true, data: { deleted: true, purged: true, note } });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const result = await run(['project', 'delete', 'proj_note', '--confirm-code', '123456'], { env: { HOME, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl } });
    assert.equal(result.status, 0, result.stderr);
    const out = result.stdout + result.stderr;
    assert.match(out, /cannot be restored/);
    assert.doesNotMatch(out, /--undo/);
  });
});

test('project delete by an id never falls back to a project whose name equals that id', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-project-delete-id-'));
  writeConfig(HOME);
  const missingId = '3d3d3d3d-3d3d-4d3d-8d3d-3d3d3d3d3d3d';
  // A different live app whose display name happens to be that id.
  const impostor = { id: '2c2c2c2c-2c2c-4c2c-8c2c-2c2c2c2c2c2c', name: missingId, subdomain: 'impostor-app', slug: 'impostor-app', is_owner: true };
  const requests = [];
  await withServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      requests.push(`${req.method} ${url.pathname}`);
      if (req.method === 'GET' && url.pathname === `/v1/projects/${missingId}`) {
        sendJson(res, 404, { ok: false, error: 'PROJECT_NOT_FOUND', message: 'Project not found.' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/projects') {
        sendJson(res, 200, { ok: true, data: { projects: [impostor] } });
        return;
      }
      sendJson(res, 200, { ok: true, status: 'needs_confirmation', data: { code: '111111', confirmation_code: '111111' } });
    });
  }, async (apiUrl) => {
    const result = await run(['project', 'delete', missingId, '--json'], { env: { HOME, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl } });
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, new RegExp(impostor.id));
  });
  assert.equal(requests.some((r) => r.startsWith('DELETE ')), false, 'no delete is requested for another project');
});

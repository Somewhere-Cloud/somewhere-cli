import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertJsonFields } from './json-fields.mjs';

import { deploymentProvenanceFromStatus } from '../dist/commands/status.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const distIndex = join(repoRoot, 'dist', 'index.js');

function run(args, env) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [distIndex, ...args], {
      cwd: repoRoot,
      env: {
        ...process.env,
        ...env,
        CI: '1',
        NO_COLOR: '1',
        SOMEWHERE_NO_NOTIFICATIONS: '1',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

function sendJson(res, payload, status = 200) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}

test('deploy-status provenance fixtures accept new fields and ignore old or malformed responses', () => {
  const fixtures = [
    {
      name: 'new platform fields',
      response: {
        promoted_from_candidate_id: 'rel_candidate_tested',
        production_content_hash: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      },
      expected: {
        promotedFromCandidate: 'rel_candidate_tested',
        shortContentHash: 'sha256:0123456789ab',
      },
    },
    {
      name: 'older platform omits both fields',
      response: {},
      expected: { promotedFromCandidate: null, shortContentHash: null },
    },
    {
      name: 'malformed additive fields',
      response: {
        promoted_from_candidate_id: { id: 'rel_not_a_string' },
        production_content_hash: ['sha256:not-a-string'],
      },
      expected: { promotedFromCandidate: null, shortContentHash: null },
    },
    {
      name: 'malformed hash string',
      response: {
        promoted_from_candidate_id: '   ',
        production_content_hash: 'not-a-content-hash',
      },
      expected: { promotedFromCandidate: null, shortContentHash: null },
    },
  ];

  for (const fixture of fixtures) {
    assert.deepEqual(deploymentProvenanceFromStatus(fixture.response), fixture.expected, fixture.name);
  }
});

test('status prints the canonical serving host returned as prod_fallback', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sw-status-output-home-'));
  mkdirSync(join(home, '.somewhere'), { recursive: true });
  writeFileSync(join(home, '.somewhere', 'config.json'), JSON.stringify({
    token: 'smt_status_output',
    user: { email: 'status@example.com', username: 'status' },
  }) + '\n');

  let urlsBeforeProject = false;
  let sendProject;
  let urlReads = 0;
  let deployReads = 0;
  let connectorReads = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const url = new URL(req.url, 'http://local');
      if (req.method === 'GET' && url.pathname === '/v1/projects/proj-host') {
        const reply = () => sendJson(res, { ok: true, data: {
          name: 'Serving Fixture',
          status: 'deployed',
          subdomain: 'stale-slug',
          updated_at: new Date().toISOString(),
        } });
        if (urlReads > 0) {
          urlsBeforeProject = true;
          reply();
        } else {
          const timeout = setTimeout(() => { sendProject = undefined; reply(); }, 2_000);
          sendProject = () => {
            clearTimeout(timeout);
            sendProject = undefined;
            urlsBeforeProject = true;
            reply();
          };
        }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/projects/proj-host/urls') {
        urlReads++;
        sendProject?.();
        sendJson(res, { ok: true, data: {
          prod: null,
          prod_fallback: 'https://canonical-serving.somewhere.site',
        } });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/hosted/status') {
        sendJson(res, { ok: false, error: 'NOT_FOUND', message: 'No workspace' }, 404);
        return;
      }
      if (url.pathname === '/mcp') connectorReads++;
      if (req.method === 'GET' && url.pathname === '/v1/deploy/status'
          && url.searchParams.get('project_id') === 'proj-host') {
        deployReads++;
        sendJson(res, { ok: true, data: {
          prod_version: 7,
          in_sync: true,
          promoted_from_candidate_id: 'rel-tested-candidate',
          production_content_hash: 'sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
          needs_attention: { since: '2026-12-05T05:50:00.000Z', items: [{
            kind: 'function_errors', count: 2, command: 'somewhere errors', rollback: 'somewhere rollback proj-host --yes',
            line: '2 function errors since the live release went out. Top: "Division overflow" at api/calc.mjs:10 (GET /api/calc).',
          }] },
          preview_candidates: [{
            draft_id: 'draft-current',
            candidate_release_id: 'rel-current',
            preview_origin: 'https://canonical-serving-dev.somewhere.site',
            expires_at: '2026-09-01T00:00:00.000Z',
          }],
        } });
        return;
      }
      sendJson(res, { ok: false, error: 'NOT_FOUND', message: `${req.method} ${url.pathname}` }, 404);
    });
  });

  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const { port } = server.address();
  try {
    const env = {
      HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`,
      USERPROFILE: home,
      SOMEWHERE_API_URL: `http://127.0.0.1:${port}/v1`,
      SOMEWHERE_MCP_URL: `http://127.0.0.1:${port}/mcp`,
    };
    const result = await run(['status', 'proj-host'], env);

    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.match(result.stdout, /URL: https:\/\/canonical-serving\.somewhere\.site/);
    assert.doesNotMatch(result.stdout, /stale-slug\.somewhere\.cloud/);
    assert.match(result.stdout, /Preview candidate: draft-current/);
    assert.match(result.stdout, /Candidate release: rel-current/);
    assert.match(result.stdout, /Preview host: https:\/\/canonical-serving-dev\.somewhere\.site/);
    assert.match(result.stdout, /Promote: somewhere promote draft-current rel-current --project proj-host --yes/);
    assert.match(result.stdout, /Promoted from candidate rel-tested-candidate/);
    assert.match(result.stdout, /Content hash: sha256:abcdef012345/);
    assert.match(result.stdout, /Needs attention:\n  {3}! 2 function errors since the live release went out\. Top: "Division overflow" at api\/calc\.mjs:10 \(GET \/api\/calc\)\.\n  {5}More: somewhere errors\n  {5}Roll back \(the live release is the likely cause\): somewhere rollback proj-host --yes/);
    assert.equal(urlsBeforeProject, true, 'URLs start before the project read finishes');
    urlReads = 0;
    urlsBeforeProject = false;
    const json = await run(['status', 'proj-host', '--json'], env);
    assert.equal(json.status, 0, json.stderr);
    assert.equal(JSON.parse(json.stdout).app_url, 'https://canonical-serving.somewhere.site');
    assertJsonFields('somewhere status --json', JSON.parse(json.stdout));
    assert.equal(JSON.parse(json.stdout).deployment.needs_attention.items[0].kind, 'function_errors');
    assert.equal(urlsBeforeProject, true);
    assert.equal(urlReads, 1, 'JSON needs only the authoritative URL read');
    assert.equal(deployReads, 2, 'each status invocation reads deploy status once');
    assert.equal(connectorReads, 0, 'status opens no connector session');

  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }
});

test('status falls back to the project .site host when URL lookup fails', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sw-status-fallback-home-'));
  mkdirSync(join(home, '.somewhere'), { recursive: true });
  writeFileSync(join(home, '.somewhere', 'config.json'), JSON.stringify({
    token: 'smt_status_fallback',
    user: { email: 'status@example.com', username: 'status' },
  }) + '\n');

  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const url = new URL(req.url, 'http://local');
      if (req.method === 'GET' && url.pathname === '/v1/projects/proj-host') {
        sendJson(res, { ok: true, data: {
          name: 'Serving Fixture',
          status: 'deployed',
          subdomain: 'fallback-slug',
          slug: 'fallback-slug',
          updated_at: new Date().toISOString(),
        } });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/projects/proj-host/urls') {
        sendJson(res, { ok: false, error: 'TEMPORARY_URL_FAILURE', message: 'try again' }, 503);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/hosted/status') {
        sendJson(res, { ok: true, data: { status: 'none' } });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/deploy/status'
          && url.searchParams.get('project_id') === 'proj-host') {
        sendJson(res, { ok: true, data: { prod_version: 7, in_sync: true, preview_candidates: [] } });
        return;
      }
      sendJson(res, { ok: false, error: 'NOT_FOUND', message: `${req.method} ${url.pathname}` }, 404);
    });
  });

  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const { port } = server.address();
  try {
    const result = await run(['status', 'proj-host'], {
      HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`,
      USERPROFILE: home,
      SOMEWHERE_API_URL: `http://127.0.0.1:${port}/v1`,
      SOMEWHERE_MCP_URL: `http://127.0.0.1:${port}/mcp`,
    });

    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.match(result.stdout, /URL: https:\/\/fallback-slug\.somewhere\.site/);
    assert.doesNotMatch(result.stdout, /fallback-slug\.somewhere\.cloud/);
    assert.doesNotMatch(result.stdout, /Promoted from candidate|Content hash:/);
    assert.match(result.stdout, /No open preview/);
    assert.match(result.stdout, /Dev workspace: none/);
    assert.doesNotMatch(result.stdout, /in sync|none \(starting\)/);
  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatBaseRequiredExplanation, formatStaleBaseExplanation, formatStaleReleaseBaseExplanation } from '../dist/commands/deploy.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const distIndex = join(repoRoot, 'dist', 'index.js');

function run(args, { cwd, env }) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [distIndex, ...args], {
      cwd,
      env: {
        ...process.env,
        ...env,
        CI: '1',
        SOMEWHERE_NO_NOTIFICATIONS: '1',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

function writeLogin(home, token = 'smt_stale_base') {
  mkdirSync(join(home, '.somewhere'), { recursive: true });
  writeFileSync(join(home, '.somewhere', 'config.json'), JSON.stringify({
    token,
    user: { email: 'dev@example.com', username: 'dev' },
  }) + '\n');
}

function writeTempLogin(home) {
  mkdirSync(join(home, '.somewhere'), { recursive: true });
  writeFileSync(join(home, '.somewhere', 'config.json'), JSON.stringify({
    token: 'smt_temp_stale_base',
    temporary: true,
    claim_url: 'https://somewhere.cloud/claim/swtc_stale_base',
    user: { email: '', username: '' },
  }) + '\n');
}

function writeProject(dir, extra = {}) {
  writeFileSync(join(dir, '.somewhere.json'), JSON.stringify({
    project_id: 'proj_stale_base',
    name: 'stale-base',
    subdomain: 'stale-base',
    ...extra,
  }, null, 2) + '\n');
}

function readProject(dir) {
  return JSON.parse(readFileSync(join(dir, '.somewhere.json'), 'utf8'));
}

function writeFixture(dir) {
  writeFileSync(join(dir, 'index.html'), '<html><body>stale base</body></html>\n');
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

test('a full deploy sends its complete function map as the replacement; partial scopes keep omitted functions unless asked', async () => {
  const testHome = mkdtempSync(join(tmpdir(), 'sw-replace-functions-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-replace-functions-fixture-'));
  writeLogin(testHome);
  writeProject(fixtureDir);
  writeFixture(fixtureDir);
  const bodies = [];
  await withServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        bodies.push(JSON.parse(body));
        sendJson(res, 200, { ok: true, data: {
          version: bodies.length, files: 1,
          url: 'https://fixture.somewhere.site', has_functions: false,
        } });
      } else sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async apiUrl => {
    for (const flags of [[], ['--replace-functions'], ['--scope', 'functions', '--replace-functions'],
      ['--scope', 'static', '--replace-functions'], ['--scope', 'functions']]) {
      const result = await run(['deploy', '--json', ...flags], {
        cwd: fixtureDir, env: { HOME: testHome, SOMEWHERE_CONFIG_DIR: `${testHome}/.somewhere`, USERPROFILE: testHome, SOMEWHERE_API_URL: apiUrl },
      });
      assert.equal(result.status, 0, `${flags.join(' ')}: ${result.stdout}\n${result.stderr}`);
    }
  });
  assert.equal(bodies.length, 5);
  assert.deepEqual(bodies[0].functions, {}, 'a plain full deploy: the directory is the complete function set');
  assert.equal(bodies[0].replace_functions, true);
  assert.deepEqual(bodies[1].functions, {}, '--replace-functions on a full deploy is the same request');
  assert.equal(bodies[1].replace_functions, true);
  assert.deepEqual(bodies[2].functions, {}, 'functions-only replacement also transmits intent');
  assert.deepEqual(bodies[2].files, {});
  assert.equal(bodies[2].replace_functions, true);
  assert.equal(Object.hasOwn(bodies[3], 'functions'), false, 'static scope never sends functions');
  assert.equal(Object.hasOwn(bodies[4], 'functions'), false, 'ordinary functions-only omission preserves');
  assert.equal(Object.hasOwn(bodies[4], 'replace_functions'), false, 'functions-only keeps omitted functions by default');
});

test('--scope functions sends the dependency manifest with the functions, and nothing else of the site (tsk_0b362c41)', async () => {
  const testHome = mkdtempSync(join(tmpdir(), 'sw-scope-manifest-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-scope-manifest-fixture-'));
  writeLogin(testHome);
  writeProject(fixtureDir);
  writeFixture(fixtureDir);
  const pkg = JSON.stringify({ name: 'fixture', dependencies: { 'left-pad': '1.3.0' } }) + '\n';
  writeFileSync(join(fixtureDir, 'package.json'), pkg);
  writeFileSync(join(fixtureDir, 'package-lock.json'), JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages: {} }) + '\n');
  mkdirSync(join(fixtureDir, 'api'), { recursive: true });
  writeFileSync(join(fixtureDir, 'api', 'pad.ts'), "import pad from 'left-pad';\nexport default async () => Response.json({ v: pad('1', 3) });\n");
  const bodies = [];
  await withServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        bodies.push(JSON.parse(body));
        sendJson(res, 200, { ok: true, data: { version: bodies.length, files: 0, url: 'https://fixture.somewhere.site', has_functions: true } });
      } else sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async apiUrl => {
    const result = await run(['deploy', '--json', '--scope', 'functions'], {
      cwd: fixtureDir, env: { HOME: testHome, SOMEWHERE_CONFIG_DIR: `${testHome}/.somewhere`, USERPROFILE: testHome, SOMEWHERE_API_URL: apiUrl },
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  });
  assert.equal(bodies.length, 1);
  assert.deepEqual(Object.keys(bodies[0].files).sort(), ['package-lock.json', 'package.json'], 'only the manifest, never index.html');
  assert.equal(bodies[0].files['package.json'], pkg);
  assert.ok(Object.keys(bodies[0].functions ?? {}).some((path) => path.startsWith('api/')), 'the function rides along');
});

test('--scope functions sends npm-shrinkwrap.json, and a deleted lockfile is simply absent from the set', async () => {
  const testHome = mkdtempSync(join(tmpdir(), 'sw-scope-shrinkwrap-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-scope-shrinkwrap-fixture-'));
  writeLogin(testHome);
  writeProject(fixtureDir);
  writeFixture(fixtureDir);
  writeFileSync(join(fixtureDir, 'package.json'), JSON.stringify({ name: 'fixture', dependencies: { 'left-pad': '1.3.0' } }) + '\n');
  writeFileSync(join(fixtureDir, 'npm-shrinkwrap.json'), JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages: {} }) + '\n');
  mkdirSync(join(fixtureDir, 'api'), { recursive: true });
  writeFileSync(join(fixtureDir, 'api', 'pad.ts'), "export default async () => new Response('ok');\n");
  const bodies = [];
  await withServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        bodies.push(JSON.parse(body));
        sendJson(res, 200, { ok: true, data: { version: bodies.length, files: 0, url: 'https://fixture.somewhere.site', has_functions: true } });
      } else sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async apiUrl => {
    const result = await run(['deploy', '--json', '--scope', 'functions'], {
      cwd: fixtureDir, env: { HOME: testHome, SOMEWHERE_CONFIG_DIR: `${testHome}/.somewhere`, USERPROFILE: testHome, SOMEWHERE_API_URL: apiUrl },
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  });
  assert.deepEqual(Object.keys(bodies[0].files).sort(), ['npm-shrinkwrap.json', 'package.json'],
    'the shrinkwrap is sent and the absent package-lock.json is not, so the platform drops the live release\'s');
});

test('deploy output names removed and kept functions, and says nothing when there are none', async () => {
  const testHome = mkdtempSync(join(tmpdir(), 'sw-function-report-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-function-report-fixture-'));
  writeLogin(testHome);
  writeProject(fixtureDir);
  writeFixture(fixtureDir);
  mkdirSync(join(fixtureDir, 'api', '_lib'), { recursive: true });
  writeFileSync(join(fixtureDir, 'api', '_lib', 'club.ts'), 'export const club = 1;\n');
  writeFileSync(join(fixtureDir, 'api', 'vote.ts'), 'export default async function () { return Response.json({ ok: true }); }\n');
  const reports = [
    { removed_functions: ['api/_lib.ts'] },
    { preserved_functions: ['api/_lib.ts'] },
    {},
  ];
  const bodies = [];
  const outputs = [];
  await withServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        bodies.push(JSON.parse(body));
        sendJson(res, 200, { ok: true, data: {
          version: bodies.length, files: 1, url: 'https://fixture.somewhere.site', has_functions: true,
          ...reports[bodies.length - 1],
        } });
      } else sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async apiUrl => {
    for (const flags of [[], ['--scope', 'functions'], []]) {
      const result = await run(['deploy', ...flags], {
        cwd: fixtureDir, env: { HOME: testHome, SOMEWHERE_CONFIG_DIR: `${testHome}/.somewhere`, USERPROFILE: testHome, SOMEWHERE_API_URL: apiUrl },
      });
      assert.equal(result.status, 0, `${flags.join(' ')}: ${result.stdout}\n${result.stderr}`);
      outputs.push(result.stdout + result.stderr);
    }
  });
  assert.deepEqual(Object.keys(bodies[0].functions).sort(), ['api/_lib/club.ts', 'api/vote.ts']);
  assert.equal(bodies[0].replace_functions, true);
  assert.match(outputs[0], /Removed 1 function\(s\) no longer in this directory: api\/_lib\.ts\./);
  assert.doesNotMatch(outputs[0], /Kept \d+ function/);
  assert.equal(Object.hasOwn(bodies[1], 'replace_functions'), false);
  assert.match(outputs[1], /Kept 1 function\(s\) not in this directory: api\/_lib\.ts \(pass --replace-functions to drop them\)\./);
  assert.doesNotMatch(outputs[1], /Removed \d+ function/);
  assert.doesNotMatch(outputs[2], /Removed \d+ function|Kept \d+ function/, 'no removed or kept functions → no line');
});

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}

test('stale-base refusal copy names files, source, time, and next steps', () => {
  const rendered = formatStaleBaseExplanation({
    current_version: 9,
    base_version: 7,
    changed_files: ['index.html', 'about.html'],
    last_change_source: 'dashboard',
    last_change_at: '2026-07-07T10:00:00.000Z',
  }, Date.parse('2026-07-07T12:05:00.000Z'));

  assert.equal(rendered, [
    'This project changed since your last deploy from this machine — 2 files edited via the dashboard editor 2 hours ago: index.html, about.html. Your deploy was NOT applied.',
    'Remote is now v9; this machine last deployed v7.',
    '',
    'Next steps:',
    '  Run `somewhere pull` to bring the latest deployed source into this directory, review it, then deploy again.',
    '  Run `somewhere deploy --force --yes` to overwrite those remote changes intentionally.',
  ].join('\n'));
});

test('stale-base refusal copy maps internal sources to product-safe language', () => {
  for (const source of ['worker', 'd1', 'api']) {
    const rendered = formatStaleBaseExplanation({
      current_version: 9,
      base_version: 7,
      changed_files: ['index.html'],
      last_change_source: source,
      last_change_at: '2026-07-07T10:00:00.000Z',
    }, Date.parse('2026-07-07T10:01:00.000Z'));

    assert.match(rendered, /1 file edited via the platform 1 minute ago: index\.html/);
    assert.doesNotMatch(rendered, /worker|d1|api/i);
  }
});

test('deploy writes state, leaves first payload legacy, then sends base_version and source', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-stale-state-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-stale-state-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir);
  writeFixture(fixtureDir);

  const bodies = [];
  let version = 12;

  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        bodies.push(JSON.parse(body));
        sendJson(res, 200, {
          ok: true,
          data: {
            version: version++,
            files: 1,
            url: 'https://stale-base.somewhere.cloud',
            has_functions: false,
          },
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const env = { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl };

    const first = await run(['deploy', '--json'], { cwd: fixtureDir, env });
    assert.equal(first.status, 0, `stdout:\n${first.stdout}\nstderr:\n${first.stderr}`);
    assert.equal('base_version' in bodies[0], false, 'first-ever deploy must stay on the legacy path');
    assert.equal(bodies[0].source, 'cli', 'every CLI deploy names its tool');

    let project = readProject(fixtureDir);
    assert.deepEqual(project.last_deploy, {
      project_id: 'proj_stale_base',
      last_deployed_version: 12,
      at: project.last_deploy.at,
    });
    assert.ok(Number.isFinite(new Date(project.last_deploy.at).getTime()), 'state timestamp should be ISO-like');

    const second = await run(['deploy', '--json'], { cwd: fixtureDir, env });
    assert.equal(second.status, 0, `stdout:\n${second.stdout}\nstderr:\n${second.stderr}`);
    assert.equal(bodies[1].base_version, 12);
    assert.equal(bodies[1].source, 'cli');

    project = readProject(fixtureDir);
    assert.equal(project.last_deploy.project_id, 'proj_stale_base');
    assert.equal(project.last_deploy.last_deployed_version, 13);
  });
});

test('pull updates last_deploy so the next deploy uses the pulled current version', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-stale-pull-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-stale-pull-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir, {
    last_deploy: {
      project_id: 'proj_stale_base',
      last_deployed_version: 7,
      at: '2026-07-07T09:00:00.000Z',
    },
  });
  writeFixture(fixtureDir);

  let deployBody = null;
  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/v1/deploy/source') {
        assert.equal(url.searchParams.get('env'), 'prod');
        sendJson(res, 200, {
          ok: true,
          data: {
            project_id: 'proj_stale_base',
            env: 'prod',
            version: 9,
            static_files: { 'index.html': '<html><body>remote current</body></html>\n' },
            binary_files: {},
            functions: {},
            counts: { static_files: 1, binary_files: 0, functions: 0 },
          },
        });
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        deployBody = JSON.parse(body);
        sendJson(res, 200, {
          ok: true,
          data: { version: 10, files: 1, url: 'https://stale-base.somewhere.cloud', has_functions: false },
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const env = { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl };
    const pull = await run(['pull', '--force', '--json'], { cwd: fixtureDir, env });
    assert.equal(pull.status, 0, `stdout:\n${pull.stdout}\nstderr:\n${pull.stderr}`);
    assert.equal(readProject(fixtureDir).last_deploy.last_deployed_version, 9);

    const deploy = await run(['deploy', '--json'], { cwd: fixtureDir, env });
    assert.equal(deploy.status, 0, `stdout:\n${deploy.stdout}\nstderr:\n${deploy.stderr}`);
    assert.equal(deployBody.base_version, 9);
    assert.equal(deployBody.source, 'cli');
  });
});

test('pull with skipped files does not advance last_deploy', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-stale-pull-skip-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-stale-pull-skip-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir, {
    last_deploy: {
      project_id: 'proj_stale_base',
      last_deployed_version: 7,
      at: '2026-07-07T09:00:00.000Z',
    },
  });
  writeFixture(fixtureDir);

  await withServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/v1/deploy/source') {
        sendJson(res, 200, {
          ok: true,
          data: {
            project_id: 'proj_stale_base',
            env: 'dev',
            version: 9,
            static_files: { 'index.html': '<html><body>remote current</body></html>\n' },
            binary_files: {},
            functions: {},
            counts: { static_files: 1, binary_files: 0, functions: 0 },
          },
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const result = await run(['pull'], {
      cwd: fixtureDir,
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });

    assert.equal(result.status, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.match(result.stderr, /Pull stopped: these local files differ from live/);
    assert.equal(readProject(fixtureDir).last_deploy.last_deployed_version, 7);
    assert.equal(readFileSync(join(fixtureDir, 'index.html'), 'utf8'), '<html><body>stale base</body></html>\n');
  });
});

test('pull does not advance state when remote-deleted files remain locally', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-stale-pull-delete-skip-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-stale-pull-delete-skip-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir, {
    last_deploy: {
      project_id: 'proj_stale_base',
      last_deployed_version: 7,
      at: '2026-07-07T09:00:00.000Z',
    },
  });
  writeFileSync(join(fixtureDir, 'old.html'), '<html><body>deleted remotely</body></html>\n');

  await withServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/v1/deploy/source') {
        sendJson(res, 200, {
          ok: true,
          data: {
            project_id: 'proj_stale_base',
            env: 'dev',
            version: 9,
            static_files: { 'index.html': '<html><body>remote current</body></html>\n' },
            binary_files: {},
            functions: {},
            counts: { static_files: 1, binary_files: 0, functions: 0 },
          },
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const result = await run(['pull'], {
      cwd: fixtureDir,
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });

    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.match(result.stderr, /Skipped removing 1 file deleted remotely/);
    assert.equal(readProject(fixtureDir).last_deploy.last_deployed_version, 7);
    assert.equal(existsSync(join(fixtureDir, 'old.html')), true);
  });
});

test('pull --force removes remote deletions before advancing state', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-stale-pull-delete-force-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-stale-pull-delete-force-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir, {
    last_deploy: {
      project_id: 'proj_stale_base',
      last_deployed_version: 7,
      at: '2026-07-07T09:00:00.000Z',
    },
  });
  writeFileSync(join(fixtureDir, 'index.html'), '<html><body>old index</body></html>\n');
  writeFileSync(join(fixtureDir, 'old.html'), '<html><body>deleted remotely</body></html>\n');

  let deployBody = null;
  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/v1/deploy/source') {
        sendJson(res, 200, {
          ok: true,
          data: {
            project_id: 'proj_stale_base',
            env: 'dev',
            version: 9,
            static_files: { 'index.html': '<html><body>remote current</body></html>\n' },
            binary_files: {},
            functions: {},
            counts: { static_files: 1, binary_files: 0, functions: 0 },
          },
        });
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        deployBody = JSON.parse(body);
        sendJson(res, 200, {
          ok: true,
          data: { version: 10, files: 1, url: 'https://stale-base.somewhere.cloud', has_functions: false },
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const env = { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl };
    const pull = await run(['pull', '--force', '--json'], { cwd: fixtureDir, env });
    assert.equal(pull.status, 0, `stdout:\n${pull.stdout}\nstderr:\n${pull.stderr}`);
    assert.equal(existsSync(join(fixtureDir, 'old.html')), false);
    assert.equal(readFileSync(join(fixtureDir, 'index.html'), 'utf8'), '<html><body>remote current</body></html>\n');
    assert.equal(readProject(fixtureDir).last_deploy.last_deployed_version, 9);

    const deploy = await run(['deploy', '--json'], { cwd: fixtureDir, env });
    assert.equal(deploy.status, 0, `stdout:\n${deploy.stdout}\nstderr:\n${deploy.stderr}`);
    assert.equal(deployBody.base_version, 9);
    assert.equal('old.html' in deployBody.files, false);
  });
});

test('pull --out updates only the output directory project state', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-stale-pull-out-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-stale-pull-out-fixture-'));
  const outDir = join(fixtureDir, 'pulled');
  mkdirSync(outDir);
  writeLogin(HOME);
  writeProject(fixtureDir, {
    last_deploy: {
      project_id: 'proj_stale_base',
      last_deployed_version: 7,
      at: '2026-07-07T09:00:00.000Z',
    },
  });
  writeProject(outDir, {
    last_deploy: {
      project_id: 'proj_stale_base',
      last_deployed_version: 7,
      at: '2026-07-07T09:00:00.000Z',
    },
  });
  writeFixture(fixtureDir);

  await withServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/v1/deploy/source') {
        sendJson(res, 200, {
          ok: true,
          data: {
            project_id: 'proj_stale_base',
            env: 'dev',
            version: 9,
            static_files: { 'index.html': '<html><body>remote current</body></html>\n' },
            binary_files: {},
            functions: {},
            counts: { static_files: 1, binary_files: 0, functions: 0 },
          },
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const result = await run(['pull', '--out', outDir, '--json'], {
      cwd: fixtureDir,
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });

    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(readProject(fixtureDir).last_deploy.last_deployed_version, 7);
    assert.equal(readProject(outDir).last_deploy.last_deployed_version, 9);
    assert.equal(readFileSync(join(outDir, 'index.html'), 'utf8'), '<html><body>remote current</body></html>\n');
  });
});

test('409 STALE_BASE renders a refusal instead of falling through to a generic error', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-stale-409-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-stale-409-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir, {
    last_deploy: {
      project_id: 'proj_stale_base',
      last_deployed_version: 7,
      at: '2026-07-07T09:00:00.000Z',
    },
  });
  writeFixture(fixtureDir);

  const bodies = [];
  const changedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();

  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        bodies.push(JSON.parse(body));
        sendJson(res, 409, {
          error: 'STALE_BASE',
          current_version: 9,
          base_version: 7,
          changed_files: ['index.html', 'about.html'],
          last_change_source: 'dashboard',
          last_change_at: changedAt,
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const result = await run(['deploy'], {
      cwd: fixtureDir,
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });

    assert.equal(result.status, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(bodies[0].base_version, 7);
    assert.equal(bodies[0].source, 'cli');
    assert.match(
      result.stderr,
      /This project changed since your last deploy from this machine — 2 files edited via the dashboard editor 2 hours ago: index\.html, about\.html\. Your deploy was NOT applied\./,
    );
    assert.match(result.stderr, /Run `somewhere pull`/);
    assert.match(result.stderr, /Run `somewhere deploy --force --yes`/);
    assert.doesNotMatch(result.stderr, /\[STALE_BASE/);
  });
});

test('negative saved version is treated as absent and never sent as base_version', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-stale-negative-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-stale-negative-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir, {
    last_deploy: {
      project_id: 'proj_stale_base',
      last_deployed_version: -1,
      at: '2026-07-07T09:00:00.000Z',
    },
  });
  writeFixture(fixtureDir);

  let deployBody = null;
  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        deployBody = JSON.parse(body);
        sendJson(res, 200, {
          ok: true,
          data: { version: 1, files: 1, url: 'https://stale-base.somewhere.cloud', has_functions: false },
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const result = await run(['deploy', '--json'], {
      cwd: fixtureDir,
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });

    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal('base_version' in deployBody, false);
    assert.equal(deployBody.source, 'cli');
  });
});

test('project refs that are not the canonical linked project_id do not reuse saved state', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-stale-wrong-project-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-stale-wrong-project-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir, {
    project_id: 'proj_source_copy',
    name: 'copied-site',
    subdomain: 'copied-site',
    last_deploy: {
      project_id: 'proj_source_copy',
      last_deployed_version: 4,
      at: '2026-07-07T09:00:00.000Z',
    },
  });
  writeFixture(fixtureDir);

  let deployBody = null;
  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        deployBody = JSON.parse(body);
        sendJson(res, 200, {
          ok: true,
          data: { version: 8, files: 1, url: 'https://target-site.somewhere.cloud', has_functions: false },
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const result = await run(['deploy', '--project', 'copied-site', '--json'], {
      cwd: fixtureDir,
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });

    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(deployBody.project_id, 'copied-site');
    assert.equal('base_version' in deployBody, false);
    assert.equal(deployBody.source, 'cli');
  });
});

test('deploy --force without --yes fails fast in non-TTY shells', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-stale-force-nontty-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-stale-force-nontty-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir);
  writeFixture(fixtureDir);

  const result = await run(['deploy', '--force'], {
    cwd: fixtureDir,
    env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: 'http://127.0.0.1:9/v1' },
  });

  assert.equal(result.status, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stderr, /non-interactive shell/);
  assert.match(result.stderr, /somewhere deploy --force --yes/);
});

test('deploy --force --yes sends force:true with the saved base_version', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-stale-force-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-stale-force-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir, {
    last_deploy: {
      project_id: 'proj_stale_base',
      last_deployed_version: 4,
      at: '2026-07-07T09:00:00.000Z',
    },
  });
  writeFixture(fixtureDir);

  let deployBody = null;
  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        deployBody = JSON.parse(body);
        sendJson(res, 200, {
          ok: true,
          data: { version: 5, files: 1, url: 'https://stale-base.somewhere.cloud', has_functions: false },
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const result = await run(['deploy', '--force', '--yes', '--json'], {
      cwd: fixtureDir,
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });

    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(deployBody.base_version, 4);
    assert.equal(deployBody.source, 'cli');
    assert.equal(deployBody.force, true);
    assert.equal(readProject(fixtureDir).last_deploy.last_deployed_version, 5);
  });
});

test('deploy with function_errors does not advance last_deploy state', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-stale-fnerr-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-stale-fnerr-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir, {
    last_deploy: {
      project_id: 'proj_stale_base',
      last_deployed_version: 7,
      at: '2026-07-07T09:00:00.000Z',
    },
  });
  writeFixture(fixtureDir);

  let deployBody = null;
  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        deployBody = JSON.parse(body);
        sendJson(res, 200, {
          ok: true,
          data: {
            version: 99,
            files: 1,
            url: 'https://stale-base.somewhere.cloud',
            has_functions: true,
            function_errors: [{ route: 'api/fail', error: 'boom' }],
          },
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const result = await run(['deploy', '--json'], {
      cwd: fixtureDir,
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });

    assert.equal(result.status, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(deployBody.base_version, 7);
    assert.equal(readProject(fixtureDir).last_deploy.last_deployed_version, 7);
  });
});

test('deploy --temporary does not send or update saved stale-base state', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-stale-temp-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-stale-temp-fixture-'));
  writeTempLogin(HOME);
  writeProject(fixtureDir, {
    last_deploy: {
      project_id: 'proj_stale_base',
      last_deployed_version: 3,
      at: '2026-07-07T09:00:00.000Z',
    },
  });
  writeFixture(fixtureDir);

  let deployBody = null;
  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        deployBody = JSON.parse(body);
        sendJson(res, 200, {
          ok: true,
          data: { version: 9, files: 1, url: 'https://stale-base.somewhere.cloud', has_functions: false },
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const result = await run(['deploy', '--temporary', '--json'], {
      cwd: fixtureDir,
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });

    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal('base_version' in deployBody, false);
    assert.equal(deployBody.source, 'cli');
    assert.equal(readProject(fixtureDir).last_deploy.last_deployed_version, 3);
  });
});

test('promote writes the returned version to the linked project state', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-stale-promote-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-stale-promote-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir);
  const draftId = 'draft_11111111-1111-4111-8111-111111111111';
  const candidateReleaseId = 'rel_candidate_11111111';

  let promoteBody = null;
  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/promote') {
        promoteBody = JSON.parse(body);
        sendJson(res, 200, {
          ok: true,
          data: { version: 21, files_promoted: 2, has_functions: false },
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const result = await run(['promote', draftId, candidateReleaseId, '--yes', '--json'], {
      cwd: fixtureDir,
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });

    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(promoteBody.project_id, 'proj_stale_base');
    assert.equal(promoteBody.preview_session_id, draftId);
    assert.equal(promoteBody.preview_id, candidateReleaseId);
    const project = readProject(fixtureDir);
    assert.equal(project.last_deploy.project_id, 'proj_stale_base');
    assert.equal(project.last_deploy.last_deployed_version, 21);
    assert.ok(Number.isFinite(new Date(project.last_deploy.at).getTime()), 'promote state timestamp should be ISO-like');
  });
});

// --- Release-native CAS (STALE_RELEASE_BASE) — the live path base_version alone
// does NOT protect: the platform enforces staleness on the
// release-native deploy via base_release_id, returning 409 STALE_RELEASE_BASE.
// The CLI must anchor the release it last deployed and refuse when it moved.

test('stale-release-base refusal names live, what shipped it, the files, and pull as the one next step', () => {
  const rendered = formatStaleReleaseBaseExplanation({ changed_files: ['index.html', 'src/App.tsx'], active_version: 2, base_version: 1, active_release_source: 'mcp', active_release_id: 'rel_2' });
  assert.match(rendered, /Not deployed: live is newer than this folder\. Nothing was changed\./);
  assert.match(rendered, /Live is v2, deployed by an agent through the connector \(MCP\); this folder came from v1\./);
  assert.match(rendered, /Files that differ between v1 and live: index\.html, src\/App\.tsx\./);
  assert.match(rendered, /Next step: run `somewhere pull`/);
  assert.doesNotMatch(rendered, /another machine/);
  assert.match(rendered.split('\n').at(-1), /deploy --force.*overwrite or remove/);
  const attributed = formatStaleReleaseBaseExplanation({
    active_version: 2, base_version: 1, active_release_deployer: 'editor@example.com',
    active_release_created_at: new Date().toISOString(), active_release_note: 'Update the homepage',
  });
  assert.match(attributed, /deployed by editor@example\.com just now \(\d{4}-/);
  assert.match(attributed, /Update the homepage/);
  const own = formatStaleReleaseBaseExplanation({ changed_files: ['api/hello.ts'], active_version: 1, base_version: 2, active_release_activation: 'rollback', active_release_id: 'rel_1' }, false, { kind: 'rollback', release_id: 'rel_1' });
  assert.match(own, /Live is v1, put back by this folder's own `somewhere rollback`; this folder still holds v2\./);
  assert.match(own, /^Not deployed: live was moved to a different version than the one this folder came from\./);
  assert.match(own, /`somewhere restore 2`/);
  assert.doesNotMatch(own, /another machine|dashboard/);
  const other = formatStaleReleaseBaseExplanation({ active_version: 1, base_version: 2, active_release_activation: 'rollback', active_release_id: 'rel_1' }, false, { kind: 'rollback', release_id: 'rel_9' });
  assert.match(other, /Live is v1, put back by a rollback or restore/);
  assert.match(formatStaleReleaseBaseExplanation([], true), /no longer available to compare/);
  assert.match(formatBaseRequiredExplanation(), /no record of which published version its files came from/);
});

test('release-native mixed surface: deploy anchors base_release_id and a STALE_RELEASE_BASE is refused, never silently applied', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-relbase-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-relbase-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir);
  writeFixture(fixtureDir);

  const bodies = [];
  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        const parsed = JSON.parse(body);
        bodies.push(parsed);
        if (bodies.length === 1) {
          // First-ever deploy: no anchor yet, returns the release to anchor on.
          sendJson(res, 200, {
            ok: true,
            data: {
              version: 1,
              active_release_id: 'rel_first',
              files: 1,
              url: 'https://stale-base.somewhere.cloud',
              has_functions: false,
            },
          });
        } else {
          // Second deploy carried the anchor but the remote moved: refuse.
          sendJson(res, 409, {
            ok: false,
            error: 'STALE_RELEASE_BASE',
            message: `This deploy declares base release ${parsed.base_release_id}, but rel_second is production — another production update landed first. Nothing was changed.`,
            data: { base_release_id: parsed.base_release_id, active_release_id: 'rel_second' },
          });
        }
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const env = { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl };

    const first = await run(['deploy', '--json'], { cwd: fixtureDir, env });
    assert.equal(first.status, 0, `stdout:\n${first.stdout}\nstderr:\n${first.stderr}`);
    assert.equal('base_release_id' in bodies[0], false, 'first-ever deploy has no release to anchor on');
    const afterFirst = readProject(fixtureDir);
    assert.equal(afterFirst.last_deploy.last_deployed_version, 1);
    assert.equal(afterFirst.last_deploy.release_id, 'rel_first', 'deploy must persist the active_release_id');

    const second = await run(['deploy'], { cwd: fixtureDir, env });
    assert.equal(second.status, 1, `stdout:\n${second.stdout}\nstderr:\n${second.stderr}`);
    assert.equal(bodies[1].base_release_id, 'rel_first', 'second deploy must anchor on the last deployed release');
    assert.match(second.stderr, /Not deployed: live is newer than this folder/);
    assert.match(second.stderr, /Next step: run `somewhere pull`/);
    assert.doesNotMatch(second.stderr, /\[STALE_RELEASE_BASE/);
    // A refused deploy must not advance the saved state.
    assert.equal(readProject(fixtureDir).last_deploy.last_deployed_version, 1);
    assert.equal(readProject(fixtureDir).last_deploy.release_id, 'rel_first');
  });
});

test('deploy --force --yes omits base_release_id so the overwrite is auto-adopted', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-relbase-force-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-relbase-force-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir, {
    last_deploy: {
      project_id: 'proj_stale_base',
      last_deployed_version: 4,
      release_id: 'rel_old',
      at: '2026-07-07T09:00:00.000Z',
    },
  });
  writeFixture(fixtureDir);

  let deployBody = null;
  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        deployBody = JSON.parse(body);
        sendJson(res, 200, {
          ok: true,
          data: { version: 5, active_release_id: 'rel_forced', files: 1, url: 'https://stale-base.somewhere.cloud', has_functions: false },
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const env = { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl };
    const result = await run(['deploy', '--force', '--yes', '--json'], { cwd: fixtureDir, env });

    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(deployBody.force, true);
    assert.equal(deployBody.base_version, 4, 'base_version is still sent under --force');
    assert.equal('base_release_id' in deployBody, false, '--force must omit base_release_id so the server auto-adopts current');
    // A successful force deploy re-anchors on the new release.
    assert.equal(readProject(fixtureDir).last_deploy.release_id, 'rel_forced');
  });
});

test('a normal deploy anchors base_release_id from saved release_id', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-relbase-anchor-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-relbase-anchor-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir, {
    last_deploy: {
      project_id: 'proj_stale_base',
      last_deployed_version: 7,
      release_id: 'rel_anchor',
      at: '2026-07-07T09:00:00.000Z',
    },
  });
  writeFixture(fixtureDir);

  let deployBody = null;
  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        deployBody = JSON.parse(body);
        sendJson(res, 200, {
          ok: true,
          data: { version: 8, active_release_id: 'rel_next', files: 1, url: 'https://stale-base.somewhere.cloud', has_functions: false },
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const env = { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl };
    const result = await run(['deploy', '--json'], { cwd: fixtureDir, env });

    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(deployBody.base_release_id, 'rel_anchor');
    assert.equal(deployBody.base_version, 7);
    assert.equal(readProject(fixtureDir).last_deploy.release_id, 'rel_next');
  });
});

test('a plain (non-json) deploy also persists the release_id anchor', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-relbase-plain-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-relbase-plain-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir);
  writeFixture(fixtureDir);

  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        sendJson(res, 200, {
          ok: true,
          data: { project_id: 'proj_stale_base', version: 1, active_release_id: 'rel_plain', files: 1, url: 'https://stale-base.somewhere.cloud', has_functions: false },
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const env = { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl };
    const result = await run(['deploy'], { cwd: fixtureDir, env });
    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.match(result.stdout, /Project: proj_stale_base/);
    assert.equal(readProject(fixtureDir).last_deploy.release_id, 'rel_plain');
  });
});

test('pull persists active_release_id so the next deploy anchors base_release_id', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-relbase-pull-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-relbase-pull-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir, {
    last_deploy: {
      project_id: 'proj_stale_base',
      last_deployed_version: 7,
      release_id: 'rel_old',
      at: '2026-07-07T09:00:00.000Z',
    },
  });
  writeFixture(fixtureDir);

  let deployBody = null;
  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/v1/deploy/source') {
        sendJson(res, 200, {
          ok: true,
          data: {
            project_id: 'proj_stale_base',
            env: 'prod',
            version: 9,
            active_release_id: 'rel_pulled',
            static_files: { 'index.html': '<html><body>remote current</body></html>\n' },
            binary_files: {},
            functions: {},
            counts: { static_files: 1, binary_files: 0, functions: 0 },
          },
        });
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        deployBody = JSON.parse(body);
        sendJson(res, 200, {
          ok: true,
          data: { version: 10, active_release_id: 'rel_after_pull', files: 1, url: 'https://stale-base.somewhere.cloud', has_functions: false },
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const env = { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl };
    const pull = await run(['pull', '--force', '--json'], { cwd: fixtureDir, env });
    assert.equal(pull.status, 0, `stdout:\n${pull.stdout}\nstderr:\n${pull.stderr}`);
    assert.equal(readProject(fixtureDir).last_deploy.release_id, 'rel_pulled');

    const deploy = await run(['deploy', '--json'], { cwd: fixtureDir, env });
    assert.equal(deploy.status, 0, `stdout:\n${deploy.stdout}\nstderr:\n${deploy.stderr}`);
    assert.equal(deployBody.base_release_id, 'rel_pulled');
  });
});

// : the folder's recorded source base is what deploy sends —
// null (genesis) for a project created empty here — and a folder with no
// record is never given one from the server.
test('a project created empty here deploys from genesis and records the published release', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-genesis-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-genesis-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir, { source_base: { project_id: 'proj_stale_base', release_id: null, at: '2026-10-11T00:00:00.000Z' } });
  writeFixture(fixtureDir);
  const bodies = [];
  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        bodies.push(JSON.parse(body));
        sendJson(res, 200, { ok: true, data: { version: 1, active_release_id: 'rel_genesis_published', files: 1, url: 'https://stale-base.somewhere.cloud', has_functions: false } });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const env = { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl };
    const first = await run(['deploy', '--json'], { cwd: fixtureDir, env });
    assert.equal(first.status, 0, `stdout:\n${first.stdout}\nstderr:\n${first.stderr}`);
    assert.equal(bodies[0].base_release_id, null, 'genesis is sent explicitly as null');
    assert.equal(readProject(fixtureDir).source_base.release_id, 'rel_genesis_published');
    const second = await run(['deploy', '--json'], { cwd: fixtureDir, env });
    assert.equal(second.status, 0, `stdout:\n${second.stdout}\nstderr:\n${second.stderr}`);
    assert.equal(bodies[1].base_release_id, 'rel_genesis_published');
  });
});

test('a folder with no recorded base gets BASE_REQUIRED explained and nothing is fetched or retried', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-nobase-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-nobase-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir);
  writeFixture(fixtureDir);
  const requests = [];
  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      requests.push(`${req.method} ${req.url}`);
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        sendJson(res, 400, { ok: false, error: 'BASE_REQUIRED', message: 'A live deploy must say which source it was prepared from.', data: {} });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const env = { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl };
    const result = await run(['deploy'], { cwd: fixtureDir, env });
    assert.equal(result.status, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.match(result.stderr, /no record of which published version its files came from/);
    assert.match(result.stderr, /somewhere pull/);
    assert.deepEqual(requests.filter((r) => !r.startsWith('GET /v1/projects') && r !== 'POST /v1/deploy/prestart'), ['POST /v1/deploy'], 'one deploy request; no source/status read to manufacture a base');
    assert.equal(requests.filter((r) => r === 'POST /v1/deploy/prestart').length, 1, 'one prestart, which reads nothing');
    assert.equal(readProject(fixtureDir).source_base, undefined);
  });
});

test('promote does not advance the folder source base; the next deploy still names the version the folder came from', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-promote-base-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-promote-base-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir, { source_base: { project_id: 'proj_stale_base', release_id: 'rel_folder', at: '2026-10-11T00:00:00.000Z' } });
  writeFixture(fixtureDir);
  const deployBodies = [];
  await withServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/promote') {
        sendJson(res, 200, { ok: true, data: { version: 7, active_release_id: 'rel_promoted' } });
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        deployBodies.push(JSON.parse(body));
        sendJson(res, 409, { ok: false, error: 'STALE_RELEASE_BASE', message: 'moved', data: { changed_files: ['src/App.tsx'] } });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  }, async (apiUrl) => {
    const env = { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl };
    const promoted = await run(['promote', 'draft_dashboard', 'rel_preview', '--yes', '--json'], { cwd: fixtureDir, env });
    assert.equal(promoted.status, 0, `stdout:\n${promoted.stdout}\nstderr:\n${promoted.stderr}`);
    const after = readProject(fixtureDir);
    assert.equal(after.source_base.release_id, 'rel_folder', 'promote leaves the folder base alone');
    assert.equal(after.last_deploy.last_deployed_version, 7);
    assert.equal(after.last_deploy.release_id, undefined);
    const deployed = await run(['deploy'], { cwd: fixtureDir, env });
    assert.equal(deployed.status, 1);
    assert.equal(deployBodies[0].base_release_id, 'rel_folder');
    assert.match(deployed.stderr, /Files that differ between an earlier version and live: src\/App\.tsx\./);
  });
});

// ── Explicit --project (tsk_2807e024) ──
// An unlinked folder that names a LIVE target never claims its live release as base: the
// server refuses with BASE_REQUIRED, and the CLI names pull and --force. A project with no
// published source is deployed from genesis. A linked folder's recorded base wins; a link to
// a DIFFERENT project refuses. Full cases: deploy-no-implied-live-base.test.mjs.

function explicitProjectServer({ projectId = 'proj_explicit', active = 'rel_live_7', published = true, deployStatus = 200, deployAnswer, statusFails = false, projectFails = false } = {}) {
  const requests = [];
  const bodies = [];
  const handler = (req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      requests.push(`${req.method} ${req.url}`);
      if (req.method === 'GET' && req.url.startsWith('/v1/projects/')) {
        if (projectFails) { sendJson(res, 404, { ok: false, error: 'PROJECT_NOT_FOUND', message: 'Project not found.' }); return; }
        sendJson(res, 200, { ok: true, data: { id: projectId, name: 'explicit', subdomain: 'explicit-site', status: published ? 'deployed' : 'created' } });
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/v1/deploy/status')) {
        if (statusFails) { sendJson(res, 500, { ok: false, error: 'INTERNAL_ERROR', message: 'status unavailable' }); return; }
        sendJson(res, 200, { ok: true, data: { published, active_release_id: published ? active : null, prod_version: published ? 7 : null } });
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        bodies.push(JSON.parse(body));
        if (deployAnswer) { sendJson(res, deployStatus, deployAnswer); return; }
        sendJson(res, 200, { ok: true, data: { version: 8, files: 1, url: 'https://explicit-site.somewhere.site', has_functions: false, release_id: 'rel_live_8', active_release_id: 'rel_live_8' } });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: req.url });
    });
  };
  return { handler, requests, bodies };
}

test('explicit --project from an UNLINKED folder never declares a live release as its base', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-explicit-unlinked-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-explicit-unlinked-fixture-'));
  writeLogin(HOME);
  writeFixture(fixtureDir);
  const server = explicitProjectServer({
    deployStatus: 400,
    deployAnswer: { ok: false, error: 'BASE_REQUIRED', message: 'A live deploy must say which source it was prepared from.', data: {} },
  });
  await withServer(server.handler, async (apiUrl) => {
    const result = await run(['deploy', '--project', 'explicit-site'], {
      cwd: fixtureDir,
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });
    assert.equal(result.status, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(server.bodies.length, 1, 'exactly one deploy request; the refusal is not retried');
    assert.equal(server.bodies[0].project_id, 'proj_explicit', 'the ref is resolved to the canonical project id');
    assert.equal('base_release_id' in server.bodies[0], false, 'the live release is not claimed as this folder\'s base');
    assert.equal('force' in server.bodies[0], false, 'never forced');
    assert.match(result.stderr, /already live, and this folder has no record of deploying or pulling it/);
    assert.equal(existsSync(join(fixtureDir, '.somewhere.json')), false, 'an unlinked folder stays unlinked');
  });
});

test('explicit --project on a LINKED folder with a recorded base sends that base and does not re-read the live pointer', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-explicit-linked-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-explicit-linked-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir, {
    project_id: 'proj_explicit',
    name: 'explicit',
    subdomain: 'explicit-site',
    source_base: { project_id: 'proj_explicit', release_id: 'rel_recorded_5', at: '2026-10-23T10:00:00.000Z' },
  });
  writeFixture(fixtureDir);
  const server = explicitProjectServer();
  await withServer(server.handler, async (apiUrl) => {
    const result = await run(['deploy', '--project', 'explicit-site', '--json'], {
      cwd: fixtureDir,
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });
    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(server.bodies[0].base_release_id, 'rel_recorded_5', 'the folder\'s own recorded base is what the server checks');
    assert.equal(server.requests.includes('GET /v1/deploy/status?project_id=proj_explicit'), false, 'no live-pointer read when the folder already knows its base');
  });
});

test('explicit --project naming a DIFFERENT project than the folder link is refused before any upload', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-explicit-mismatch-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-explicit-mismatch-fixture-'));
  writeLogin(HOME);
  writeProject(fixtureDir, { project_id: 'proj_other', name: 'other', subdomain: 'other-site' });
  writeFixture(fixtureDir);
  const server = explicitProjectServer();
  await withServer(server.handler, async (apiUrl) => {
    const result = await run(['deploy', '--project', 'explicit-site'], {
      cwd: fixtureDir,
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });
    assert.equal(result.status, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.match(result.stderr, /linked to project proj_other/);
    assert.match(result.stderr, /names a different project \(proj_explicit\)/);
    assert.match(result.stderr, /NOT applied/);
    assert.equal(server.bodies.length, 0, 'nothing uploaded');
    assert.equal(readProject(fixtureDir).project_id, 'proj_other', 'the link is untouched');
  });
});

test('explicit --project whose live pointer cannot be read: the server decides, and BASE_REQUIRED names a terminating recovery', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-explicit-nostatus-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-explicit-nostatus-fixture-'));
  writeLogin(HOME);
  writeFixture(fixtureDir);
  const server = explicitProjectServer({
    statusFails: true,
    deployStatus: 400,
    deployAnswer: { ok: false, error: 'BASE_REQUIRED', message: 'A live deploy must say which source it was prepared from.', data: {} },
  });
  await withServer(server.handler, async (apiUrl) => {
    const result = await run(['deploy', '--project', 'explicit-site'], {
      cwd: fixtureDir,
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });
    assert.equal(result.status, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(server.bodies.length, 1);
    assert.equal('base_release_id' in server.bodies[0], false, 'no base is invented when the live pointer is unknown');
    assert.match(result.stderr, /somewhere pull explicit-site --out <fresh-folder>/);
    assert.match(result.stderr, /somewhere pull/);
    assert.match(result.stderr, /--force --yes/);
  });
});

test('explicit --project on a project with no published source declares the genesis base (null)', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-explicit-genesis-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-explicit-genesis-fixture-'));
  writeLogin(HOME);
  writeFixture(fixtureDir);
  const server = explicitProjectServer({ published: false });
  await withServer(server.handler, async (apiUrl) => {
    const result = await run(['deploy', '--project', 'explicit-site', '--json'], {
      cwd: fixtureDir,
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });
    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal('base_release_id' in server.bodies[0], true);
    assert.equal(server.bodies[0].base_release_id, null, 'an empty project is deployed from genesis, which the server fences too');
  });
});

test('explicit --project with --force --yes reads no live pointer and declares no base (unchanged overwrite path)', async () => {
  const HOME = mkdtempSync(join(tmpdir(), 'sw-explicit-force-home-'));
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-explicit-force-fixture-'));
  writeLogin(HOME);
  writeFixture(fixtureDir);
  const server = explicitProjectServer();
  await withServer(server.handler, async (apiUrl) => {
    const result = await run(['deploy', '--project', 'explicit-site', '--force', '--yes', '--json'], {
      cwd: fixtureDir,
      env: { HOME, SOMEWHERE_CONFIG_DIR: `${HOME}/.somewhere`, USERPROFILE: HOME, SOMEWHERE_API_URL: apiUrl },
    });
    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(server.bodies[0].force, true);
    assert.equal('base_release_id' in server.bodies[0], false);
  });
});

async function deployFixture(t, exercise) {
  const root = mkdtempSync(join(tmpdir(), 'sw-deploy-state-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const cwd = join(root, 'app');
  mkdirSync(cwd);
  writeLogin(root);
  writeProject(cwd);
  writeFixture(cwd);
  mkdirSync(join(cwd, 'api'));
  writeFileSync(join(cwd, 'api/read.ts'), 'export default () => new Response("pending");');
  const bodies = [];
  await withServer((req, res) => {
    let raw = '';
    req.on('data', chunk => {raw += chunk;});
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/v1/deploy') return sendJson(res, 404, {ok:false, error:'NOT_FOUND'});
      bodies.push(JSON.parse(raw));
      sendJson(res, 200, {ok:true, data:{version:bodies.length, release_id:'rel_' + bodies.length,
        project_id:'proj_stale_base', files:1, url:'https://stale-base.somewhere.site'}});
    });
  }, async url => {
    const env = { HOME: root, USERPROFILE: root, SOMEWHERE_CONFIG_DIR: join(root, '.somewhere'), SOMEWHERE_API_URL: url };
    await exercise(cwd, bodies, (...args) => run(['deploy', ...args], {cwd, env}));
  });
}

for (const scope of ['static', 'functions']) {
  test('a ' + scope + ' deploy cannot vouch for unsent edits on the next full deploy', async t => {
    await deployFixture(t, async (cwd, bodies, deploy) => {
      assert.equal((await deploy('--json')).status, 0);
      const local = scope === 'static' ? 'api/read.ts' : 'index.html';
      writeFileSync(join(cwd, local), scope === 'static' ? 'export default () => new Response("edited");' : '<p>edited</p>');
      const partial = await deploy('--scope', scope, '--json');
      assert.equal(partial.status, 0, partial.stdout);
      assert.equal(bodies[1].functions?.[local] ?? bodies[1].files[local], undefined);
      assert.equal(readProject(cwd).source_base.release_id, 'rel_2');
      const full = await deploy('--json');
      assert.equal(full.status, 0, full.stdout);
      assert.doesNotMatch(full.stderr, /No file changed/);
      assert.equal(bodies[2].base_release_id, 'rel_2');
      assert.match(bodies[2].functions?.[local] ?? bodies[2].files[local], /edited/);
      assert.match((await deploy('--json')).stderr, /No file changed/);
    });
  });
}

test('local diagnostics leave a single deploy JSON result, including an explicit override', {skip:process.platform === 'win32'}, async t => {
  await deployFixture(t, async (cwd, bodies, deploy) => {
    mkdirSync(join(cwd, 'node_modules/.bin'), {recursive:true});
    symlinkSync(join(repoRoot, 'node_modules/typescript/bin/tsc'), join(cwd, 'node_modules/.bin/tsc'));
    writeFileSync(join(cwd, 'tsconfig.json'), JSON.stringify({compilerOptions:{strict:true,skipLibCheck:true,types:[],target:'ES2022'},files:['main.ts']}));
    writeFileSync(join(cwd, 'main.ts'), 'export const n: number = "bad";');
    const refused = await deploy('--json');
    assert.equal(refused.status, 1);
    assert.equal(bodies.length, 0);
    const failure = JSON.parse(refused.stdout);
    assert.equal(failure.ok, false);
    assert.equal(failure.error, 'TYPECHECK_FAILED');
    assert.equal(failure.errors[0].code, 'TS2322');
    const human = await deploy();
    assert.equal(human.status, 1);
    assert.match(human.stdout + human.stderr, /TS2322/);
    assert.equal(bodies.length, 0);
    const allowed = await deploy('--json', '--allow-type-errors');
    assert.equal(allowed.status, 0);
    assert.notEqual(JSON.parse(allowed.stdout).ok, false);
    assert.match(allowed.stderr, /TS2322/);
    assert.equal(bodies.length, 1);
  });
});

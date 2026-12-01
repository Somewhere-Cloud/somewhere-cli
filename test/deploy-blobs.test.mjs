import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { uploadDeployBlobs } from '../dist/lib/deploy-blobs.js';
import { CliApiError } from '../dist/lib/client.js';
import { collectFiles, MAX_INLINE_DEPLOY_BYTES } from '../dist/lib/files.js';

const cli = fileURLToPath(new URL('../bin/somewhere.js', import.meta.url));
const projectId = 'swtest-unlisted-blob';

test('large deploy uploads missing files and small deploy keeps its request shape', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'deploy-blobs-'));
  const config = join(fixture, 'config');
  const app = join(fixture, 'app');
  mkdirSync(config);
  mkdirSync(join(app, 'public'), { recursive: true });
  writeFileSync(join(config, 'config.json'), JSON.stringify({ token: 'smt_fixture', user: { email: 'fixture@example.com' } }));
  writeFileSync(join(app, '.somewhere.json'), JSON.stringify({ project_id: projectId }));
  writeFileSync(join(app, 'index.html'), '<!doctype html><title>Static fixture</title>');
  const calls = [];
  const objects = new Map();
  let enabled = true;
  let handlerError, standaloneDigest;
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const path = new URL(req.url, 'http://localhost').pathname;
      calls.push(path);
      let data = {};
      if (path === '/v1/deploy/blobs/check') {
        if (!enabled) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'DEPLOY_BLOBS_DISABLED',
            message: 'Large static uploads are unavailable. Deploy up to 20 MiB of inline files or serve large assets from file storage.' }));
        }
        const body = JSON.parse(bytes);
        assert.equal(body.project_id, projectId);
        assert.equal(body.upload_grants, true);
        const missing = body.files.map(file => file.sha256).filter(hash => !objects.has(hash));
        data = { missing, upload_grant: { project_id: projectId, proofs: Object.fromEntries(missing.map(hash => [hash, 'grant-' + hash])) } };
      } else if (path.startsWith('/v1/deploy/blobs/')) {
        const hash = path.split('/').at(-1);
        assert.equal(req.headers['x-sw-deploy-upload-grant'], 'grant-' + hash);
        assert.equal(Number(req.headers['content-length']), bytes.length);
        assert.equal(createHash('sha256').update(bytes).digest('hex'), hash);
        objects.set(hash, bytes);
      } else if (path === '/standalone.bin') {
        return res.end(objects.get(standaloneDigest));
      } else if (path === '/v1/deploy') {
        const body = JSON.parse(bytes);
        assert.match(body.files['index.html'], /Static fixture/);
        if (body.blob_files?.['public/standalone.bin']) standaloneDigest = body.blob_files['public/standalone.bin'].slice(7);
        assert.equal(body.binary_files, undefined);
        for (const digest of Object.values(body.blob_files ?? {})) assert.ok(objects.has(digest.slice(7)));
        data = { version: 1, url: 'https://fixture.somewhere.site', has_functions: false };
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, data }));
    } catch (error) {
      handlerError = error;
      res.writeHead(500).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  async function deploy(expectedExit = 0, entrypoint = cli) {
    calls.length = 0;
    const started = performance.now();
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [entrypoint, 'deploy', '--json', '--timing'], {
        cwd: app,
        env: {
          ...process.env, CI: '1', SOMEWHERE_CONFIG_DIR: config, SOMEWHERE_NO_NOTIFICATIONS: '1',
          SOMEWHERE_API_URL: `http://127.0.0.1:${server.address().port}/v1`,
        },
      });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', status => resolve({ status, stdout, stderr }));
    });
    assert.ifError(handlerError);
    assert.equal(result.status, expectedExit, `${result.stdout}\n${result.stderr}`);
    return { ...result, ms: Math.round(performance.now() - started) };
  }
  try {
    const baselineCli = process.env.SWTEST_DEPLOY_BASELINE_CLI;
    const runs = baselineCli ? 5 : 1;
    for (let i = 0; i < runs; i++) {
      const baseline = await deploy(0, baselineCli);
      const inlineCalls = [...calls].sort();
      const small = await deploy();
      assert.deepEqual([...calls].sort(), inlineCalls);
      assert.equal(calls.filter(path => path === '/v1/deploy').length, 1);
      assert.ok(calls.every(path => !path.startsWith('/v1/deploy/blobs/')));
      assert.doesNotMatch(small.stderr, /Static file timings/);
      console.log(`Small CLI deploy: baseline ${baseline.ms} ms, candidate ${small.ms} ms.`);
    }

    const pageStart = '<!doctype html><title>Static fixture</title><!--';
    const page = pageStart.padEnd(7 * 1024 * 1024 - 3, 'x') + '-->';
    writeFileSync(join(app, 'index.html'), page);
    await deploy();
    assert.ok(calls.every(path => !path.startsWith('/v1/deploy/blobs/')));
    writeFileSync(join(app, 'index.html'), '<!doctype html><title>Static fixture</title>');

    const standalone = Buffer.alloc(7 * 1024 * 1024, 69);
    writeFileSync(join(app, 'public/standalone.bin'), standalone);
    enabled = false;
    const off = await deploy(1);
    assert.match(off.stdout, /DEPLOY_BLOBS_DISABLED/);
    assert.match(off.stdout, /20 MiB.*file storage/);
    assert.ok(!calls.includes('/v1/deploy'));
    enabled = true;
    await deploy();
    const served = await fetch(`http://127.0.0.1:${server.address().port}/standalone.bin`);
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), standalone);

    mkdirSync(join(app, 'src'));
    writeFileSync(join(app, 'src/Player.tsx'), 'export default function Player() { return <video src="/hero.mp4" />; }');
    writeFileSync(join(app, 'public/hero.mp4'), Buffer.alloc(24 * 1024 * 1024));
    for (let index = 0; index < 3000; index++) {
      const bytes = Buffer.alloc(index < 2736 ? 12583 : 12582);
      bytes.writeUInt32LE(index);
      writeFileSync(join(app, `public/${index}.dat`), bytes);
    }
    const first = await deploy();
    assert.equal(calls.filter(path => path === '/v1/deploy/blobs/check').length, 1);
    assert.equal(objects.size, 3002);
    assert.equal(JSON.parse(first.stdout).uploaded.static_files.length, 3004);
    assert.match(first.stderr, /Uploading 3001 of 3002/);
    assert.match(first.stderr, /Static file timings .* hash \d+, check \d+, upload \d+/);
    writeFileSync(join(app, 'public/1.dat'), 'replacement');
    const redeploy = await deploy();
    assert.match(redeploy.stderr, /Uploading 1 of 3002/);
    assert.equal(objects.size, 3003);
    console.log(`Large CLI deploy: first ${first.ms} ms, one-file redeploy ${redeploy.ms} ms.`);

    writeFileSync(join(app, 'public/too-large.mp4'), Buffer.alloc(26 * 1024 * 1024));
    const refused = await deploy(1);
    assert.match(refused.stdout, /too-large\.mp4.*25 MiB/);
    assert.equal(calls.length, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('keeps resolved module and CSS assets inline while hashing runtime URLs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-blob-imports-'));
  try {
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, 'public'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Assets</title>');
    writeFileSync(join(dir, 'src/Player.tsx'), `
      import icon from './logo.svg';
      export const Player = () => <video src="/hero.mp4" poster="/logo.svg" />;
    ` + ' '.repeat(6 * 1024 * 1024));
    writeFileSync(join(dir, 'src/site.css'), '.logo { background: url(./pattern.png); }');
    writeFileSync(join(dir, 'src/logo.svg'), '<svg/>');
    writeFileSync(join(dir, 'src/pattern.png'), Buffer.from([1]));
    writeFileSync(join(dir, 'public/logo.svg'), '<svg/>');
    writeFileSync(join(dir, 'public/hero.mp4'), Buffer.alloc(12 * 1024 * 1024));
    const files = collectFiles(dir, { deployBlobs: true, inlineFileLimitBytes: MAX_INLINE_DEPLOY_BYTES });
    assert.deepEqual(files.oversize, []);
    assert.deepEqual([...files.blobs.keys()].sort(), ['public/hero.mp4', 'public/logo.svg']);
    assert.ok(files.files['src/logo.svg']);
    assert.ok(files.binaryFiles['src/pattern.png']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('uploads retry 503, 429 and an interrupted connection; exhausted files are named', async () => {
  const hashes = { 'public/a.dat': 'a'.repeat(64), 'public/b.dat': 'b'.repeat(64) };
  const paths = new Map(Object.keys(hashes).map(path => [path, 8]));
  const attempts = new Map();
  const response = (status, data) => Response.json(data, { status });
  const client = {
    async call() {
      return { missing: Object.values(hashes), upload_grant: { project_id: projectId, proofs: Object.fromEntries(Object.values(hashes).map(hash => [hash, 'proof-' + hash])) } };
    },
    async callStream(method, path, _body, options) {
      assert.equal(method, 'PUT');
      const digest = path.split('/').at(-1).split('?')[0];
      assert.equal(options.headers['x-sw-deploy-upload-grant'], 'proof-' + digest);
      const attempt = (attempts.get(digest) ?? 0) + 1;
      attempts.set(digest, attempt);
      if (digest === hashes['public/a.dat'] && attempt === 1) return response(429, { error: 'RATE_LIMITED', message: 'Retry' });
      if (digest === hashes['public/a.dat'] && attempt === 2) throw new CliApiError('NETWORK_ERROR', 'Connection interrupted', 0);
      if (digest === hashes['public/a.dat']) return response(200, { ok: true });
      return response(503, { error: 'TEMPORARY_FAILURE', message: 'Retry' });
    },
  };
  await assert.rejects(uploadDeployBlobs(client, '/unused', projectId, paths, hashes), error => {
    assert.match(error.message, /Nothing was published/);
    assert.match(error.message, /public\/b\.dat/);
    assert.doesNotMatch(error.message, /public\/a\.dat/);
    return true;
  });
  assert.deepEqual([...attempts.values()], [3, 3]);
});

test('repeated transient refusals shrink the live PUT window', async () => {
  const files = Array.from({ length: 64 }, (_, i) => [`public/${i}.dat`, i.toString(16).padStart(64, '0')]);
  const missing = files.map(([, hash]) => hash);
  const paths = new Map(files.map(([path]) => [path, 8]));
  let active = 0, started = 0, initialPeak = 0, laterPeak = 0;
  const client = {
    async call() {
      return { missing, upload_grant: { project_id: projectId, proofs: Object.fromEntries(missing.map(hash => [hash, 'proof'])) } };
    },
    async callStream() {
      const ordinal = started++;
      active++;
      initialPeak = Math.max(initialPeak, active);
      if (ordinal >= 32) laterPeak = Math.max(laterPeak, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return ordinal < 2 ? Response.json({ error: 'TEMPORARY_FAILURE' }, { status: 503 }) : Response.json({ ok: true });
    },
  };
  await uploadDeployBlobs(client, '/unused', projectId, paths, Object.fromEntries(files));
  assert.equal(started, 66);
  assert.equal(initialPeak, 32);
  assert.ok(laterPeak <= 16, `later PUTs peaked at ${laterPeak}`);
});

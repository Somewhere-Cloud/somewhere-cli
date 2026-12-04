import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `somewhere api --raw` printed a PNG through text decoding: its first byte 0x89 came out as
// ef bf bd and a newline was appended, so the saved file was not an image.

const distIndex = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x80, 0x01]);

test('api --raw writes a binary answer byte for byte, and a text answer unchanged', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/v1/render/screenshot') { res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG); return; }
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end('-- dump\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const home = mkdtempSync(join(tmpdir(), 'sw-raw-bytes-'));
  mkdirSync(join(home, '.somewhere'), { recursive: true });
  writeFileSync(join(home, '.somewhere', 'config.json'), JSON.stringify({ token: 'smt_raw_test', user: { email: 'raw@example.com' } }) + '\n');
  const env = { ...process.env, HOME: home, SOMEWHERE_CONFIG_DIR: join(home, '.somewhere'), SOMEWHERE_API_URL: `http://127.0.0.1:${server.address().port}/v1`, SOMEWHERE_MCP_URL: 'http://127.0.0.1:1/mcp', CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1' };
  const run = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [distIndex, ...args], { cwd: home, env });
    const out = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.on('close', (status) => resolve({ status, stdout: Buffer.concat(out) }));
  });
  try {
    const image = await run(['api', '--raw', 'POST', '/v1/render/screenshot', '--data', '{"html":"<h1>x</h1>"}']);
    assert.equal(image.status, 0);
    assert.deepEqual(image.stdout, PNG);
    const text = await run(['api', '--raw', 'GET', '/v1/db/dump']);
    assert.equal(text.stdout.toString(), '-- dump\n');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

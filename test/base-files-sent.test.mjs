import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { hashFiles, hashSent } from '../dist/lib/base-files.js';
import { collectFiles } from '../dist/lib/files.js';

// The preview record hashes the content a request carries. For an unchanged
// folder that must equal the hash of every published file on disk, whichever
// part of the request holds it.
test('every published file has its sent content hashed, and an oversize file is not published', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-hash-sent-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = {
    'index.html': '\ufeff<h1>with a byte order mark</h1>\r\n',
    'public/empty.txt': '',
    'public/dot.png': Buffer.from([0x89, 0x50, 0xff]),
    'public/latin1.txt': Buffer.from([0x63, 0x61, 0x66, 0xe9]), // a text type that is not UTF-8 is sent as bytes
    'api/hello.ts': 'export default 1;\n',
    // One request key, two sources: the function drops its folder.
    'data/list.csv': Buffer.from([0xe9, 0x0a]),
    'functions/data/list.csv': 'a,b\n',
    'public/large.json': 'x'.repeat(5 * 1024 * 1024 + 1),
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  const collected = collectFiles(dir);
  assert.deepEqual([...collected.published].sort(), Object.keys(files).filter((path) => path !== 'public/large.json').sort());
  assert.deepEqual(collected.oversize.map((entry) => entry.path), ['public/large.json']);
  assert.deepEqual(hashSent(collected, collected.published), hashFiles(dir, collected.published));
});

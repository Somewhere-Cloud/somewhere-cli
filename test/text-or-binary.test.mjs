// What a deploy sends as text and what as bytes (tsk_f8e122bc). A file goes as text only when its type is on the short
// text list (TEXT_EXTS, the types the platform reads as text) AND its bytes decode as UTF-8; everything else goes as
// binary. A .bin of plain text used to go as text and was refused by the platform (BINARY_IN_TEXT_FIELD).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyKey, collectFiles, isTextPath } from '../dist/lib/files.js';

const scratch = () => mkdtempSync(join(process.env.TMPDIR || '.', 'text-or-binary-'));

test('a type the CLI does not know goes as binary, even when its bytes are text', () => {
  for (const path of ['downloads/update.bin', 'media/scan.tif', 'media/song.flac', 'archive/site.7z', 'models/net.onnx', 'downloads/guide.docx']) {
    assert.equal(classifyKey(path).kind, 'binary', path);
  }
  const dir = scratch();
  mkdirSync(join(dir, 'downloads'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><a href="/downloads/update.bin">update</a>');
  writeFileSync(join(dir, 'downloads/update.bin'), 'firmware-v1\n');
  const out = collectFiles(dir);
  assert.equal(out.files['downloads/update.bin'], undefined);
  assert.equal(Buffer.from(out.binaryFiles['downloads/update.bin'], 'base64').toString('utf8'), 'firmware-v1\n');
});

test('text types go as text when they decode as UTF-8, and as binary when they do not', () => {
  for (const path of ['src/App.tsx', 'api-client.ts', 'db/schema.ts', 'styles/site.css', 'index.html', 'about.txt', 'data/rows.csv', 'icon.svg', 'package.json', 'feed.xml', 'notes/readme.md']) {
    assert.equal(isTextPath(path), true, path);
    assert.equal(classifyKey(path).kind, 'static', path);
  }
  const dir = scratch();
  writeFileSync(join(dir, 'index.html'), '<!doctype html><script src="/chunk.js"></script><a href="/latin1.txt">x</a>');
  writeFileSync(join(dir, 'chunk.js'), 'const mark = "shown as � here";\n');
  writeFileSync(join(dir, 'latin1.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  const out = collectFiles(dir);
  assert.equal(out.files['chunk.js'], 'const mark = "shown as � here";\n', 'a literal U+FFFD is valid text');
  assert.equal(out.files['latin1.txt'], undefined);
  assert.deepEqual([...Buffer.from(out.binaryFiles['latin1.txt'], 'base64')], [0x63, 0x61, 0x66, 0xe9]);
});

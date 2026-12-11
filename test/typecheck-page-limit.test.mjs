// somewhere typecheck names the 100-row rule on every generated table list() whose literal limit is out of range,
// whatever the table's access rule or key type. The diagnostics are the real ones: this schema's generated types,
// checked by the TypeScript in this repository (no fetch), then read by the CLI's own parser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { explainPageLimit, PAGE_LIMIT_EXPLANATION, runTypecheck } from '../dist/lib/typecheck.js';

const tscBin = createRequire(import.meta.url).resolve('typescript/bin/tsc');
const compiler = (args, projectDir) => new Promise((resolve) => {
  const child = spawn(process.execPath, [tscBin, ...args], { cwd: projectDir });
  let stdout = ''; let out = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; out += chunk; });
  child.stderr.on('data', (chunk) => { out += chunk; });
  child.on('close', (code) => resolve({ code, timedOut: false, stdout, out }));
});

// One table per access rule and key type the generated list() options differ by.
const SCHEMA = `import { group } from 'somewhere/db';
export default schema({
  owned: table({ id: id(), title: text() }, { scope: owner(), client: { read: true } }),
  board: table({ id: id(), title: text() }, { scope: shared(), client: { read: true } }),
  trips: table({ id: id(), group_id: text(), title: text() }, { scope: group(), client: { read: true } }),
  posts: table({ id: id(), title: text(), published: boolean() }, { scope: owner(), client: { read: ['id', 'title'], publicRead: { where: { published: true } } } }),
  counters: table({ id: id({ uuid: false }), title: text() }, { scope: owner(), client: { read: true } }),
  tallies: table({ id: id({ uuid: false }), title: text() }, { scope: shared(), client: { read: true } }),
});`;
// [what it is, the call, whether the error is about the page limit]
const CALLS = [
  ['an owner table', 'data.owned.list({ limit: 500 });', true],
  ['an owner table, with can', 'data.owned.list({ limit: 500, can: true });', true],
  ['a shared table', 'data.board.list({ limit: 500 });', true],
  ['a group table', 'data.trips.list({ limit: 101 });', true],
  ['a publicRead table', 'data.posts.list({ limit: 0 });', true],
  ['an integer-key owner table', 'data.counters.list({ limit: 500 });', true],
  ['an integer-key shared table', 'data.tallies.list({ limit: 500, after: 3 });', true],
  ['a filter on an unknown column', 'data.board.list({ limit: 25, where: { nope: 1 } });', false],
  ['a misspelled option', 'data.board.list({ limt: 25 });', false],
];

test('every generated table list() with an out-of-range limit gets the 100-row rule; other overload errors do not', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cli-page-limit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'src')); mkdirSync(join(root, 'db'));
  writeFileSync(join(root, 'db/schema.ts'), SCHEMA);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'private-page-limit-fixture', private: true }));
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: false, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler' }, include: ['src'] }));
  writeFileSync(join(root, 'src/main.ts'), `import { data } from 'somewhere:data';\n${CALLS.map(([, call]) => call).join('\n')}\n`);

  const result = await runTypecheck(root, { installTypePackages: false, compiler });
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors.map((error) => `${error.file}:${error.line}:${error.code}`),
    CALLS.map((_, index) => `src/main.ts:${index + 2}:TS2769`), result.raw);
  // tsc says the same for each of them: the overload with `limit?: undefined`, then a number that is not assignable.
  assert.match(result.raw, /limit\?: undefined; after\?: string \| undefined;/);
  assert.match(result.raw, /limit\?: undefined; after\?: number \| undefined;/);
  for (const [index, [what, call, aboutLimit]] of CALLS.entries()) {
    const { message } = result.errors[index];
    assert.equal(message.split(PAGE_LIMIT_EXPLANATION).length - 1, aboutLimit ? 1 : 0,
      `${what} (${call}) ${aboutLimit ? 'must name the 100-row rule once' : 'is not about the page limit'}: ${message}`);
  }
});

test('an overload that forbids limit on a call that is not a data list is left alone', () => {
  const detail = "    Type 'number' is not assignable to type 'undefined'.";
  const lookup = "  Overload 1 of 2, '(options: { emails: readonly string[]; limit?: undefined; cursor?: undefined; }): Promise<...>', gave the following error.";
  assert.equal(explainPageLimit('No overload matches this call.', lookup, detail), 'No overload matches this call.');
});

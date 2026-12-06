// runTypecheck can be handed a compiler that runs TypeScript in the caller's process instead of spawning tsc.
// The file list, the generated data declaration, the overlay config and the parsing of the output stay the
// CLI's own; the compiler only answers the two tsc runs (--showConfig, then the check).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTypecheck } from '../dist/lib/typecheck.js';

const TSCONFIG = JSON.stringify({ compilerOptions: { strict: true, noEmit: true, module: 'ESNext', moduleResolution: 'Bundler', target: 'ES2022', skipLibCheck: true }, include: ['src', 'api', 'db'] });

test('a supplied compiler answers both tsc runs and its diagnostics become the result', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sw-typecheck-compiler-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'tsconfig.json'), TSCONFIG);
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/main.ts'), 'export const n: string = 1;\n');

  const calls = [];
  const compiler = async (args, projectDir) => {
    assert.equal(projectDir, root);
    calls.push(args);
    if (args.includes('--showConfig')) {
      return { code: 0, timedOut: false, stdout: JSON.stringify({ compilerOptions: {}, files: ['./src/main.ts'] }), out: '' };
    }
    const overlay = JSON.parse(readFileSync(join(projectDir, args[1]), 'utf8'));
    calls.push(overlay.files);
    const out = "src/main.ts(1,14): error TS2322: Type 'number' is not assignable to type 'string'.\n";
    return { code: 2, timedOut: false, stdout: out, out };
  };
  const result = await runTypecheck(root, { installTypePackages: false, compiler });

  assert.deepEqual(calls[0], ['--project', 'tsconfig.json', '--showConfig']);
  assert.match(calls[1][1], /^\.__somewhere_typecheck_[0-9a-f-]+\.json$/);
  assert.deepEqual(calls[1].slice(0, 1).concat(calls[1].slice(2)), ['--project', '--noEmit', '--pretty', 'false']);
  assert.ok(calls[2].includes('./src/main.ts') && calls[2].includes('src/__somewhere_data.d.ts'), JSON.stringify(calls[2]));
  assert.equal(existsSync(join(root, calls[1][1])), false, 'the overlay config is removed after the check');
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors.map((e) => `${e.file}:${e.line}:${e.code}`), ['src/main.ts:1:TS2322']);
});

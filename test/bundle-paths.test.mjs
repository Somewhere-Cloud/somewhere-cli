import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// The bundle names every module by its path inside this package, wherever the package sits. The isolated test tree
// (scripts/test-isolated.mjs) links node_modules back to the checkout; when the build resolved that link, every module
// label and source-map entry carried the checkout's relative path, the tree's pack measured bytes that never ship,
// and its size depended on the directory name.
const root = fileURLToPath(new URL('../', import.meta.url));
const bundle = join(root, 'dist/lib/bundle.js');

test('the bundle names no module by a path that leaves the package', () => {
  const labels = readFileSync(bundle, 'utf8').match(/^\/\/ (?:\.\.\/|\/)\S*\.(?:[cm]?js|tsx?|json)$/gm) ?? [];
  assert.deepEqual(labels.slice(0, 3), [], `${labels.length} module labels leave the package`);
});

test('every source-map entry stays inside the package', () => {
  const { sources } = JSON.parse(readFileSync(bundle + '.map', 'utf8'));
  const outside = sources.filter((source) => isAbsolute(source) || relative(root, resolve(dirname(bundle), source)).startsWith('..'));
  assert.deepEqual(outside.slice(0, 3), [], `${outside.length} of ${sources.length} source-map entries leave the package`);
});

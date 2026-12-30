import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// The bundle names every module by its path inside this package, wherever the package sits. The isolated test tree
// (scripts/test-isolated.mjs) links node_modules back to the checkout; when the build resolved that link, every module
// label carried the checkout's relative path, the tree's pack measured bytes that never ship,
// and its size depended on the directory name.
const root = fileURLToPath(new URL('../', import.meta.url));
const bundle = join(root, 'dist/lib/bundle.js');

test('the bundle names no module by a path that leaves the package', () => {
  const labels = readFileSync(bundle, 'utf8').match(/^\/\/ (?:\.\.\/|\/)\S*\.(?:[cm]?js|tsx?|json)$/gm) ?? [];
  assert.deepEqual(labels.slice(0, 3), [], `${labels.length} module labels leave the package`);
});

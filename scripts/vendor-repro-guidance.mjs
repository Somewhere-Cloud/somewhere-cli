#!/usr/bin/env node
import { publicProjection, assertBehaviorParity, assertPublicPackage } from './public-projection.mjs';
// Compare the deterministic public projection of the selected source.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [sourceRoot, mode] = process.argv.slice(2);
if (!sourceRoot || (mode && mode !== '--check')) throw new Error('Usage: node scripts/vendor-repro-guidance.mjs <platform-source> [--check]');
const root = resolve(sourceRoot);
const SOURCE = 'shared/repro-guidance.ts';
const raw = readFileSync(join(root, SOURCE), 'utf8');
const text = publicProjection(raw);
assertBehaviorParity(raw, text);
if (mode === '--check') assertBehaviorParity(raw, readFileSync(join(import.meta.dirname, '../src/lib/vendor/repro-guidance.ts'), 'utf8'));
const sha256 = createHash('sha256').update(text).digest('hex');
const dest = join(import.meta.dirname, '..', 'src/lib/vendor');
const manifest = JSON.stringify({ sha256 }, null, 2) + '\n';
// Project only the names from the platform's public API reference. Unknown
// commands can suggest a public tool without sending the typo to a server.
const publicTools = JSON.parse(readFileSync(join(root, 'docs/mcp-api-reference/tools.json'), 'utf8'));
const publicToolNames = [...new Set(publicTools.map(({ name }) => name))].sort();
if (!publicToolNames.length || publicToolNames.some(name => typeof name !== 'string' || !/^[a-z][a-z0-9_]*$/.test(name))) {
  throw new Error('The public MCP API reference has invalid tool names.');
}
const namesPath = join(dest, 'public-tool-names.generated.ts');
const namesText = '// Generated from the platform public MCP API reference by scripts/vendor-repro-guidance.mjs.\n'
  + `export const PUBLIC_TOOL_NAMES: ReadonlySet<string> = new Set(${JSON.stringify(publicToolNames, null, 2)});\n`;
if (mode === '--check') {
  if (readFileSync(namesPath, 'utf8') !== namesText) throw new Error('Public tool names are stale; re-vendor them.');
  if (readFileSync(join(dest, 'repro-guidance.ts'), 'utf8') !== text) throw new Error('src/lib/vendor/repro-guidance.ts differs from the platform source; re-vendor it.');
  const pinned = JSON.parse(readFileSync(join(dest, 'REPRO-GUIDANCE-VENDOR.json'), 'utf8'));
  if (Object.keys(pinned).join() !== 'sha256' || pinned.sha256 !== sha256) throw new Error('REPRO-GUIDANCE-VENDOR.json sha256 is stale; re-vendor it.');
} else {
  writeFileSync(namesPath, namesText);
  writeFileSync(join(dest, 'repro-guidance.ts'), text);
  writeFileSync(join(dest, 'REPRO-GUIDANCE-VENDOR.json'), manifest);
}
console.log(`Repro guidance ${mode === '--check' ? 'parity verified' : 'vendored'}: ${sha256}`);
if (mode === '--check') assertPublicPackage(join(import.meta.dirname, '..'));

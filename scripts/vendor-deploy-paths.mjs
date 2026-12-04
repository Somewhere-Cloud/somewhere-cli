#!/usr/bin/env node
import { publicProjection, assertBehaviorParity, assertPublicPackage } from './public-projection.mjs';
// Compare the deterministic public projection of the selected source.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const sourceRoot = args.find((arg) => !arg.startsWith('--'));
const check = args.includes('--check');
const rev = args.find((arg) => arg.startsWith('--rev='))?.slice('--rev='.length) ?? 'HEAD';
if (!sourceRoot || args.some((arg) => arg.startsWith('--') && arg !== '--check' && !arg.startsWith('--rev='))) {
  throw new Error('Usage: node scripts/vendor-deploy-paths.mjs <platform-source> [--rev=<commit>] [--check]');
}
const root = resolve(sourceRoot);
const SOURCE = 'worker/src/utils/deploy-paths.ts';
const commit = execFileSync('git', ['-C', root, 'rev-parse', `${rev}^{commit}`], { encoding: 'utf8' }).trim();
const raw = execFileSync('git', ['-C', root, 'show', `${commit}:${SOURCE}`], { encoding: 'utf8' });
const text = publicProjection(raw);
assertBehaviorParity(raw, text);
if (check) assertBehaviorParity(raw, readFileSync(join(import.meta.dirname, '../src/lib/vendor/deploy-paths.ts'), 'utf8'));
const sha256 = createHash('sha256').update(text).digest('hex');
const dest = join(import.meta.dirname, '..', 'src/lib/vendor');
if (check) {
  if (readFileSync(join(dest, 'deploy-paths.ts'), 'utf8') !== text) throw new Error(`src/lib/vendor/deploy-paths.ts differs from ${SOURCE} at ${commit}; re-vendor it.`);
  const pinned = JSON.parse(readFileSync(join(dest, 'DEPLOY-PATHS-VENDOR.json'), 'utf8'));
  if (Object.keys(pinned).join() !== 'sha256' || pinned.sha256 !== sha256) throw new Error('DEPLOY-PATHS-VENDOR.json sha256 is stale; re-vendor it.');
} else {
  writeFileSync(join(dest, 'deploy-paths.ts'), text);
  writeFileSync(join(dest, 'DEPLOY-PATHS-VENDOR.json'), JSON.stringify({ sha256 }, null, 2) + '\n');
}
const protectedSource = 'worker/src/utils/deploy-protected-files.ts';
const protectedRaw = execFileSync('git', ['-C', root, 'show', `${commit}:${protectedSource}`], { encoding: 'utf8' });
const protectedText = '// Vendored from the platform worker deploy-protected-files.ts.\n'
  + publicProjection(protectedRaw).replace(/\n{3,}/g, '\n\n').trimStart();
assertBehaviorParity(protectedRaw, protectedText, 'deploy-protected-files.ts');
const protectedDest = join(dest, 'deploy-protected-files.ts');
if (check) {
  if (readFileSync(protectedDest, 'utf8') !== protectedText) throw new Error(`${protectedDest} differs from ${protectedSource} at ${commit}; re-vendor it.`);
} else {
  writeFileSync(protectedDest, protectedText);
}
const serveGuardSource = 'shared/serve-guard.ts';
const serveGuardRaw = execFileSync('git', ['-C', root, 'show', `${commit}:${serveGuardSource}`], { encoding: 'utf8' });
const serveGuardText = publicProjection(serveGuardRaw);
assertBehaviorParity(serveGuardRaw, serveGuardText, 'serve-guard.ts');
const serveGuardDest = join(dest, 'serve-guard.ts');
if (check) {
  if (readFileSync(serveGuardDest, 'utf8') !== serveGuardText) throw new Error(`${serveGuardDest} differs from ${serveGuardSource} at ${commit}; re-vendor it.`);
} else {
  writeFileSync(serveGuardDest, serveGuardText);
}
console.log(`Deploy path policy ${check ? 'parity verified' : 'vendored'}: ${sha256}`);
if (check) assertPublicPackage(join(import.meta.dirname, '..'));

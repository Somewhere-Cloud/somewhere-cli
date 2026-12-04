#!/usr/bin/env node
// Regenerate AGENT_WORKFLOW in src/lib/init-agent-guide.ts from the project variant of the platform's
// docs/agent-workflow.md, the one source of the workflow text. --check refuses a copy that differs.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [sourceRoot, mode] = process.argv.slice(2);
if (!sourceRoot || (mode && mode !== '--check')) throw new Error('Usage: node scripts/vendor-agent-workflow.mjs <platform-source> [--check]');
const source = readFileSync(join(resolve(sourceRoot), 'docs/agent-workflow.md'), 'utf8');
const begin = '<!-- BEGIN AGENT WORKFLOW VARIANT project -->';
const end = '<!-- END AGENT WORKFLOW VARIANT project -->';
const start = source.indexOf(begin);
const stop = source.indexOf(end);
if (start < 0 || stop < start) throw new Error('docs/agent-workflow.md has no project variant');
const workflow = `${source.slice(start + begin.length, stop).trim()}\n`;

const guidePath = join(import.meta.dirname, '../src/lib/init-agent-guide.ts');
const guide = readFileSync(guidePath, 'utf8');
const literal = /export const AGENT_WORKFLOW = `(?:[^`\\]|\\.)*`;/s;
if (!literal.test(guide)) throw new Error('init-agent-guide.ts has no AGENT_WORKFLOW template literal');
const escaped = workflow.replace(/[\\`]/g, (c) => `\\${c}`).replace(/\$\{/g, '\\${');
const next = guide.replace(literal, () => `export const AGENT_WORKFLOW = \`${escaped}\`;`);
if (mode === '--check') {
  if (next !== guide) throw new Error('src/lib/init-agent-guide.ts AGENT_WORKFLOW differs from the platform source; re-vendor it.');
} else {
  writeFileSync(guidePath, next);
}
console.log(`Agent workflow ${mode === '--check' ? 'matches' : 'vendored from'} ${sourceRoot}/docs/agent-workflow.md`);

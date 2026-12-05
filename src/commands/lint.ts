import { publicContractVerdict } from '../lib/platform-contract.js';
import { Command } from 'commander';
import { resolve } from 'node:path';
import { lintProject, type LocalLintResult, type SourceLintSnapshot } from '../lib/source-lint.js';
import { printJson } from '../lib/output.js';

export function registerLint(program: Command): void {
  program.command('lint [dir]')
    .description('Check Somewhere source contracts offline before deploy: credentials in source, schema declarations, directory index routes, request input choosing row ownership on server writes, sw.email.send awaited inside a loop, and a user directory scanned for one email. Reports warnings with rule, file, line, fix and docs. Does not install packages or change files; authorization and general type correctness are not proved.')
    .option('--generic', 'Also run the project’s installed Oxlint; no downloads or type-aware checking')
    .option('--json', 'Print structured findings and source/schema fingerprints')
    .action(async (dir: string | undefined, opts: { json?: boolean; generic?: boolean }) => {
      const result = await lintProject(resolve(process.cwd(), dir ?? '.'), opts);
      if (opts.json) printJson({ ...result, contract: publicContractVerdict(result.contract) });
      else {
        printLintFindings(result);
        console.log(`${result.findings.length + result.generic.findings.length} warning(s); ${result.checked_files} source files; ${result.duration_ms.toFixed(1)} ms.`);
        if (result.generic.reason) console.log(result.generic.reason);
        console.log('Access rules are not checked here: deploy validates db/schema.ts, and your tests/*.mjs prove who can read and change what (npx @somewhere-cloud/cli test). Run typecheck for TypeScript and these same platform warnings. Generic rules run only with --generic.');
      }
      // Findings are advisory. An incomplete check exits nonzero.
      process.exitCode = result.ok ? 0 : 2;
    });
}

// schemaErrorShown: a schema error was already printed above, so the same
// schema-declaration findings are not repeated and db/schema.ts is known unread.
export function printSourceLint(result: Pick<SourceLintSnapshot, 'findings' | 'coverage'>, schemaErrorShown = false): void {
  for (const finding of result.findings) {
    if (schemaErrorShown && finding.rule === 'somewhere/schema-declaration') continue;
    console.log(`${finding.file}:${finding.line} warning ${finding.rule}: ${finding.message}\n  Fix: ${finding.fix}\n  ${finding.docs}`);
  }
  if (result.coverage.request_ownership === 'skipped') {
    const check = 'whether a server write lets the caller choose whose row it is (somewhere/request-ownership)';
    console.log(schemaErrorShown || result.findings.some(({ rule }) => rule === 'somewhere/schema-declaration')
      ? `Not checked until db/schema.ts has no errors: ${check}.`
      : `Not checked: ${check}; the check failed on this source.`);
  }
}

export function printLintFindings(result: LocalLintResult, schemaErrorShown = false): void {
  printSourceLint({ ...result, findings: [...result.findings, ...result.generic.findings] }, schemaErrorShown);
  for (const skipped of result.skipped) console.log(`Not checked: ${skipped.path} — ${skipped.reason}`);
}

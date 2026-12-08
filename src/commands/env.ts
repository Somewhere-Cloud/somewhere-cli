import { cliInvocation } from '../lib/cli-invocation.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Command } from 'commander';
import prompts from 'prompts';
import { ApiClient } from '../lib/client.js';
import { cliConfigDir, getToken, loadProjectConfig } from '../lib/config.js';
import { readAllStdin } from '../lib/stdin.js';
import { buildEnvTemplate } from '../lib/envfile-write.js';
import { dim, error, info, platformErrorEnvelope, printJson, printJsonError, success, teal, warn } from '../lib/output.js';
import type { EnvKey, EnvScope, EnvSetResult } from '../types.js';
import { unlinkedFolderHint } from '../lib/link-hint.js';

function resolveProjectId(explicit?: string): string {
  if (explicit) return explicit;
  const config = loadProjectConfig();
  if (!config) {
    error('No project. Pass --project or run from a linked directory.' + unlinkedFolderHint());
    process.exit(1);
  }
  return config.project_id;
}

/** A piped value that was not set is written to a file only this user can read, never printed, and the way to
 *  finish is named. The pipe cannot be read twice, so without this the value would be lost. */
function keepPipedValue(key: string, value: string): string {
  try {
    const dir = join(cliConfigDir(), 'unsaved-values');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${key.replace(/[^A-Za-z0-9_.-]/g, '_')}-${Date.now()}.txt`);
    writeFileSync(file, value, { mode: 0o600, flag: 'wx' });
    return `The value was not set. It is kept in ${file} (readable only by you). After fixing the cause, run: ${cliInvocation()} env set ${key} --stdin < "${file}", then delete the file.`;
  } catch (err) {
    return `The value was not set and could not be kept on disk (${err instanceof Error ? err.message : String(err)}); copy it from its source again before it is gone.`;
  }
}

function reportEnvError(err: unknown, json: boolean): void {
  const platform = platformErrorEnvelope(err);
  if (platform?.code === 'TEMP_ACCOUNT_RESTRICTED') {
    const message = `Claim this app to manage environment variables. Run \`${cliInvocation()} claim\` to get the claim link.`;
    if (json) printJsonError(platform.code, message, platform.extra, err);
    else error(message, err);
    return;
  }
  error(err instanceof Error ? err.message : String(err), err);
}

/**
 * When the live app uses a saved or removed value, only as the platform answered it. A change's own requires_deploy
 * says it exactly for a production value; for a value shared with previews it is true whenever previews are touched
 * (a preview keeps the values it was made with), so the project's list answers for the live app, as on the app's
 * keys-and-settings screen. A preview-only change says nothing about the live app. Without a real boolean, nothing is said.
 */
async function liveTiming(client: ApiClient, projectId: string, scope: unknown, requiresDeploy: unknown): Promise<string | null> {
  let deploy: unknown = null;
  if (scope === 'prod') deploy = requiresDeploy;
  else if (scope === 'all') {
    deploy = await client.call<{ requires_deploy?: unknown }>('GET', '/env', undefined, { project_id: projectId })
      .then((list) => list?.requires_deploy, () => null);
  }
  if (deploy === true) return 'The live app uses the change after its next deploy.';
  if (deploy === false) return 'The live app uses the change within a minute.';
  return null;
}

export function registerEnv(program: Command) {
  const env = program
    .command('env')
    .description('Manage environment variables');

  env
    .command('list')
    .alias('ls')
    .description('List environment variables')
    .option('--project <id>', 'Project ID')
    .option('--json', 'Print the raw env response as JSON')
    .action(async (opts) => {
      const client = new ApiClient(getToken());
      const pid = resolveProjectId(opts.project);
      try {
        const result = await client.call<{ keys?: EnvKey[]; vars?: EnvKey[] }>('GET', '/env', undefined, { project_id: pid });

        if (opts.json) {
          printJson(result);
          return;
        }

        const vars = result.keys ?? result.vars ?? [];
        if (!vars.length) {
          info(dim('No environment variables set.'));
          return;
        }
        for (const v of vars) {
          console.log(`  ${teal(v.key)}  ${dim(`${v.scope ?? 'all'} · ${v.visibility === 'public' ? 'public' : 'server-only'}`)}`);
          if (v.provider || v.purpose) info(dim([v.provider, v.purpose].filter(Boolean).join(' · ')));
          if (v.server_reference) info(`Server: ${v.server_reference}`);
          if (v.browser_reference) info(`Browser: ${v.browser_reference}`);
          if (v.browser_guidance) info(dim(v.browser_guidance));
        }
      } catch (err) {
        reportEnvError(err, Boolean(opts.json));
        process.exit(1);
      }
    });

  env
    .command('pull')
    .description(
      'Write a local .env file listing the env vars this project expects (for ' +
        'the local-dev loop). Values are NOT included — the platform never ' +
        `returns secret values; fill them in for \`${cliInvocation()} dev\`.`,
    )
    .option('--project <id>', 'Project ID')
    .option('--out <file>', 'Output path', '.env')
    .option('--force', 'Overwrite the file without prompting')
    .option('--json', 'Print the raw env response as JSON')
    .action(async (opts) => {
      const client = new ApiClient(getToken());
      const pid = resolveProjectId(opts.project);
      let keys: Array<{ key: string; scope?: string }>;
      let result: {
        keys?: Array<{ key: string; scope?: string }>;
        vars?: Array<{ key: string; scope?: string }>;
      };
      try {
        result = await client.call<{
          keys?: Array<{ key: string; scope?: string }>;
          vars?: Array<{ key: string; scope?: string }>;
        }>('GET', '/env', undefined, { project_id: pid });
        keys = result.keys ?? result.vars ?? [];
      } catch (err) {
        reportEnvError(err, Boolean(opts.json));
        process.exit(1);
      }

      if (!keys.length) {
        if (opts.json) {
          printJson(result);
          return;
        }
        info(dim('No environment variables set for this project — nothing to pull.'));
        return;
      }

      const outPath = resolve(process.cwd(), String(opts.out));
      if (existsSync(outPath) && !opts.force && opts.json) {
        error(`${opts.out} exists. Pass --force to overwrite in --json mode.`);
        process.exit(1);
      }
      if (existsSync(outPath) && !opts.force) {
        const existing = readFileSync(outPath, 'utf-8');
        const hasValues = existing
          .split('\n')
          .some((l) => /^[^#=]+=.+/.test(l.trim()));
        const { ok } = await prompts({
          type: 'confirm',
          name: 'ok',
          message: hasValues
            ? `${opts.out} exists and has values set. Overwrite (you'll lose those values)?`
            : `${opts.out} exists. Overwrite?`,
          initial: !hasValues,
        });
        if (!ok) {
          warn('Aborted — existing file left untouched.');
          return;
        }
      }

      writeFileSync(outPath, buildEnvTemplate(keys, { projectId: pid }));
      if (opts.json) {
        printJson(result);
        return;
      }
      success(`Wrote ${keys.length} key${keys.length === 1 ? '' : 's'} to ${teal(opts.out)} (values blank — fill them in for local runs)`);
    });

  env
    .command('set <key> [value]')
    .description('Set an environment value; use --stdin to keep it out of shell history')
    .option('--project <id>', 'Project ID')
    .option('--stdin', 'Read the value from stdin (removes one final line ending)')
    .option('--public', 'Explicitly allow browser exposure for a VITE_/REACT_APP_ name')
    .option('--private', 'Keep this value server-only')
    .option('--scope <scope>', 'Environment: prod (production only), dev (previews only), or all (both). Without it, a new value is production only and an existing value keeps its scope')
    .option('--provider <name>', 'Optional provider label')
    .option('--purpose <text>', 'Optional purpose description')
    .option('--json', 'Print the raw env response as JSON')
    .action(async (key: string, positionalValue: string | undefined, opts: {
      project?: string; stdin?: boolean; public?: boolean; private?: boolean;
      scope?: string; provider?: string; purpose?: string; json?: boolean;
    }) => {
      if (opts.public && opts.private) {
        error('--public and --private cannot be used together.');
        process.exit(1);
      }
      if (opts.stdin && positionalValue !== undefined) {
        error('Pass either a positional value or --stdin, not both.');
        process.exit(1);
      }
      if (!opts.stdin && positionalValue === undefined) {
        error('Pass a value or use --stdin.');
        process.exit(1);
      }
      if (opts.stdin && process.stdin.isTTY) {
        error('Pipe a value into --stdin.');
        process.exit(1);
      }
      // A piped value is read before anything else can fail, and kept if it is not set: once it is in the pipe,
      // the writer's copy may be gone (a webhook signing secret is shown once).
      const value = opts.stdin ? (await readAllStdin()).replace(/\r?\n$/, '') : positionalValue!;
      const stop = (message: string): never => {
        error(message);
        if (opts.stdin) process.stderr.write(keepPipedValue(key, value) + '\n');
        process.exit(1);
      };
      if (opts.scope && !['all', 'dev', 'prod'].includes(opts.scope)) stop('--scope must be all, dev, or prod.');
      if (opts.provider && opts.provider.length > 64) stop('--provider must be at most 64 characters.');
      if (opts.purpose && opts.purpose.length > 240) stop('--purpose must be at most 240 characters.');
      // A positional value is visible in shell history and the process list
      //: say so, pointing to --stdin. Text mode: on
      // stderr. --json: as an additive input_note field in the JSON result,
      // which env set's --json contract keeps as its only output.
      const inputNote = opts.stdin ? null
        : `A value passed as an argument can be seen in your shell history and the process list. To keep it out, pipe it in: printf %s "$VALUE" | ${cliInvocation()} env set ${key} --stdin`;
      if (inputNote && !opts.json) process.stderr.write(`Note: ${inputNote}\n`);
      const client = new ApiClient(getToken());
      const pid = opts.project ?? loadProjectConfig()?.project_id
        ?? stop('No project. Pass --project or run from a linked directory.' + unlinkedFolderHint());
      try {
        const result = await client.call<EnvSetResult>('POST', '/env', {
          project_id: pid,
          key,
          value,
          ...(opts.scope ? { scope: opts.scope as EnvScope } : {}),
          ...(opts.public ? { public: true } : {}),
          ...(opts.private ? { public: false } : {}),
          ...(opts.provider !== undefined ? { provider: opts.provider } : {}),
          ...(opts.purpose !== undefined ? { purpose: opts.purpose } : {}),
        });
        if (opts.json) {
          printJson(inputNote ? { ...result, input_note: inputNote } : result);
          return;
        }
        // The platform does not say whether the key already existed, so "set"
        // is the word that is true either way.
        success(`${key} set${result.visibility ? ` (${result.visibility === 'public' ? 'public' : 'server-only'}, ${result.scope})` : ''}`);
        if (result.server_reference) info(`Server: ${result.server_reference}`);
        if (result.browser_reference) info(`Browser: ${result.browser_reference}`);
        if (result.browser_guidance) info(dim(result.browser_guidance));
        const timing = await liveTiming(client, pid, result.scope, result.requires_deploy);
        if (timing) info(dim(timing));
        const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
        for (const w of warnings) if (typeof w === 'string') warn(w);
      } catch (err) {
        reportEnvError(err, Boolean(opts.json));
        if (opts.stdin) process.stderr.write(keepPipedValue(key, value) + '\n');
        process.exit(1);
      }
    });

  env
    .command('delete <key>')
    .alias('rm')
    .description('Delete an environment variable')
    .option('--project <id>', 'Project ID')
    .option('--scope <scope>', 'Which value to delete: prod, dev, or all; required when the name has a prod and a dev value')
    .option('--json', 'Print the raw env response as JSON')
    .action(async (key: string, opts) => {
      if (opts.scope && !['all', 'dev', 'prod'].includes(opts.scope)) {
        if (opts.json) printJsonError('VALIDATION_ERROR', '--scope must be all, dev, or prod.');
        else error('--scope must be all, dev, or prod.');
        process.exit(1);
      }
      const client = new ApiClient(getToken());
      const pid = resolveProjectId(opts.project);
      try {
        const result = await client.call<{ live_code_reads?: boolean; scope?: string; requires_deploy?: unknown }>(
          'DELETE',
          `/env/${encodeURIComponent(pid)}/${encodeURIComponent(key)}`,
          undefined,
          opts.scope ? { scope: String(opts.scope) } : undefined,
        );
        if (opts.json) {
          printJson(result);
          return;
        }
        success(`${key} deleted${result.scope ? ` (${result.scope})` : ''}`);
        const timing = await liveTiming(client, pid, result.scope, result.requires_deploy);
        if (timing) info(dim(timing));
        if (result.live_code_reads === true) warn(`Live code reads this setting with sw.env.${key}.`);
      } catch (err) {
        reportEnvError(err, Boolean(opts.json));
        process.exit(1);
      }
    });
}

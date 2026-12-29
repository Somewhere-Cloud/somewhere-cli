import { Command } from 'commander';
import { callPlatformTool } from '../lib/platform-tools.js';
import {
  compactRecord,
  isRecord,
  unwrapPlatformData,
} from '../lib/platform-command.js';
import { cliInvocation } from '../lib/cli-invocation.js';
import { loadProjectConfig } from '../lib/config.js';
import { dim, error, printJson, table } from '../lib/output.js';

interface UsageOptions {
  period?: string;
  json?: boolean;
  account?: boolean;
}

function displayCost(cents: unknown): string {
  return typeof cents === 'number' ? `$${(cents / 100).toFixed(2)}` : '—';
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function size(bytes: number): string {
  const units = ['KB', 'MB', 'GB', 'TB'];
  if (bytes < 1024) return `${bytes} B`;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

function apps(n: number): string {
  return `${n} ${n === 1 ? 'app' : 'apps'}`;
}

interface UsageLine {
  usage: string;
  note?: string;
}

/** The platform sends limit_bytes null for a plan with no limit. Any other value that is not a byte count was not reported. */
function allowance(value: unknown): { bytes: number } | 'none' | 'not reported' {
  if (value === null) return 'none';
  const bytes = count(value);
  return bytes === null ? 'not reported' : { bytes };
}

/** The file allowance (account_files from usage_summary view:'account'). Room left and a refusal note only on an
 *  explicit Free tier with write_blocking and a positive limit: the platform sends write_blocking for paid plans too,
 *  and those continue past the allowance. Any other or unknown tier gets usage and allowance only. */
function filesLine(files: unknown, tier: unknown): UsageLine {
  if (!isRecord(files)) return { usage: 'Not reported' };
  const used = count(files.used_bytes);
  if (used === null) return { usage: 'Not reported' };
  const limit = allowance(files.limit_bytes);
  if (limit === 'none') return { usage: `${size(used)} used, no file limit` };
  if (limit === 'not reported') return { usage: `${size(used)} used; the file allowance was not reported` };
  const percent = count(files.usage_percent);
  const usage = `${size(used)} of ${size(limit.bytes)}${percent === null ? '' : ` (${percent}%)`}`;
  if (tier !== 'free' || files.enforcement !== 'write_blocking' || limit.bytes <= 0) return { usage };
  return {
    usage: `${usage}, ${size(Math.max(0, limit.bytes - used))} left`,
    note: `On Free, an upload that would take file usage over the ${size(limit.bytes)} allowance is refused.`,
  };
}

/** The database measurement (account_database). An incomplete reading is a lower bound with no percent or remaining. */
function databaseLine(database: unknown): UsageLine {
  if (!isRecord(database)) return { usage: 'Not reported' };
  const used = count(database.used_bytes);
  if (used === null) return { usage: 'Not reported' };
  const limit = allowance(database.limit_bytes);
  const note = typeof limit === 'object' && database.enforcement === 'warning_only'
    ? `Exceeding the ${size(limit.bytes)} database allowance triggers a warning only.`
    : undefined;
  if (database.complete !== true) {
    const measured = count(database.measured_project_count);
    const total = count(database.project_count);
    const unknown = count(database.unknown_project_count);
    if (measured === 0) {
      const missing = unknown !== null ? apps(unknown) : total !== null ? apps(total) : null;
      return { usage: missing === null ? 'Not measured, so the total is not known' : `${missing} not measured, so the total is not known`, note };
    }
    const across = measured !== null && total !== null ? ` across ${measured} of ${apps(total)}` : '';
    const missing = unknown !== null ? `${apps(unknown)} not measured, so` : 'Not every app is measured, so';
    return { usage: `At least ${size(used)} measured${across}. ${missing} the total is not known`, note };
  }
  if (limit === 'none') return { usage: `${size(used)} used, no database limit` };
  if (limit === 'not reported') return { usage: `${size(used)} used; the database allowance was not reported` };
  const percent = count(database.usage_percent);
  return { usage: `${size(used)} of ${size(limit.bytes)}${percent === null ? '' : ` (${percent}%)`}`, note };
}

/** The month's email against the allowance that stops it (emails_this_month): every app you own, deleted ones too. */
function emailsLine(emails: unknown): string {
  if (!isRecord(emails)) return 'Not reported';
  const sent = count(emails.sent);
  if (sent === null) return 'Not reported';
  const used = `${sent.toLocaleString('en-US')} sent this month (UTC)`;
  if (emails.limit === null) return `${used}, no monthly limit`;
  const limit = count(emails.limit);
  if (limit === null) return `${used}; the monthly allowance was not reported`;
  return `${sent.toLocaleString('en-US')} of ${limit.toLocaleString('en-US')} this month (UTC)`;
}

/** The month's background runs against the plan's number (background_runs), or null for no line: the platform sends null
 *  for a plan without a monthly number and before the number counts. */
function runsLine(runs: unknown): string | null {
  if (runs === null || runs === undefined) return null;
  const used = isRecord(runs) ? count(runs.used) : null;
  const limit = isRecord(runs) ? count(runs.limit) : null;
  if (!isRecord(runs) || used === null || limit === null) return 'Not reported';
  const resets = typeof runs.resets_at === 'string' ? `, starts again ${runs.resets_at.slice(0, 10)}` : '';
  return `${used.toLocaleString('en-US')} of ${limit.toLocaleString('en-US')} this month (UTC)${resets}`;
}

function printAccountUsage(value: unknown): void {
  const data = unwrapPlatformData(value);
  if (!isRecord(data)) throw new Error('usage_summary returned an unexpected response.');
  const linked = loadProjectConfig();
  const owned = count(data.project_count);
  const files = filesLine(data.account_files, data.tier);
  const database = databaseLine(data.account_database);
  const runs = runsLine(data.background_runs);
  const linkedLabel = linked?.project_id ? (linked.subdomain || linked.name || linked.project_id) : null;
  table(['Account', 'Usage'], [
    ['Scope', linkedLabel ? `Every app you own (not a total for ${linkedLabel})` : 'Every app you own'],
    ...(owned === null ? [] : [['Apps', String(owned)]]),
    ['Files', files.usage],
    ['Database', database.usage],
    ['Emails', emailsLine(data.emails_this_month)],
    ...(runs === null ? [] : [['Background runs', runs]]),
  ]);
  console.log('');
  for (const note of [files.note, database.note]) if (note) console.log(`  ${note}`);
  console.log(dim(`  Per-app breakdown: ${cliInvocation()} call usage_summary '{"view":"projects"}' --all-projects`));
}

export function registerUsage(program: Command): void {
  program
    .command('usage [project]')
    .description('Show deploy, AI, proxy, and email usage for a project (defaults to the linked project) or the account')
    .option('--period <period>', 'Time period such as 7d or 30d', '30d')
    .option('--account', 'Show file, database, email and background run usage across every app you own, against the account allowances')
    .option('--json', 'Print the complete response as JSON')
    .addHelpText('after', '\n--account reads the whole account, also from a linked folder, and takes no project or --period:\n'
      + `  ${cliInvocation()} usage --account\n`)
    .action(async (project: string | undefined, opts: UsageOptions, command: Command) => {
      try {
        if (opts.account) {
          if (project !== undefined) {
            throw new Error(`--account covers every app you own and takes no project. Nothing was requested. Run \`${cliInvocation()} usage --account\`, or \`${cliInvocation()} usage ${project}\` for one app.`);
          }
          if (command.getOptionValueSource('period') !== 'default') {
            throw new Error(`--account shows current account usage and takes no --period. Nothing was requested. Run \`${cliInvocation()} usage --account\`, or \`${cliInvocation()} usage --period ${opts.period ?? '30d'}\` for daily totals.`);
          }
          const value = await callPlatformTool('usage_summary', { view: 'account' }, { allTools: true });
          if (opts.json) printJson(value);
          else printAccountUsage(value);
          return;
        }
        // No argument means the linked project; outside one, the whole account.
        const value = await callPlatformTool('usage_summary', compactRecord([
          ['project_id', project ?? loadProjectConfig()?.project_id],
          ['period', opts.period],
        ]), { allTools: true });
        if (opts.json) {
          printJson(value);
          return;
        }
        const data = unwrapPlatformData(value);
        const dataRecord = isRecord(data) ? data : null;
        const totals = dataRecord && isRecord(dataRecord.totals) ? dataRecord.totals : null;
        if (!totals) throw new Error('usage_summary returned an unexpected response.');
        const period = dataRecord && typeof dataRecord.period === 'string'
          ? dataRecord.period
          : opts.period ?? '30d';
        table(['Metric', 'Value'], [
          ['Period', period],
          ['Deploys', String(totals.deploys ?? 0)],
          ['AI calls', String(totals.ai_calls ?? 0)],
          ['AI cost', displayCost(totals.ai_cost_cents)],
          ['API proxy cost', displayCost(totals.api_proxy_cost_cents)],
          ['Emails sent', String(totals.emails_sent ?? 0)],
        ]);
      } catch (err) {
        error(err instanceof Error ? err.message : String(err), err);
        process.exitCode = 1;
      }
    });
}

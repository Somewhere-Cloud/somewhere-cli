import { Command } from 'commander';
import { cliInvocation } from '../lib/cli-invocation.js';
import { ApiClient } from '../lib/client.js';
import { getToken } from '../lib/config.js';
import { bold, dim, error, info, printJson, success, teal } from '../lib/output.js';

/** One login as GET /v1/keys/sessions lists it. Fields the platform added later may be absent. */
export interface LoginRow {
  id: string;
  label?: string | null;
  name?: string | null;
  hostname?: string | null;
  last_used_at?: string | null;
  revoked_at?: string | null;
  status?: string;
  current?: boolean;
  scope?: { projects?: string[] } | null;
  idle_days?: number | null;
  stops_working_at?: string | null;
}

/** A server time as ms: ISO text, or the database's zoneless UTC text ('2026-12-02 20:17:05'). */
function serverTimeMs(value: string): number | null {
  const ms = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(value) ? `${value.replace(' ', 'T')}Z` : value);
  return Number.isFinite(ms) ? ms : null;
}

/** '2026-12-20 09:27 UTC'; the text itself when it cannot be read. */
export function formatServerTime(value: string): string {
  const ms = serverTimeMs(value);
  return ms === null ? value : `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/**
 * When a login stops working if unused, from what the platform sent: "expires if unused by <date>", "never expires",
 * or null when the answer carries neither field (an older platform).
 */
export function describeLoginExpiry(login: { idle_days?: number | null; stops_working_at?: string | null }): string | null {
  if (typeof login.stops_working_at === 'string') return `expires if unused by ${formatServerTime(login.stops_working_at)}`;
  if (login.stops_working_at === null || login.idle_days === 0) return 'never expires';
  return null;
}

/** What a login can reach: all apps, or the apps it was given. */
export function describeLoginReach(scope: { projects?: string[] } | null | undefined): string {
  const n = scope && Array.isArray(scope.projects) ? scope.projects.length : null;
  if (n === null) return 'all apps';
  return `only the ${n} app${n === 1 ? '' : 's'} it was given`;
}

export function loginLines(login: LoginRow): string[] {
  const name = login.label || login.name || login.hostname || 'CLI';
  const revoked = login.status === 'revoked';
  const facts = [
    `id ${login.id}`,
    describeLoginReach(login.scope),
    login.last_used_at ? `last used ${formatServerTime(login.last_used_at)}` : 'never used',
    revoked
      ? `signed out${login.revoked_at ? ` ${formatServerTime(login.revoked_at)}` : ''}`
      : describeLoginExpiry(login),
  ].filter((fact): fact is string => Boolean(fact));
  return [
    `${revoked ? dim(name) : teal(name)}${login.current ? ` ${bold('(this terminal)')}` : ''}`,
    `  ${dim(facts.join(' · '))}`,
  ];
}

function fail(err: unknown): void {
  // The platform's own sentence (for example LOGIN_SCOPE_FORBIDDEN on a login limited to some apps) is printed as is.
  error(err instanceof Error ? err.message : String(err), err);
  process.exitCode = 1;
}

export function registerLogins(program: Command): void {
  const logins = program
    .command('logins')
    .description('List the logins on your account: what each can reach, when it was last used, and when it expires if unused')
    .option('--json', 'Print the list as JSON')
    .addHelpText('after', [
      '',
      `  ${cliInvocation()} logins                    list every login; this terminal's is marked`,
      `  ${cliInvocation()} logins revoke <id>        sign one login out`,
      `  ${cliInvocation()} logins revoke --others    sign out every other login this list shows`,
      '',
      'A login limited to some apps cannot list or manage logins.',
    ].join('\n'))
    .action(async (opts: { json?: boolean }) => {
      try {
        const client = new ApiClient(getToken());
        const { sessions } = await client.call<{ sessions: LoginRow[] }>('GET', '/keys/sessions');
        if (opts.json) { printJson({ logins: sessions }); return; }
        if (!sessions.length) {
          info(`No logins. Run \`${cliInvocation()} login\` to sign this terminal in.`);
          return;
        }
        for (const login of sessions) for (const line of loginLines(login)) console.log(line);
        console.log('');
        info(dim(`Sign one out: ${cliInvocation()} logins revoke <id>. Sign out all but this terminal: ${cliInvocation()} logins revoke --others.`));
      } catch (err) { fail(err); }
    });

  logins
    .command('revoke [id]')
    .description('Sign out one login by its id, or every other login with --others')
    .option('--others', 'Sign out every other login that `logins` lists; this terminal stays signed in')
    .option('--json', 'Print the result as JSON')
    .action(async (id: string | undefined, _opts: unknown, cmd: Command) => {
      // --json may land on `logins` or on `revoke`, depending on where it is typed.
      const opts = cmd.optsWithGlobals() as { others?: boolean; json?: boolean };
      try {
        if (Boolean(id) === Boolean(opts.others)) {
          throw new Error(`Name one login or pass --others: \`${cliInvocation()} logins revoke <id>\` or \`${cliInvocation()} logins revoke --others\`. \`${cliInvocation()} logins\` lists the ids.`);
        }
        const client = new ApiClient(getToken());
        if (opts.others) {
          const result = await client.call<{ revoked: number; kept: string | null }>('POST', '/keys/sessions/revoke-others');
          if (opts.json) { printJson(result); return; }
          const n = result.revoked;
          success(`Signed out ${n} other login${n === 1 ? '' : 's'}. This terminal stays signed in.`);
          return;
        }
        const result = await client.call<{ revoked: boolean; id: string; current?: boolean }>(
          'DELETE', `/keys/sessions/${encodeURIComponent(id as string)}`,
        );
        if (opts.json) { printJson(result); return; }
        success(`Signed out login ${result.id}. Its next request is refused.`);
        if (result.current) info(`That was this terminal's login. Run \`${cliInvocation()} login\` to sign in again.`);
      } catch (err) { fail(err); }
    });
}

import type { CliConfig } from '../types.js';
import { cliInvocation } from '../lib/cli-invocation.js';
import { Command } from 'commander';
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  openSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { readAllStdin } from '../lib/stdin.js';
import prompts from 'prompts';
import open from '../lib/open.js';
import ora, { type Ora } from '../lib/spinner.js';
import { browserLogin } from '../lib/auth.js';
import {
  deviceLogin,
  DeviceLoginTimeout,
  DeviceLoginDenied,
  type DeviceSessionScope,
} from '../lib/device-login.js';
import { API_BASE_URL, ApiClient, CliApiError, typedServerError } from '../lib/client.js';
import {
  clearConfig,
  getToken,
  hasGlobalMcpConfig,
  hasProjectMcpConfig,
  loadConfig,
  loadProjectConfig,
  saveConfig,
  cliConfigPathForDisplay,
  temporaryConfigExpired,
  temporaryWorkspaceExpiryMessage,
} from '../lib/config.js';
import { getDeviceId, getDeviceKeyName } from '../lib/device.js';
import { formatNextActions, nextActions } from '../lib/next-actions.js';
import { bold, dim, error, info, noteFailure, printJson, printJsonError, success, teal, warn } from '../lib/output.js';
import { isRecord, resolveProjectRef } from '../lib/platform-command.js';
import { describeLoginExpiry } from './logins.js';

const PASSWORD_EXPORT_REQUEST = "The app's owner can request bcrypt password hashes at migration@somewhere.cloud.";

async function readAuthToken(): Promise<string> {
  const envToken = process.env.SOMEWHERE_TOKEN?.trim();
  if (envToken) return envToken;

  if (!process.stdin.isTTY) {
    return (await readAllStdin()).trim();
  }

  const response = await prompts({
    type: 'password',
    name: 'token',
    message: 'Token',
  });
  return typeof response.token === 'string' ? response.token.trim() : '';
}

interface AppUserInventoryPage {
  project_id: string;
  total: number;
  users: { id: string; email: string; created_at: number }[];
  next_cursor: string | null;
}

async function writeAppUserInventory(client: ApiClient, projectRef: string, fd: number): Promise<number> {
  const incomplete = 'The app user inventory changed or was incomplete. Run the export again.';
  const userIds = new Set<string>();
  let projectId: string | undefined;
  let total: number | undefined;
  let cursor: string | undefined;
  do {
    const page = await client.call<AppUserInventoryPage>(
      'GET', '/auth/users/inventory', undefined, { project_id: projectRef, cursor },
    );
    if (typeof page.project_id !== 'string' || !Number.isSafeInteger(page.total)
        || !Array.isArray(page.users)
        || (page.next_cursor !== null && (typeof page.next_cursor !== 'string'
          || !page.next_cursor || page.next_cursor === cursor || page.users.length === 0))) {
      throw new Error(incomplete);
    }
    if (projectId === undefined) {
      projectId = page.project_id;
      total = page.total;
      writeFileSync(fd, `{"project_id":${JSON.stringify(projectId)},"total":${total},"users":[`);
    }
    if (page.project_id !== projectId || page.total !== total || userIds.size + page.users.length > page.total) {
      throw new Error(incomplete);
    }
    const separator = userIds.size ? ',\n' : '\n';
    const rows = page.users.map(({ id, email, created_at }) => {
      if (typeof id !== 'string' || userIds.has(id) || typeof email !== 'string' || !Number.isFinite(created_at)) {
        throw new Error(incomplete);
      }
      userIds.add(id);
      return JSON.stringify({ id, email, created_at });
    });
    if (rows.length > 0) writeFileSync(fd, separator + rows.join(',\n'));
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  if (userIds.size !== total) throw new Error(incomplete);
  writeFileSync(fd, '\n]}\n');
  return userIds.size;
}

function createProtectedOutput(path: string): number {
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = openSync(
      path,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
      0o600,
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ELOOP') {
      throw new Error(`Refusing to overwrite existing path: ${path}`);
    }
    throw err;
  }
  try {
    fchmodSync(fd, 0o600);
    return fd;
  } catch (err) {
    try { closeSync(fd); } catch { /* best effort */ }
    try { unlinkSync(path); } catch { /* best effort */ }
    throw err;
  }
}

/** The account-creation page. `login` sends an existing user through the OAuth
 *  device flow, which offers no way to create an account — a stranger with no
 *  Google or GitHub account had no front door from the CLI at all
 *. This URL is the one that does. */
export const SIGNUP_URL = 'https://somewhere.cloud/app/sign-in?intent=signup';

/** The one line `login` prints so a new user is never stranded, and the line
 *  `signup` is built around. Kept as data so it can be pinned by a test
 *  without driving a browser. */
export const SIGNUP_HINT = `New here? Create an account: ${SIGNUP_URL}`;

/** One line for what a session may touch, as the approval page decided it. */
export function describeScope(scope: DeviceSessionScope | null | undefined): string {
  if (!scope) return 'all projects';
  const n = scope.projects.length;
  return `${n} project${n === 1 ? '' : 's'} only (${scope.projects.map((id) => id.slice(0, 8)).join(', ')}) — other projects are refused`;
}

/** Everything `somewhere login` prints before it contacts the platform. */
export function loginIntroLines(): string[] {
  return [
    '',
    ...(API_BASE_URL === 'https://api.somewhere.cloud/v1'
      ? ['  Login to somewhere.cloud', `  ${SIGNUP_HINT}`]
      : ['  Login to your configured Somewhere server']),
    '',
  ];
}

async function signupAction(): Promise<void> {
  console.log('');
  console.log('  Create your somewhere.cloud account');
  console.log('');
  // Printed as plain text before anything is opened: a headless agent can only
  // relay a URL it can read.
  console.log(`  ${teal(SIGNUP_URL)}`);
  console.log('');
  console.log("  Opening your browser…  (if it doesn't open, use the URL above)");
  console.log('');
  if (!process.env.SOMEWHERE_NO_BROWSER) {
    await open(SIGNUP_URL).catch(() => {
      // Browser didn't open — the URL is already printed above
    });
  }
  info(dim(`Once your account exists, run: ${cliInvocation()} login`));
}

async function loginAction(opts: { browserCallback?: boolean; signup?: boolean }): Promise<void> {
  if (opts.signup) {
    await signupAction();
    return;
  }
  if (opts.browserCallback) {
    await runBrowserCallbackLogin();
    return;
  }
  const saved = loadConfig();
  if (temporaryConfigExpired(saved)) info(temporaryWorkspaceExpiryMessage(saved.temp_expires_at));
  await runDeviceLogin(saved?.temporary && !temporaryConfigExpired(saved) ? saved.token : undefined);
}

/**
 * The plan's display name from the public plan table, keyed by the tier id, so
 * a new or renamed plan never shows up as the wrong one.
 * An unreadable table or an id it does not list prints the id itself.
 */
export async function readPlanName(client: Pick<ApiClient, 'call'>, tierId: string): Promise<string> {
  try {
    const pricing = await client.call<Record<string, unknown>>('GET', '/pricing', undefined, undefined, { timeoutMs: 5_000 });
    const tiers: unknown[] = isRecord(pricing) && Array.isArray(pricing.tiers) ? pricing.tiers : [];
    const match = tiers.filter(isRecord).find((tier) => tier.id === tierId);
    return match && typeof match.name === 'string' && match.name.length > 0 ? match.name : tierId;
  } catch {
    return tierId;
  }
}

/**
 * whoami's count is every project the account owns, in any status; `somewhere projects` lists owned
 * and shared/group projects but leaves out archived ones and ones being deleted. Say which is which,
 * so the two numbers reconcile instead of looking like a lost project. A failed
 * breakdown read never fails whoami: the count is still labelled.
 */
export async function describeProjectCount(client: ApiClient, owned: number): Promise<string> {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  try {
    const [all, archived] = await Promise.all([
      client.call<{ projects?: Array<{ status?: string; is_owner?: boolean }> }>('GET', '/projects', undefined, { include_deleted: '1', fields: 'compact' }),
      client.call<{ projects?: Array<{ status?: string; is_owner?: boolean }> }>('GET', '/projects', undefined, { archived: 'only', fields: 'compact' }),
    ]);
    const rows = all.projects ?? [];
    const deleting = rows.filter((p) => p.is_owner === true && (p.status === 'deleting' || p.status === 'delete_failed')).length;
    const shared = rows.filter((p) => p.is_owner !== true && p.status !== 'deleting' && p.status !== 'delete_failed').length;
    const archivedOwned = (archived.projects ?? []).filter((p) => p.is_owner === true).length;
    const listedOwned = owned - deleting - archivedOwned;
    const hidden = [archivedOwned ? `${archivedOwned} archived` : '', deleting ? `${deleting} being deleted` : ''].filter(Boolean);
    if (!hidden.length && !shared) return `${plural(owned, 'project')} you own`;
    return `${plural(owned, 'project')} you own (\`${cliInvocation()} projects\` lists ${listedOwned} of them`
      + `${shared ? ` plus ${shared} shared with you` : ''}${hidden.length ? `; not listed: ${hidden.join(', ')}` : ''})`;
  } catch {
    return `${plural(owned, 'project')} you own (any status)`;
  }
}

async function verifyImportedKey(token: string): Promise<CliConfig> {
  const client = new ApiClient(token);
  try {
    const me = await client.call<{ user?: { email?: string; username?: string | null } }>(
      'GET', '/auth/platform-me', undefined, undefined, { refresh: false },
    );
    return { token, user: { email: me.user?.email ?? '', username: me.user?.username ?? '' } };
  } catch (err) {
    // A login limited to some apps may not read the account profile, but whoami names the same person. Such a
    // login is never a temporary workspace.
    if (err instanceof CliApiError && err.code === 'LOGIN_SCOPE_FORBIDDEN') {
      const me = await client.call<{ user?: { email?: string; username?: string | null } }>(
        'GET', '/auth/whoami', undefined, undefined, { refresh: false },
      );
      return { token, user: { email: me.user?.email ?? '', username: me.user?.username ?? '' } };
    }
    // The full account profile excludes temporary deploy keys. Their account
    // overview accepts them and gives deploy the expiry and claim information.
    if (!(err instanceof CliApiError) || err.statusCode !== 401 || err.code !== 'AUTH_INVALID_CREDS') throw err;
    const overview = await client.call<{
      account: { temporary_expires_at?: string | null };
      needs_you?: Array<{ kind: string; action?: { url?: string } }>;
    }>('GET', '/account/overview', undefined, undefined, { refresh: false });
    const expiresAt = overview.account.temporary_expires_at;
    if (!expiresAt) throw err;
    const claimUrl = overview.needs_you?.find((item) => item.kind === 'keep_apps')?.action?.url;
    return {
      token,
      temporary: true,
      temp_expires_at: expiresAt,
      ...(claimUrl ? { claim_url: claimUrl } : {}),
      user: { email: '', username: '' },
    };
  }
}

export function registerAuth(program: Command) {
  program
    .command('login')
    .description(`Authenticate with somewhere.cloud (no account yet? run \`${cliInvocation()} signup\`)`)
    .addHelpText('after', [
      '',
      'Sign-in without a browser on this machine (SSH, a VM, an agent\'s sandboxed shell):',
      `  ${cliInvocation()} login prints a code; a person approves it in a browser on any device. The shell only`,
      '  needs to reach https://api.somewhere.cloud (sign-in, deploy and project commands all use that host).',
      'No person to approve (CI): save an smt_ key once with',
      `  printf %s "$SOMEWHERE_TOKEN" | ${cliInvocation()} auth set`,
      '  Setting SOMEWHERE_TOKEN alone does not sign commands in; `auth set` saves it to ~/.somewhere/config.json.',
      `\`${cliInvocation()} logins\` lists your logins, what each can reach and when it expires if unused.`,
    ].join('\n'))
    .option('--browser-callback', 'Sign in with Google in the browser and receive the key on a localhost port, instead of entering a device code')
    .option('--signup', 'Create a new account instead — opens the sign-up page')
    .action(loginAction);

  program
    .command('signup')
    .description('Create a somewhere.cloud account — opens the sign-up page and prints its URL')
    .action(signupAction);

  program
    .command('logout')
    .description('Revoke and remove stored credentials')
    .action(async () => {
      const config = loadConfig();
      const clearOnInterrupt = () => {
        try {
          clearConfig();
        } finally {
          process.exit(130);
        }
      };
      const clearOnTermination = () => {
        try {
          clearConfig();
        } finally {
          process.exit(143);
        }
      };
      process.once('SIGINT', clearOnInterrupt);
      process.once('SIGTERM', clearOnTermination);
      let revokedOnServer = false;
      try {
        if (config && !temporaryConfigExpired(config)) {
          const client = new ApiClient(config.token);
          // With no refresh token (a paired key) the body is {}: the login's own key ends it.
          await client.call('POST', '/auth/cli-logout',
            config.refresh_token ? { refresh_token: config.refresh_token } : {}, undefined, { timeoutMs: 5_000 });
          revokedOnServer = true;
        }
      } catch (err) {
        // A login with no refresh token on disk (a paired key) ends itself with its own key. A hand-made key cannot
        // be ended this way, and the platform says so with INVALID_REFRESH_TOKEN.
        if (config && !config.refresh_token && err instanceof CliApiError && err.code === 'INVALID_REFRESH_TOKEN') {
          warn(`The platform ended no login for this key: it is a hand-made key, or its login had already ended. A hand-made key works until it is revoked: \`${cliInvocation()} api GET /v1/keys\` finds its id and \`${cliInvocation()} api DELETE /v1/keys/<id>\` revokes it.`);
        } else {
          warn('Server revocation could not be confirmed; local credentials will still be removed. Revoke this device under Settings → Devices & sessions if it should not stay signed in.');
        }
      } finally {
        process.off('SIGINT', clearOnInterrupt);
        process.off('SIGTERM', clearOnTermination);
        clearConfig();
      }
      success(revokedOnServer
        ? `Logged out. This device's session was revoked on the server and the token removed from ${cliConfigPathForDisplay()}`
        : `Logged out locally. Token removed from ${cliConfigPathForDisplay()}`);
    });

  program
    .command('whoami')
    .description('Show current user info')
    .option('--json', 'Print the raw account response as JSON')
    .action(async (opts) => {
      const config = loadConfig();
      if (!config) {
        error(`Not logged in. Run: ${cliInvocation()} login`);
        process.exit(1);
      }

      const client = new ApiClient(config.token);
      try {
        const r = await client.call<{
          user: {
            email: string;
            name: string | null;
            username: string | null;
            effective_tier: string;
          };
          stats: { api_keys?: number; projects?: number };
          session?: {
            id: string; label: string; expires_at: string | null; scope: DeviceSessionScope | null;
            idle_days?: number | null; stops_working_at?: string | null;
          } | null;
        }>('GET', '/auth/whoami');

        if (opts.json) {
          printJson(r);
          return;
        }

        if (config.temporary) {
          console.log(teal('Temporary workspace'));
          if (config.temp_expires_at) info(dim(`Expires at ${config.temp_expires_at}`));
          return;
        }

        const tier = await readPlanName(client, r.user.effective_tier);
        console.log(`${teal(r.user.email)}  ${dim(`(${tier})`)}`);
        if (r.user.name) info(dim(r.user.name));
        if (r.user.username) info(dim(`@${r.user.username}`));
        if (typeof r.stats.projects === 'number' && typeof r.stats.api_keys === 'number') {
          info(dim(`${await describeProjectCount(client, r.stats.projects)}, ${r.stats.api_keys} active key${r.stats.api_keys === 1 ? '' : 's'}`));
        }
        info(dim(`key ${config.token.slice(0, 12)}…`));
        if (r.session) {
          const expiry = describeLoginExpiry(r.session);
          info(dim(`session ${r.session.label} · access: ${describeScope(r.session.scope)}${expiry ? ` · ${expiry}` : ''}`));
        }
      } catch (err) {
        // Agents gate on `whoami` to validate the token — a stored-but-dead token
        // must NOT report success. Show the cached identity, then exit non-zero.
        // A revoked session (dashboard "Revoke", `somewhere logout` elsewhere)
        // says so in the platform's own words rather than guessing "expired".
        // A typed refusal is printed as the platform's own code and message: it
        // knows the cause (an out-of-date CLI, a revoked session) and guessing
        // "expired" sends the agent to the wrong fix. Only an
        // untyped 401 is reported as a login problem; an outage or a dropped
        // connection is not, and must not send a working login to `somewhere login`.
        const typed = typedServerError(err);
        const rejected = err instanceof CliApiError && err.statusCode === 401;
        const [code, message] = typed
          ? [typed.code, `${typed.code}: ${typed.message}`]
          : rejected
            ? ['WHOAMI_FAILED', `Could not fetch account details — token may be expired. Run: ${cliInvocation()} login`]
            : ['WHOAMI_UNAVAILABLE', `Could not check this login: ${err instanceof Error ? err.message : String(err)}. The stored login was not changed; run the command again once the platform answers.`];
        if (opts.json) {
          noteFailure(err);
          printJson({ error: code, message: typed ? typed.message : message });
          process.exitCode = 1;
          return;
        }
        console.log(teal(config.user.email));
        info(dim(message));
        process.exitCode = 1;
      }
    });

  const auth = program.command('auth').description('Manage stored credentials');

  // Alias of the top-level `login` — published docs and gh-style muscle
  // memory both expect `somewhere auth login` to work.
  auth
    .command('login')
    .description(`Authenticate with somewhere.cloud (alias of \`${cliInvocation()} login\`)`)
    .option('--browser-callback', 'Sign in with Google in the browser and receive the key on a localhost port, instead of entering a device code')
    .option('--signup', 'Create a new account instead — opens the sign-up page')
    .action(loginAction);

  auth
    .command('set')
    .description('Save a developer or temporary deployment key from SOMEWHERE_TOKEN or stdin')
    .allowExcessArguments(false)
    .showHelpAfterError(
      'Do not pass tokens as arguments: they are visible in the process table. ' +
      `Use \`printf %s "$SOMEWHERE_TOKEN" | ${cliInvocation()} auth set\` or set SOMEWHERE_TOKEN.`,
    )
    .action(async () => {
      const token = await readAuthToken();
      if (!token.startsWith('smt_')) {
        error('Token must be provided via SOMEWHERE_TOKEN or stdin and start with smt_');
        process.exit(1);
      }
      let config: CliConfig;
      try {
        config = await verifyImportedKey(token);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        // Only an authentication refusal says the token is bad. An outage, a
        // non-JSON page or a dropped connection says nothing about it.
        if (err instanceof CliApiError && err.code === 'TEMPORARY_SESSION_EXPIRED') {
          error(detail, err);
        } else if (err instanceof CliApiError && err.statusCode === 401) {
          error(`Token is not valid: ${detail}`, err);
        } else {
          error(`Could not verify the token: ${detail}. Nothing was saved and your current login is unchanged; run the command again once the platform answers.`, err);
        }
        process.exit(1);
      }
      saveConfig(config);
      const email = config.user.email;
      success(config.temporary
        ? 'Temporary workspace key saved.'
        : `Token saved.${email ? ` Logged in as ${teal(email)}.` : ''}`);
      info(`Run \`${cliInvocation()} projects\` to verify.`);
    });

  auth
    .command('status')
    .description('Show current login state, device ID, key name, and advisor health')
    .action(async () => {
      const config = loadConfig();
      const deviceId = getDeviceId();
      const keyName = getDeviceKeyName();

      if (!config) {
        info('Not logged in.');
        info(`Device ID:  ${deviceId}`);
        info(`Key name:   ${keyName}`);
        info(dim(`Run \`${cliInvocation()} login\` to authenticate.`));
        return;
      }

      if (config.temporary) {
        if (temporaryConfigExpired(config)) {
          error(temporaryWorkspaceExpiryMessage(config.temp_expires_at));
          process.exit(1);
        }
        success('Temporary workspace key saved.');
        if (config.temp_expires_at) info(`Expires at ${config.temp_expires_at}`);
      } else {
        success(`Logged in as ${teal(config.user.email || '(unknown)')}`);
      }
      info(`Device ID:  ${deviceId}`);
      info(`Key name:   ${keyName}`);
      if (!config.temporary) info(`Token:      ${config.token.slice(0, 8)}…${config.token.slice(-4)}`);
    });

  auth
    .command('export [project]')
    .description('Export app user IDs, emails and account creation times to a JSON file')
    .addHelpText('after', `\n${PASSWORD_EXPORT_REQUEST}`)
    .option('--project <ref>', 'Project ID, name, slug, or subdomain (defaults to the linked project)')
    .requiredOption('--output <path>', 'New local JSON file to create (existing paths are never overwritten)')
    .allowExcessArguments(false)
    .action(async (
      project: string | undefined,
      opts: { project?: string; output: string },
    ) => {
      let fd: number | undefined;
      const destination = resolve(opts.output);
      try {
        if (project && opts.project && project.trim() !== opts.project.trim()) {
          throw new Error(`Two different projects named in one command: \`${project}\` and --project ${opts.project}. Pass one.`);
        }
        const projectRef = resolveProjectRef(opts.project ?? project);
        const client = new ApiClient(getToken());
        fd = createProtectedOutput(destination);
        const count = await writeAppUserInventory(client, projectRef, fd);
        closeSync(fd);
        fd = undefined;
        success(`Wrote ${count} app user${count === 1 ? '' : 's'} to ${destination}.`);
        info(PASSWORD_EXPORT_REQUEST);
      } catch (err) {
        if (fd !== undefined) {
          try { closeSync(fd); } catch { /* best effort */ }
          try { unlinkSync(destination); } catch { /* best effort */ }
        }
        error(err instanceof Error ? err.message : String(err), err);
        process.exitCode = 1;
      }
    });

  auth
    .command('print-token')
    .description('Print the current smt_ token for shell scripts')
    .action(() => {
      process.stdout.write(`${getToken()}\n`);
    });

  registerAuthRoles(auth);
}

/** `<user>`: an address (contains @) or an app user id, as the platform takes it. */
function appUserTarget(user: string): { email: string } | { user_id: string } {
  const value = user.trim();
  return value.includes('@') ? { email: value } : { user_id: value };
}

function failRoles(opts: { json?: boolean }, cause: unknown): void {
  const code = cause instanceof CliApiError ? cause.code : 'APP_ROLE_FAILED';
  const message = cause instanceof Error ? cause.message : String(cause);
  if (opts.json) printJsonError(code, message, undefined, cause);
  else error(`${message} [${code}]`, cause);
  process.exitCode = 1;
}

interface AppRoleGrantRow {
  user_id: string; email: string | null; email_verified: boolean | null; banned?: boolean | null;
  role: string; granted_by: string; grant_source: string; created_at: number; already_granted?: boolean;
}

/**
 * `somewhere auth roles grant|revoke|list` — app-wide roles declared in
 * db/schema.ts (`appRoles`), granted with the developer key so a declared
 * `appRole()` rule applies to the person. Same authority as editing an app
 * user: your key, a project you edit. No claim, no app-admin promotion, no
 * endpoint of your own.
 */
function registerAuthRoles(auth: Command): void {
  const roles = auth
    .command('roles')
    .description('App roles declared in db/schema.ts appRoles: grant, revoke and list them for your app users')
    .addHelpText('after', [
      '',
      'The person signs up in the app first. Name them by the exact address they signed up with, or by',
      'their app user id. The address does not have to be verified: you vouch for the person. The grant lands',
      'in the same place sw.groups.appRoles uses, so every appRole() rule on your tables applies at once.',
      '',
      `  ${cliInvocation()} auth roles grant ann@example.com staff`,
      `  ${cliInvocation()} auth roles revoke ann@example.com staff`,
      `  ${cliInvocation()} auth roles list --role staff`,
    ].join('\n'));

  roles
    .command('grant <user> <role>')
    .description('Give an app user an app role (user = sign-up address or app user id)')
    .option('-p, --project <project>', 'Project slug or ID; defaults to the linked project')
    .option('--json', 'Print the grant as JSON')
    .action(async (user: string, role: string, opts: { project?: string; json?: boolean }) => {
      try {
        const client = new ApiClient(getToken());
        const project_id = resolveProjectRef(opts.project);
        const grant = await client.call<AppRoleGrantRow>('POST', '/auth/app-roles/grant', { project_id, ...appUserTarget(user), role });
        if (opts.json) { printJson(grant); return; }
        const who = grant.email ? `${grant.email} (${grant.user_id})` : grant.user_id;
        if (grant.already_granted) info(`${who} already holds the ${grant.role} role.`);
        else success(`${who} now holds the ${grant.role} role.`);
        if (grant.email_verified === false) info(dim('Their address is not verified; the grant stands on your say-so.'));
      } catch (cause) { failRoles(opts, cause); }
    });

  roles
    .command('revoke <user> <role>')
    .description('Remove an explicit role grant. A verified email domain can still confer the role')
    .option('-p, --project <project>', 'Project slug or ID; defaults to the linked project')
    .option('--json', 'Print the result as JSON')
    .action(async (user: string, role: string, opts: { project?: string; json?: boolean }) => {
      try {
        const client = new ApiClient(getToken());
        const project_id = resolveProjectRef(opts.project);
        const result = await client.call<{ user_id: string; email: string | null; role: string; revoked: boolean }>('POST', '/auth/app-roles/revoke', { project_id, ...appUserTarget(user), role });
        if (opts.json) { printJson(result); return; }
        const who = result.email ? `${result.email} (${result.user_id})` : result.user_id;
        if (result.revoked) success(`Removed the explicit ${result.role} grant for ${who}.`);
        else info(`No explicit ${result.role} grant for ${who}.`);
        info(dim('A verified email domain can still give this user the role.'));
      } catch (cause) { failRoles(opts, cause); }
    });

  roles
    .command('list')
    .description('List explicit role grants by user or role. Domain-based roles are excluded')
    .option('-p, --project <project>', 'Project slug or ID; defaults to the linked project')
    .option('--user <user>', 'Only this app user (sign-up address or app user id)')
    .option('--role <role>', 'Only explicit grants of this role')
    .option('--json', 'Print the page as JSON')
    .action(async (opts: { project?: string; user?: string; role?: string; json?: boolean }) => {
      try {
        const client = new ApiClient(getToken());
        const project_id = resolveProjectRef(opts.project);
        const items: AppRoleGrantRow[] = [];
        let cursor: string | undefined;
        let declared: string[] = [];
        do {
          const page = await client.call<{ items: AppRoleGrantRow[]; next_cursor: string | null; declared_roles: string[] }>(
            'GET', '/auth/app-roles', undefined, { project_id, ...(opts.user ? appUserTarget(opts.user) : {}), role: opts.role, cursor, limit: 100 },
          );
          items.push(...page.items);
          declared = page.declared_roles;
          cursor = page.next_cursor ?? undefined;
        } while (cursor);
        if (opts.json) { printJson({ items, declared_roles: declared }); return; }
        info(dim('Explicit grants only. Roles from verified email domains are excluded.'));
        if (!items.length) {
          info(declared.length
            ? `No matching grants. Declared roles: ${declared.join(', ')}`
            : 'This project declares no app roles. Add appRoles to db/schema.ts and deploy.');
          return;
        }
        for (const g of items) {
          const who = g.email ? `${g.email}${g.email_verified === false ? ' (unverified)' : ''}` : g.user_id;
          console.log(`${teal(g.role.padEnd(12))} ${who}  ${dim(`${g.user_id} · by ${g.granted_by} · ${new Date(g.created_at).toISOString()}`)}`);
        }
        info(dim(`Declared roles: ${declared.join(', ')}`));
      } catch (cause) { failRoles(opts, cause); }
    });
}

/** Both login paths end the same way: one step, chosen by whether this
 *  directory is already a project. Never on `--json` — login prints no JSON,
 *  and this is stdout copy for a human or an agent reading the transcript. */
function printPostLoginNext(): void {
  console.log('');
  if (!hasGlobalMcpConfig() && !hasProjectMcpConfig()) {
    console.log('To connect Somewhere to Claude Code, run somewhere mcp install claude-code');
  }
  info(bold('Next'));
  const actions = nextActions({ stage: 'login', linkedProject: Boolean(loadProjectConfig()) });
  for (const line of formatNextActions(actions, { command: teal, why: dim })) {
    console.log(line);
  }
}

function installCancelHandler(getSpinner: () => Ora | null): void {
  process.on('SIGINT', () => {
    getSpinner()?.stop();
    process.stdout.write('\u001B[?25h'); // restore cursor in case ora hid it
    console.log('');
    info('Login cancelled.');
    process.exit(130);
  });
}

async function runDeviceLogin(temporaryToken?: string): Promise<void> {
  for (const line of loginIntroLines()) console.log(line);

  let spinner: Ora | null = null;
  installCancelHandler(() => spinner);

  try {
    const { config, scope, mergedProjectCount, name, idleDays } = await deviceLogin({
      onPrompt: ({ code, approvalUrl, expiresIn }) => {
        console.log(`  Code: ${teal(code)}`);
        const minutes = expiresIn % 60 === 0 ? expiresIn / 60 : null;
        const duration = minutes === null ? `${expiresIn} second${expiresIn === 1 ? '' : 's'}`
          : `${minutes} minute${minutes === 1 ? '' : 's'}`;
        info(`Code expires in ${duration}.`);
        console.log('');
        const openBrowser = !process.env.SOMEWHERE_NO_BROWSER;
        if (openBrowser) console.log('  Opening your browser…');
        console.log(`  ${openBrowser ? "If it doesn't open, visit" : 'Visit'}: ${teal(approvalUrl)}`);
        console.log('');
        if (openBrowser) open(approvalUrl).catch(() => {
          // Browser didn't open — URL is already printed above
        });
      },
      onWaiting: () => {
        spinner = ora({
          text: 'Waiting for approval…  (press Ctrl+C to cancel)',
          color: 'cyan',
        }).start();
      },
    }, temporaryToken);
    (spinner as Ora | null)?.stop();
    saveConfig(config);
    success(`Logged in as ${teal(config.user.email || '(unknown)')}`);
    if (mergedProjectCount && mergedProjectCount > 0) {
      info(`Added ${mergedProjectCount} temporary project${mergedProjectCount === 1 ? '' : 's'} to ${config.user.email}.`);
    }
    success(name ? `Name: ${name}` : `Device: ${getDeviceKeyName()}`);
    success(`Access: ${describeScope(scope)}`);
    // What the approval page chose; an older platform sends no choice and nothing is printed.
    if (idleDays !== undefined) {
      success(idleDays === 0 ? 'Expires: never' : `Expires: when unused for ${idleDays} day${idleDays === 1 ? '' : 's'}`);
    }
    printPostLoginNext();
    process.exit(0);
  } catch (err) {
    (spinner as Ora | null)?.stop();
    if (err instanceof DeviceLoginTimeout || err instanceof DeviceLoginDenied) {
      error(err.message);
      process.exit(1);
    }
    const message = err instanceof Error ? err.message : String(err);
    error(message, temporaryToken ? undefined : err);
    process.exit(1);
  }
}

async function runBrowserCallbackLogin(): Promise<void> {
  for (const line of loginIntroLines()) console.log(line);
  const spinner = ora('Waiting for browser login…  (press Ctrl+C to cancel)').start();
  installCancelHandler(() => spinner);
  try {
    const config = await browserLogin();
    saveConfig(config);
    spinner.stop();
    success(`Logged in as ${teal(config.user.email)}`);
    printPostLoginNext();
    process.exit(0);
  } catch (err) {
    spinner.fail('Login failed');
    error(err instanceof Error ? err.message : String(err), err);
    process.exit(1);
  }
}

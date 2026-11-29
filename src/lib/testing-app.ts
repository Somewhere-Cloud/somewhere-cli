import { resolve } from 'node:path';
import { ApiClient } from './client.js';
import { describeCallError } from './form-accounts.js';
import { loadProjectConfig } from './config.js';
import { previewToolClient } from './preview-credential.js';
import { previewControl, previewCredentialFor, productionControl, readPreviewTarget } from './test-control.js';
import { buildStorageState, createTestIdentities, expiryOf, freshTestAddress, MAX_PER_CREATE, type InboxMessage, type PlaywrightStorageState } from './test-identities.js';
import { loadTestTarget } from './test-target.js';
import { privateMarker } from './test-response-capture.js';
import { runTestJob, testingDeveloperToken, type TestJob, type TestJobOptions, type TestJobTarget } from './testing-jobs.js';
import { managedFileSession, UserSession } from './test-session.js';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { DataRequest } from './test-session.js';

/** A person in the test: a managed test user (no sign-up form), already signed in. */
export interface TestActor extends Caller {
  id: string;
  email: string;
  /** App roles granted before users() returned. */
  roles: string[];
  session: UserSession;
}

/** users() by name: `users('owner', 'member')`, or with roles: `users({ agent: { roles: ['staff'] }, customer: {} })`. */
export type UserSpec = Record<string, { roles?: string[] }>;
type Named<K extends string> = { [P in K]: TestActor };

export interface TestInboxMessage extends InboxMessage { links: string[] }

export interface TestApp {
  origin: string;
  anonymous: UserSession;
  /** The same calls as a signed-out visitor. */
  signedOut: Caller;
  users(count: number): Promise<TestActor[]>;
  users<K extends string>(...names: [K, ...K[]]): Promise<Named<K>>;
  users<S extends UserSpec>(spec: S): Promise<Named<Extract<keyof S, string>>>;
  /** Records PASS or FAIL for the run and returns ok. Never throws. */
  check(label: string, ok: unknown, detail?: unknown): boolean;
  /** PASS when the reply's status is one of `status`; returns the reply's JSON body either way. */
  expect(reply: Reply, status: number | readonly number[], label: string): any; // eslint-disable-line @typescript-eslint/no-explicit-any
  /** A Playwright page on `path`, signed in as `user` (or signed out with null), after the app's sign-in state settles. */
  page(user: TestActor | null, path?: string): Promise<import('@playwright/test').Page>;
  /** Cleanup, then one summary line; sets the exit status (0 passed, 1 a check failed, 2 cleanup unconfirmed). */
  done(): Promise<void>;
  inboxAddress(name?: string): string;
  testInbox(email: string): Promise<TestInboxMessage[]>;
  signInWithLink(url: string): Promise<TestActor>;
  create(user: TestActor, table: string, values: Record<string, unknown>, key?: string): Promise<string | number>;
  plantMarker(user: TestActor, table: string, field: string, values?: Record<string, unknown>): Promise<string>;
  onCleanup(label: string, action: () => Promise<void>): void;
  runJob(job: TestJobTarget, options?: TestJobOptions): Promise<TestJob>;
  cleanup(): Promise<void>;
}

/** Open the linked deployment or this folder's exact saved preview. */
export async function openTestApp(options: { preview?: boolean; projectDir?: string } = {}): Promise<TestApp> {
  const root = resolve(options.projectDir ?? process.cwd());
  const projectId = loadProjectConfig(root)?.project_id;
  if (!projectId) throw new Error('Run the test from a linked Somewhere app folder.');
  const setup = options.preview
    ? previewCredentialFor(root, projectId)
    : undefined;
  const tool = setup && previewToolClient(setup.credential);
  const client = tool ? undefined : new ApiClient(testingDeveloperToken());
  const target = tool && setup
    ? await readPreviewTarget(tool, projectId, setup.previewSessionId)
    : await loadTestTarget(client!, projectId);
  const control = tool ? previewControl(tool, target) : undefined;
  const inbox = control ?? productionControl(client!, target, { liveInboxOnly: true });
  const origin = target.origin;
  // Both origins come from the linked project's routes. Preview adds one -dev suffix.
  const hostLabel = new URL(origin).hostname.split('.')[0];
  const subdomain = control ? hostLabel.replace(/-dev$/, '') : hostLabel;
  const inboxDomain = `${subdomain}.test.somewhere.site`;
  const emptyState: PlaywrightStorageState = { cookies: [], origins: [] };
  const cookie = await control?.previewCookie?.();
  if (cookie) {
    emptyState.cookies.push({
      name: cookie.name, value: cookie.value, domain: new URL(origin).hostname, path: '/',
      expires: Math.floor(cookie.expiresAt / 1000), httpOnly: true, secure: true, sameSite: 'Lax',
    });
  }
  const ids = new Set<string>();
  const actors = new Set<TestActor>();
  const managedRecipients = new Map<string, { id: string; since: number }>();
  const freshRecipients = new Map<string, number>();
  const invitees = new Set<string>();
  const signInLinks = new Map<string, string>();
  const cleanupSteps: Array<{ label: string; action: () => Promise<void> }> = [];
  let closed = false;
  const open = () => { if (closed) throw new Error('This test app has already been cleaned up.'); };
  const results = new Results();
  const pages = new Pages(root, origin);
  const add = (id: string, email: string, session: UserSession, roles: string[] = []): TestActor => {
    const actor = { id, email, roles, session, ...callerOf(session) };
    actors.add(actor);
    managedFileSession(session, root, id);
    return actor;
  };
  const onCleanup = (label: string, action: () => Promise<void>) => {
    open();
    cleanupSteps.push({ label, action });
  };
  const create = async (user: TestActor, table: string, values: Record<string, unknown>, key = 'id') => {
    open();
    if (!actors.has(user)) throw new Error('Choose a user created by this test app.');
    const nameUnknownRow = () => onCleanup(`row in ${table} created by ${user.id} with an unknown ID`, async () => {
      throw new Error('No row ID was returned.');
    });
    let response: Response;
    try { response = await user.session.data(table, { operation: 'create', values }); }
    catch (error) { nameUnknownRow(); throw error; }
    if (!response.ok) {
      if (response.status >= 500) nameUnknownRow();
      throw new Error(`Could not create a row in ${table} as ${user.id} (HTTP ${response.status}).`);
    }
    const body: unknown = await response.json().catch(() => null);
    const rows = body && typeof body === 'object' && 'data' in body ? body.data : undefined;
    const row: unknown = Array.isArray(rows) ? rows[0] : rows;
    const id: unknown = row && typeof row === 'object' && Object.hasOwn(row, key) ? (row as Record<string, unknown>)[key] : undefined;
    if (typeof id !== 'string' && typeof id !== 'number') {
      nameUnknownRow();
      throw new Error(`A row in ${table} may remain. The create returned no ${key}.`);
    }
    onCleanup(`row ${table}/${id}`, async () => {
      const removed = await user.session.data(table, { operation: 'delete', id });
      if (removed.ok) return;
      const probe = await user.session.data(table, { operation: 'get', id });
      const read = await probe.json().catch(() => null) as { data?: unknown } | null;
      if (probe.ok && read?.data === null) return;
      throw new Error(`Delete returned HTTP ${removed.status} and the row could not be confirmed gone.`);
    });
    return id;
  };
  // Users are made on the platform directly (no sign-up form), five per call, the calls in parallel.
  const makeUsers = async (count: number, rolesOf: (index: number) => string[]): Promise<TestActor[]> => {
    if (!Number.isInteger(count) || count < 1 || count > 25) throw new Error('Choose 1 to 25 test users.');
    const since = Date.now();
    if (control) {
      const out: TestActor[] = [];
      for (let i = 0; i < count; i++) {
        if (rolesOf(i).length) throw new Error('Roles are granted in production test runs only. In a preview, your app grants roles through its own server code.');
        const user = await control.createManagedUser!();
        ids.add(user.id);
        const session = new UserSession(origin, { target, storageState: emptyState });
        const login = await session.post('/api/auth/login', { email: user.email, password: user.password });
        if (!login.ok) throw new Error(`Could not sign in preview test user ${user.id} (HTTP ${login.status}).`);
        managedRecipients.set(user.email.toLowerCase(), { id: user.id, since });
        out.push(add(user.id, user.email, session));
      }
      return out;
    }
    const batches: number[] = [];
    for (let left = count; left > 0; left -= MAX_PER_CREATE) batches.push(Math.min(MAX_PER_CREATE, left));
    const settled = await Promise.allSettled(batches.map((size) => createTestIdentities(client!, projectId, 'user', size, 'script')));
    const issued = [];
    let failure: unknown;
    for (const result of settled) {
      if (result.status === 'fulfilled') { for (const identity of result.value.issued) issued.push({ identity, receivedAt: result.value.receivedAt }); continue; }
      failure ??= result.reason;
      const partial = result.reason as { createdIds?: unknown[] };
      for (const id of partial?.createdIds ?? []) if (typeof id === 'string') ids.add(id);
    }
    for (const { identity } of issued) ids.add(identity.user.id);
    if (failure) throw failure;
    const out = issued.map(({ identity, receivedAt }, i) => {
      const state = buildStorageState(origin, new URL(origin).hostname, identity, expiryOf(identity, receivedAt));
      managedRecipients.set(identity.user.email.toLowerCase(), { id: identity.user.id, since });
      return add(identity.user.id, identity.user.email, new UserSession(origin, { target, storageState: state }), rolesOf(i));
    });
    await Promise.all(out.flatMap((actor) => actor.roles.map(async (role) => {
      try { await client!.call('POST', '/auth/app-roles/grant', { project_id: projectId, user_id: actor.id, role }); }
      catch (error) { throw new Error(`Could not give test user ${actor.id} the role "${role}" (declare it in db/schema.ts appRoles with assignedBy: 'server'): ${describeCallError(error)}`); }
    })));
    return out;
  };
  const cleanup = async () => {
    if (closed) return;
    closed = true;
    signInLinks.clear();
    const remains: string[] = [];
    try { await pages.close(); } catch { remains.push('the test browser'); }
    for (const { label, action } of cleanupSteps.reverse()) {
      try { await action(); } catch { remains.push(label); }
    }
    if (invitees.size) {
      const result = await inbox.deleteSignups([...invitees]);
      for (const [id, why] of result.kept) remains.push(`invited test user ${id} (${why})`);
    }
    if (control) {
      for (const id of ids) {
        const reason = await control.deleteManagedUser!(id);
        if (reason) remains.push(`test user ${id} (${reason})`);
      }
      await control.close();
    } else if (ids.size) {
      try {
        await client!.call('DELETE', '/auth/test-users', { project_id: projectId, ids: [...ids] });
        const { identities } = await client!.call<{ identities: Array<{ id: string }> }>('GET', '/auth/test-users', undefined, { project_id: projectId });
        for (const user of identities) if (ids.has(user.id)) remains.push(`test user ${user.id}`);
      } catch (error) {
        remains.push(`test users ${[...ids].join(', ')} (${describeCallError(error)})`);
      }
    }
    if (remains.length) throw new Error(`Could not confirm cleanup of ${remains.join(', ')}.`);
  };
  const anonymous = new UserSession(origin, { target, storageState: emptyState });
  return {
    origin,
    anonymous,
    signedOut: callerOf(anonymous),
    check: (label, ok, detail) => results.check(label, ok, detail),
    expect: (reply, status, label) => results.expect(reply, status, label),
    async page(user, path = '/') {
      open();
      if (user !== null && !actors.has(user)) throw new Error('Choose a user created by this test app, or null for signed out.');
      return pages.open(user ? await user.session.storageState() : emptyState, path) as unknown as Promise<import('@playwright/test').Page>;
    },
    async done() {
      let left: string | undefined;
      try { await cleanup(); } catch (error) { left = error instanceof Error ? error.message : String(error); }
      console.log(`${results.passed} passed, ${results.failed} failed${left ? `. ${left}` : '. Test users deleted.'}`);
      process.exitCode = results.failed ? 1 : left ? 2 : 0;
    },
    async users(...args: unknown[]): Promise<any> { // eslint-disable-line @typescript-eslint/no-explicit-any
      open();
      if (typeof args[0] === 'number') return makeUsers(args[0], () => []);
      const spec: UserSpec = typeof args[0] === 'object' && args[0] !== null
        ? args[0] as UserSpec
        : Object.fromEntries(args.map((name) => [String(name), {}]));
      const names = Object.keys(spec);
      if (!names.length || new Set(names).size !== names.length) throw new Error('Name each test user once, for example users(\'owner\', \'member\', \'outsider\').');
      const made = await makeUsers(names.length, (i) => spec[names[i]].roles ?? []);
      return Object.fromEntries(names.map((name, i) => [name, made[i]]));
    },
    inboxAddress(name = 'invite') {
      open();
      const email = freshTestAddress(subdomain, name);
      freshRecipients.set(email, Date.now());
      return email;
    },
    async testInbox(email) {
      open();
      const address = email.trim().toLowerCase();
      const [local, domain, extra] = address.split('@');
      if (!local || /\s/.test(local) || domain !== inboxDomain || extra !== undefined) {
        throw new Error(`Use an address at ${inboxDomain} for this app’s test inbox.`);
      }
      const since = managedRecipients.get(address)?.since ?? freshRecipients.get(address) ?? 0;
      const messages = await inbox.inbox(address, { since, ms: 3_000 });
      open();
      return messages.filter(message => Date.parse(message.created_at) > since).map(message => {
        const links = new Set<string>();
        if (message.magic_link) {
          links.add(message.magic_link);
          const url = URL.parse(message.magic_link);
          if (url?.origin === origin && url.pathname === '/auth/magic' && url.searchParams.get('token')) {
            signInLinks.set(message.magic_link, address);
          }
        }
        for (const match of [message.text, message.html].join(' ').matchAll(/https?:\/\/[^\s<>"']+/gi)) {
          links.add(match[0].replaceAll('&amp;', '&').replace(/[.,]+$/, ''));
        }
        return { ...message, links: [...links] };
      });
    },
    async signInWithLink(url) {
      open();
      const address = signInLinks.get(url);
      if (!address) throw new Error('Use a sign-in link from this test app’s inbox.');
      signInLinks.delete(url);
      const token = new URL(url).searchParams.get('token');
      const session = new UserSession(origin, { target, storageState: emptyState });
      const response = await session.post('/api/auth/magic-link/verify', { token });
      open();
      if (!response.ok) throw new Error(`Could not sign in with the link (HTTP ${response.status}).`);
      const body = await response.json() as { cookie_session?: boolean; user?: { id?: string; email?: string } };
      const id = body.user?.id;
      const managed = managedRecipients.get(address);
      if (!body.cookie_session || typeof id !== 'string' || !id || body.user?.email?.toLowerCase() !== address ||
          (managed && managed.id !== id)) {
        throw new Error('The link did not sign in the expected test user.');
      }
      // Reading a manually chosen inbox does not claim ownership of its account.
      if (freshRecipients.has(address)) invitees.add(id);
      return add(id, address, session);
    },
    create,
    async plantMarker(user, table, field, values = {}) {
      const marker = privateMarker();
      await create(user, table, { ...values, [field]: marker });
      return marker;
    },
    onCleanup,
    runJob(job, opts) {
      open();
      return runTestJob(target, job, opts, setup?.credential);
    },
    cleanup,
  };
}


/** An app's answer, already read: the status, the parsed JSON body (or null) and the raw text. */
export interface Reply {
  status: number;
  ok: boolean;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- the app's own JSON, whatever its shape
  text: string;
  requestId: string | null;
}

/** What every person in a test can do: call the app's routes and its data endpoint as themselves. */
export interface Caller {
  get(path: string): Promise<Reply>;
  post(path: string, body?: unknown): Promise<Reply>;
  put(path: string, body?: unknown): Promise<Reply>;
  patch(path: string, body?: unknown): Promise<Reply>;
  delete(path: string, body?: unknown): Promise<Reply>;
  data(table: string, request: DataRequest): Promise<Reply>;
}

export async function readReply(response: Response): Promise<Reply> {
  const text = await response.text();
  let body: unknown = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return {
    status: response.status, ok: response.ok, body, text,
    requestId: response.headers.get('x-request-id') ?? response.headers.get('cf-ray'),
  };
}

export function callerOf(session: UserSession): Caller {
  const send = async (method: string, path: string, body?: unknown) => readReply(await session.request(path, body === undefined
    ? { method }
    : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
  return {
    get: (path) => send('GET', path),
    post: (path, body) => send('POST', path, body ?? {}),
    put: (path, body) => send('PUT', path, body ?? {}),
    patch: (path, body) => send('PATCH', path, body ?? {}),
    delete: (path, body) => send('DELETE', path, body),
    data: async (table, request) => readReply(await session.data(table, request)),
  };
}

/** PASS/FAIL lines and the run's exit status. Checks never throw, so one run reports every result. */
export class Results {
  passed = 0;
  failed = 0;
  check(label: string, ok: unknown, detail?: unknown): boolean {
    if (ok) { this.passed++; console.log(`PASS ${label}`); return true; }
    this.failed++;
    const shown = detail === undefined ? '' : ` — ${detail instanceof Error ? detail.message : typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    console.log(`FAIL ${label}${shown.length > 400 ? shown.slice(0, 400) + '…' : shown}`);
    return false;
  }
  expect(reply: Reply, status: number | readonly number[], label: string): any { // eslint-disable-line @typescript-eslint/no-explicit-any
    const wanted = typeof status === 'number' ? [status] : status;
    const ok = wanted.includes(reply.status);
    this.check(label, ok, ok ? undefined
      : `expected ${wanted.join(' or ')}, got ${reply.status}${reply.requestId ? ` (request ${reply.requestId})` : ''}: ${reply.text.slice(0, 200)}`);
    return reply.body;
  }
}

/** Minimal Playwright shapes, so the CLI never depends on Playwright. */
interface PwLocator { count(): Promise<number>; waitFor(options: { state: 'detached'; timeout: number }): Promise<void> }
interface PwPage { goto(url: string): Promise<unknown>; locator(selector: string): PwLocator; context(): PwContext }
interface PwContext { newPage(): Promise<PwPage>; close(): Promise<void> }
interface PwBrowser { newContext(options: { baseURL: string; storageState: PlaywrightStorageState }): Promise<PwContext>; close(): Promise<void> }
interface Pw { chromium: { launch(): Promise<PwBrowser> } }

/** One headless browser per test app, from the app folder's own Playwright install. */
export class Pages {
  private browser?: Promise<PwBrowser>;
  constructor(private readonly root: string, private readonly origin: string) {}
  async open(state: PlaywrightStorageState, path: string): Promise<PwPage> {
    this.browser ??= (() => {
      const require = createRequire(join(this.root, 'package.json'));
      let pw: Pw;
      try { pw = require('playwright') as Pw; } catch {
        try { pw = require('@playwright/test') as Pw; } catch {
          throw new Error('app.page() uses Playwright from this folder: npm install -D playwright && npx playwright install chromium');
        }
      }
      return pw.chromium.launch();
    })();
    const context = await (await this.browser).newContext({ baseURL: this.origin, storageState: state });
    const page = await context.newPage();
    await page.goto(path);
    // Apps on the SDK mark <html data-sw-auth>; wait until it has settled, so a check never races "Loading…".
    if (await page.locator('html[data-sw-auth]').count()) {
      await page.locator('html[data-sw-auth="checking"]').waitFor({ state: 'detached', timeout: 10_000 });
    }
    return page;
  }
  async close(): Promise<void> {
    const browser = this.browser;
    this.browser = undefined;
    if (browser) await (await browser).close();
  }
}

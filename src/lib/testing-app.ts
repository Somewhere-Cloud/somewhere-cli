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
import { rememberSecrets, scrub } from './test-diagnostics.js';
import { CliApiError } from './client.js';

/** A person in the test: a managed test user (no sign-up form), already signed in. */
export interface TestActor extends Caller {
  /** The name it was made under (`users('owner')` → 'owner'), or 'user 1', 'user 2'… for users(count). */
  name: string;
  id: string;
  email: string;
  /** App roles granted before users() returned. */
  roles: string[];
  session: UserSession;
}

/** users() by name: `users('owner', 'member')`, or with roles: `users({ agent: { roles: ['staff'] }, customer: {} })`. */
export type UserSpec = Record<string, { roles?: string[] }>;
/** `show: true` prints the reply body (or the detail) on a FAIL, with secret-shaped fields hidden. */
export interface ShowOptions { show?: boolean }
/** `['DELETE', '/api/comments/1']` or `['POST', '/api/tasks/1/comments', { body: 'x' }]`. */
/** A route: `['DELETE', '/api/comments/1']`, `['POST', '/api/tasks/1/comments', { body: 'x' }]`; or the app data
 *  endpoint: `['DATA', 'contacts', { operation: 'get', id }]`. */
export type RefusedRequest =
  | readonly [method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown]
  | readonly [method: 'DATA', table: string, request: DataRequest];
/** `control`: a user who must be allowed the same reads (GET routes, data get and list), proving there was something
 *  to refuse. Writes are never sent as the control. */
export interface RefuseOptions { status?: number | readonly number[]; lacks?: string | readonly string[]; label?: string; control?: TestActor }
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
  /** Records PASS or FAIL for the run and returns ok. Never throws. A FAIL shows an Error's message or a
   *  string, scrubbed; other details only with `{ show: true }`. */
  check(label: string, ok: unknown, detail?: unknown, options?: ShowOptions): boolean;
  /** PASS when the reply's status is one of `status`; returns the reply's JSON body either way. A FAIL shows the
   *  status, request id and the body's error code and message; `{ show: true }` also prints the body, scrubbed. */
  expect(reply: Reply, status: number | readonly number[], label: string, options?: ShowOptions): any; // eslint-disable-line @typescript-eslint/no-explicit-any
  /** Sends every request as every user in parallel and records one PASS or FAIL per pair: PASS when the answer is
   *  a refusal (401, 403 or 404 unless `status` says otherwise) and contains none of `lacks`. Returns whether all passed. */
  refuse(who: Caller | readonly Caller[], requests: readonly RefusedRequest[], options?: RefuseOptions): Promise<boolean>;
  /** A Playwright page on `path`, signed in as `user` (or signed out with null), after the app's sign-in state settles. */
  page(user: TestActor | null, path?: string): Promise<import('@playwright/test').Page>;
  /** The screen as that user (null: signed out) on `path`, settled: see, notSee, count, click, fill, select, upload,
   *  go, in, url, text, attr, lacks, signUp, signIn, signOut. Every check records PASS or FAIL; nothing throws. */
  screen(user: TestActor | null, path?: string): Promise<Screen>;
  /** Cleanup, then one summary line; sets the exit status: 2 while any cleanup is unconfirmed, else 1 if a check
   *  failed, else 0. Calling it again retries only what is still unconfirmed. */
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
/** `playwright`: where Playwright is installed when it is not in this folder, e.g. '/opt/tools/node_modules/playwright'
 *  (or the module itself). Only app.page() uses it. */
export async function openTestApp(options: { preview?: boolean; projectDir?: string; playwright?: string | object } = {}): Promise<TestApp> {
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
  let lostCreates = 0;
  let routeWrites = 0;
  const open = () => { if (closed) throw new Error('This test app has already been cleaned up.'); };
  const results = new Results();
  const pages = new Pages(root, origin, options.playwright);
  const add = (id: string, email: string, session: UserSession, roles: string[] = [], name = `user ${actors.size + 1}`): TestActor => {
    const actor = { name, id, email, roles, session, ...callerOf(session, () => { routeWrites++; }) };
    // On kit users, expectRefused records PASS or FAIL like every other check, instead of passing silently.
    const refusedAs = session.expectRefused.bind(session) as (...args: unknown[]) => Promise<void>;
    (session as unknown as { expectRefused: (...args: unknown[]) => Promise<void> }).expectRefused = async (...args: unknown[]) => {
      const label = `refused: ${name} ${typeof args[0] === 'string' ? args[0] : ''}${args[1] && typeof args[1] === 'object' && 'operation' in (args[1] as object) ? ` ${(args[1] as { operation: string }).operation}` : ''}`;
      try { await refusedAs(...args); results.check(label, true); } catch (error) { results.check(label, false, error); }
    };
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
  const makeUsers = async (count: number, rolesOf: (index: number) => string[], nameOf: (index: number) => string | undefined = () => undefined): Promise<TestActor[]> => {
    if (!Number.isInteger(count) || count < 1 || count > 25) throw new Error('Choose 1 to 25 test users.');
    const since = Date.now();
    if (control) {
      const out: TestActor[] = [];
      for (let i = 0; i < count; i++) {
        if (rolesOf(i).length) throw new Error('Roles are granted in production test runs only. In a preview, your app grants roles through its own server code.');
        const user = await control.createManagedUser!();
        ids.add(user.id);
        rememberSecrets(user.password);
        const session = new UserSession(origin, { target, storageState: emptyState });
        const login = await session.post('/api/auth/login', { email: user.email, password: user.password });
        if (!login.ok) throw new Error(`Could not sign in preview test user ${user.id} (HTTP ${login.status}).`);
        managedRecipients.set(user.email.toLowerCase(), { id: user.id, since });
        out.push(add(user.id, user.email, session, [], nameOf(i)));
      }
      return out;
    }
    const batches: number[] = [];
    for (let left = count; left > 0; left -= MAX_PER_CREATE) batches.push(Math.min(MAX_PER_CREATE, left));
    const settled = await Promise.allSettled(batches.map((size) => createTestIdentities(client!, projectId, 'user', size, 'script', { sweep: false })));
    const issued = [];
    let failure: unknown;
    for (const [index, result] of settled.entries()) {
      if (result.status === 'fulfilled') { for (const identity of result.value.issued) issued.push({ identity, receivedAt: result.value.receivedAt }); continue; }
      failure ??= result.reason;
      const partial = result.reason as { createdIds?: unknown[] };
      const named = (partial?.createdIds ?? []).filter((id): id is string => typeof id === 'string');
      for (const id of named) ids.add(id);
      // A platform refusal (4xx) created nobody. Anything else (a lost answer, a 5xx) may have created users
      // this run cannot name, so cleanup can never be confirmed for them.
      const refused = result.reason instanceof CliApiError && result.reason.statusCode >= 400 && result.reason.statusCode < 500;
      if (!refused && named.length < batches[index]) lostCreates++;
    }
    for (const { identity } of issued) { ids.add(identity.user.id); rememberSecrets(identity.access_token, identity.refresh_token); }
    if (failure instanceof CliApiError && failure.code === 'TEST_USERS_CAP_REACHED') {
      throw new Error(`This app already has 25 live test users, from other or unfinished runs, so none were made. A test user stops counting 24 hours after it was made. `
        + `To make room now, list them with somewhere api GET "/v1/auth/test-users?project_id=${projectId}" and delete the ones no run is using: `
        + `somewhere api DELETE /v1/auth/test-users -d '{"project_id":"${projectId}","ids":["<id>"]}'.`);
    }
    if (failure) throw new Error(scrub(failure instanceof Error ? failure.message : String(failure)));
    const out = issued.map(({ identity, receivedAt }, i) => {
      const state = buildStorageState(origin, new URL(origin).hostname, identity, expiryOf(identity, receivedAt));
      managedRecipients.set(identity.user.email.toLowerCase(), { id: identity.user.id, since });
      return add(identity.user.id, identity.user.email, new UserSession(origin, { target, storageState: state }), rolesOf(i), nameOf(i));
    });
    await Promise.all(out.flatMap((actor) => actor.roles.map(async (role) => {
      try { await client!.call('POST', '/auth/app-roles/grant', { project_id: projectId, user_id: actor.id, role }); }
      catch (error) { throw new Error(scrub(`Could not give test user ${actor.id} the role "${role}" (declare it in db/schema.ts appRoles with assignedBy: 'server'): ${describeCallError(error)}`)); }
    })));
    return out;
  };
  // Cleanup is retried, never assumed: each call works only on what is still unconfirmed, and what it cannot
  // confirm stays unconfirmed for the next call. Concurrent calls share one attempt.
  let attempt: Promise<string[]> | undefined;
  const attemptCleanup = async (): Promise<string[]> => {
    signInLinks.clear();
    const remains: string[] = [];
    try { await pages.close(); } catch { remains.push('the test browser'); }
    for (const step of [...cleanupSteps].reverse()) {
      try { await step.action(); cleanupSteps.splice(cleanupSteps.indexOf(step), 1); } catch { remains.push(step.label); }
    }
    if (invitees.size) {
      // Invitees are ordinary sign-ups: delete only the accounts, never a team, which may predate the run.
      try {
        const result = await inbox.deleteSignups([...invitees], { groups: false });
        for (const id of [...invitees]) if (!result.kept.has(id)) invitees.delete(id);
        for (const [id, why] of result.kept) remains.push(`invited test user ${id} (${why})`);
      } catch (error) { remains.push(`invited test users ${[...invitees].join(', ')} (${describeCallError(error)})`); }
    }
    if (control) {
      for (const id of [...ids]) {
        const reason = await control.deleteManagedUser!(id);
        if (reason) remains.push(`test user ${id} (${reason})`); else ids.delete(id);
      }
      if (!ids.size && !remains.length) await control.close();
    } else if (ids.size) {
      try {
        await client!.call('DELETE', '/auth/test-users', { project_id: projectId, ids: [...ids] });
        const { identities } = await client!.call<{ identities: Array<{ id: string }> }>('GET', '/auth/test-users', undefined, { project_id: projectId });
        const left = new Set(identities.map((user) => user.id));
        for (const id of [...ids]) if (left.has(id)) remains.push(`test user ${id}`); else ids.delete(id);
      } catch (error) {
        remains.push(`test users ${[...ids].join(', ')} (${describeCallError(error)})`);
      }
    }
    if (lostCreates) remains.push(`test users from ${lostCreates} create request(s) whose answer was lost (GET /v1/auth/test-users lists them)`);
    return remains.map(scrub);
  };
  const cleanup = async () => {
    closed = true;
    const remains = await (attempt ??= attemptCleanup().finally(() => { attempt = undefined; }));
    if (remains.length) throw new Error(`Could not confirm cleanup of ${remains.join(', ')}.`);
  };
  const anonymous = new UserSession(origin, { target, storageState: emptyState });
  const signedOut = callerOf(anonymous, () => { routeWrites++; });
  const nameOf = (caller: Caller) => caller === signedOut ? 'signed out' : [...actors].find((actor) => actor === caller)?.name ?? 'caller';
  return {
    origin,
    anonymous,
    signedOut,
    check: (label, ok, detail, options) => results.check(label, ok, detail, options),
    expect: (reply, status, label, options) => results.expect(reply, status, label, options),
    async refuse(who, requests, options = {}) {
      open();
      const callers = Array.isArray(who) ? who as readonly Caller[] : [who as Caller];
      const allowed = options.status === undefined ? [401, 403, 404] : typeof options.status === 'number' ? [options.status] : options.status;
      const lacks = options.lacks === undefined ? [] : typeof options.lacks === 'string' ? [options.lacks] : options.lacks;
      const label = options.label ?? 'refused';
      const send = (caller: Caller, request: RefusedRequest): Promise<Reply> => request[0] === 'DATA'
        ? caller.data(request[1], request[2])
        : (caller[request[0].toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete'] as (path: string, body?: unknown) => Promise<Reply>)(request[1], request[2]);
      const named = (request: RefusedRequest) => request[0] === 'DATA' ? `data ${request[1]} ${request[2].operation}` : `${request[0]} ${request[1]}`;
      // A scoped data read answers 200 with nothing in it: that is the refusal. DATA_CONTRACT_* means it never ran.
      const empty = (reply: Reply) => reply.status === 200 && reply.body && typeof reply.body === 'object'
        && (reply.body.data === null || (Array.isArray(reply.body.data) && reply.body.data.length === 0));
      const pairs = callers.flatMap((caller) => requests.map((request) => ({ caller, request })));
      const replies = await Promise.allSettled(pairs.map(({ caller, request }) => send(caller, request)));
      let all = true;
      replies.forEach((settled, i) => {
        const { caller, request } = pairs[i];
        const line = `${label}: ${nameOf(caller)} ${named(request)}`;
        if (settled.status === 'rejected') { all = results.check(line, false, settled.reason) && all; return; }
        const reply = settled.value;
        const leaked = lacks.findIndex((text) => text && reply.text.includes(text));
        // With lacks, an own-data answer (2xx) that leaves all of it out counts as hidden.
        const refused = allowed.includes(reply.status) || (request[0] === 'DATA' && options.status === undefined && empty(reply))
          || (lacks.length > 0 && reply.ok && leaked < 0);
        if (!refused) { results.expect(reply, allowed, line); all = false; return; }
        if (!results.check(line, leaked < 0, `answered ${reply.status} but contains lacks[${leaked}]`)) all = false;
      });
      if (options.control) {
        const reads = requests.filter((request) => request[0] === 'GET' || (request[0] === 'DATA' && (request[2].operation === 'get' || request[2].operation === 'list')));
        const controls = await Promise.allSettled(reads.map((request) => send(options.control!, request)));
        controls.forEach((settled, i) => {
          const line = `${label}: control ${options.control!.name} ${named(reads[i])}`;
          if (settled.status === 'rejected') { all = results.check(line, false, settled.reason) && all; return; }
          const ok = settled.value.ok && !empty(settled.value);
          if (!results.check(line, ok, ok ? undefined : settled.value)) all = false;
        });
      }
      return all;
    },
    async page(user, path = '/') {
      open();
      if (user !== null && !actors.has(user)) throw new Error('Choose a user created by this test app, or null for signed out.');
      return pages.open(user ? await user.session.storageState() : emptyState, path) as unknown as Promise<import('@playwright/test').Page>;
    },
    async screen(user, path = '/') {
      open();
      if (user !== null && !actors.has(user)) throw new Error('Choose a user created by this test app, or null for signed out.');
      const hooks = { testDomain: inboxDomain, signedUp: (account: ScreenAccount) => { invitees.add(account.id); } };
      let page: unknown;
      try {
        page = await pages.open(user ? await user.session.storageState() : emptyState, path, (opened) => watchTraffic(opened));
      } catch (error) {
        results.check(`open ${path}`, false, error);
        // A screen whose page never opened records FAIL for each later check instead of throwing.
        return new Screen(new Proxy({}, { get: () => () => Promise.reject(new Error('the page did not open')) }), results, hooks);
      }
      const screen = new Screen(page, results, hooks);
      await screen.settle();
      return screen;
    },
    async done() {
      let left: string | undefined;
      try { await cleanup(); } catch (error) { left = error instanceof Error ? error.message : String(error); }
      const rows = routeWrites ? ' Rows your app\'s routes created during the run, if any, stay in its tables unless removed in app.onCleanup().' : '';
      console.log(`${results.passed} passed, ${results.failed} failed${left ? `. ${left}` : '. Test users deleted.'}${rows}`);
      process.exitCode = left ? 2 : results.failed ? 1 : 0;
    },
    async users(...args: unknown[]): Promise<any> { // eslint-disable-line @typescript-eslint/no-explicit-any
      open();
      if (typeof args[0] === 'number') return makeUsers(args[0], () => []);
      const spec: UserSpec = typeof args[0] === 'object' && args[0] !== null
        ? args[0] as UserSpec
        : Object.fromEntries(args.map((name) => [String(name), {}]));
      const names = Object.keys(spec);
      if (!names.length || new Set(names).size !== names.length) throw new Error('Name each test user once, for example users(\'owner\', \'member\', \'outsider\').');
      const made = await makeUsers(names.length, (i) => spec[names[i]].roles ?? [], (i) => names[i]);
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

export function callerOf(session: UserSession, onWrite: () => void = () => {}): Caller {
  const send = async (method: string, path: string, body?: unknown) => {
    const reply = await readReply(await session.request(path, body === undefined
      ? { method }
      : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
    if (method !== 'GET' && reply.ok) onWrite();
    return reply;
  };
  return {
    get: (path) => send('GET', path),
    post: (path, body) => send('POST', path, body ?? {}),
    put: (path, body) => send('PUT', path, body ?? {}),
    patch: (path, body) => send('PATCH', path, body ?? {}),
    delete: (path, body) => send('DELETE', path, body),
    data: async (table, request) => {
      const reply = await readReply(await session.data(table, request));
      if (request.operation !== 'list' && request.operation !== 'get' && reply.ok) onWrite();
      return reply;
    },
  };
}

/** PASS/FAIL lines and the run's exit status. Checks never throw, so one run reports every result. */
const SECRET_KEY = /token|secret|password|passcode|cookie|authorization|session|api[_-]?key|signature|otp|code_verifier|magic|credential/i;
/** A body for the agent's own eyes: secret-shaped fields hidden, known credentials and capability links scrubbed. */
function shown(value: unknown, depth = 0): unknown {
  if (Array.isArray(value)) return depth > 6 ? '[…]' : value.map((item) => shown(item, depth + 1));
  if (value && typeof value === 'object') {
    if (depth > 6) return '{…}';
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, SECRET_KEY.test(key) ? '[hidden]' : shown(item, depth + 1)]));
  }
  return value;
}
const cut = (text: string, max: number) => (text.length > max ? text.slice(0, max) + '…' : text);
function showBody(reply: Reply): string {
  return cut(scrub(reply.body === null ? reply.text : JSON.stringify(shown(reply.body))), 2000);
}

/** PASS/FAIL lines and the run's exit status. Checks never throw, so one run reports every result. A FAIL line
 *  never carries a raw body, headers, tokens or cookies unless the call asks with { show: true }. */
export class Results {
  passed = 0;
  failed = 0;
  private line(label: string, ok: boolean, detail?: string): boolean {
    if (ok) { this.passed++; console.log(`PASS ${scrub(label)}`); return true; }
    this.failed++;
    console.log(`FAIL ${scrub(label)}${detail ? ` — ${cut(scrub(detail), 600)}` : ''}`);
    return false;
  }
  check(label: string, ok: unknown, detail?: unknown, options: ShowOptions = {}): boolean {
    if (ok) return this.line(label, true);
    let text: string | undefined;
    if (detail === undefined || detail === null) text = undefined;
    else if (detail instanceof Error) text = detail.message;
    else if (typeof detail !== 'object') text = String(detail);
    else if (isReply(detail)) text = replySummary(detail) + (options.show ? `: ${showBody(detail)}` : '');
    else text = options.show ? JSON.stringify(shown(detail)) : 'details hidden; pass { show: true } to print them';
    return this.line(label, false, text);
  }
  expect(reply: Reply, status: number | readonly number[], label: string, options: ShowOptions = {}): any { // eslint-disable-line @typescript-eslint/no-explicit-any
    const wanted = typeof status === 'number' ? [status] : status;
    const ok = wanted.includes(reply.status);
    this.line(label, ok, ok ? undefined
      : `expected ${wanted.join(' or ')}, got ${replySummary(reply)}${options.show ? `: ${showBody(reply)}` : ''}`);
    return reply.body;
  }
}
function isReply(value: object): value is Reply {
  return typeof (value as Reply).status === 'number' && typeof (value as Reply).text === 'string';
}
/** Status, request id, and the body's typed error code and message, which apps write to be shown. */
function replySummary(reply: Reply): string {
  const body = reply.body && typeof reply.body === 'object' ? reply.body as Record<string, unknown> : {};
  const code = typeof body.error === 'string' ? body.error : typeof body.code === 'string' ? body.code : undefined;
  const message = typeof body.message === 'string' ? body.message : undefined;
  return `${reply.status}${reply.requestId ? ` (request ${reply.requestId})` : ''}${code ? ` ${code}` : ''}${message ? `: ${cut(message, 200)}` : ''}`;
}

/** Minimal Playwright shapes, so the CLI never depends on Playwright. */
interface PwLocator { count(): Promise<number>; waitFor(options: { state: 'detached'; timeout: number }): Promise<void> }
interface PwPage { goto(url: string): Promise<unknown>; locator(selector: string): PwLocator; context(): PwContext; on(event: string, handler: (value: any) => void): void } // eslint-disable-line @typescript-eslint/no-explicit-any
interface PwContext { newPage(): Promise<PwPage>; close(): Promise<void> }
interface PwBrowser { newContext(options: { baseURL: string; storageState: PlaywrightStorageState }): Promise<PwContext>; close(): Promise<void> }
interface Pw { chromium: { launch(options?: { args?: string[] }): Promise<PwBrowser> } }

/** One headless browser per test app, from the app folder's own Playwright install. */
export class Pages {
  private browser?: Promise<PwBrowser>;
  constructor(private readonly root: string, private readonly origin: string, private readonly playwright?: string | object) {}
  async open(state: PlaywrightStorageState, path: string, beforeGoto?: (page: PwPage) => void): Promise<PwPage> {
    this.browser ??= (() => {
      const require = createRequire(join(this.root, 'package.json'));
      let pw: Pw | undefined = typeof this.playwright === 'object' ? this.playwright as Pw : undefined;
      // An explicit path first, then this folder (and NODE_PATH), as Node itself resolves it.
      const given = typeof this.playwright === 'string' ? this.playwright : process.env.PLAYWRIGHT_MODULE || process.env.PW_PATH;
      for (const name of pw ? [] : [...(given ? [given] : []), 'playwright', '@playwright/test']) {
        try { pw = require(name) as Pw; break; } catch { /* try the next */ }
      }
      if (!pw?.chromium) {
        throw new Error('Screen checks need Playwright. If it is installed outside this folder, pass its path: openTestApp({ playwright: \'/path/to/node_modules/playwright\' }) or set PLAYWRIGHT_MODULE. Otherwise: npm install -D playwright && npx playwright install chromium');
      }
      // --in-process-gpu: headless Chromium whose GPU process cannot start (seen on macOS) still draws.
      return pw.chromium.launch({ args: ['--in-process-gpu'] });
    })();
    const context = await (await this.browser).newContext({ baseURL: this.origin, storageState: state });
    const page = await context.newPage();
    beforeGoto?.(page);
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

/** A file for Screen.upload: a path on disk, or a name and its content. */
export type ScreenFile = string | { name: string; content: string | Uint8Array; type?: string };
export interface ScreenAccount { id: string; email: string; password: string }

/* eslint-disable @typescript-eslint/no-explicit-any -- Playwright objects; the CLI does not depend on Playwright. */
const SCREEN_TIMEOUT = 10_000;
const QUIET_MS = 300;
const RESERVED_EMAIL = /@(?:[^@]+\.)?(?:example|test|invalid)$|@(?:[^@]+\.)?example\.(?:com|org|net)$/i;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Requests a page has in flight, so "settled" can mean the page stopped loading. Streams never finish and are ignored. */
const traffic = new WeakMap<object, { inflight: Set<unknown>; last: number }>();
export function watchTraffic(page: any): void {
  const state = { inflight: new Set<unknown>(), last: Date.now() };
  traffic.set(page, state);
  const done = (request: unknown) => { state.inflight.delete(request); state.last = Date.now(); };
  page.on('request', (request: any) => {
    if (['eventsource', 'websocket'].includes(request.resourceType())) return;
    state.inflight.add(request); state.last = Date.now();
  });
  page.on('requestfinished', done);
  page.on('requestfailed', done);
}

/**
 * What a person sees and clicks, by data-testid, with the waiting built in. Every check records one PASS or
 * FAIL and never throws; an action that fails records FAIL and the run goes on.
 */
export class Screen {
  constructor(readonly page: any, private readonly results: Results, private readonly hooks: {
    signedUp(account: ScreenAccount): void; testDomain: string;
  }, private readonly scope: any = page, private readonly where = '') {}

  private find(testid: string, text?: string): any {
    const all = this.scope.locator(`[data-testid="${testid.replace(/"/g, '\\"')}"]`);
    return text === undefined ? all : all.filter({ hasText: text });
  }
  private name(verb: string, testid: string, text?: string): string {
    return `${verb} ${this.where}${testid}${text === undefined ? '' : ` "${text}"`}`;
  }
  /** The page stopped loading: sign-in settled, nothing marked data-sw-data="loading", no request for 300 ms. */
  async settle(timeout = SCREEN_TIMEOUT): Promise<boolean> {
    const deadline = Date.now() + timeout;
    const state = traffic.get(this.page);
    while (Date.now() < deadline) {
      const quiet = !state || (state.inflight.size === 0 && Date.now() - state.last >= QUIET_MS);
      const ready = quiet && await this.page.evaluate(`!document.querySelector('html[data-sw-auth="checking"], [data-sw-data="loading"]')`).catch(() => false);
      if (ready) return true;
      await pause(100);
    }
    return false;
  }
  private async describe(testid: string): Promise<string> {
    const all = this.find(testid);
    const n = await all.count().catch(() => 0);
    if (!n) return `no element with data-testid="${testid}" on ${new URL(this.page.url()).pathname}`;
    const first = (await all.first().innerText({ timeout: 1000 }).catch(() => '')).trim().replace(/\s+/g, ' ');
    return `${n} with data-testid="${testid}"; the first reads "${first.slice(0, 80)}"`;
  }
  private async act(label: string, work: () => Promise<unknown>): Promise<boolean> {
    try { await work(); await this.settle(); return true; }
    catch (error) { return this.results.check(label, false, error instanceof Error ? error.message.split('\n')[0] : error); }
  }

  /** Passes once an element with this test id (containing `text`) is visible; waits up to 10 s. */
  async see(testid: string, text?: string, label = this.name('see', testid, text)): Promise<boolean> {
    try { await this.find(testid, text).first().waitFor({ state: 'visible', timeout: SCREEN_TIMEOUT }); return this.results.check(label, true); }
    catch { return this.results.check(label, false, await this.describe(testid)); }
  }
  /** Passes when, once the page has settled, no visible element with this test id (containing `text`) is there. */
  async notSee(testid: string, text?: string, label = this.name('not see', testid, text)): Promise<boolean> {
    if (!(await this.settle())) return this.results.check(label, false, 'the page did not settle in 10 s, so absence cannot be told');
    const all = this.find(testid, text);
    const n = await all.count();
    let visible = 0;
    for (let i = 0; i < n; i++) if (await all.nth(i).isVisible()) visible++;
    return this.results.check(label, visible === 0, visible ? `${visible} visible` : undefined);
  }
  /** Passes when, once the page has settled, its text and markup contain none of `text` (a leak check). */
  async lacks(text: string, label = `page lacks "${text}"`): Promise<boolean> {
    if (!(await this.settle())) return this.results.check(label, false, 'the page did not settle in 10 s, so absence cannot be told');
    const html: string = await this.page.content().catch(() => '');
    return this.results.check(label, !html.includes(text), html.includes(text) ? 'it is on the page' : undefined);
  }
  /** Passes once exactly `n` elements with this test id (containing `text`) are visible; waits up to 10 s. */
  async count(testid: string, n: number, text?: string, label = `${this.name('count', testid, text)} = ${n}`): Promise<boolean> {
    const deadline = Date.now() + SCREEN_TIMEOUT;
    let seen = -1;
    while (Date.now() < deadline) {
      const all = this.find(testid, text);
      const total = await all.count().catch(() => 0);
      seen = 0;
      for (let i = 0; i < total; i++) if (await all.nth(i).isVisible().catch(() => false)) seen++;
      if (seen === n && await this.settle(1000)) return this.results.check(label, true);
      await pause(150);
    }
    return this.results.check(label, false, `saw ${seen}`);
  }
  /** Passes once the page address matches. */
  async url(pattern: RegExp | string, label = `url ${pattern}`): Promise<boolean> {
    const deadline = Date.now() + SCREEN_TIMEOUT;
    const matches = () => typeof pattern === 'string' ? this.page.url().includes(pattern) : pattern.test(this.page.url());
    while (Date.now() < deadline && !matches()) await pause(100);
    return this.results.check(label, matches(), matches() ? undefined : `at ${new URL(this.page.url()).pathname}`);
  }
  /** The visible text of the first element with this test id, once it shows ('' if it never does). */
  async text(testid: string, text?: string): Promise<string> {
    const first = this.find(testid, text).first();
    return first.innerText({ timeout: SCREEN_TIMEOUT }).then((value: string) => value.trim()).catch(() => '');
  }

  /** An attribute of the first element with this test id, once it shows (null if it never does). */
  async attr(testid: string, attribute: string, text?: string): Promise<string | null> {
    const first = this.find(testid, text).first();
    return first.waitFor({ state: 'visible', timeout: SCREEN_TIMEOUT }).then(() => first.getAttribute(attribute)).catch(() => null);
  }
  click(testid: string, text?: string): Promise<boolean> {
    return this.act(this.name('click', testid, text), () => this.find(testid, text).first().click({ timeout: SCREEN_TIMEOUT }));
  }
  fill(testid: string, value: string): Promise<boolean> {
    return this.act(this.name('fill', testid), () => this.find(testid).first().fill(value, { timeout: SCREEN_TIMEOUT }));
  }
  select(testid: string, value: string): Promise<boolean> {
    return this.act(this.name('select', testid), () => this.find(testid).first().selectOption(value, { timeout: SCREEN_TIMEOUT }));
  }
  upload(testid: string, file: ScreenFile): Promise<boolean> {
    const files = typeof file === 'string' ? file
      : { name: file.name, mimeType: file.type ?? 'text/plain', buffer: Buffer.from(file.content) };
    return this.act(this.name('upload', testid), () => this.find(testid).first().setInputFiles(files, { timeout: SCREEN_TIMEOUT }));
  }
  /** Go to a path (or reload the current page), then wait until it settles. */
  go(path?: string): Promise<boolean> {
    return this.act(`go ${path ?? 'reload'}`, () => path === undefined ? this.page.reload() : this.page.goto(path));
  }
  /** The same verbs inside the first element with this test id (containing `text`), e.g. one list item. */
  in(testid: string, text?: string): Screen {
    return new Screen(this.page, this.results, this.hooks, this.find(testid, text).first(), `${testid}${text === undefined ? '' : ` "${text}"`} › `);
  }

  /**
   * Sign up through the app's own form (auth-email, auth-password, auth-signup; signed in when current-user shows).
   * The address is a fresh one on the app's test-mail domain unless `email` is at a reserved example domain
   * (example.com, *.example, *.test, *.invalid). The account is deleted by app.done().
   */
  async signUp(options: { email?: string; password?: string } = {}): Promise<ScreenAccount | null> {
    const email = options.email ?? `signup-${randomTag()}@${this.hooks.testDomain}`;
    if (options.email && !RESERVED_EMAIL.test(email) && !email.toLowerCase().endsWith('@' + this.hooks.testDomain)) {
      this.results.check(`sign up ${email}`, false, 'use an address at a reserved domain (example.com, *.example, *.test, *.invalid) or leave email out');
      return null;
    }
    const password = options.password ?? `Kit-${randomTag()}-9a!`;
    const ok = await this.fill('auth-email', email) && await this.fill('auth-password', password) && await this.click('auth-signup');
    if (!ok) return null;
    if (!(await this.see('current-user', undefined, `sign up ${email}`))) return null;
    const me = await this.page.evaluate(async () => (await fetch('/api/auth/me', { credentials: 'same-origin' })).json()).catch(() => null);
    const id = me?.user?.id;
    if (typeof id !== 'string') { this.results.check(`sign up ${email}: read the new account`, false, 'GET /api/auth/me did not name the account, so app.done() cannot delete it'); return null; }
    const account = { id, email, password };
    this.hooks.signedUp(account);
    return account;
  }
  /** Sign in through the app's form (auth-email, auth-password, auth-signin); passes when current-user shows. */
  async signIn(account: { email: string; password: string }, label = `sign in ${account.email}`): Promise<boolean> {
    const ok = await this.fill('auth-email', account.email) && await this.fill('auth-password', account.password) && await this.click('auth-signin');
    return ok && this.see('current-user', undefined, label);
  }
  /** Sign out with the app's signout control; passes when the sign-in form shows again. */
  async signOut(label = 'sign out'): Promise<boolean> {
    return await this.click('signout') && this.see('auth-email', undefined, label);
  }
}
function randomTag(): string { return Math.random().toString(36).slice(2, 10); }
/* eslint-enable @typescript-eslint/no-explicit-any */

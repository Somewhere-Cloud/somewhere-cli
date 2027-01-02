import { resolve } from 'node:path';
import { ApiClient } from './client.js';
import { deleteRunTestUsers, describeCallError, wasRefused } from './form-accounts.js';
import { loadProjectConfig } from './config.js';
import { unlinkedFolderHint } from './link-hint.js';
import { previewToolClient } from './preview-credential.js';
import { INBOX_LIMIT, previewControl, previewCredentialFor, productionControl, readPreviewTarget } from './test-control.js';
import { buildStorageState, createTestIdentities, expiryOf, freshTestAddress, MAX_PER_CREATE, pageSessionFor, type InboxMessage, type PlaywrightStorageState } from './test-identities.js';
import { choosePreview, loadTestTarget, pinnedTarget, type TestTarget } from './test-target.js';
import { privateMarker } from './test-response-capture.js';
import { testingToken } from './claim-handoff.js';
import { runTestJob, testingDeveloperToken, type TestJob, type TestJobOptions, type TestJobTarget } from './testing-jobs.js';
import { managedFileSession, UserSession, type ManagedUserSession } from './test-session.js';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DataRequest, GroupsOperation } from './test-session.js';
import { rememberSecrets, scrub } from './test-diagnostics.js';
import { CODE_WAIT_MS, newestCode } from './test-inbox-code.js';
import { CliApiError } from './client.js';
import { endFinishedScript } from './test-exit.js';
import { randomUUID } from 'node:crypto';
import { goesWithPreview, handOver, type StepTimes } from './test-left-behind.js';
import type { Leftover } from './test-report.js';

/** A person in the test: a managed test user (no sign-up form), already signed in. */

const PREVIEW_ROWS_STAY = 'Rows stay in the preview and go with it.';

/** Wall time per kind of step. Calls that overlap count once. */
class Stopwatch {
  readonly times: StepTimes = {};
  private readonly running = new Map<keyof StepTimes, { calls: number; since: number }>();
  readonly time = async <T>(step: keyof StepTimes, work: () => Promise<T>): Promise<T> => {
    const now = this.running.get(step) ?? { calls: 0, since: performance.now() };
    now.calls++;
    this.running.set(step, now);
    try { return await work(); }
    finally {
      if (!--now.calls) { this.running.delete(step); this.times[step] = Math.round((this.times[step] ?? 0) + performance.now() - now.since); }
    }
  };
}

/** Apps open in this process whose done() has not run. An uncaught error ends each of them, then the process. */
const openApps = new Set<TestApp>();
const endOnUncaught = (error: unknown) => {
  process.exitCode = 1;
  const apps = [...openApps];
  for (const app of apps) app.check('test ran to the end', false, error);
  void Promise.allSettled(apps.map((app) => app.done())).finally(() => process.exit(process.exitCode || 1));
};
const watchUncaught = (app: TestApp, on: boolean) => {
  // Playwright owns its worker processes (it sets TEST_WORKER_INDEX there); its own fixtures clean up.
  if (process.env.TEST_WORKER_INDEX !== undefined || openApps.has(app) === on) return;
  if (on) openApps.add(app); else openApps.delete(app);
  if (openApps.size === (on ? 1 : 0)) for (const event of ['uncaughtException', 'unhandledRejection'] as const) process[on ? 'on' : 'off'](event, endOnUncaught);
};
export interface TestActor extends Caller {
  /** The name it was made under (`users('owner')` → 'owner'), or 'user 1', 'user 2'… for users(count). */
  name: string;
  id: string;
  email: string;
  /** App roles granted before users() returned. */
  roles: string[];
  session: ManagedUserSession;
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
  /** Makes up to 25 per call. The platform limits an app's live test users across all its runs. Each run holds its own until done() or
   *  cleanup(), so when suites run in parallel, make only the users a file needs. Preview users are not counted. */
  users(count: number): Promise<TestActor[]>;
  users<K extends string>(...names: [K, ...K[]]): Promise<Named<K>>;
  users<S extends UserSpec>(spec: S): Promise<Named<Extract<keyof S, string>>>;
  /** Records PASS or FAIL for the run and returns ok. Never throws. A FAIL shows an Error's message or a
   *  string, scrubbed; other details only with `{ show: true }`. */
  check(label: string, ok: unknown, detail?: unknown, options?: ShowOptions): boolean;
  /** PASS when the reply's status is one of `status`; returns the reply's JSON body either way. A FAIL shows the
   *  status, request id and the body's error code and message; `{ show: true }` also prints the body, scrubbed. */
  expect(reply: Reply, status: number | readonly number[], label: string, options?: ShowOptions): any; // eslint-disable-line @typescript-eslint/no-explicit-any
  /** Sends every request as every user in parallel and records one PASS or FAIL per pair. A write (POST, PUT, PATCH,
   *  DELETE, data create, update or delete) passes only when the answer is a refusal (401, 403 or 404 unless `status`
   *  says otherwise) and contains none of `lacks`. A read (GET, data get or list) passes on the same answer, and also
   *  on two answers that hide the data without refusing: with `lacks`, a 2xx answer that contains none of it; and,
   *  for a data read with no `status`, a 200 answer with no rows that contains none of `lacks`. Returns whether all
   *  passed. */
  refuse(who: Caller | readonly Caller[], requests: readonly RefusedRequest[], options?: RefuseOptions): Promise<boolean>;
  /** A Playwright page on `path`, signed in as `user` (or signed out with null), after the app's sign-in state settles. */
  page(user: TestActor | null, path?: string): Promise<import('@playwright/test').Page>;
  /** Cleanup, then one summary line; sets the exit status from the checks: 1 if any failed, else 0. What cleanup could
   *  not confirm is named on that line with the reason and does not change the exit status. `somewhere test` repeats it
   *  in its summary, and in `leftBehind` with --json. Calling done() again retries only what is still unconfirmed. */
  done(): Promise<void>;
  inboxAddress(name?: string): string;
  /** Returns up to 20 messages to this test-inbox address, newest first, waiting about 3 s for a new one. When it
   *  returns 20 it says older ones are left out: use a separate user or inboxAddress() in each script. It does not wait
   *  for every message: after a sign-up the welcome email can arrive before the verification email. */
  testInbox(email: string): Promise<TestInboxMessage[]>;
  /** The newest verification code mailed to this test-inbox address, from up to 20 messages, newest first, waiting up to 25 s for one. It only reads the
   *  inbox: the code stays valid, and the same code is returned until the app sends a newer one. Sign-up has already
   *  emailed a code, so read that one; a test that asks the app for a new code must wait for that newer email first. */
  verificationCode(email: string): Promise<string>;
  signInWithLink(url: string): Promise<TestActor>;
  create(user: TestActor, table: string, values: Record<string, unknown>, key?: string): Promise<string | number>;
  plantMarker(user: TestActor, table: string, field: string, values?: Record<string, unknown>): Promise<string>;
  /** Runs after pages close. Save any IDs you need before app.done(). The label names the step when its cleanup cannot be confirmed. */
  onCleanup(action: () => Promise<void>): void;
  onCleanup(label: string, action: () => Promise<void>): void;
  /** Live only: deletes the one row of a declared table with this id, with the app's own authority, so a test
   *  removes a row its app's routes made without the app needing a delete route. It does not check who created the
   *  row: pass only the id of a row your test created. Use it at once or inside app.onCleanup(). It throws when no
   *  row has that id, or when more than one has it and the table does not declare id as unique; then nothing is
   *  deleted. Deleting a row also removes the rows its declared cascade removes. In a preview it refuses in the
   *  test's body and does nothing inside app.onCleanup(): a preview's rows go with the preview. */
  deleteRow(table: string, id: string | number): Promise<void>;
  /** Live only. Deletes rows by id. It does not check who created them: supply only ids of rows this test created.
   *  Declared cascades apply. Repeats count once. When an entry is not an id (a create that failed has none) or an id
   *  matches no row, the other rows are deleted and it throws, saying how many of each. In a preview it refuses in the
   *  test's body and does nothing inside app.onCleanup(), like deleteRow. */
  deleteRows(table: string, ids: readonly (string | number)[]): Promise<void>;
  /** Live only: changes the one row of a declared table with this id, with the app's own authority, so a test does not
   *  wait for a deadline its routes will not set in the past. Row access rules do not apply and it does not check who
   *  created the row: pass only the id of a row your test created. Value checks still apply, and a column that decides
   *  who owns or reads the row cannot be changed. It throws when no row has that id, or when more than one has it and
   *  the table does not declare id as unique; then nothing is changed. */
  updateRow(table: string, id: string | number, values: Record<string, unknown>): Promise<void>;
  /** Production only: the app's scheduled jobs of this handler that are still ahead, made with the app's own authority or
   *  owned by this run's test users, start within seconds instead of at their time. Returns the IDs of the jobs made due;
   *  a row-bound job (one that reads a row when it runs) keeps its time. */
  runJob(job: { scheduled: string }): Promise<Array<{ job_id: string }>>;
  runJob(job: TestJobTarget, options?: TestJobOptions): Promise<TestJob>;
  cleanup(): Promise<void>;
}

/** Open the linked deployment or this folder's exact saved preview (`preview: true`, or SOMEWHERE_TEST_PREVIEW=1). */
/** `playwright`: where Playwright is installed when it is not in this folder, e.g. '/opt/tools/node_modules/playwright'
 *  (or the module itself). Only app.page() uses it. */
export async function openTestApp(options: { preview?: boolean; projectDir?: string; playwright?: string | object } = {}): Promise<TestApp> {
  const root = resolve(options.projectDir ?? process.cwd());
  const projectId = loadProjectConfig(root)?.project_id;
  if (!projectId) throw new Error(`No linked Somewhere app in ${root} (no .somewhere.json): run the test from the folder you deploy from, or pass projectDir.` + unlinkedFolderHint());
  // A run started as a preview always opens that preview; nothing in the script turns it back to the live app.
  pinnedTarget(projectId);
  const { preview, pinned } = choosePreview(projectId, options.preview, 'openTestApp');
  const setup = preview
    ? previewCredentialFor(root, projectId, pinned?.previewSessionId)
    : undefined;
  const tool = setup && previewToolClient(setup.credential);
  const client = tool ? undefined : new ApiClient(await testingToken(testingDeveloperToken), projectId);
  const target = tool && setup
    ? pinned ?? await readPreviewTarget(tool, projectId, setup.previewSessionId)
    : await loadTestTarget(client!, projectId);
  const control = tool ? previewControl(tool, target) : undefined;
  const inbox = control ?? productionControl(client!, target, { liveInboxOnly: true });
  const origin = target.origin;
  // Labels and failures keep this app's own address and page paths (test-diagnostics scrub); other addresses stay hidden.
  process.env.SW_TEST_ORIGIN = origin;
  // One line before any check, so a run never leaves doubt about which app it tested.
  console.log(control ? `Testing the preview at ${origin} (production is not touched).` : `Testing the live app at ${origin}.`);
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
  // `ownRow`: a row app.create() made, which a preview holds. What a test's own action removes may be anywhere.
  const cleanupSteps: Array<{ label: string; action: () => Promise<void>; ownRow: boolean }> = [];
  const inPreview = control !== undefined;
  const reportKey = randomUUID();
  let closed = false;
  let inCleanup = false;
  let rowsLeftToPreview = false;
  let lostCreates = 0;
  let routeWrites = 0;
  const open = () => { if (closed) throw new Error('This test app has already been cleaned up.'); };
  // A test-inbox address of this app, and the time after which its mail is new to this test.
  const inboxRecipient = (email: string) => {
    const address = email.trim().toLowerCase();
    const [local, domain, extra] = address.split('@');
    if (!local || /\s/.test(local) || domain !== inboxDomain || extra !== undefined) {
      throw new Error(`Use an address at ${inboxDomain} for this app’s test inbox.`);
    }
    return { address, since: managedRecipients.get(address)?.since ?? freshRecipients.get(address) ?? 0 };
  };
  // An account signed up at an address this run minted (inboxAddress()) is this run's to delete: the platform names it
  // on its auth mail to that address. Only mail after the minting counts; any other address never yields an id.
  const noteInvitees = (address: string, messages: readonly InboxMessage[]) => {
    const minted = freshRecipients.get(address);
    if (minted === undefined) return;
    for (const message of messages) {
      if (message.app_user_id && message.to.toLowerCase() === address && Date.parse(message.created_at) > minted) invitees.add(message.app_user_id);
    }
  };
  // A full read looks complete and is not: say it, once per address.
  const fullInboxes = new Set<string>();
  const sayWhenFull = (address: string, messages: readonly InboxMessage[]) => {
    if (messages.length < INBOX_LIMIT || fullInboxes.has(address)) return;
    fullInboxes.add(address);
    console.log(`The test inbox of ${address} returned only its newest ${INBOX_LIMIT} messages; older ones are left out. Use a separate test user or app.inboxAddress() in each script.`);
  };
  const results = new Results();
  const watch = new Stopwatch();
  const pages = new Pages(root, origin, options.playwright, (launch) => watch.time('browser', launch));
  const add = (id: string, email: string, session: UserSession, roles: string[] = [], name = `user ${actors.size + 1}`): TestActor => {
    const actor = { name, id, email, roles, session: managedFileSession(session, root, id), ...callerOf(session, () => { routeWrites++; }) };
    // On kit users, expectRefused records PASS or FAIL like every other check, instead of passing silently.
    const refusedAs = session.expectRefused.bind(session) as (...args: unknown[]) => Promise<void>;
    (session as unknown as { expectRefused: (...args: unknown[]) => Promise<void> }).expectRefused = async (...args: unknown[]) => {
      const what = typeof args[0] === 'string' ? args[0] : '';
      const op = args[1] && typeof args[1] === 'object' && 'operation' in (args[1] as object) ? ` ${(args[1] as { operation: string }).operation}` : '';
      try { await refusedAs(...args); results.check(`refused: ${name} ${what}${op}`, true); }
      catch (error) { results.check(`refused: ${name} ${what}${op}`, false, error); }
    };
    actors.add(actor);
    return actor;
  };
  const addCleanup = (label: string, action: () => Promise<void>, ownRow = false) => { open(); cleanupSteps.push({ label, action, ownRow }); };
  const onCleanup = (first: string | (() => Promise<void>), second?: () => Promise<void>) => {
    const label = second === undefined ? 'an onCleanup action with no label' : first;
    const action = second === undefined ? first : second;
    if (typeof label !== 'string' || typeof action !== 'function') throw new Error('Use app.onCleanup(action) or app.onCleanup(label, action): label is text and action is an async function.');
    addCleanup(label, action);
  };
  const create = async (user: TestActor, table: string, values: Record<string, unknown>, key = 'id') => {
    open();
    if (!actors.has(user)) throw new Error('Choose a user created by this test app.');
    const nameUnknownRow = () => addCleanup(`row in ${table} created by ${user.id} with an unknown ID`, async () => {
      throw new Error('No row ID was returned.');
    }, true);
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
    addCleanup(`row ${table}/${id}`, async () => {
      const removed = await user.session.data(table, { operation: 'delete', id });
      if (removed.ok) return;
      const probe = await user.session.data(table, { operation: 'get', id });
      const read = await probe.json().catch(() => null) as { data?: unknown } | null;
      if (probe.ok && read?.data === null) return;
      throw new Error(`Delete returned HTTP ${removed.status} and the row could not be confirmed gone.`);
    }, true);
    return id;
  };
  // Users are made on the platform directly (no sign-up form), five per call, the calls in parallel.
  const makeUsers = (count: number, rolesOf: (index: number) => string[], nameOf?: (index: number) => string | undefined) => watch.time('users', () => createUsers(count, rolesOf, nameOf));
  const createUsers = async (count: number, rolesOf: (index: number) => string[], nameOf: (index: number) => string | undefined = () => undefined): Promise<TestActor[]> => {
    if (!Number.isInteger(count) || count < 1 || count > 25) throw new Error('Choose 1 to 25 test users.');
    const since = Date.now();
    if (control) {
      const out: TestActor[] = [];
      for (let i = 0; i < count; i++) {
        const user = await control.createManagedUser!(rolesOf(i));
        ids.add(user.id);
        rememberSecrets(user.password);
        const session = new UserSession(origin, { target, storageState: emptyState });
        const login = await session.post('/api/auth/login', { email: user.email, password: user.password });
        if (!login.ok) throw new Error(`Could not sign in preview test user ${user.id} (HTTP ${login.status}).`);
        managedRecipients.set(user.email.toLowerCase(), { id: user.id, since });
        out.push(add(user.id, user.email, session, rolesOf(i), nameOf(i)));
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
      // somewhere test runs this script again by itself when scripts beside it held the room.
      handOver({ from: 'no room', leftBehind: [], noRoom: true });
      // ids already holds this run's earlier users and any batch of this call that did fit.
      // The limit is the platform's: its answer opens with it. The rest speaks of one batch, not of this whole call.
      const limit = failure.message.match(/^At most [0-9]+ live test identities per project\b/)?.[0]
        ?? 'The app has a live test user limit';
      throw new Error(`No room for ${count} more test user${count === 1 ? '' : 's'}: ${limit}, counted across all runs.${ids.size ? ` This run holds ${ids.size} until app.done().` : ''} `
        + `Let other runs finish, or use somewhere test --preview, whose users are not counted. A leftover stops counting 24 hours after it was made. `
        + `To free one sooner, list them with somewhere api GET "/v1/auth/test-users?project_id=${projectId}" and delete only "expired": false ones no run is using: `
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
      catch (error) { throw new Error(scrub(`Could not give test user ${actor.id} the role "${role}" (declare it in db/schema.ts appRoles; before a temporary app is claimed, with assignedBy: 'server'): ${describeCallError(error)}`)); }
    })));
    return out;
  };
  // Cleanup is retried, never assumed: each call works only on what is still unconfirmed, and what it cannot
  // confirm stays unconfirmed for the next call. Concurrent calls share one attempt.
  let attempt: Promise<Leftover[]> | undefined;
  // A test user this run made gets its own session for each page, so the page's refresh never spends the token the
  // script's own calls hold. A platform without that call answers 404 with no such route: there the page shares the
  // session as before. Other users (sign-ups, invitees) and preview runs share it too.
  const pageState = async (user: TestActor): Promise<PlaywrightStorageState> => {
    if (!client || !ids.has(user.id)) return user.session.storageState();
    let state: PlaywrightStorageState | null;
    try { state = await pageSessionFor(client, projectId, origin, user.id); }
    catch (error) { throw new Error(scrub(`Could not open a page session for test user ${user.id}: ${describeCallError(error)}`)); }
    if (!state) return user.session.storageState();
    for (const cookie of state.cookies) rememberSecrets(cookie.value);
    return state;
  };
  const attemptCleanup = async (): Promise<Leftover[]> => {
    signInLinks.clear();
    const remains: Leftover[] = [];
    const leave = (what: string, unconfirmed: boolean, heldInPreview = inPreview) => { remains.push({ what: scrub(what), unconfirmed, goesWithPreview: heldInPreview }); };
    try { await pages.close(); } catch { leave('the test browser', true, false); }
    inCleanup = true;
    for (const step of [...cleanupSteps].reverse()) {
      // The label alone never says why a cleanup action failed; the error does (scrubbed with the rest below).
      try { await step.action(); cleanupSteps.splice(cleanupSteps.indexOf(step), 1); } catch (error) { leave(`${step.label} (${describeCallError(error)})`, true, inPreview && step.ownRow); }
    }
    inCleanup = false;
    if (invitees.size) {
      // Invitees are ordinary sign-ups this run made: only a team they created, with no one else in it, goes with
      // them; a team that predates the run (someone else created it) never does.
      try {
        const result = await inbox.deleteSignups([...invitees], { groups: 'they_created' });
        for (const id of [...invitees]) if (!result.kept.has(id)) invitees.delete(id);
        for (const [id, why] of result.kept) leave(`invited test user ${id} (${why})`, result.unconfirmed.has(id));
      } catch (error) { leave(`invited test users ${[...invitees].join(', ')} (${describeCallError(error)})`, true); }
    }
    if (control) {
      for (const id of [...ids]) {
        const kept = await control.deleteManagedUser!(id);
        if (kept) leave(`test user ${id} (${kept.why})`, kept.unconfirmed); else ids.delete(id);
      }
      if (!ids.size && !remains.length) await control.close();
    } else if (ids.size) {
      try {
        // An invited user kept above may still be in a team one of these test users owns: those owners stay, with
        // the reason, and the run's other test users still go (deleteRunTestUsers).
        const result = await deleteRunTestUsers(client!, projectId, [...ids], [...invitees]);
        for (const id of result.deleted) ids.delete(id);
        for (const what of result.remains) leave(what, false);
        for (const what of result.unconfirmed) leave(what, true);
      } catch (error) {
        leave(`test users ${[...ids].join(', ')} (${describeCallError(error)})`, !wasRefused(error));
      }
    }
    if (lostCreates) leave(`test users from ${lostCreates} create request(s) whose answer was lost (GET /v1/auth/test-users lists them)`, true);
    return remains;
  };
  const cleanUp = () => {
    closed = true;
    return attempt ??= watch.time('cleanUp', attemptCleanup).finally(() => { attempt = undefined; });
  };
  const unconfirmed = (remains: Leftover[]) => `Could not confirm cleanup of ${remains.map((item) => item.what).join(', ')}.`;
  const cleanup = async () => {
    const remains = await cleanUp();
    if (rowsLeftToPreview) console.log(PREVIEW_ROWS_STAY);
    if (remains.length) throw new Error(unconfirmed(remains));
  };
  // Scheduled jobs of one handler start now (POST /v1/jobs/run-now), for the app's own jobs and this run's test users' only.
  const runScheduledNow = async (handler: string): Promise<Array<{ job_id: string }>> => {
    if (control || !client) throw new Error('Scheduled jobs are run early in production only. In a preview, run the handler with its payload: app.runJob({ handler, payload }).');
    if (typeof handler !== 'string' || !handler.startsWith('/') || new URL(handler, origin).origin !== origin) throw new Error('Choose a handler path in this app, such as /api/jobs/remind.');
    const answer = await client.call<{ moved: string[]; row_bound: number }>('POST', '/jobs/run-now', { project_id: projectId, handler, user_ids: [...ids] });
    if (answer.row_bound) console.log(`runJob: ${answer.row_bound} row-bound job(s) of ${handler} keep their time; a row-bound job cannot be run early.`);
    return answer.moved.map((job_id) => ({ job_id }));
  };
  const anonymous = new UserSession(origin, { target, storageState: emptyState });
  const signedOut = callerOf(anonymous, () => { routeWrites++; });
  Object.defineProperty(signedOut, 'session', {
    get() {
      throw new Error('The signed-out caller has no session. Use app.signedOut.get(path) to check a file URL '
        + 'as a visitor, or use a test user from app.users(...) for session.files(...).');
    },
  });
  const nameOf = (caller: Caller) => caller === signedOut ? 'signed out' : [...actors].find((actor) => actor === caller)?.name ?? 'caller';
  const liveOnly = (label: string) => label + " works on the live app only. A preview's rows stay in the preview and go with it.";
  /** A preview's rows are never deleted one by one: clean-up leaves them to the preview; a test's body gets a refusal,
   *  so no test can believe a row was deleted. */
  const leftToPreview = (label: string): boolean => {
    if (!inPreview) return false;
    if (!inCleanup) throw new Error(liveOnly(label));
    return rowsLeftToPreview = true;
  };
  /** Deletes the rows with these ids, or sets `values` on them, and returns how many. An `id` not declared unique is read
   *  first, and an id that several rows share stops the call before any of these rows is touched. `earlier`: how many
   *  rows the same call has deleted already. */
  const writeTestRows = async (label: string, table: string, ids: readonly (string | number)[], { earlier = 0, values }: { earlier?: number; values?: Record<string, unknown> } = {}): Promise<number> => {
    const done = values ? 'changed' : 'deleted';
    const query = <T>(body: Record<string, unknown>) => client!.call<T>('POST', '/db/query',
      { project_id: projectId, table, filters: [{ column: 'id', op: 'in', value: ids }], ...body }, undefined, { timeoutMs: 60_000 });
    const write = async () => {
      if (!target.uniqueIds?.includes(table.toLowerCase())) {
        const { data } = await query<{ data: { id: unknown }[] }>({ select: 'id', limit: ids.length + 1 });
        const shared = data.length - new Set(data.map((row) => row.id)).size;
        if (shared) throw new Error(`more than one row in ${table} has ${ids.length === 1 ? `id ${ids[0]}` : 'one of these ids'}. ${earlier ? `Only rows earlier in the list were deleted (${earlier}).` : `Nothing was ${done}.`}`);
      }
      return (await query<{ changes?: unknown }>(values ? { update: values } : { delete: true })).changes;
    };
    const timed = inCleanup && !values;
    if (timed) watch.times.rowDeleteCalls = (watch.times.rowDeleteCalls ?? 0) + 1;
    const changes = await (timed ? watch.time('rowDeletes', write) : write())
      .catch((error: unknown) => { throw new Error(scrub(`${label}: ${error instanceof CliApiError ? describeCallError(error) : error instanceof Error ? error.message : String(error)}`)); });
    if (typeof changes !== 'number') throw new Error(`${label}: the answer did not say how many rows were ${done}. Check ${table} before retrying.`);
    if (changes > ids.length) throw new Error(`${label}: ${changes} rows were ${done} ${values ? 'in' : 'from'} ${table} for ${ids.length} id${ids.length === 1 ? '' : 's'}, because rows there share an id.`);
    return changes;
  };
  const deleteRows = async (table: string, keys: readonly (string | number)[]) => {
    if (typeof table !== 'string' || !table.trim()) throw new Error('app.deleteRows needs a table name.');
    if (!Array.isArray(keys)) throw new Error('Pass an array of test row IDs.');
    if (!keys.length) return;
    if (leftToPreview('app.deleteRows')) return;
    // Clean-up runs when creates have failed, so an entry with no id in it never keeps the other rows alive.
    const given = [...keys] as readonly (string | number)[];
    const usable = given.filter(id => typeof id === 'string' ? id.trim() : Number.isSafeInteger(id));
    const values = [...new Map(usable.map(id => [String(id), id])).values()];
    let deleted = 0;
    for (let at = 0; at < values.length; at += 50) deleted += await writeTestRows('app.deleteRows', table, values.slice(at, at + 50), { earlier: deleted });
    const problems = [
      ...(usable.length < given.length ? [`${given.length - usable.length} of ${given.length} entries were not ids`] : []),
      ...(deleted < values.length ? [`${values.length - deleted} of ${values.length} ids matched no row in ${table}`] : []),
    ];
    if (problems.length) {
      throw new Error(`app.deleteRows: ${problems.join(', and ')}. `
        + (deleted ? `The other ${deleted === 1 ? 'row was' : `${deleted} rows were`} deleted.` : 'Nothing was deleted.'));
    }
  };
  const needsOneRow = (label: string, table: string, id: string | number) => {
    if (typeof table !== 'string' || !table.trim()) throw new Error(`${label} needs a table name.`);
    if (!(typeof id === 'string' && id.trim()) && !(typeof id === 'number' && Number.isFinite(id))) throw new Error(`${label} needs the id of one row in ${table}.`);
  };
  const deleteRow = async (table: string, id: string | number) => {
    needsOneRow('app.deleteRow', table, id);
    if (leftToPreview('app.deleteRow')) return;
    if (!await writeTestRows('app.deleteRow', table, [id])) throw new Error(scrub(`app.deleteRow: no row in ${table} has id ${id}.`));
  };
  const updateRow = async (table: string, id: string | number, values: Record<string, unknown>) => {
    needsOneRow('app.updateRow', table, id);
    if (!values || typeof values !== 'object') throw new Error(`app.updateRow needs the columns to set in ${table}, as { column: value }.`);
    if (inPreview) throw new Error(liveOnly('app.updateRow'));
    if (!await writeTestRows('app.updateRow', table, [id], { values })) throw new Error(scrub(`app.updateRow: no row in ${table} has id ${id}.`));
  };
  const app: TestApp = {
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
      const reads = (request: RefusedRequest) => request[0] === 'GET' || (request[0] === 'DATA' && (request[2].operation === 'get' || request[2].operation === 'list'));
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
        // A read can also be answered without a refusal status and still show nothing: a scoped data read with no
        // rows, or, with lacks, an own-data answer (2xx) that leaves all of it out. A write that was answered 2xx
        // was allowed, whatever its answer leaves out, so it passes only on a refusal status.
        const refused = allowed.includes(reply.status) || (reads(request)
          && ((request[0] === 'DATA' && options.status === undefined && empty(reply)) || (lacks.length > 0 && reply.ok && leaked < 0)));
        if (!refused) { results.expect(reply, allowed, line); all = false; return; }
        if (!results.check(line, leaked < 0, `answered ${reply.status} but contains lacks[${leaked}]`)) all = false;
      });
      if (options.control) {
        const controlled = requests.filter(reads);
        const controls = await Promise.allSettled(controlled.map((request) => send(options.control!, request)));
        controls.forEach((settled, i) => {
          const line = `${label}: control ${options.control!.name} was allowed ${named(controlled[i])}`;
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
      // The browser starts while the page's session is made; open() waits for both.
      pages.start();
      return pages.open(user ? await pageState(user) : emptyState, path) as unknown as Promise<import('@playwright/test').Page>;
    },
    async done() {
      watchUncaught(app, false);
      const left = await cleanUp();
      // What the kit opened is closed here, also when cleanup left something: its preview browser session too.
      await control?.close().catch(() => {});
      const rows = rowsLeftToPreview ? ` ${PREVIEW_ROWS_STAY}` : !routeWrites ? '' : control ? ' Rows your app\'s routes created stay in the preview and go with it.'
        : ' If your test did not delete them, rows your app\'s routes created stay in its tables: remove each with app.deleteRow(table, id), at once or in app.onCleanup().';
      console.log(`${results.passed} passed, ${results.failed} failed. ${left.length ? unconfirmed(left) + goesWithPreview(left) : 'Test users deleted.'}${rows}`);
      handOver({ from: reportKey, leftBehind: left, preview, times: watch.times });
      // The checks decide; a leftover is said above. Another app's failure in this script stays a failure.
      process.exitCode = results.failed ? 1 : process.exitCode ?? 0;
      endFinishedScript('app.done()');
    },
    async users(...args: unknown[]): Promise<any> { // eslint-disable-line @typescript-eslint/no-explicit-any
      open();
      if (typeof args[0] === 'number') return makeUsers(args[0], () => []);
      if (args.length > 1 && args.some((arg) => typeof arg === 'object' && arg !== null)) {
        throw new Error('users() takes names or one object, not both: users(\'owner\', \'member\'), or users({ owner: {}, agent: { roles: [\'staff\'] } }). No user was created.');
      }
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
      const { address, since } = inboxRecipient(email);
      const messages = await watch.time('email', () => inbox.inbox(address, { since, ms: 3_000 }));
      noteInvitees(address, messages);
      open();
      const fresh = messages.filter(message => Date.parse(message.created_at) > since);
      sayWhenFull(address, fresh);
      return fresh.map(message => {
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
    async verificationCode(email) {
      open();
      const { address, since } = inboxRecipient(email);
      const read = async (after: number, ms: number) => { const messages = await inbox.inbox(address, { since: after, ms }); noteInvitees(address, messages); sayWhenFull(address, messages.filter(message => Date.parse(message.created_at) > since)); return messages; };
      const code = await watch.time('email', () => newestCode(read, message => Date.parse(message.created_at) > since, since,
        () => `verificationCode: no verification code reached ${address} within ${CODE_WAIT_MS / 1000} s. Check that the app sent its verification email to this address.`));
      open();
      return code;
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
    deleteRow,
    deleteRows,
    updateRow,
    runJob(job: TestJobTarget | { scheduled: string }, opts?: TestJobOptions): Promise<any> { // eslint-disable-line @typescript-eslint/no-explicit-any
      open();
      if ('scheduled' in job) return runScheduledNow(job.scheduled);
      return runTestJob(target, job, opts, setup?.credential);
    },
    cleanup,
  };
  watchUncaught(app, true);
  return app;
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
/** A signed-in (or signed-out) caller's requests. A body is sent as JSON, except FormData, Blob, ArrayBuffer, typed
 *  arrays, URLSearchParams and strings, which are sent as they are (a multipart upload: `post(path, form)`). */
export interface Caller {
  get(path: string): Promise<Reply>;
  post(path: string, body?: unknown): Promise<Reply>;
  put(path: string, body?: unknown): Promise<Reply>;
  patch(path: string, body?: unknown): Promise<Reply>;
  delete(path: string, body?: unknown): Promise<Reply>;
  data(table: string, request: DataRequest): Promise<Reply>;
  /** Built-in groups as this caller: the calls `groups` from `somewhere:data` makes in the browser. */
  groups: TestGroups;
}

type Page = { cursor?: string; limit?: number };
/**
 * The browser's built-in groups calls, same names and arguments, through the same
 * POST /__sw/data and the same groups.client grants and group roles. Each returns
 * a Reply; a refusal is a Reply with its status and `body.error` code.
 */
export interface TestGroups {
  list(options?: Page): Promise<Reply>;
  get(groupId: string): Promise<Reply>;
  members(groupId: string, options?: Page): Promise<Reply>;
  create(input: { name: string }): Promise<Reply>;
  /** One email; the person joins when they sign in with that address verified. redirect_uri defaults to '/'. */
  invite(groupId: string, input: { email: string; role: string; redirect_uri?: string; expires_in?: number }): Promise<Reply>;
  invitations(groupId: string, options?: Page): Promise<Reply>;
  revokeInvitation(inviteId: string): Promise<Reply>;
  remove(groupId: string, userId: string): Promise<Reply>;
  leave(groupId: string): Promise<Reply>;
  setRole(groupId: string, userId: string, role: string): Promise<Reply>;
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

/** A body sent exactly as given, with the content type fetch gives it (a multipart upload, a file, a CSV string):
 *  FormData, Blob, ArrayBuffer and typed arrays, URLSearchParams and strings. Anything else is sent as JSON
 *  so an app's upload route is tested with the body its page really sends. */
export function sentAsIs(body: unknown): body is NonNullable<RequestInit['body']> {
  return typeof body === 'string' || body instanceof FormData || body instanceof Blob || body instanceof ArrayBuffer
    || ArrayBuffer.isView(body) || body instanceof URLSearchParams;
}

export function callerOf(session: UserSession, onWrite: () => void = () => {}): Caller {
  const send = async (method: string, path: string, body?: unknown) => {
    const reply = await readReply(await session.request(path, body === undefined
      ? { method }
      : sentAsIs(body) ? { method, body: body as NonNullable<RequestInit['body']> }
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
    groups: groupsOf(session, onWrite),
  };
}

function groupsOf(session: UserSession, onWrite: () => void): TestGroups {
  const call = async (operation: GroupsOperation, input: Record<string, unknown>) => {
    const reply = await readReply(await session.groups(operation, input));
    if (!['list', 'get', 'members', 'invitations'].includes(operation) && reply.ok) onWrite();
    return reply;
  };
  return {
    list: (o = {}) => call('list', { cursor: o.cursor, limit: o.limit }),
    get: (group_id) => call('get', { group_id }),
    members: (group_id, o = {}) => call('members', { group_id, cursor: o.cursor, limit: o.limit }),
    create: (input) => call('create', { name: input?.name }),
    invite: (group_id, input) => call('invite', {
      group_id, email: input?.email, role: input?.role, redirect_uri: input?.redirect_uri, expires_in: input?.expires_in,
    }),
    invitations: (group_id, o = {}) => call('invitations', { group_id, cursor: o.cursor, limit: o.limit }),
    revokeInvitation: (invite_id) => call('revoke_invitation', { invite_id }),
    remove: (group_id, user_id) => call('remove', { group_id, user_id }),
    leave: (group_id) => call('leave', { group_id }),
    setRole: (group_id, user_id, role) => call('set_role', { group_id, user_id, role }),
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
interface PwPage { goto(url: string): Promise<unknown>; locator(selector: string): PwLocator; context(): PwContext }
interface PwContext { newPage(): Promise<PwPage>; close(): Promise<void>; setDefaultTimeout(ms: number): void }
interface PwBrowser { newContext(options: { baseURL: string; storageState: PlaywrightStorageState }): Promise<PwContext>; close(): Promise<void> }
interface Pw { chromium: { launch(options?: { channel: 'chrome' }): Promise<PwBrowser> } }

/** One headless browser per test app, from the app folder's own Playwright install. */
export class Pages {
  private browser?: Promise<PwBrowser>;
  constructor(private readonly root: string, private readonly origin: string, private readonly playwright?: string | object,
    private readonly timed: (launch: () => Promise<PwBrowser>) => Promise<PwBrowser> = (launch) => launch()) {}
  /** Starts the browser once. What stops it from starting is thrown by open(), and leaves nothing to close. */
  start(): Promise<PwBrowser> {
    if (!this.browser) {
      this.browser = this.timed(async () => {
        const { chromium } = findPlaywright(this.root, this.playwright);
        // On macOS the bundled headless shell can launch but fail to render when
        // its files live on an external volume. Prefer an installed Chrome.
        return process.platform === 'darwin'
          ? chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch())
          : chromium.launch();
      });
      this.browser.catch(() => { this.browser = undefined; });
    }
    return this.browser;
  }
  async open(state: PlaywrightStorageState, path: string): Promise<PwPage> {
    const context = await (await this.start()).newContext({ baseURL: this.origin, storageState: state });
    // A wrong expectation costs 10 s, not Playwright's default 30 s.
    context.setDefaultTimeout(10_000);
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

/** Playwright, without being told where when it can be found: the path given, PLAYWRIGHT_MODULE or PW_PATH, this
 *  folder and NODE_PATH (as Node resolves), a tools folder next to PLAYWRIGHT_BROWSERS_PATH, then the global npm folder. */
function findPlaywright(root: string, given?: string | object): Pw {
  if (given && typeof given === 'object') return given as Pw;
  const require = createRequire(join(root, 'package.json'));
  const load = (name: string) => { try { const pw = require(name) as Pw; return pw?.chromium ? pw : undefined; } catch { return undefined; } };
  for (const name of [given, process.env.PLAYWRIGHT_MODULE, process.env.PW_PATH, 'playwright', '@playwright/test']) {
    const pw = name ? load(name) : undefined;
    if (pw) return pw;
  }
  const dirs: string[] = [];
  const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (browsers) {
    const parent = dirname(resolve(browsers));
    dirs.push(join(parent, 'node_modules'), ...readdirSafe(parent).map((entry) => join(parent, entry, 'node_modules')));
  }
  try { dirs.push(execFileSync('npm', ['root', '-g'], { encoding: 'utf8', timeout: 5_000 }).trim()); } catch { /* no npm */ }
  for (const dir of dirs) { const pw = load(join(dir, 'playwright')); if (pw) return pw; }
  throw new Error('app.page() needs Playwright and could not find it here, in NODE_PATH, globally or next to PLAYWRIGHT_BROWSERS_PATH. Pass its path: openTestApp({ playwright: \'/path/to/node_modules/playwright\' }) or set PLAYWRIGHT_MODULE. Or install it: npm install -D playwright && npx playwright install chromium');
}
function readdirSafe(dir: string): string[] {
  try { return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).slice(0, 50); } catch { return []; }
}

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { APIRequestContext, APIResponse, BrowserContext, Locator, Page, TestType, PlaywrightTestArgs, PlaywrightTestOptions, PlaywrightWorkerArgs, PlaywrightWorkerOptions } from '@playwright/test';
import { fixtureTestTarget } from './test-target.js';
import { ApiClient } from './client.js';
import { assertRefused, type RefusalClient } from './test-refusal.js';
import { loadProjectConfig } from './config.js';
import { testingToken } from './claim-handoff.js';
import { ACCESS_COOKIE, REFRESH_COOKIE, buildStorageState, createTestIdentities, expiryOf, messagesAfter, testAccessNeedsRefresh, type IssuedIdentity, type InboxMessage } from './test-identities.js';
import { diagnostics, rememberSecrets, scrub, scrubTestErrors, describeError, timed, titled } from './test-diagnostics.js';
import { mark as timelineMark, markProcessStart, span, trackPage } from './test-timeline.js';
import { describeCallError, forgetRecord, wasRefused } from './form-accounts.js';
import { handOver, leftBehindLines } from './test-left-behind.js';
import type { Leftover } from './test-report.js';
import { ready, signUp, signIn, signOut, verify, code as readCode, type FormHost, type FormControl, type Attempt, type Person, type FormSteps, type CodeSteps, type SignUpOptions, type SignInOptions, type FormAdapter } from './form-auth.js';
import { openPreviewControl, openProductionControl, type TestControl } from './test-control.js';
import { safeToScreenshot } from './screenshot-guard.js';
export type { Person, FormSteps, CodeSteps, SignUpOptions, SignInOptions, FormAdapter };
import type { TestTarget } from './test-target.js';
import type { TestInfo } from '@playwright/test';
import type { DataRequest } from '../testing.js';

// Playwright adds an accessibility snapshot of the failing page (its visible text, which can show a
// password, an emailed code or a reset link) to error-context.md. Off in every worker that loads these
// fixtures, whether or not `somewhere test` started it; the runner sets it too.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1';

export interface TestUser { id: string; email: string; page: Page; request: APIRequestContext }
/** `role`: an app role declared in db/schema.ts appRoles, granted to this user with your developer
 *  credential (the same grant as somewhere's app-roles grant) before newUser returns. */
export interface NewUserOptions { role?: string }
interface WorkerFixtures { _preview: TestControl | null }
interface Fixtures {
  _evidence: void; anonymous: APIRequestContext; _forms: FormRun;
  /** A fresh signed-in test user. Make several at once: `await Promise.all([newUser(), newUser()])`.
   *  `{ role }` grants that app role (declared in db/schema.ts appRoles) before it returns. */
  newUser: (options?: NewUserOptions) => Promise<TestUser>;
  /** Another signed-out page on the app, in its own browser context (a second person for signUp). */
  newPage: () => Promise<Page>;
  signUp: (page: Page, options?: SignUpOptions) => Promise<Person>;
  /** Verifies the person's email through the app's auth routes (POST /api/auth/verify-email), not its
   *  screen. To test the verify screen, type `await code(person)` into it instead. */
  verify: (page: Page, person: Person) => Promise<void>;
  /** The newest verification code mailed to a signUp person since sign-up. Reads the test inbox only:
   *  it signs nobody in and verifies nothing, so the app's own screen is what the test exercises. */
  code: (person: Person) => Promise<string>;
  signIn: (page: Page, person: Person, options?: SignInOptions) => Promise<void>;
  signOut: (page: Page, options?: { steps?: (page: Page) => Promise<void>; form?: FormAdapter }) => Promise<void>;
}
type RunnerTest = TestType<PlaywrightTestArgs & PlaywrightTestOptions & Fixtures, PlaywrightWorkerArgs & PlaywrightWorkerOptions & WorkerFixtures>;
let loaded: { test: RunnerTest; expect: typeof import('@playwright/test').expect } | undefined;
const digests = new WeakMap<APIRequestContext, string | null>();

/** Wait on SDK auth for fixture-owned navigations. Public pages have no marker. */
function waitOnNavigation(page: Page): Page {
  async function wait(options: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit' } | undefined) {
    if (options?.waitUntil === 'commit') return;
    const marker = page.locator('html[data-sw-auth]');
    if (!(await marker.count())) return;
    await page.locator('html[data-sw-auth="checking"]').waitFor({ state: 'detached', timeout: 5_000 });
    if (await marker.getAttribute('data-sw-auth') === 'indeterminate') {
      throw new Error('The app could not confirm its sign-in state.');
    }
  }
  const goto = page.goto.bind(page);
  page.goto = async (url, options) => {
    const response = await goto(url, options);
    await wait(options);
    return response;
  };
  const reload = page.reload.bind(page);
  page.reload = async (options) => {
    const response = await reload(options);
    await wait(options);
    return response;
  };
  return page;
}

/** The run's target as the runner passed it (no credential is ever in it). */
function runTarget(projectId: string): TestTarget | null {
  if (!process.env.SW_TEST_TARGET) return null;
  const target = JSON.parse(process.env.SW_TEST_TARGET) as TestTarget;
  if (target.projectId !== projectId) throw new Error('Test target belongs to a different project');
  return target;
}
function linkedProject(): string {
  const projectId = loadProjectConfig()?.project_id;
  if (!projectId) throw new Error('Run somewhere test from a linked project folder.');
  return projectId;
}
/** A preview run's control for this worker, or null for a production run. A preview run never
 *  builds a production client: its control holds only the preview's tool credential. */
async function previewControlForWorker(): Promise<TestControl | null> {
  const projectId = linkedProject();
  const target = runTarget(projectId);
  if (target?.environment !== 'preview') return null;
  return openPreviewControl({ root: process.cwd(), projectId, expect: target });
}

/** Says what a test could not remove. It never fails the test: `somewhere test` repeats it after its summary; under
 *  Playwright's own runner nothing would, so it is printed here. */
function leaveBehind(info: TestInfo, left: Leftover[]): void {
  if (left.length && !handOver({ from: randomUUID(), leftBehind: left })) for (const line of leftBehindLines(left, info.title)) process.stderr.write(scrub(line) + '\n');
}

function runner() {
  if (loaded) return loaded;
  const require = createRequire(join(process.cwd(), 'package.json'));
  let pw: typeof import('@playwright/test');
  try { pw = require('@playwright/test') as typeof import('@playwright/test'); }
  catch { throw new Error('Install project test dependencies: npm install -D @playwright/test @somewhere-cloud/cli'); }
  const test = pw.test.extend<Fixtures, WorkerFixtures>({
    _preview: [async ({}, use) => {
      const control = await previewControlForWorker();
      try { await use(control); } finally { await control?.close(); }
    }, { scope: 'worker' }],
    // A preview run: every browser context reaches the preview through the run's pinned session.
    context: async ({ context, _preview }, use) => {
      if (_preview) await _preview.prepareContext(context);
      await use(context);
    },
    page: async ({ page }, use) => { await use(waitOnNavigation(page)); },
    _evidence: [async ({}, use, info) => {
      try { await use(); } finally {
        // Torn down after every other somewhere fixture and before Playwright writes error-context.md
        // or reports the errors: scrub them in place first.
        scrubTestErrors(info.errors as unknown as Array<Record<string, unknown>>);
        const report = diagnostics(info);
        await info.attach('somewhere-diagnostics', { body: Buffer.from(JSON.stringify({ ...report, title: titled(info.project.name, scrub(info.title)), errors: info.errors.map(error => describeError(error)), secretAudit: 'issued values scrubbed before reporting' })), contentType: 'application/json' });
      }
    }, { auto: true }],
    newUser: async ({ browser, viewport, isMobile, hasTouch, _preview }, use, info) => {
      if (_preview) return previewNewUser(_preview, { browser, viewport, isMobile, hasTouch }, use, info);
      const linked = loadProjectConfig()?.project_id;
      if (!linked) throw new Error('Run somewhere test from a linked project folder.');
      const projectId: string = linked;
      const client = new ApiClient(await testingToken());
      const target = await timed(info, 'target snapshot', () => fixtureTestTarget(client, projectId));
      const { origin, host } = target;
      diagnostics(info).release = target.releaseId;
      const owned: IssuedIdentity[] = [];
      const contexts: BrowserContext[] = [];
      const partialIds: string[] = [];
      // Every creation still running when the test ends (say Promise.all rejected on another actor)
      // is waited for before cleanup reads the ids, so a late identity is deleted too.
      const inflight = new Set<Promise<unknown>>();
      try {
        await use((options = {}) => {
          const creation = createUser(options);
          inflight.add(creation);
          void creation.finally(() => inflight.delete(creation)).catch(() => {});
          return creation;
        });
      } finally {
        while (inflight.size) await Promise.allSettled([...inflight]);
        await cleanup();
      }
      async function createUser(options: NewUserOptions): Promise<TestUser> {
          if (options.role !== undefined && (typeof options.role !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(options.role))) throw new Error('newUser({ role }): name a role declared in db/schema.ts appRoles.');
          let created: Awaited<ReturnType<typeof createTestIdentities>>;
          try { created = await timed(info, 'test-user creation', () => createTestIdentities(client, projectId, 'user', 1, 'pw')); }
          catch (error) {
            partialIds.push(...((error as { createdIds?: string[] }).createdIds ?? []));
            owned.push(...((error as { issued?: IssuedIdentity[] }).issued ?? []));
            throw error;
          }
          owned.push(...created.issued);
          const issued = created.issued[0];
          rememberSecrets(issued.access_token, issued.refresh_token);
          const granted = options.role === undefined ? undefined : timed(info, 'role grant', () => client.call('POST', '/auth/app-roles/grant', { project_id: projectId, user_id: issued.user.id, role: options.role }))
            .catch((error: unknown) => { throw new Error(`newUser({ role: '${options.role}' }): the role was not granted: ${error instanceof Error ? scrub(error.message) : String(error)}`); });
          const opened = browser.newContext({ baseURL: origin, viewport, isMobile, hasTouch, extraHTTPHeaders: { Origin: origin }, storageState: buildStorageState(origin, host, issued, expiryOf(issued, created.receivedAt)) })
            .then(context => { contexts.push(context); return context; });
          // Both settle before this creation does: a failed context never leaves a grant running.
          const [openedResult, grantResult] = await Promise.allSettled([opened, granted ?? Promise.resolve()]);
          if (openedResult.status === 'rejected') throw openedResult.reason;
          if (grantResult.status === 'rejected') throw grantResult.reason;
          const context = openedResult.value;
          constrain(context.request, origin, info);
          digests.set(context.request, target.contractDigest);
          const page = waitOnNavigation(await timed(info, 'page creation', () => context.newPage()));
          trackPage(page, titled(info.project.name, info.title));
          page.on('load', () => { void page.evaluate<number>("performance.getEntriesByType('navigation')[0]?.duration ?? 0").then(ms => { diagnostics(info).timings['page load'] = ms; }).catch(() => {}); });
          return { id: issued.user.id, email: issued.user.email, page, request: context.request };
      }
      async function cleanup(): Promise<void> {
        const failures: string[] = [];
        const left: Leftover[] = [];
        const leave = (what: string, unconfirmed: boolean) => { left.push({ what, unconfirmed, goesWithPreview: false }); };
        for (const context of contexts) try {
          rememberSecrets(...(await context.cookies()).map(cookie => cookie.value));
          if (info.status !== info.expectedStatus && !diagnostics(info).screenshot) {
            const page = context.pages()[0];
            if (page && await safeToScreenshot(page)) {
              const path = info.outputPath('failure.png');
              await page.screenshot({ path, mask: [page.locator('input, textarea')] });
              diagnostics(info).screenshot = path;
            }
          }
        } catch { failures.push('Failure screenshot capture failed'); }
        const ids = [...new Set([...owned.map(identity => identity.user.id), ...partialIds])];
        // Contexts close while the exact ids are deleted. The DELETE answer names the ids it removed;
        // only when it does not name every one is the list read back to confirm.
        await Promise.all([
          ...contexts.map(context => context.close().catch(() => { leave('a test browser context', true); })),
          ids.length ? (async () => {
            let sent = false;
            try {
              const deleted = await timed(info, 'test-user deletion', () => client.call<{ ids?: string[] }>('DELETE', '/auth/test-users', { project_id: projectId, ids }));
              sent = true;
              if (ids.every(id => deleted.ids?.includes(id))) return;
              const remaining = await timed(info, 'cleanup confirmation', () => client.call<{ identities: { id: string }[] }>('GET', '/auth/test-users', undefined, { project_id: projectId }));
              for (const { id } of remaining.identities) if (ids.includes(id)) leave(`test user ${id} (still listed after its delete)`, false);
            } catch (error) { leave(`test users ${ids.join(', ')} (${sent ? 'the delete was sent, but the list could not be read: ' : ''}${describeCallError(error)})`, sent || !wasRefused(error)); }
          })() : Promise.resolve(),
        ]);
        leaveBehind(info, left);
        if (failures.length) throw new Error(failures.join('; '));
      }
    },
    anonymous: async ({ browser, _preview }, use, info) => {
      const projectId = loadProjectConfig()?.project_id;
      if (!projectId) throw new Error('Run from a linked project folder.');
      const target = _preview ? _preview.target : await timed(info, 'target snapshot', async () => fixtureTestTarget(new ApiClient(await testingToken()), projectId));
      const { origin } = target;
      diagnostics(info).release = target.releaseId;
      const context = await browser.newContext({ baseURL: origin, extraHTTPHeaders: { Origin: origin } });
      if (_preview) await _preview.prepareContext(context);
      constrain(context.request, origin, info);
      digests.set(context.request, target.contractDigest);
      try { await use(context.request); } finally { rememberSecrets(...(await context.cookies()).map(cookie => cookie.value)); await context.close(); }
    },
    newPage: async ({ browser, baseURL, viewport, isMobile, hasTouch, _forms, _preview }, use, info) => {
      const contexts: BrowserContext[] = [];
      try {
        await use(async () => {
          const context = await browser.newContext({ baseURL, viewport, isMobile, hasTouch });
          contexts.push(context);
          if (_preview) await _preview.prepareContext(context);
          const page = waitOnNavigation(await context.newPage());
          trackPage(page, titled(info.project.name, info.title));
          _forms.pages.add(page);
          return page;
        });
      } finally {
        for (const context of contexts) await context.close().catch(() => {});
      }
    },
    // Depends on page so its teardown (screenshots, cookie scrubbing) runs while the page is open.
    _forms: async ({ page, _preview }, use, info) => {
      const run = new FormRun(info, _preview);
      trackPage(page, titled(info.project.name, info.title));
      run.pages.add(page);
      try { await use(run); } finally { await run.finish(); }
    },
    signUp: async ({ _forms }, use, info) => { await use((page, options) => span('signUp', { test: titled(info.project.name, info.title) }, () => signUp(_forms, page, options ?? {}))); },
    verify: async ({ _forms }, use, info) => { await use((page, person) => span('verify', { test: titled(info.project.name, info.title) }, () => verify(_forms, page, person))); },
    code: async ({ _forms }, use, info) => { await use((person) => span('code', { test: titled(info.project.name, info.title) }, () => readCode(_forms, person))); },
    signIn: async ({ _forms }, use, info) => { await use((page, person, options) => span('signIn', { test: titled(info.project.name, info.title) }, () => signIn(_forms, page, person, options ?? {}))); },
    signOut: async ({ _forms }, use, info) => { await use((page, options) => span('signOut', { test: titled(info.project.name, info.title) }, () => signOut(_forms, page, options ?? {}))); },
  });
  loaded = { test, expect: pw.expect };
  return loaded;
}

/**
 * newUser in a preview run: a managed test user made with the preview's developer tool (its
 * password is returned once and never printed), signed in through the app's own auth route on the
 * preview, and deleted by id at the end. `{ role }` is granted in the preview's own copy; it must be a
 * role the preview's schema declares.
 */
async function previewNewUser(control: TestControl, args: { browser: import('@playwright/test').Browser; viewport: PlaywrightTestOptions['viewport']; isMobile: boolean; hasTouch: boolean },
  use: (create: (options?: NewUserOptions) => Promise<TestUser>) => Promise<void>, info: TestInfo): Promise<void> {
  const { origin } = control.target;
  diagnostics(info).release = control.target.releaseId;
  const ids: string[] = [];
  const contexts: BrowserContext[] = [];
  const inflight = new Set<Promise<unknown>>();
  const create = async (options: NewUserOptions = {}): Promise<TestUser> => {
    const user = await timed(info, 'test-user creation', () => control.createManagedUser!(options.role !== undefined ? [options.role] : []));
    ids.push(user.id);
    const context = await args.browser.newContext({ baseURL: origin, viewport: args.viewport, isMobile: args.isMobile, hasTouch: args.hasTouch, extraHTTPHeaders: { Origin: origin } });
    contexts.push(context);
    await control.prepareContext(context);
    const signedIn = await timed(info, 'test-user sign-in', () => context.request.post(origin + '/api/auth/login', { data: { email: user.email, password: user.password }, headers: { Origin: origin }, maxRedirects: 0 }));
    rememberSecrets(...(await context.cookies()).map((cookie) => cookie.value));
    if (!signedIn.ok()) {
      throw new Error(`newUser: the preview test user could not sign in through the app's /api/auth/login (HTTP ${signedIn.status()}). In a preview, newUser signs in through the app's own auth route; an app without one can use signUp(page) and signIn(page, person).`);
    }
    constrain(context.request, origin, info);
    digests.set(context.request, control.target.contractDigest);
    const page = waitOnNavigation(await timed(info, 'page creation', () => context.newPage()));
    trackPage(page, titled(info.project.name, info.title));
    return { id: user.id, email: user.email, page, request: context.request };
  };
  try {
    await use((options) => { const creation = create(options); inflight.add(creation); void creation.finally(() => inflight.delete(creation)).catch(() => {}); return creation; });
  } finally {
    while (inflight.size) await Promise.allSettled([...inflight]);
    const failures: string[] = [];
    const left: Leftover[] = [];
    for (const context of contexts) {
      try { rememberSecrets(...(await context.cookies()).map((cookie) => cookie.value)); } catch { /* closed */ }
      const page = context.pages()[0];
      if (info.status !== info.expectedStatus && !diagnostics(info).screenshot && page && await safeToScreenshot(page)) {
        try { const path = info.outputPath('failure.png'); await page.screenshot({ path, mask: [page.locator('input, textarea')] }); diagnostics(info).screenshot = path; }
        catch { failures.push('Failure screenshot capture failed'); }
      }
    }
    await Promise.all(contexts.map((context) => context.close().catch(() => { left.push({ what: 'a test browser context', unconfirmed: true, goesWithPreview: false }); })));
    for (const id of ids) {
      const kept = await timed(info, 'test-user deletion', () => control.deleteManagedUser!(id));
      if (kept) left.push({ what: `test user ${id} (${kept.why})`, unconfirmed: kept.unconfirmed, goesWithPreview: true });
    }
    leaveBehind(info, left);
    if (failures.length) throw new Error(failures.join('; '));
  }
}

/** The value of each cookie a response sets (`name=value; attributes...`), as sent. */
export function setCookieValues(response: Pick<APIResponse, 'headersArray'>): string[] {
  const values: string[] = [];
  for (const header of response.headersArray()) {
    if (header.name.toLowerCase() !== 'set-cookie') continue;
    const pair = header.value.split(';', 1)[0] ?? '';
    const at = pair.indexOf('=');
    const value = at < 0 ? '' : pair.slice(at + 1).trim();
    if (value) values.push(value);
  }
  return values;
}

// Patch the shared-cookie client, preserving its identity and cookie rotation.
function constrain(client: APIRequestContext, origin: string, info: TestInfo): void {
  for (const method of ['fetch'] as const) {
    const original = client[method].bind(client) as (url: string, options?: Record<string, unknown>) => Promise<APIResponse>;
    Object.defineProperty(client, method, { value: async (path: string, options: Record<string, unknown> = {}) => {
      const url = new URL(path, origin);
      if (url.origin !== origin) throw new Error('Fixture requests must stay on the app origin');
      const headers = new Headers(options.headers as Record<string, string> | undefined);
      if (headers.has('Authorization')) throw new Error('Fixture clients do not accept Authorization headers');
      headers.set('Origin', origin);
      const response = await timed(info, 'app requests', () => original(url.href, { ...options, headers: Object.fromEntries(headers), maxRedirects: 0 }));
      // The cookies THIS request set are on its own response (redirects are not followed); remembering them from
      // the Set-Cookie headers costs nothing, where reading the whole jar (storageState) is a round trip to the
      // Playwright driver on every call (~35-40 ms, slow-calls 5.3). Every other cookie in the context is read
      // whole at fixture teardown, before any report is scrubbed.
      rememberSecrets(...setCookieValues(response));
      let code = 'none';
      if (response.status() >= 400) {
        try { const body = await response.json() as { error?: unknown }; if (typeof body.error === 'string' && /^[A-Z_]+$/.test(body.error)) code = body.error; } catch {}
      }
      diagnostics(info).request = { method: String(options.method ?? 'GET').toUpperCase(), path: scrub(url.pathname), status: response.status(), code };
      timelineMark('app-request', { test: titled(info.project.name, info.title), method: String(options.method ?? 'GET').toUpperCase(), path: scrub(url.pathname), status: response.status() });
      return response;
    } });
  }
}

// Export Playwright's own test object whenever the project can load it: Playwright records a test's
// file from the frame that calls test(), so a forwarding wrapper would place every test in this file
// and `somewhere test <file>` would match none. The lazy wrapper remains only for plain Node imports
// without @playwright/test, where test() is never called.
const eager = (() => { try { return runner(); } catch { return undefined; } })();
if (eager) { markProcessStart('playwright'); timelineMark('fixtures:loaded'); }
export const test: RunnerTest = eager?.test ?? new Proxy((() => {}) as unknown as RunnerTest, {
  apply: (_target, receiver, args) => Reflect.apply(runner().test, receiver, args),
  get: (_target, key) => Reflect.get(runner().test, key),
});
export const expect: typeof import('@playwright/test').expect = eager?.expect ?? new Proxy((() => {}) as unknown as typeof import('@playwright/test').expect, {
  apply: (_target, receiver, args) => Reflect.apply(runner().expect, receiver, args),
  get: (_target, key) => Reflect.get(runner().expect, key),
});
type Person_ = Page | { request: APIRequestContext } | APIRequestContext;
/** `allowed`: someone the same request succeeds for. It is the positive control that turns an
 *  empty list, a null get or a 404 into proof of refusal (otherwise those look exactly like an
 *  empty table, a missing row or a missing route). */
export interface RefusalOptions { allowed?: Person_ }
/**
 * Prove a refusal: act as `person` against a table (with a data request) or an endpoint
 * ('METHOD /path', with a JSON body), and pass only if it was refused.
 * - 401 or 403 counts as refused on its own.
 * - A 200 with no rows, a get with data:null, or a 404 counts only with `{ allowed }`: the same
 *   read must return data for them, the row a write targeted must exist for them before and be
 *   unchanged after, and an endpoint must succeed for them.
 * - A malformed request or a stale contract (400/409) never counts.
 * With `allowed`, the control always runs (after the person's attempt), so an endpoint call
 * runs twice. The older form expectRefused(response, status, code) checks one exact status and code.
 */
export async function expectRefused(person: Person_, target: string, request?: unknown, options?: RefusalOptions): Promise<void>;
export async function expectRefused(response: APIResponse, status: number, code: string): Promise<void>;
export async function expectRefused(first: APIResponse | Person_, second: number | string, third?: unknown, options?: RefusalOptions): Promise<void> {
  if (typeof second === 'string') return refusedAs(first as Person_, second, third, options ?? {});
  const response = first as APIResponse;
  const status = second, code = third as string;
  const actual = response.status();
  if ([400, 409].includes(actual) || [400, 409].includes(status)) throw new Error(`HTTP ${actual}: malformed request or contract mismatch proves no access refusal`);
  const body = await response.json() as { error?: unknown };
  if (actual !== status || body.error !== code) throw new Error(`Expected HTTP ${status} ${code}; received HTTP ${actual} ${typeof body.error === 'string' && /^[A-Z_]+$/.test(body.error) ? body.error : 'unknown error code'}`);
}
function clientOf(person: Person_): APIRequestContext {
  if (typeof (person as Page).context === 'function' && typeof (person as Page).goto === 'function') return (person as Page).context().request;
  if ('request' in person && typeof (person as { request: APIRequestContext }).request?.post === 'function' && typeof (person as unknown as APIRequestContext).fetch !== 'function') return (person as { request: APIRequestContext }).request;
  return person as APIRequestContext;
}
async function refusedAs(person: Person_, target: string, request: unknown, options: RefusalOptions): Promise<void> {
  const adapt = (client: APIRequestContext): RefusalClient => ({
    async endpoint(method, path, body) {
      const response = await client.fetch(path, { method, ...(body === undefined ? {} : { data: body }) });
      return { status: response.status(), json: () => response.json() };
    },
    async data(table, request) {
      if (!digests.has(client)) throw new Error('expectRefused: act as (and pass allowed as) a page that signed up or signed in (signUp/signIn), a newUser() user, or anonymous.');
      const response = await data(client, table, request);
      return { status: response.status(), json: () => response.json() };
    },
  });
  await assertRefused(adapt(clientOf(person)), target, request,
    options.allowed === undefined ? undefined : adapt(clientOf(options.allowed)));
}
/** Test seam: a stand-in request client that data() accepts. */
export function _fixtureClientForTests(client: APIRequestContext, digest: string): APIRequestContext { digests.set(client, digest); return client; }
// A request context created from saved Playwright state is outside our fixtures.
const contextRefreshes = new WeakMap<APIRequestContext, Promise<void>>();
async function refreshTestContext(client: APIRequestContext, origin: string): Promise<void> {
  const ongoing = contextRefreshes.get(client);
  if (ongoing) return ongoing;
  const work = (async () => {
    const hostname = new URL(origin).hostname;
    const cookie = (state: Awaited<ReturnType<APIRequestContext['storageState']>>, name: string) =>
      state.cookies.find((item) => item.domain === hostname && item.path === '/' && item.name === name)?.value;
    const state = await client.storageState();
    const previous = cookie(state, ACCESS_COOKIE);
    if (!cookie(state, REFRESH_COOKIE) || !testAccessNeedsRefresh(previous)) return;
    const refresh = await client.post(new URL('/api/auth/refresh', origin).href, {
      headers: { Origin: origin }, maxRedirects: 0, failOnStatusCode: false, timeout: 10_000,
    });
    if (!refresh.ok()) throw new Error(`The app test session could not refresh (HTTP ${refresh.status()}).`);
    const renewed = await client.storageState();
    const next = cookie(renewed, ACCESS_COOKIE);
    if (!next || next === previous || testAccessNeedsRefresh(next) || !cookie(renewed, REFRESH_COOKIE)) {
      throw new Error('The app did not return renewed test-session cookies.');
    }
  })();
  contextRefreshes.set(client, work);
  try { await work; } finally { contextRefreshes.delete(client); }
}
const contextTargets = new WeakMap<APIRequestContext, { projectId: string; load: Promise<TestTarget> }>();

export async function data(client: APIRequestContext, table: string, request: DataRequest): Promise<APIResponse> {
  if (digests.has(client)) {
    return client.post('/__sw/data', { data: { ...request, table, contract: digests.get(client) ?? '' } });
  }
  const projectId = loadProjectConfig()?.project_id;
  if (!projectId) throw new Error('Use the data helper from a linked project folder.');
  let target = contextTargets.get(client);
  if (!target || target.projectId !== projectId) {
    const load = (process.env.SW_TEST_TARGET ? Promise.resolve(null) : testingToken()).then((token) => fixtureTestTarget(new ApiClient(token), projectId)).catch((error) => {
      if (contextTargets.get(client)?.load === load) contextTargets.delete(client);
      throw error;
    });
    target = { projectId, load };
    contextTargets.set(client, target);
  }
  const { origin, contractDigest } = await target.load;
  await refreshTestContext(client, origin);
  return client.post(new URL('/__sw/data', origin).href, {
    headers: { Origin: origin },
    maxRedirects: 0,
    data: { ...request, table, contract: contractDigest ?? '' },
  });
}
export { ready };

// ---------------------------------------------------------------- sign-up through the app's form
//
// The form lifecycle lives in form-auth.ts (shared with plain scripts, src/script.ts). This fixture
// supplies its test's timing, timeout and failure screenshots, and attaches the data client.

const constrained = new WeakSet<APIRequestContext>();

class FormRun implements FormHost {
  readonly pages = new Set<Page>();
  readonly attempts: Attempt[] = [];
  private loading?: Promise<FormControl>;
  private readonly prepared = new WeakSet<BrowserContext>();
  readonly root = process.cwd();
  constructor(readonly info: TestInfo, private readonly preview: TestControl | null) {}
  timed<T>(name: string, work: () => Promise<T>): Promise<T> { return timed(this.info, name, work); }
  control(): Promise<FormControl> {
    return this.loading ??= (async () => {
      // A preview run uses its worker's preview control; only a production run reads your sign-in.
      const control = this.preview ?? await timed(this.info, 'target snapshot', async () => {
        const projectId = linkedProject();
        return openProductionControl(projectId, runTarget(projectId) ?? undefined, true);
      });
      diagnostics(this.info).release = control.target.releaseId;
      return { control };
    })();
  }
  async prepare(page: Page): Promise<void> {
    if (!this.preview || this.prepared.has(page.context())) return;
    this.prepared.add(page.context());
    await this.preview.prepareContext(page.context());
  }
  /** The page's own request client, with the app Origin and the data contract, for data()/expectRefused(). */
  async attach(page: Page): Promise<void> {
    this.pages.add(page);
    const { target } = (await this.control()).control;
    const request = page.context().request;
    if (constrained.has(request)) return;
    constrained.add(request);
    constrain(request, target.origin, this.info);
    digests.set(request, target.contractDigest);
  }
  /** Email codes travel by real mail paths; give each auth step room inside the test's timeout. */
  allowTime(ms: number): void { if (this.info.timeout > 0) this.info.setTimeout(this.info.timeout + ms); }
  async finish(): Promise<void> {
    const failures: string[] = [];
    const failed = this.info.status !== this.info.expectedStatus;
    for (const page of this.pages) {
      if (page.isClosed()) continue;
      try { rememberSecrets(...(await page.context().cookies()).map(cookie => cookie.value)); } catch { /* context already closed */ }
      if (failed && !diagnostics(this.info).screenshot && await safeToScreenshot(page)) try {
        const path = this.info.outputPath('failure.png');
        await page.screenshot({ path, mask: [page.locator('input, textarea')] });
        diagnostics(this.info).screenshot = path;
      } catch { failures.push('Failure screenshot capture failed'); }
    }
    // This test's accounts are deleted together by their exact ids, with the teams only they belong to.
    const left: Leftover[] = [];
    const leave = (what: string, unconfirmed: boolean) => { left.push({ what, unconfirmed, goesWithPreview: this.preview !== null }); };
    const withIds = this.attempts.filter(attempt => attempt.id);
    if (withIds.length) {
      const { control } = await this.control();
      const deletion = await timed(this.info, 'sign-up account deletion', () => control.deleteSignups([...new Set(withIds.map(attempt => attempt.id!))]));
      for (const attempt of withIds) {
        const id = attempt.id!;
        if (deletion.done.includes(id)) forgetRecord(attempt.record);
        else if (deletion.dropped.has(id)) {
          // Not a cleanup failure: there is nothing left to delete (the run fails for the closed preview itself).
          forgetRecord(attempt.record);
          (diagnostics(this.info).notes ??= []).push(`Dropped the cleanup record of ${attempt.email}: ${deletion.dropped.get(id)}.`);
        } else {
          const why = deletion.kept.get(id) ?? 'not deleted';
          // `somewhere test` tries this record once more after the tests and says what is left then.
          if (process.env.SW_TEST_RESULTS) (diagnostics(this.info).notes ??= []).push(`Form sign-up account ${attempt.email} was not deleted yet (${why}); it is tried once more after the tests.`);
          else leave(`form sign-up account ${attempt.email} (${why}); its record is kept and the next somewhere test retries`, deletion.unconfirmed.has(id));
        }
      }
      if (deletion.teamsDeleted.length) (diagnostics(this.info).notes ??= []).push(`Deleted ${deletion.teamsDeleted.length} team(s) that only this test's sign-ups belonged to: ${deletion.teamsDeleted.map(team => `"${team.name}" (${team.id})`).join(', ')}.`);
    }
    for (const attempt of this.attempts.filter(attempt => !attempt.id)) {
      if (attempt.submitted && !attempt.refused) {
        // Never delete by address: the account may exist, but this run never learned its id.
        leave(`any account for ${attempt.email} (its sign-up was submitted but no account id came back, so nothing was deleted; if it exists, delete it from the project's users list)`, true);
      }
      forgetRecord(attempt.record);
    }
    leaveBehind(this.info, left);
    if (failures.length) throw new Error(failures.join('; '));
  }
}


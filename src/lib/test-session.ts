import { assertRefused, type RefusalClient } from './test-refusal.js';
import { localFilesContract } from './declared-data.js';
import { filesScope, transferTestFile, uploadedFileAddress, type FilesRequest, type UploadLink } from './test-files.js';
import { ApiClient } from './client.js';
import { loadProjectConfig } from './config.js';
import { testingToken } from './claim-handoff.js';
import { fixtureTestTarget, type TestTarget } from './test-target.js';
import { ACCESS_COOKIE, REFRESH_COOKIE, testAccessNeedsRefresh, tokenTimes, type PlaywrightStorageState } from './test-identities.js';

const managedFiles = Symbol('managed files');
type FileSessionState = {
  root: string;
  userId: string;
  contract?: { digest: string; singleRequestMaxBytes: number };
};

export interface ManagedUserSession extends UserSession {
  /** Exercise the declared file door as a managed test user. */
  files(collection: string, request: FilesRequest): Promise<Response>;
}

export function managedFileSession(session: UserSession, root: string, userId: string): ManagedUserSession {
  const state: FileSessionState = { root, userId };
  return Object.assign(session, {
    files: (collection: string, request: FilesRequest) => session[managedFiles](state, collection, request),
  });
}

function sessionSubject(token: string | undefined): unknown {
  const payload = token?.split('.')[1];
  if (!payload) return undefined;
  try { return (JSON.parse(Buffer.from(payload, 'base64url').toString()) as { sub?: unknown }).sub; }
  catch { return undefined; }
}

type RefusalControl = { allowed?: UserSession | { session: UserSession } };

// Node 22.19+: native fetch, cookie storage and TypeScript; no test dependencies.
export class UserSession {
  readonly origin: string;
  private cookies = new Map<string, string>();
  private target?: Promise<TestTarget>;
  private readonly seed: PlaywrightStorageState;
  private refreshing?: Promise<void>;
  constructor(baseUrl: string, options: { target?: TestTarget; storageState?: PlaywrightStorageState } = {}) {
    this.origin = new URL(baseUrl).origin;
    if (options.target && options.target.origin !== this.origin) throw new Error('The test target belongs to a different app.');
    this.target = options.target ? Promise.resolve(options.target) : undefined;
    this.seed = options.storageState ? structuredClone(options.storageState) : { cookies: [], origins: [] };
    for (const cookie of this.seed.cookies) {
      if (cookie.domain === new URL(this.origin).hostname) this.cookies.set(cookie.name, cookie.value);
    }
  }
  /** Standard Playwright state. Treat this value like a signed-in session. */
  async storageState(): Promise<PlaywrightStorageState> {
    await this.ensureFresh();
    const url = new URL(this.origin);
    return {
      cookies: [...this.cookies].map(([name, value]) => {
        const seed = this.seed.cookies.find((cookie) => cookie.name === name && cookie.domain === url.hostname);
        return seed && seed.value === value ? { ...seed }
          : { name, value, domain: url.hostname, path: '/', expires: -1, httpOnly: true, secure: url.protocol === 'https:', sameSite: 'Lax' };
      }),
      origins: this.seed.origins.map((entry) => ({ ...entry, localStorage: entry.localStorage.map((item) => {
        if (entry.origin !== this.origin) return { ...item };
        const access = this.cookies.get(ACCESS_COOKIE);
        const refresh = this.cookies.get(REFRESH_COOKIE);
        if (item.name === 'sw_access_token' && access) return { ...item, value: access };
        if (item.name !== 'sw_auth' || !access || !refresh) return { ...item };
        const state = JSON.parse(item.value) as Record<string, unknown>;
        const times = tokenTimes(access);
        return { ...item, value: JSON.stringify({ ...state, token: access, access_token: access, refresh_token: refresh,
          ...(times ? { expires_in: times.exp - times.iat, expires_at: times.exp * 1000 } : {}) }) };
      }) })),
    };
  }
  async request(path: string, init: RequestInit = {}): Promise<Response> {
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin) throw new Error('Fixture requests must stay on the app origin');
    if (url.pathname !== '/api/auth/refresh') await this.ensureFresh();
    return this.send(url, init);
  }
  private async ensureFresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    if (!this.cookies.has(REFRESH_COOKIE) || !testAccessNeedsRefresh(this.cookies.get(ACCESS_COOKIE))) return;
    const refreshing = this.refresh();
    this.refreshing = refreshing;
    try { await refreshing; } finally { this.refreshing = undefined; }
  }
  private async refresh(): Promise<void> {
    const previous = this.cookies.get(ACCESS_COOKIE);
    const response = await this.send(new URL('/api/auth/refresh', this.origin), { method: 'POST', signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`The app test session could not refresh (HTTP ${response.status}).`);
    await response.body?.cancel();
    const next = this.cookies.get(ACCESS_COOKIE);
    if (!next || next === previous || testAccessNeedsRefresh(next) || !this.cookies.has(REFRESH_COOKIE)) {
      throw new Error('The app did not return renewed test-session cookies.');
    }
  }
  private async send(url: URL, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('Origin', this.origin);
    headers.set('Cookie', [...this.cookies].map(([k, v]) => k + '=' + v).join('; '));
    const response = await fetch(url, { ...init, headers, redirect: 'error' });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';')[0];
      const split = pair.indexOf('=');
      if (split <= 0) continue;
      const name = pair.slice(0, split);
      const value = pair.slice(split + 1);
      if (!value || /(?:^|;\s*)max-age=0(?:;|$)/i.test(cookie)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }
  post(path: string, body: unknown): Promise<Response> {
    return this.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }
  /** Prove a refusal against a table or a METHOD /path endpoint. Use an allowed session
   *  as the positive control for hidden rows or a 404. */
  expectRefused(table: string, request: DataRequest, options?: RefusalControl): Promise<void>;
  expectRefused(endpoint: `${string} /${string}`, body?: unknown, options?: RefusalControl): Promise<void>;
  async expectRefused(target: string, request?: unknown, { allowed }: RefusalControl = {}): Promise<void> {
    const control = allowed instanceof UserSession ? allowed : allowed?.session;
    if (allowed !== undefined && (!(control instanceof UserSession) || control.origin !== this.origin)) {
      throw new Error('Pass { allowed: owner } or { allowed: owner.session } from the same app.');
    }
    const adapt = (session: UserSession): RefusalClient => ({
      endpoint(method, path, body) {
        return session.request(path, body === undefined ? { method } : {
          method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
      },
      data: (table, request) => session.data(table, request),
    });
    await assertRefused(adapt(this), target, request, control && adapt(control));
  }
  async [managedFiles](fixture: FileSessionState, collection: string, request: FilesRequest): Promise<Response> {
    await this.ensureFresh();
    if (sessionSubject(this.cookies.get(ACCESS_COOKIE)) !== fixture.userId) {
      throw new Error('This session no longer belongs to its managed test user.');
    }
    const url = (id: string) => '/__sw/files/' + encodeURIComponent(collection) + '/' + encodeURIComponent(id);
    if (request.operation === 'url') return this.request(url(request.id));

    const { digest: contract, singleRequestMaxBytes } = fixture.contract ??= localFilesContract(fixture.root);
    const post = (operation: string, fields: Record<string, unknown>) =>
      this.post('/__sw/files', { ...fields, contract, collection, operation });
    switch (request.operation) {
      case 'list':
        return post('list', { ...filesScope(request), limit: request.limit, cursor: request.cursor });
      case 'shareLink':
        return post('link', { id: request.id, expires_in: request.expiresIn });
      case 'delete':
        return post('delete', { id: request.id });
      case 'upload': {
        const { file } = request;
        const name = request.name || (file instanceof File ? file.name : 'file');
        const type = (request.contentType || file.type || 'application/octet-stream').split(';')[0].trim().toLowerCase();
        const minted = await post('upload', { ...filesScope(request), name, size: file.size, content_type: type });
        if (!minted.ok) return minted;
        const { data: link } = await minted.json() as { data: UploadLink };
        const address = uploadedFileAddress(link, collection, url(link.id));
        const uploaded = await transferTestFile(link, file, type, singleRequestMaxBytes);
        if (!uploaded.ok) return uploaded;
        const { data } = await uploaded.json() as { data: { size_bytes: number; content_type: string; version: number } };
        return Response.json({ ok: true, data: {
          id: link.id, name: link.name ?? name, size: data.size_bytes,
          // A public collection's file: the address a signed-out visitor loads, as the platform answers it.
          // A private collection's (public_url null): the signed-in door.
          content_type: data.content_type, version: data.version, url: address,
        } }, { status: uploaded.status });
      }
    }
  }

  /** Use this session's cookies and the linked app's declared data contract. */
  data(table: string, request: DataRequest): Promise<Response>;
  data(table: string, contract: string, request: DataRequest): Promise<Response>;
  async data(table: string, requestOrContract: DataRequest | string, request?: DataRequest): Promise<Response> {
    if (typeof requestOrContract === 'string') {
      return this.post('/__sw/data', { ...request, table, contract: requestOrContract });
    }
    return this.post('/__sw/data', { ...requestOrContract, table, contract: await this.linkedContract('data') });
  }

  /**
   * One built-in groups operation as this signed-in user: the same POST /__sw/data
   * that `groups` from `somewhere:data` sends in the browser, under the same
   * groups.client grants and group roles.
   */
  async groups(operation: GroupsOperation, input: Record<string, unknown> = {}): Promise<Response> {
    return this.post('/__sw/data', { ...input, contract: await this.linkedContract('groups'), groups: operation });
  }

  private async linkedContract(helper: string): Promise<string> {
    if (!this.target) {
      const projectId = loadProjectConfig()?.project_id;
      if (!projectId) throw new Error('Use the ' + helper + ' helper from a linked project folder.');
      this.target = (process.env.SW_TEST_TARGET ? Promise.resolve(null) : testingToken()).then((token) => fixtureTestTarget(new ApiClient(token), projectId));
    }
    const target = await this.target;
    if (target.origin !== this.origin) throw new Error('This session belongs to a different app than the linked test target.');
    return target.contractDigest ?? '';
  }
}
/** The operations `groups` from `somewhere:data` sends to /__sw/data. */
export type GroupsOperation = 'list' | 'get' | 'members' | 'create' | 'invite' | 'invitations'
  | 'revoke_invitation' | 'remove' | 'leave' | 'set_role';
export type DataRequest =
  | { operation: 'list'; limit?: number; after?: string | number; where?: Record<string, unknown> }
  | { operation: 'get' | 'delete'; id: string | number }
  | { operation: 'create'; values: Record<string, unknown> }
  /** Send the updated fields in values. */
  | { operation: 'update'; id: string | number; values: Record<string, unknown> };

export async function expectStatus(response: Response, expected: number): Promise<void> {
  if (response.status !== expected) throw new Error('Expected HTTP ' + expected + ', received ' + response.status);
}
export async function expectRefusal(response: Response, status: 401 | 403, code: string): Promise<void> {
  await expectStatus(response, status);
  const body: unknown = await response.json();
  if (!body || typeof body !== 'object' || !('error' in body) || body.error !== code) {
    throw new Error('Refusal did not have the exact expected error code: ' + code);
  }
}
export async function signIn(baseUrl: string, email: string, password: string): Promise<UserSession> {
  const session = new UserSession(baseUrl);
  const response = await session.post('/api/auth/login', { email, password });
  await expectStatus(response, 200);
  const body = await response.json() as { cookie_session?: boolean };
  if (!body.cookie_session) throw new Error('Sign-in did not establish a cookie session');
  return session;
}
export async function createUser(baseUrl: string): Promise<UserSession> {
  const session = new UserSession(baseUrl);
  // Reserved platform test domain: no real recipient, no admin credential.
  const email = 'starter-' + crypto.randomUUID() + '@fixture.test.somewhere.site';
  const password = `A1!${crypto.randomUUID()}`;
  const response = await session.post('/api/auth/signup', { email, password });
  await expectStatus(response, 200);
  const body = await response.json() as { cookie_session?: boolean };
  if (!body.cookie_session) throw new Error('Signup did not establish a cookie session');
  return session;
}

import { cliInvocation } from './cli-invocation.js';
import { operationLabel } from './repro-packet.js';
import type { ApiResponse, CliConfig } from '../types.js';
import { fetchWithProxy as undiciFetch } from './http.js';
import { loadConfig, temporaryConfigExpired, temporaryWorkspaceExpiryMessage, updateTokens } from './config.js';
import { retryAfterMs } from './poll-delay.js';

/** The /v1 API host. Override for staging/tests via SOMEWHERE_API_URL
 *  (mirrors SOMEWHERE_RUNNER_URL below); the value should include the /v1
 *  suffix or a host the route paths can hang off of. Exported so other
 *  modules that need the same base (e.g. lib/temp-auth.ts's unauthenticated
 *  PoW endpoints) reuse this one env-resolution instead of duplicating it. */
export const API_BASE_URL = process.env.SOMEWHERE_API_URL?.replace(/\/$/, '') || 'https://api.somewhere.cloud/v1';

/** The dedicated run_code runner worker (execution runner). `somewhere run`
 *  MUST hit this host, NOT the /v1 API: the runner is the request ROOT — it
 *  invokes the sandbox, the sandbox fetches the API worker as a LEAF, so there's
 *  no self-loop (CF returns 522 when a worker re-enters itself). There is
 *  deliberately no /v1/code/run proxy. The runner accepts the SAME `smt_`
 *  developer key the rest of the CLI uses. Override for staging via
 *  SOMEWHERE_RUNNER_URL. */
const RUNNER_BASE_URL =
  process.env.SOMEWHERE_RUNNER_URL?.replace(/\/$/, '') || 'https://runner.somewhere.cloud';

/** Default request timeout. Long-running calls (deploy compiles, pulls)
 *  pass an explicit budget via opts.timeoutMs instead. */
const DEFAULT_TIMEOUT_MS = 60_000;

/** Budget for calls that run a real build server-side (npm install alone
 *  can take minutes): /deploy, /deploy/patch, pull/export. */
export const LONG_CALL_TIMEOUT_MS = 10 * 60_000;

// The public test-helper declarations use standard fetch types. The stream
// client only needs this subset of the bundled Undici response.
type StreamResponse = Pick<Response, 'status' | 'ok' | 'headers' | 'body' | 'json' | 'text'> & {
  clone(): Pick<Response, 'json'>;
};
type StreamBody = string | AsyncIterable<Uint8Array>;

export class ApiClient {
  /** Mutable: the refresh-on-401 path swaps in a fresh access key in place so
   *  the retry (and every later call on this instance) uses the new token. */
  /** null: an unauthenticated client (no Authorization header, never a
   *  stored-login refresh), for the public anonymous-deploy routes. */
  private token: string | null;
  private readonly temporaryConfig: CliConfig | null;

  constructor(token: string | null, private readonly linkedProjectId?: string) {
    this.token = token;
    const saved = token === null ? null : loadConfig();
    this.temporaryConfig = saved?.temporary && saved.token === token ? saved : null;
  }

  private checkTemporaryExpiry(): void {
    if (temporaryConfigExpired(this.temporaryConfig)) {
      throw new CliApiError('TEMPORARY_SESSION_EXPIRED',
        temporaryWorkspaceExpiryMessage(this.temporaryConfig.temp_expires_at), 401);
    }
  }

  private authHeader(): Record<string, string> {
    this.checkTemporaryExpiry();
    return this.token === null ? {} : { Authorization: `Bearer ${this.token}` };
  }

  /** A refusal for a target selected from .somewhere.json may identify only
   * the caller. Its status and code cannot distinguish a missing project
   * from one the caller cannot access. Explicit project refs omit this context. */
  private async linkedProjectError(
    error: unknown, path: string, body: unknown, query?: Record<string, string | number | undefined>,
  ): Promise<unknown> {
    const id = this.linkedProjectId;
    if (!id || this.token === null || !(error instanceof CliApiError)
      || error.statusCode !== 404 || error.code !== 'PROJECT_NOT_FOUND') return error;
    const target = `/projects/${encodeURIComponent(id)}`;
    if (path !== target && !path.startsWith(target + '/') && query?.project_id !== id
      && !(body && typeof body === 'object' && 'project_id' in body && body.project_id === id)) return error;
    // whoami, not the logins list: a login limited to some apps may not list logins, but whoami names its own scope.
    const me = await this.call<{ user?: { email?: unknown }; session?: { scope?: { projects?: unknown } | null } | null }>(
      'GET', '/auth/whoami', undefined, undefined, { timeoutMs: 3000, refresh: false },
    ).catch(() => null);
    const projects = me?.session?.scope?.projects;
    if (Array.isArray(projects) && projects.every((project) => typeof project === 'string') && !projects.includes(id)) {
      error.linkedProjectGrantExcluded = true;
      error.message = `This CLI session's grant does not include the project this folder is linked to. Run \`${cliInvocation()} login\` and include this project or choose All projects.`;
      return error;
    }
    const email = me?.user?.email;
    const match = typeof email === 'string' ? /^([a-z0-9])[^@\s]*@([a-z0-9])[^@\s]*$/i.exec(email) : null;
    const identity = match ? ` Signed in as ${match[1]}…@${match[2]}….` : '';
    error.message = `This sign-in cannot open the project in this folder's .somewhere.json.${identity} Check whether the folder was linked with a different account or CLI configuration.`;
    return error;
  }

  /** Run a one-off script against the project's live DEV bindings via the
   *  dedicated runner worker. Same auth + `{ ok, data }` envelope as call(), but
   *  rooted at RUNNER_BASE_URL instead of the /v1 API (see that constant for the
   *  loop-protection reason). Body: { project_id, code, timeout_ms?, include_env?, args? };
   *  resolves to { result, logs, duration_ms, error? }. */
  async callRunner<T = unknown>(
    body: unknown,
    opts?: { timeoutMs?: number },
  ): Promise<T> {
    return this.call<T>('POST', '/run', body, undefined, { ...opts, baseUrl: RUNNER_BASE_URL });
  }

  /** Run one handler from inline function source (`deploy-check --run`). Rooted
   *  at RUNNER_BASE_URL for the same loop-protection reason as callRunner: the
   *  /v1 API cannot dispatch a handler, only the runner can. Body: { project_id,
   *  functions, path, method, headers?, body?, timeout_ms? }. */
  async checkHandler<T = unknown>(
    body: unknown,
    opts?: { timeoutMs?: number },
  ): Promise<T> {
    return this.call<T>('POST', '/check-handler', body, undefined, { ...opts, baseUrl: RUNNER_BASE_URL });
  }

  /** Authenticated API call. On a 401 API_KEY_EXPIRED — the short-lived
   *  cli-pair access key timed out — and with a stored refresh token, this
   *  swaps in a fresh access key via POST /v1/keys/cli-pair/refresh and
   *  retries ONCE, so a long-lived agent session never logs itself out
   *. Without a refresh token (older login flows) refreshAccessKey
   *  throws a clear SESSION_EXPIRED "run `somewhere login`" error rather than
   *  letting the opaque 401 propagate. */
  async call<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    query?: Record<string, string | number | undefined>,
    /** refresh: false checks THIS client's key only. The refresh path renews the
     *  stored login, which is a different credential from one being verified. */
    opts?: { timeoutMs?: number; baseUrl?: string; refresh?: false; signal?: AbortSignal; onRetryAfter?: (ms: number) => void },
  ): Promise<T> {
    try {
      return await this.request<T>(method, path, body, query, opts);
    } catch (err) {
      // The repro packet reads only this id-templated label, never the path, query or body.
      if (err instanceof CliApiError && !('operation' in err)) {
        const label = operationLabel(method, path);
        if (label) Object.defineProperty(err, 'operation', { value: label, enumerable: false });
      }
      if (err instanceof CliApiError && err.statusCode === 401) this.checkTemporaryExpiry();
      if (!(err instanceof CliApiError) || err.code !== 'API_KEY_EXPIRED' || opts?.refresh === false || this.token === null) throw await this.linkedProjectError(err, path, body, query);
      const refreshed = await this.refreshAccessKey(opts?.timeoutMs);
      // refreshAccessKey now THROWS a clear re-login error when it can't refresh
      // (no refresh token, or a dead one); a false return is only the rare
      // malformed-refresh-response case, where the original expired-key error is
      // the most honest thing to surface.
      if (!refreshed) throw err;
      // Retry exactly once with the new key. A second API_KEY_EXPIRED here is
      // genuine — let it propagate rather than loop.
      return await this.request<T>(method, path, body, query, opts).catch(async (retryError: unknown) => {
        throw await this.linkedProjectError(retryError, path, body, query);
      });
    }
  }

  /** Authenticated request whose body and response remain streams. The body is
   *  supplied by a factory so a file can be reopened if an expired access key
   *  is refreshed and the request is retried. Stdin is deliberately marked
   *  non-replayable by callers: after refreshing, we fail with a clear rerun
   *  message instead of silently sending an empty second request. */
  async callStream(
    method: string,
    path: string,
    bodyFactory?: () => StreamBody,
    opts?: {
      headers?: Record<string, string>;
      timeoutMs?: number;
      replayableBody?: boolean;
    },
  ): Promise<StreamResponse> {
    let response = await this.requestStream(method, path, bodyFactory, opts);
    if (response.status !== 401 || this.token === null) return response;
    if (temporaryConfigExpired(this.temporaryConfig)) {
      await response.body?.cancel().catch(() => {});
      this.checkTemporaryExpiry();
    }

    let code: string | undefined;
    try {
      const payload = await response.clone().json() as { error?: string };
      code = payload.error;
    } catch {
      return response;
    }
    if (code !== 'API_KEY_EXPIRED') return response;

    const refreshed = await this.refreshAccessKey(opts?.timeoutMs);
    if (!refreshed) {
      await response.body?.cancel().catch(() => {});
      throw new CliApiError(
        'API_KEY_EXPIRED',
        `Your somewhere access key expired and could not be refreshed. Run \`${cliInvocation()} login\`.`,
        401,
      );
    }
    await response.body?.cancel().catch(() => {});
    if (bodyFactory && !opts?.replayableBody) {
      throw new CliApiError(
        'RETRY_REQUIRED',
        'Your session was refreshed, but stdin cannot be replayed. Run the command again.',
        401,
      );
    }
    response = await this.requestStream(method, path, bodyFactory, opts);
    return response;
  }

  private async requestStream(
    method: string,
    path: string,
    bodyFactory?: () => StreamBody,
    opts?: {
      headers?: Record<string, string>;
      timeoutMs?: number;
      replayableBody?: boolean;
    },
  ): Promise<StreamResponse> {
    const url = `${API_BASE_URL}${path}`;
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const headers = { ...this.authHeader(), ...opts?.headers };
    try {
      return await undiciFetch(url, {
        method,
        headers,
        body: bodyFactory?.(),
        duplex: bodyFactory ? 'half' : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      }, timeoutMs);
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new CliApiError(
          'TIMEOUT',
          `No response from ${method} ${url} after ${Math.round(timeoutMs / 1000)}s.`,
          0,
        );
      }
      const cause = (err as { cause?: { code?: string; message?: string } }).cause;
      const detail = cause?.code ?? cause?.message ?? (err instanceof Error ? err.message : String(err));
      throw new CliApiError(
        'NETWORK_ERROR',
        `Could not reach ${method} ${url} — ${detail}. No HTTP response was received. ${sandboxHint(url)}`,
        0,
      );
    }
  }

  /** Exchange the stored cli-pair refresh token for a fresh access key and
   *  persist both. Returns true if the access key was swapped in. Throws a
   *  clear SESSION_EXPIRED CliApiError ("run `somewhere login`") when it can't
   *  refresh — either there's no refresh token (old-format config) or the
   *  refresh token itself is expired/revoked — so the user is told the cause +
   *  the fix instead of seeing a bare expired-key 401. Returns false only for a
   *  malformed refresh response, where the caller surfaces the original
   *  API_KEY_EXPIRED. */
  async refreshAccessKey(timeoutMs?: number): Promise<boolean> {
    const config = loadConfig();
    if (this.temporaryConfig) {
      this.checkTemporaryExpiry();
      throw new CliApiError('TEMPORARY_WORKSPACE_REJECTED',
        `Somewhere could not use this temporary workspace. Run \`${cliInvocation()} claim\` to find its claim link, or \`${cliInvocation()} login\` to sign in.`, 401);
    }
    // A temporary deploy beside a regular login uses a different bearer. An
    // expired request must never be retried under the regular login's identity.
    if (config && config.token !== this.token) return false;
    if (config?.claim_access) {
      throw new CliApiError('SESSION_EXPIRED',
        `This app connection expired. Run \`${cliInvocation()} login\` and ask the account owner to approve it.`, 401);
    }
    const refreshToken = config?.refresh_token;
    if (!refreshToken) {
      // We only get here AFTER an API_KEY_EXPIRED — so the access key is dead and
      // there's no refresh token to renew it (an old-format config written before
      // the refresh flow: { token, user }, no refresh_token). Returning false here
      // used to let the bare API_KEY_EXPIRED 401 propagate, which down the
      // stdio-MCP path reached the agent as an opaque "(HTTP 401)" with no hint
      // that `somewhere login` fixes it for good — so the user re-paired every
      // ~24h without knowing why. Surface the cause + the one-line fix instead
      //. Same SESSION_EXPIRED contract as the dead-refresh-token
      // case below: both mean "re-login required".
      throw new CliApiError(
        'SESSION_EXPIRED',
        'Your somewhere session expired and there is no refresh token saved ' +
          `(old login format). Run \`${cliInvocation()} login\` to sign in again — that ` +
          'upgrades your config so sessions refresh automatically from now on.',
        401,
      );
    }

    let pair: { key?: string; refresh_token?: string; expires_at?: string };
    try {
      pair = await this.request<{ key?: string; refresh_token?: string; expires_at?: string }>(
        'POST',
        '/keys/cli-pair/refresh',
        { refresh_token: refreshToken },
        undefined,
        timeoutMs === undefined ? undefined : { timeoutMs },
      );
    } catch (err) {
      // LOGIN_EXPIRED_UNUSED (the login went unused for the days chosen when it was approved) passes through with the
      // platform's own sentence and is not retried.
      if (err instanceof CliApiError && err.code === 'INVALID_REFRESH_TOKEN') {
        throw new CliApiError(
          'SESSION_EXPIRED',
          `This login can no longer renew itself: it was signed out, replaced by a newer sign-in, or expired. Run \`${cliInvocation()} login\` to sign in again.`,
          401,
        );
      }
      throw err;
    }

    if (!pair.key || !pair.refresh_token) {
      // Malformed refresh response — don't half-update the stored creds.
      return false;
    }
    updateTokens(pair.key, pair.refresh_token, pair.expires_at);
    this.token = pair.key;
    return true;
  }

  private async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    query?: Record<string, string | number | undefined>,
    /** signal: the caller may also abandon the request (it then fails like a timeout). */
    opts?: { timeoutMs?: number; baseUrl?: string; signal?: AbortSignal; onRetryAfter?: (ms: number) => void },
  ): Promise<T> {
    let url = `${opts?.baseUrl ?? API_BASE_URL}${path}`;
    if (query) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) params.append(k, String(v));
      }
      const qs = params.toString();
      if (qs) url += `?${qs}`;
    }

    const headers: Record<string, string> = {
      ...this.authHeader(),
      Accept: 'application/json',
    };

    let reqBody: string | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      reqBody = JSON.stringify(body);
    }

    const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let res: Awaited<ReturnType<typeof undiciFetch>>;
    try {
      // Shared transport honors the VM's proxy and keeps undici's header/body
      // timeout at this call's budget, including long cold deploys.
      res = await undiciFetch(url, {
        method,
        headers,
        body: reqBody,
        signal: opts?.signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), opts.signal]) : AbortSignal.timeout(timeoutMs),
      }, timeoutMs);
    } catch (err) {
      // AbortSignal.timeout fired — no bytes back within the budget. Name it
      // so the user can tell a hang from a rejection (review F8/Q5: a bare
      // fetch hung `somewhere deploy` forever on network silence).
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new CliApiError(
          'TIMEOUT',
          `No response from ${method} ${url.split('?')[0]} after ${Math.round(timeoutMs / 1000)}s. ` +
            `The request may still be processing server-side — check \`${cliInvocation()} status\` before retrying a deploy.`,
          0,
        );
      }
      // Node's fetch rejects network-level failures with a bare
      // "fetch failed" and buries the real reason (ENOTFOUND,
      // ECONNRESET, UND_ERR_*) in err.cause. Surfacing only the bare
      // message cost a customer an hour of guessing whether it was
      // auth, payload, or network — name the
      // endpoint and the underlying cause.
      const cause = (err as { cause?: { code?: string; message?: string } }).cause;
      const code = cause?.code;
      // undici's own header/body timeout means the CONNECTION established but the
      // server was slow to respond — NOT the user's network. Common on a first
      // deploy while the project is provisioned. With the matching
      // dispatcher above this should rarely fire now, but if it does, say what's
      // actually happening instead of blaming the network.
      if (code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') {
        throw new CliApiError(
          'SERVER_SLOW',
          `${method} ${url.split('?')[0]} connected, but the server didn't finish responding in time. ` +
            'This is usually a first deploy while your project is being provisioned — the request may ' +
            `still be completing server-side. Check \`${cliInvocation()} status\` before retrying ` +
            '(retrying a first deploy is safe — it just creates a new version).',
          0,
        );
      }
      const detail =
        code ??
        cause?.message ??
        (err instanceof Error ? err.message : String(err));
      throw new CliApiError(
        'NETWORK_ERROR',
        `Could not reach ${method} ${url.split('?')[0]} — ${detail}. ` +
          'No HTTP response was received (this is a connection problem, not a server rejection). ' +
          `Check your network and retry; for large deploys a flaky connection can drop the upload mid-request. ${sandboxHint(url)}`,
        0,
        undefined,
        undefined,
        code && NOT_SENT_CAUSES.has(code) ? { notSent: true } : {},
      );
    }
    // Every platform reply carries both ids (worker middleware/logging.ts):
    // `X-Request-Id` is the edge ray, `X-Trace-Id` finds the request in our own
    // logs. Read them BEFORE anything can throw, so a failure the CLI cannot
    // classify still hands the developer something we can look up
    // ( — the sole artefact of one 503 was the word "Unknown").
    const retryAfter = retryAfterMs(res.headers.get('retry-after'));
    if (retryAfter !== undefined) opts?.onRetryAfter?.(retryAfter);
    const meta: CliApiErrorMeta = {
      requestId: res.headers.get('x-request-id') ?? undefined,
      traceId: res.headers.get('x-trace-id') ?? undefined,
      retryAfterMs: retryAfter,
    };
    let text: string;
    try {
      text = await res.text();
    } catch (cause) {
      const timeout = cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError')
        || (cause as { cause?: { code?: string } })?.cause?.code === 'UND_ERR_BODY_TIMEOUT';
      // Headers alone do not establish the operation's outcome. Keep their
      // status so callers can distinguish a partial success from an HTTP refusal.
      throw new CliApiError(
        timeout ? 'RESPONSE_BODY_TIMEOUT' : 'RESPONSE_BODY_ERROR',
        `Response body from ${method} ${url.split('?')[0]} was not fully received (HTTP ${res.status}): ${cause instanceof Error ? cause.message : String(cause)}`,
        res.status, undefined, undefined, { ...meta, responseBodyIncomplete: true },
      );
    }
    let parsed: ApiResponse<T>;

    try {
      parsed = JSON.parse(text) as ApiResponse<T>;
    } catch {
      throw new CliApiError(
        'INVALID_RESPONSE',
        `Non-JSON response (${res.status}): ${text.slice(0, 200)}`,
        res.status,
        undefined,
        undefined,
        meta,
      );
    }

    if (parsed.ok === true) {
      // Most routes use `{ ok: true, data: ... }`, but a few two-step action
      // routes return their machine-readable status beside `ok`. Preserve that
      // successful payload instead of turning it into `undefined`.
      if ('data' in parsed) return parsed.data;
      const { ok: _ok, ...payload } = parsed as ApiResponse<T> & Record<string, unknown>;
      return payload as T;
    }

    throw responseRefusal(res.status, text, name => res.headers.get(name), parsed);
  }

  /** Like call(), but returns the raw response TEXT instead of JSON-parsing it
   *  — for endpoints that legitimately return non-JSON (e.g. a SQL db dump). A
   *  200 with a non-JSON body is NOT an error (audit #14 / ). Used
   *  by `somewhere api --raw`. call() is intentionally left untouched so every
   *  existing command keeps its exact behavior. */
  async callRaw(
    method: string,
    path: string,
    body?: unknown,
    opts?: { timeoutMs?: number; captureIncompleteBody?: true; redirect?: 'error' },
  ): Promise<{ status: number; ok: boolean; body: string; bytes: Uint8Array; headers: Record<string, string> }> {
    const url = `${API_BASE_URL}${path}`;
    const headers: Record<string, string> = { ...this.authHeader() };
    let reqBody: string | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      reqBody = JSON.stringify(body);
    }
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let res: Awaited<ReturnType<typeof undiciFetch>>;
    try {
      // Same proxy-aware transport and timeout budget as authenticated calls.
      res = await undiciFetch(url, {
        method,
        headers,
        body: reqBody,
        signal: AbortSignal.timeout(timeoutMs),
        ...(opts?.redirect ? { redirect: opts.redirect } : {}),
      }, timeoutMs);
    } catch (err) {
      const cause = (err as { cause?: { code?: string; message?: string } }).cause;
      const detail = cause?.code ?? cause?.message ?? (err instanceof Error ? err.message : String(err));
      throw new CliApiError(
        'NETWORK_ERROR',
        `Could not reach ${method} ${url} — ${detail}. No HTTP response was received. ${sandboxHint(url)}`,
        0,
      );
    }
    const responseHeaders: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      responseHeaders[key.toLowerCase()] = value;
    });
    // Bytes first, so an image, PDF or archive reaches `api --raw` untouched; `body` is the same bytes as text.
    let bytes: Uint8Array;
    try { bytes = new Uint8Array(await res.arrayBuffer()); }
    catch (cause) {
      if (opts?.captureIncompleteBody) throw incompleteResponseFailure(cause, res.status, name => res.headers.get(name));
      throw cause;
    }
    return {
      status: res.status,
      ok: res.status < 400,
      body: new TextDecoder().decode(bytes),
      bytes,
      headers: responseHeaders,
    };
  }
}

/**
 * What the RESPONSE said about itself, as opposed to what the error said.
 *
 * Kept separate from `data` on purpose: `data` is the route's own payload,
 * while these four come from the envelope every route shares — the two
 * correlation ids the edge stamps, and the platform's explicit verdict on
 * whether sending the same request again is safe.
 */
export interface CliApiErrorMeta {
  /** `X-Request-Id` — the edge ray. */
  requestId?: string;
  /** `X-Trace-Id` — what finds this request in the platform's own logs. */
  traceId?: string;
  /** The platform's own answer to "is retrying safe?". Absent means it did not say. */
  retry?: boolean;
  /** How long the platform asked us to wait first, when it said. */
  retryAfterMs?: number;
  /** Headers arrived but no complete response body was read; never an automatic retry. */
  responseBodyIncomplete?: true;
  /** NETWORK_ERROR only: the connection was never opened (refused, DNS
   *  failure, connect timeout), so no request reached the server. */
  notSent?: true;
}

/** Transport failures that happen before a connection exists: the request
 *  body cannot have been sent. Anything else may have been. */
/** The one plain step for a shell that may only reach listed sites. */
function sandboxHint(url: string): string {
  let host = url;
  try { host = new URL(url).host; } catch { /* keep the raw url */ }
  return `If this shell only allows listed sites (an agent sandbox), add ${host}, or run the command in your own terminal.`;
}

const NOT_SENT_CAUSES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

export class CliApiError extends Error {
  /** Original body-reader failure, retained only so raw command output stays unchanged. */
  originalCause?: unknown;
  linkedProjectGrantExcluded?: true;
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode: number,
    /** Structured payload some errors carry (e.g. BUILD_ERROR file/line/frame). */
    public readonly data?: Record<string, unknown>,
    public readonly hint?: string,
    public readonly meta: CliApiErrorMeta = {},
  ) {
    super(message);
    this.name = 'CliApiError';
  }
}

/** Translate the platform's agent guidance at the CLI refusal boundary. */
export function cliRefusalGuidance(text: string): string {
  const cli = cliInvocation();
  return text
    .replace(/docs\(\{\s*topic:\s*['"]([a-z0-9_.-]+)['"](?:,\s*section:\s*['"]([a-z0-9_.-]+)['"])?\s*\}\)/gi,
      (_call, topic: string, section?: string) => `\`${cli} docs ${topic}${section ? ` --section ${section}` : ''}\``)
    .replace(/support_ticket\(\{\s*message(?:\s*:\s*['"]\.\.\.['"])?\s*\}\)/g,
      () => `\`${cli} call support_ticket '{"message":"Describe the problem"}'\``)
    .replace(/support_ticket\(\{\s*ticket_id\s*\}\)/g,
      () => `\`${cli} call support_ticket '{"ticket_id":"<ticket_id>"}'\``)
    .replace(/feedback\(\{\s*project_id,\s*message\s*\}\)/g,
      () => `\`${cli} feedback submit "Describe the problem" --project "project-id"\``)
    .replace(/ \(or advisor\(\{ question \}\) over MCP\)/g, '');
}

/** Decode a platform refusal without assuming the success body of this route is JSON. */
export function responseRefusal(
  status: number,
  text: string,
  readHeader: (name: string) => string | null | undefined,
  parsed?: unknown,
): CliApiError {
  const retryAfter = retryAfterMs(readHeader('retry-after') ?? null);
  const meta: CliApiErrorMeta = {
    requestId: readHeader('x-request-id') ?? undefined,
    traceId: readHeader('x-trace-id') ?? undefined,
    retryAfterMs: retryAfter,
  };
  if (parsed === undefined) {
    try {
      parsed = JSON.parse(text);
    } catch {
      return new CliApiError('INVALID_RESPONSE', `Non-JSON response (${status}): ${text.slice(0, 200)}`, status, undefined, undefined, meta);
    }
  }
  const errBody = (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}) as {
    ok?: false;
    error?: unknown;
    message?: unknown;
    data?: Record<string, unknown>;
    hint?: unknown;
    retry?: unknown;
    retry_after_ms?: unknown;
  };
  const { ok: _ok, error: rawCode, message: rawMessage, data, hint, retry, retry_after_ms, ...extra } = errBody;
  const error = typeof rawCode === 'string' && rawCode ? rawCode : undefined;
  const message = typeof rawMessage === 'string' ? cliRefusalGuidance(rawMessage) : undefined;
  const extraData = Object.keys(extra).length > 0 ? extra : undefined;
  // `retry` is the platform's own verdict and it is a TOP-LEVEL field
  // (worker errorResponse `opts.retry`), not part of `data`. It used to fall
  // into the rest object and then be dropped whenever `data` was also
  // present, so the platform said "retry, nothing changed" and the CLI
  // stopped anyway.
  if (typeof retry === 'boolean') meta.retry = retry;
  if (typeof retry_after_ms === 'number' && Number.isFinite(retry_after_ms)) {
    meta.retryAfterMs = Math.max(retryAfter ?? 0, retry_after_ms);
  }
  if (status === 503 && error === 'EXEC_CONTROL_PUBLICATION_PENDING') {
    const retryAfter = readHeader('retry-after')?.trim();
    if (retryAfter && /^\d+$/.test(retryAfter)) {
      meta.retryAfterMs = Math.min(Number(retryAfter) * 1000, Number.MAX_SAFE_INTEGER);
    } else if (retryAfter) {
      const retryAt = Date.parse(retryAfter);
      if (Number.isFinite(retryAt)) meta.retryAfterMs = Math.max(0, retryAt - Date.now());
    }
  }
  // A login unused for its window: the API keeps INVALID_API_KEY on top (so no client tries a refresh) and names the
  // cause in `code`; the refresh route answers LOGIN_EXPIRED_UNUSED itself. The CLI reports one code for both.
  const loginExpiredUnused = (extra as Record<string, unknown>).code === 'LOGIN_EXPIRED_UNUSED';
  const agentSignIn = `Run \`${cliInvocation()} login\` and ask the account owner to approve it.`;
  const agentMessage = error === 'PROJECT_AGENT_OPERATION_FORBIDDEN'
    ? `This app connection cannot use that feature. ${agentSignIn}`
    : error === 'PROJECT_AGENT_PROJECT_FORBIDDEN'
      ? `This app is outside this connection or no longer available. ${agentSignIn}`
      : undefined;
  return new CliApiError(
    loginExpiredUnused ? 'LOGIN_EXPIRED_UNUSED' : error ?? 'UNKNOWN',
    agentMessage ?? (error === undefined && message === undefined
      ? unclassifiedResponseMessage(status, text)
      : message ?? 'Unknown error'),
    status,
    data ?? extraData,
    typeof hint === 'string' ? cliRefusalGuidance(hint) : undefined,
    meta,
  );
}

/** Typed capture for interrupted bodies; headers alone never establish a mutation's outcome. */
export function incompleteResponseFailure(
  cause: unknown, status: number, header: (name: string) => string | null,
): CliApiError {
  const failure = new CliApiError('RESPONSE_BODY_ERROR', '', status, undefined, undefined, {
    requestId: header('x-request-id') ?? undefined,
    traceId: header('x-trace-id') ?? undefined,
    responseBodyIncomplete: true,
  });
  failure.originalCause = cause;
  return failure;
}

/**
 * The message for a JSON error body carrying neither `error` nor `message`.
 *
 * `JSON.parse` succeeded and both fields were absent, so this is structured
 * JSON of a shape the CLI does not know — not an HTML error page, which raises
 * INVALID_RESPONSE and prints its first bytes. Rendering it as the bare string
 * "Unknown error" threw away the only evidence there was: show
 * the status and the body, and let the caller add the correlation ids.
 */
export function unclassifiedResponseMessage(status: number, body: string): string {
  const trimmed = body.trim();
  const excerpt = trimmed.slice(0, 300);
  return (
    `The server answered ${status} with a response this CLI could not classify. ` +
    (excerpt
      ? `Response body: ${excerpt}${trimmed.length > 300 ? '…' : ''}`
      : 'The response body was empty.')
  );
}

/**
 * The one-line reference a developer can hand us to find this exact request.
 * Empty when the response carried neither id (an old platform, or a failure
 * that never reached one).
 */
export function formatErrorReference(meta: CliApiErrorMeta | undefined): string | null {
  if (!meta) return null;
  const parts: string[] = [];
  if (meta.requestId) parts.push(`request ${meta.requestId}`);
  if (meta.traceId) parts.push(`trace ${meta.traceId}`);
  return parts.length ? parts.join(' · ') : null;
}

/** Codes this CLI assigns itself when the server sent no code of its own, or no HTTP answer at all. */
const UNTYPED_CODES = new Set([
  'UNKNOWN', 'INVALID_RESPONSE', 'RESPONSE_BODY_ERROR', 'RESPONSE_BODY_TIMEOUT', 'NETWORK_ERROR', 'TIMEOUT', 'SERVER_SLOW',
]);

/**
 * A typed refusal: an HTTP answer that carries an error code (the platform's, or the
 * CLI's own named login state such as SESSION_EXPIRED). Every formatter prints its code
 * and message rather than guessing a cause: an out-of-date client told
 * "token may be expired" goes to the wrong fix. Null for an untyped answer or no answer.
 */
export function typedServerError(err: unknown): { code: string; message: string; status: number } | null {
  if (!(err instanceof CliApiError) || err.statusCode < 400 || UNTYPED_CODES.has(err.code)) return null;
  return { code: err.code, message: err.message, status: err.statusCode };
}

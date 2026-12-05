// MCP SDK values stay lazy: this module is registered for every CLI command,
// but only platform-tool commands should pay the SDK startup cost.
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { fetchWithProxy } from './http.js';
import { retryAfterMs } from './poll-delay.js';
import { ApiClient, CliApiError, cliRefusalGuidance, typedServerError } from './client.js';
import { getToken, loadConfig } from './config.js';
import { safeInvalid, type InvalidDetail } from './vendor/repro-guidance.js';

const MCP_BASE_URL =
  process.env.SOMEWHERE_MCP_URL?.replace(/\/$/, '') || 'https://mcp.somewhere.cloud/mcp';

let isSdkAuthError: (err: unknown) => boolean = () => false;

export interface PlatformToolCallOptions {
  allTools?: boolean;
  signal?: AbortSignal;
  onRetryAfter?: (ms: number) => void;
}

/** The typed fields of an ordered-edit refusal (project_patch / fs_replace `edits`,
 *  ): which edit failed and why, the same handles the MCP response carries. */
export interface EditRefusalDetail {
  edit_index?: number;
  path?: string;
  expected?: number;
  actual?: number;
  conflicts_with?: string;
}
export type PlatformToolErrorData = { invalid?: InvalidDetail } & EditRefusalDetail;

const EDIT_CONFLICT_FIELDS = new Set(['update_files', 'update_functions', 'update_binary_files', 'delete_files']);
const EDIT_PATH = /^[A-Za-z0-9_.\-\/\[\]@+]{1,256}$/;

/** Keep only well-formed ordered-edit refusal fields; everything else in `data` is dropped. */
export function safeEditDetail(value: unknown): EditRefusalDetail | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  const out: EditRefusalDetail = {};
  if (count(v.edit_index)) out.edit_index = v.edit_index as number;
  if (typeof v.path === 'string' && EDIT_PATH.test(v.path)) out.path = v.path;
  if (count(v.expected)) out.expected = v.expected as number;
  if (count(v.actual)) out.actual = v.actual as number;
  if (typeof v.conflicts_with === 'string' && EDIT_CONFLICT_FIELDS.has(v.conflicts_with)) out.conflicts_with = v.conflicts_with;
  // A bare path is not an edit refusal; the detail needs the edit it belongs to.
  return out.edit_index !== undefined ? out : undefined;
}

export class PlatformToolError extends Error {
  constructor(
    public readonly tool: string,
    message: string,
    /** The platform's own error code, message, fix and request id, when the
     *  tool answered with its JSON envelope — `message` above flattens them. */
    public readonly code?: string,
    public readonly detail?: string,
    public readonly hint?: string,
    public readonly meta: { requestId?: string; traceId?: string; retry?: boolean; retryAfterMs?: number } = {},
    /** The HTTP status the platform reported for this tool failure (its envelope's
     *  `http_status`), so a definite refusal is not recorded as an unknown outcome. */
    public readonly statusCode?: number,
    /** Only validated typed fields: the canonical input location and the ordered-edit
     *  refusal detail. Arbitrary tool data is never copied. */
    public readonly data?: PlatformToolErrorData,
  ) {
    super(message);
    this.name = 'PlatformToolError';
  }
}

function mcpUrl(allTools: boolean): URL {
  const url = new URL(MCP_BASE_URL);
  if (allTools) url.searchParams.set('groups', 'all');
  return url;
}

export function mcpAccessExpiresSoon(): boolean {
  const config = loadConfig();
  if (config?.temporary || !config?.refresh_token || !config.access_expires_at) return false;
  const expiresAt = Date.parse(config.access_expires_at);
  return Number.isFinite(expiresAt) && expiresAt <= Date.now() + 60_000;
}

/** Reuse ApiClient's canonical cli-pair rotation and persistence path. */
export async function refreshMcpAccessToken(preemptive: boolean): Promise<string> {
  const token = getToken();
  const client = new ApiClient(token);
  if (preemptive) {
    const refreshed = await client.refreshAccessKey(10_000);
    if (!refreshed) {
      throw new Error('Session renewal returned an incomplete credential pair.');
    }
  } else {
    await client.call('GET', '/auth/whoami', undefined, undefined, { timeoutMs: 10_000 });
  }
  return getToken();
}

/** The status code and server message of an upstream MCP HTTP refusal (the SDK flattens them into text). */
export function mcpHttpFailure(err: unknown): { status: number; code?: string; message: string } | null {
  if (!(err instanceof Error) || !/^Streamable HTTP error: /.test(err.message)) return null;
  const status = (err as Error & { code?: unknown }).code;
  if (typeof status !== 'number' || status < 100) return null;
  const text = err.message.replace(/^Streamable HTTP error: (Error POSTing to endpoint: )?/, '');
  try {
    const body = JSON.parse(text) as { error?: unknown; message?: unknown };
    const rpc = body.error && typeof body.error === 'object'
      ? body.error as { message?: unknown; data?: { error?: unknown } }
      : null;
    const code = typeof body.error === 'string' ? body.error : typeof rpc?.data?.error === 'string' ? rpc.data.error : undefined;
    const message = typeof body.message === 'string' ? body.message : typeof rpc?.message === 'string' ? rpc.message : text;
    return { status, code, message };
  } catch {
    return { status, message: text.slice(0, 300) };
  }
}

/** The real reason a request failed: the platform's code and message, the HTTP status, or the network cause. */
export function describeMcpFailure(err: unknown, url: string = MCP_BASE_URL): string {
  const typed = typedServerError(err);
  if (typed) return `${typed.code}: ${typed.message}`;
  if (err instanceof CliApiError) return err.message;
  const http = mcpHttpFailure(err);
  if (http) return `${url} answered HTTP ${http.status}${http.code ? ` ${http.code}` : ''}: ${http.message}`;
  const parts: string[] = [];
  let current: unknown = err;
  for (let depth = 0; current && depth < 4; depth++) {
    const e = current as { message?: unknown; code?: unknown; cause?: unknown };
    const text = typeof e.message === 'string' && e.message ? e.message : typeof current === 'string' ? current : '';
    if (text && !parts.some((p) => p.includes(text))) parts.push(text);
    if (typeof e.code === 'string' && !parts.some((p) => p.includes(e.code as string))) parts.push(e.code);
    current = typeof current === 'object' ? e.cause : undefined;
  }
  return `Could not reach ${url}: ${parts.join(': ') || String(err)}`;
}

export function isMcpAuthRejection(err: unknown): boolean {
  if (isSdkAuthError(err)) return true;
  if (!(err instanceof Error)) return false;
  const candidate = err as Error & { code?: unknown };
  return candidate.code === 401;
}

export async function createPlatformMcpTransport(
  token: string,
  options: PlatformToolCallOptions & { userAgent?: string } = {},
): Promise<StreamableHTTPClientTransport> {
  const [{ StreamableHTTPClientTransport, StreamableHTTPError }, { UnauthorizedError }] =
    await Promise.all([
      import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
      import('@modelcontextprotocol/sdk/client/auth.js'),
    ]);
  isSdkAuthError = (err: unknown): boolean =>
    err instanceof UnauthorizedError
    || (err instanceof StreamableHTTPError && err.code === 401);
  return new StreamableHTTPClientTransport(mcpUrl(options.allTools === true), {
    // The SDK uses web Fetch types; bundled undici implements the same API.
    // Preserve the SDK's cancellation signal and allow long tool responses.
    fetch: ((url, init) => {
      const request = init as Parameters<typeof fetchWithProxy>[1];
      const signal = options.signal && request?.signal
        ? AbortSignal.any([options.signal, request.signal])
        : options.signal ?? request?.signal;
      return fetchWithProxy(url, { ...request, signal }, 600_000).then((response) => {
        const retryAfter = retryAfterMs(response.headers.get('retry-after'));
        if (retryAfter !== undefined) options.onRetryAfter?.(retryAfter);
        return response;
      });
    }) as FetchLike,
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.userAgent ? { 'User-Agent': options.userAgent } : {}),
      },
    },
  });
}

async function connectClient(
  token: string,
  options: PlatformToolCallOptions,
): Promise<{ client: Client; close: () => Promise<void> }> {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const client = new Client({ name: 'somewhere-cli', version: 'unknown' });
  const transport = await createPlatformMcpTransport(token, {
    ...options,
    userAgent: 'somewhere-cli',
  });
  try {
    await client.connect(transport, options.signal ? { signal: options.signal } : undefined);
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }
  return {
    client,
    close: async () => {
      await client.close().catch(() => {});
    },
  };
}

async function withPlatformClient<T>(
  options: PlatformToolCallOptions,
  operation: (client: Client) => Promise<T>,
): Promise<T> {
  options.signal?.throwIfAborted();
  let token = getToken();
  if (mcpAccessExpiresSoon()) {
    // Renewal rotates credentials: finish its existing bounded request and persist
    // the new pair before honoring an observation deadline. Never abort rotation.
    options.signal?.throwIfAborted();
    token = await refreshMcpAccessToken(true);
    options.signal?.throwIfAborted();
  }

  const attempt = async (accessToken: string): Promise<T> => {
    const connection = await connectClient(accessToken, options);
    try {
      return await operation(connection.client);
    } finally {
      await connection.close();
    }
  };

  try {
    try {
      return await attempt(token);
    } catch (err) {
      if (!isMcpAuthRejection(err)) throw err;
    }

    options.signal?.throwIfAborted();
    token = await refreshMcpAccessToken(false);
    options.signal?.throwIfAborted();
    return await attempt(token);
  } catch (err) {
    // An HTTP refusal of the MCP request itself carries the platform's code and
    // message inside the SDK's flattened text: keep them typed, so every formatter
    // prints them.
    const http = mcpHttpFailure(err);
    if (http?.code) {
      throw new PlatformToolError('mcp', `${http.code}: ${http.message}`, http.code, http.message, undefined, {}, http.status);
    }
    // undici reports a network failure as a bare "fetch failed"; name the host and the cause.
    if (err instanceof TypeError && (err as { cause?: unknown }).cause !== undefined) {
      throw new Error(describeMcpFailure(err), { cause: err });
    }
    throw err;
  }
}

export async function listPlatformTools(
  options: PlatformToolCallOptions = {},
): Promise<Tool[]> {
  // The platform pages tools/list; reading only the first page hides later
  // tools from `call --list` and from the linked-project default.
  return withPlatformClient(options, async (client) => {
    const tools: Tool[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = await client.listTools(cursor === undefined ? undefined : { cursor });
      tools.push(...result.tools);
      cursor = result.nextCursor;
      if (cursor !== undefined) {
        if (seen.has(cursor)) throw new Error('The platform repeated a tools/list cursor.');
        seen.add(cursor);
      }
    } while (cursor !== undefined);
    return tools;
  });
}

function textFromResult(result: CallToolResult): string {
  return result.content
    .filter((block): block is Extract<(typeof result.content)[number], { type: 'text' }> =>
      block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

export function platformToolErrorFromText(name: string, text: string): PlatformToolError {
  const message = toolErrorMessage(text);
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const field = (key: string): string | undefined =>
      typeof parsed[key] === 'string' && parsed[key] ? parsed[key] as string : undefined;
    const code = field('error');
    if (!code) return new PlatformToolError(name, message);
    // The platform states the HTTP status and ids beside the code: top-level `http_status`
    // (also canonical_error.http_status) and, for ids, its own `_repro.collected`. Only these
    // typed scalars are kept; the shared repro validators re-check them (status 100-599, opaque ids).
    const record = (value: unknown): Record<string, unknown> =>
      value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
    const collected = record(record(parsed._repro).collected);
    const str = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
    const status = [parsed.http_status, record(parsed.canonical_error).http_status, collected.http_status]
      .find((value) => typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) as number | undefined;
    const invalid = safeInvalid(record(parsed.data).invalid);
    const edit = safeEditDetail(parsed.data);
    const data: PlatformToolErrorData | undefined = invalid || edit ? { ...(invalid ? { invalid } : {}), ...(edit ?? {}) } : undefined;
    const hint = field('next_step') ?? field('hint');
    return new PlatformToolError(name, message, code, cliRefusalGuidance(field('message') ?? text), hint && cliRefusalGuidance(hint), {
      requestId: field('request_id') ?? str(collected.request_id),
      traceId: field('trace_id') ?? str(collected.trace_id),
      ...(typeof parsed.retry === 'boolean' ? { retry: parsed.retry } : {}),
      ...(typeof parsed.retry_after_ms === 'number' && Number.isSafeInteger(parsed.retry_after_ms) && parsed.retry_after_ms >= 0
        ? { retryAfterMs: parsed.retry_after_ms } : {}),
    }, status, data);
  } catch {
    return new PlatformToolError(name, message);
  }
}

function toolErrorMessage(text: string): string {
  try {
    const parsed = JSON.parse(text) as {
      error?: unknown;
      message?: unknown;
      next_step?: unknown;
      hint?: unknown;
    };
    const message = typeof parsed.message === 'string' ? parsed.message : text;
    const code = typeof parsed.error === 'string' ? `${parsed.error}: ` : '';
    const next = typeof parsed.next_step === 'string'
      ? parsed.next_step
      : typeof parsed.hint === 'string'
        ? parsed.hint
        : null;
    return `${code}${cliRefusalGuidance(message)}${next ? ` Next: ${cliRefusalGuidance(next)}` : ''}`;
  } catch {
    return text;
  }
}

export async function callPlatformToolRaw(
  name: string,
  args: Record<string, unknown>,
  options: PlatformToolCallOptions = {},
): Promise<CallToolResult> {
  const invocationArgs = ['job_create', 'ingest'].includes(name) && args.idempotency_key === undefined
    ? { ...args, idempotency_key: crypto.randomUUID() }
    : args;
  let result: unknown;
  try {
    result = await withPlatformClient(options, (client) =>
      client.callTool({ name, arguments: invocationArgs }, undefined,
        options.signal ? { signal: options.signal } : undefined));
  } catch (err) {
    // No tool result arrived (network, timeout, transport): the call may still have run, so the
    // local repro record must say "unknown", not a guessed HTTP outcome. Naming the tool operation
    // lets the shared outcome rule decide that; no status is invented and the error is unchanged.
    if (err && typeof err === 'object' && !(err instanceof PlatformToolError)
      && typeof (err as { statusCode?: unknown }).statusCode !== 'number' && !('operation' in err)) {
      try { Object.defineProperty(err, 'operation', { value: `tool:${name}`, enumerable: false }); } catch { /* frozen: leave as is */ }
    }
    throw err;
  }
  const typed = result as CallToolResult;
  if (typed.isError) {
    throw platformToolErrorFromText(name, textFromResult(typed));
  }
  return typed;
}

export function platformToolResultValue(result: CallToolResult): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = textFromResult(result);
  if (text) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
  return result.content;
}

export async function callPlatformTool(
  name: string,
  args: Record<string, unknown>,
  options: PlatformToolCallOptions = {},
): Promise<unknown> {
  return platformToolResultValue(await callPlatformToolRaw(name, args, options));
}

export async function callPlatformHelpTool(
  name: 'advisor' | 'catalog' | 'docs',
  args: Record<string, unknown>,
): Promise<string> {
  const result = await callPlatformToolRaw(name, args);
  const text = textFromResult(result);
  if (!text) throw new PlatformToolError(name, `${name} returned an empty response.`);
  return text;
}

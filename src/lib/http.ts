import { EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';
import { recordPlatformContract } from './platform-contract.js';

// CLI processes inherit their network configuration at startup. Reuse pools
// within each timeout budget; EnvHttpProxyAgent handles HTTP(S)_PROXY and
// NO_PROXY (including lowercase variants), and connects directly without a
// proxy. Keep fetch and dispatcher from the same bundled undici instance.
const dispatchers = new Map<number, EnvHttpProxyAgent>();

/** SOMEWHERE_TRACE=1: one stderr line per HTTP call, `[trace] GET host/path 200 123ms` (time to the
 *  response headers). Never headers, query strings, tokens or bodies. */
export const TRACE_HTTP = process.env.SOMEWHERE_TRACE === '1';
export function traceHttp(method: string | undefined, url: string, startedAt: number, outcome: number | string): void {
  if (!TRACE_HTTP) return;
  let where = url;
  try { const parsed = new URL(url); where = `${parsed.host}${parsed.pathname}`; } catch { where = url.split('?')[0]; }
  process.stderr.write(`[trace] ${(method ?? 'GET').toUpperCase()} ${where} ${outcome} ${Math.round(performance.now() - startedAt)}ms\n`);
}

/** Trace the plain fetch calls too (app requests from test sessions, the docs pack). Installed once at startup. */
export function installFetchTrace(): void {
  if (!TRACE_HTTP) return;
  const plain = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const startedAt = performance.now();
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    try {
      const response = await plain(input, init);
      traceHttp(method, url, startedAt, response.status);
      return response;
    } catch (err) {
      traceHttp(method, url, startedAt, 'failed');
      throw err;
    }
  }) as typeof fetch;
}

export function fetchWithProxy(
  input: Parameters<typeof undiciFetch>[0],
  init?: Parameters<typeof undiciFetch>[1],
  timeoutMs = 60_000,
): ReturnType<typeof undiciFetch> {
  let dispatcher = dispatchers.get(timeoutMs);
  if (!dispatcher) {
    dispatcher = new EnvHttpProxyAgent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
    dispatchers.set(timeoutMs, dispatcher);
  }
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as { url?: string }).url ?? '';
  const startedAt = performance.now();
  return undiciFetch(input, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(timeoutMs),
    dispatcher,
  }).catch((err: unknown) => {
    traceHttp(init?.method, url, startedAt, 'failed');
    throw describeNetworkFailure(err, url);
  }).then((response) => {
    traceHttp(init?.method, url, startedAt, response.status);
    // Every platform response names the consumer contract it implements (X-SW-Consumer-Contract);
    // keeping the last one lets typecheck and lint say when this CLI is out of date, offline.
    // A response without the header (npm, third parties) records nothing. The record is
    // advisory: if it cannot be written, the next local check says "unknown", never "current".
    try { recordPlatformContract(response.headers, url); } catch { /* reported as unknown by the next check */ }
    return response;
  });
}

/** Undici rejects a request that got no response with a bare "fetch failed"
 *  and hides the reason in `cause`. Every CLI request goes through here, so
 *  every such failure names the host it tried, the reason, and what to do
 *  (: `somewhere login` in a sandboxed agent shell printed only
 *  "fetch failed"). Timeouts and aborts pass through for their own messages;
 *  `cause` is kept so callers that read `cause.code` still can. */
export function describeNetworkFailure(err: unknown, url: string): unknown {
  if (!(err instanceof Error) || err.name === 'TimeoutError' || err.name === 'AbortError') return err;
  if (err.message !== 'fetch failed') return err;
  const cause = (err as { cause?: { code?: string; message?: string } }).cause;
  const code = cause?.code;
  if (code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') return err;
  let host = url;
  let origin = url;
  try { ({ host, origin } = new URL(url)); } catch { /* keep the raw url */ }
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  const reason = [code, cause?.message && cause.message !== code ? cause.message : undefined].filter(Boolean).join(': ') || 'no response';
  const failure = new Error(
    `Could not reach ${host} (${reason}). No response was received${proxy ? ' through this shell\'s proxy' : ''}. ` +
      `Check that this computer can open ${origin}; if this shell only allows listed sites (an agent sandbox), add ${host}, or run the command in your own terminal.`,
    { cause },
  );
  failure.name = 'NetworkError';
  return failure;
}

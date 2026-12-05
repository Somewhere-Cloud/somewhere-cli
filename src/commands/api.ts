import { cliInvocation } from '../lib/cli-invocation.js';
import { rerunCommand } from '../lib/rerun-command.js';
import { Command } from 'commander';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { ApiClient, CliApiError, cliRefusalGuidance, incompleteResponseFailure, LONG_CALL_TIMEOUT_MS, API_BASE_URL } from '../lib/client.js';
import { getToken } from '../lib/config.js';
import { operationLabel } from '../lib/repro-packet.js';
import { error, noteFailure, platformErrorEnvelope, printJson, printSupportPacketRecovery } from '../lib/output.js';

interface ApiCommandOptions {
  data?: string;
  dataFile?: string;
  contentType?: string;
  raw?: boolean;
  json?: boolean;
}

interface ApiEnvelope {
  ok?: boolean;
  data?: unknown;
  error?: string;
  message?: string;
  retry?: unknown;
  retry_after_ms?: unknown;
}

export function registerApi(program: Command) {
  program
    .command('api <method> <path>')
    .description('Make a raw API call (adds auth automatically)')
    .option('-d, --data <json>', 'JSON body')
    .option('--data-file <path>', 'Stream the request body from a file; use - for stdin')
    .option('--content-type <type>', 'Content type for --data-file (defaults to JSON for .json/stdin, otherwise octet-stream)')
    .option('--raw', 'Print the response body as-is without JSON-parsing — for non-JSON endpoints (e.g. a SQL db dump); a 200 non-JSON body is not treated as an error')
    .option('--json', 'Print parsed JSON (the default; accepted for automation consistency)')
    .action(async (method: string, path: string, opts: ApiCommandOptions) => {
      if (opts.raw && opts.json) {
        error('--raw and --json cannot be used together.');
        process.exit(1);
      }
      if (opts.data !== undefined && opts.dataFile !== undefined) {
        error('--data and --data-file cannot be used together.');
        process.exit(1);
      }
      const client = new ApiClient(getToken());
      let body: unknown;
      if (opts.data) {
        try {
          body = JSON.parse(opts.data);
        } catch {
          error('--data must be valid JSON');
          process.exit(1);
        }
      }

      // An unsupported or malformed method is refused here, not reported later
      // as a network problem.
      if (!API_METHODS.has(method.toUpperCase())) {
        error(`Not sent: "${method.replace(/[\u0000-\u001F\u007F]/g, '?')}" is not a supported method. Use one of: ${[...API_METHODS].join(', ')}.`);
        process.exit(1);
      }
      const normalized = normalizeApiPath(path);
      if ('error' in normalized) {
        error(normalized.error);
        process.exit(1);
      }
      const apiPath = normalized.path;
      const withOperation = (cause: unknown): unknown => {
        if (cause instanceof CliApiError && !('operation' in cause)) {
          Object.defineProperty(cause, 'operation', { value: operationLabel(method, apiPath), enumerable: false });
        }
        return cause;
      };
      const capture = (cause: unknown): void => {
        noteFailure(withOperation(cause));
        printSupportPacketRecovery(cause);
      };
      const responseFailure = (status: number, header: (name: string) => string | null | undefined, payload?: ApiEnvelope): CliApiError =>
        withOperation(new CliApiError(
          typeof payload?.error === 'string' ? payload.error : 'HTTP_ERROR', '', status,
          undefined, undefined, {
            requestId: header('x-request-id') ?? undefined,
            traceId: header('x-trace-id') ?? undefined,
            ...(typeof payload?.retry === 'boolean' ? { retry: payload.retry } : {}),
            ...(typeof payload?.retry_after_ms === 'number' ? { retryAfterMs: payload.retry_after_ms } : {}),
          },
        )) as CliApiError;

      if (opts.dataFile !== undefined) {
        let responseCapture: CliApiError | undefined;
        try {
          const stdin = opts.dataFile === '-';
          const source = stdin ? undefined : resolve(opts.dataFile);
          const file = source ? await stat(source) : undefined;
          if (file && !file.isFile()) throw new Error(`${opts.dataFile} is not a file.`);
          const headers: Record<string, string> = {
            'Content-Type': opts.contentType ?? dataFileContentType(opts.dataFile),
          };
          if (file) headers['Content-Length'] = String(file.size);
          const response = await client.callStream(
            method.toUpperCase(),
            apiPath,
            () => source ? createReadStream(source) : process.stdin,
            {
              headers,
              timeoutMs: LONG_CALL_TIMEOUT_MS,
              replayableBody: Boolean(source),
            },
          );

          if (opts.raw) {
            if (response.body) {
              try { for await (const chunk of response.body) process.stdout.write(chunk); }
              catch (cause) {
                responseCapture = incompleteResponseFailure(cause, response.status, name => response.headers.get(name));
                throw cause;
              }
            }
            if (!response.ok) {
              capture(responseFailure(response.status, name => response.headers.get(name)));
              process.exitCode = 1;
            }
            return;
          }

          let payload: ApiEnvelope;
          try {
            let text: string;
            try { text = await response.text(); }
            catch (cause) {
              responseCapture = incompleteResponseFailure(cause, response.status, name => response.headers.get(name));
              throw cause;
            }
            payload = JSON.parse(text) as ApiEnvelope;
          } catch {
            responseCapture ??= new CliApiError('INVALID_RESPONSE', '', response.status, undefined, undefined, {
              requestId: response.headers.get('x-request-id') ?? undefined,
              traceId: response.headers.get('x-trace-id') ?? undefined,
            });
            throw new CliApiError(
              'INVALID_RESPONSE',
              `Non-JSON response (${response.status}). Use --raw to print it.`,
              response.status,
            );
          }
          if (response.ok && payload.ok === true) {
            printJson(payload.data);
            return;
          }
          printJson({
            ok: false,
            error: payload.error ?? 'UNKNOWN',
            message: cliRefusalGuidance(payload.message ?? 'Unknown error'),
            status: response.status,
          });
          capture(responseFailure(response.status, name => response.headers.get(name), payload));
          process.exit(1);
        } catch (err) {
          const captured = withOperation(responseCapture ?? err);
          error(err instanceof Error ? err.message : String(err), err, captured);
          printSupportPacketRecovery(captured);
          process.exit(1);
        }
      }

      // Raw mode: stream the response body verbatim. A 200 with a non-JSON body
      // (e.g. /v1/db/dump returns SQL) must NOT be an error (audit #14).
      if (opts.raw) {
        try {
          const r = await client.callRaw(method.toUpperCase(), apiPath, body, { captureIncompleteBody: true });
          // The answer's bytes as they came (an image or a PDF must not pass through text); a terminal gets a
          // closing newline so the prompt starts on its own line.
          process.stdout.write(r.bytes);
          if (process.stdout.isTTY && r.bytes.length > 0 && r.bytes[r.bytes.length - 1] !== 0x0a) process.stdout.write('\n');
          if (!r.ok) capture(responseFailure(r.status, name => r.headers[name]));
          if (!r.ok) process.exitCode = 1;
        } catch (err) {
          const captured = withOperation(err);
          const displayed = err instanceof CliApiError && err.meta.responseBodyIncomplete ? err.originalCause : err;
          error(String(displayed), displayed, captured);
          printSupportPacketRecovery(captured);
          process.exit(1);
        }
        return;
      }

      try {
        const result = await client.call(method.toUpperCase(), apiPath, body);
        printJson(result);
      } catch (err) {
        if (err instanceof CliApiError && err.code === 'INVALID_RESPONSE' && err.statusCode >= 200 && err.statusCode < 300) {
          printJson({ ok: false, error: 'INVALID_RESPONSE', message: notJsonMessage(err.statusCode), status: err.statusCode });
          process.exit(1);
        }
        if (err instanceof Error && 'code' in err) {
          capture(err);
          const apiErr = err as Error & { code: string; statusCode: number };
          const platform = platformErrorEnvelope(err);
          printJson({
            ok: false,
            error: apiErr.code,
            message: platform?.message ?? apiErr.message,
            status: apiErr.statusCode,
            ...(platform?.extra ?? {}),
          });
        } else {
          error(String(err), withOperation(err));
          printSupportPacketRecovery(err);
        }
        process.exit(1);
      }
    });
}

/** A 2xx answer that is not JSON (an image, a file, text): say so and give the same command with --raw. */
function notJsonMessage(status: number): string {
  const args = process.argv.slice(2);
  const at = args.indexOf('api');
  const withRaw = at === -1 ? args : [...args.slice(0, at + 1), '--raw', ...args.slice(at + 1)];
  return `The call answered HTTP ${status} with something other than JSON (such as an image or a file), so it was not printed. Rerun with --raw to receive it as-is: \`${rerunCommand(withRaw)}\``;
}

const API_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/**
 * Keep a raw API call inside the configured API origin and its /v1 prefix
 *. A full URL, a protocol-relative or backslash path, a
 * fragment, or any `.`/`..` segment (percent-encoded too) is refused before a
 * request carries the token anywhere. A leading /v1 is accepted and dropped,
 * a missing leading slash is added, and the query string is kept.
 */
export function normalizeApiPath(input: string, apiBase: string = API_BASE_URL): { path: string } | { error: string } {
  const refuse = (why: string) => ({ error: `Not sent: ${why}. Give a path under the API, such as /projects or /projects?limit=5.` });
  // URL parsing silently strips tab/LF/CR (so "..<TAB>" becomes ".."); refuse
  // every control character instead of guessing how a parser reads it.
  if (/[\u0000-\u001F\u007F]/.test(input)) return refuse('the path must not contain control characters such as tabs or line breaks');
  if (/^[a-z][a-z0-9+.-]*:/i.test(input)) return refuse(`\`${cliInvocation()} api\` takes a path, not a full URL`);
  if (input.startsWith('//') || input.includes('\\')) return refuse('the path must not start with // or contain a backslash');
  if (input.includes('#')) return refuse('the path must not contain a fragment (#)');
  const queryAt = input.indexOf('?');
  const rawPath = queryAt === -1 ? input : input.slice(0, queryAt);
  const query = queryAt === -1 ? '' : input.slice(queryAt);
  const segments = rawPath.split('/').filter((segment, i) => !(i === 0 && segment === ''));
  for (const segment of segments) {
    let decoded: string;
    try { decoded = decodeURIComponent(segment); } catch { return refuse('the path has an invalid percent-encoding'); }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      return refuse('the path must not contain . or .. segments or encoded slashes');
    }
  }
  const withoutPrefix = segments[0] === 'v1' ? segments.slice(1) : segments;
  const path = `/${withoutPrefix.join('/')}${query}`;
  // The final check is on the URL the request will use, not the text: same
  // origin, and the path still under the API base path.
  let base: URL, target: URL;
  try { base = new URL(apiBase); target = new URL(`${apiBase.replace(/\/$/, '')}${path}`); }
  catch { return refuse('the path does not form a valid URL'); }
  const basePath = base.pathname.replace(/\/$/, '');
  if (target.origin !== base.origin || (target.pathname !== basePath && !target.pathname.startsWith(`${basePath}/`))) {
    return refuse('the path resolves outside the API');
  }
  return { path };
}

function dataFileContentType(path: string): string {
  if (path === '-' || extname(path).toLowerCase() === '.json') return 'application/json';
  return 'application/octet-stream';
}

import { cliInvocation } from './cli-invocation.js';
type Style = (value: string) => string;

let jsonOutputMode = false;
let jsonErrorWritten = false;

export function setJsonOutputMode(enabled: boolean): void {
  jsonOutputMode = enabled;
  jsonErrorWritten = false;
}

const useColor = (): boolean =>
  Boolean(process.stdout.isTTY && !process.env.NO_COLOR);

function ansi(open: string, close: string): Style {
  return (value: string) => (useColor() ? `${open}${value}${close}` : value);
}

export const teal = ansi('\x1b[38;2;45;212;191m', '\x1b[39m');
export const dim = ansi('\x1b[2m', '\x1b[22m');
export const bold = ansi('\x1b[1m', '\x1b[22m');
export const red = ansi('\x1b[31m', '\x1b[39m');
export const green = ansi('\x1b[32m', '\x1b[39m');
export const yellow = ansi('\x1b[33m', '\x1b[39m');
export const cyan = ansi('\x1b[36m', '\x1b[39m');

export function success(msg: string) {
  console.log(`${green('✓')} ${msg}`);
}

/**
 * The platform's own refusal, exactly as it should reach `--json`.
 *
 * Both error types that carry one (the API's CliApiError and an MCP tool's
 * PlatformToolError) are matched by shape rather than imported: output.ts sits
 * below client.ts in the import graph. Anything else — a bad flag, a missing
 * file — originated in the CLI and has no code of its own.
 */
export function platformErrorEnvelope(
  cause: unknown,
): { code: string; message: string; extra: Record<string, unknown> } | null {
  if (!(cause instanceof Error)) return null;
  if (cause.name !== 'CliApiError' && cause.name !== 'PlatformToolError') return null;
  const typed = cause as Error & {
    code?: unknown;
    detail?: unknown;
    hint?: unknown;
    data?: unknown;
    meta?: { requestId?: string; traceId?: string; retry?: boolean; retryAfterMs?: number };
  };
  if (typeof typed.code !== 'string' || !typed.code) return null;
  const meta = typed.meta ?? {};
  return {
    code: typed.code,
    message: typeof typed.detail === 'string' ? typed.detail : typed.message,
    extra: {
      ...(typeof typed.hint === 'string' && typed.hint ? { hint: typed.hint } : {}),
      ...(meta.requestId ? { request_id: meta.requestId } : {}),
      ...(meta.traceId ? { trace_id: meta.traceId } : {}),
      ...(typeof meta.retry === 'boolean' ? { retry: meta.retry } : {}),
      ...(typeof meta.retryAfterMs === 'number' ? { retry_after_ms: meta.retryAfterMs } : {}),
      ...(typed.data && typeof typed.data === 'object' ? { data: typed.data } : {}),
    },
  };
}

/**
 * Print a failure. `cause` is the error behind it, when there is one: in
 * `--json` mode a platform refusal keeps its own code, message, hint and
 * request id, and only a failure that began in the CLI says CLI_ERROR.
 */
let failureHook: ((cause: unknown) => void) | null = null;
/** index.ts installs the local repro capture here; output.ts stays dependency-free. */
export function setFailureHook(hook: ((cause: unknown) => void) | null): void { failureHook = hook; }
/** Record a failure that a command reports in its own output (for example verify's summary) without printing. */
export function noteFailure(cause: unknown): void { try { failureHook?.(cause); } catch { /* never affects the command */ } }

/** Capture may retain response provenance while the printed error stays unchanged. */
export function error(msg: string, cause?: unknown, captureCause: unknown = cause) {
  try { failureHook?.(captureCause); } catch { /* local diagnostics never change a command's failure */ }
  if (jsonOutputMode) {
    if (jsonErrorWritten) return;
    const platform = platformErrorEnvelope(cause);
    if (platform) writeJsonError(platform.code, platform.message, platform.extra);
    else writeJsonError('CLI_ERROR', stripAnsi(msg));
    return;
  }
  console.error(`${red('✗')} ${msg}`);
  const ids = platformErrorIds(cause);
  if (ids) console.error(`  ${ids}`);
  const detail = platformErrorDetail(cause);
  if (detail) console.error(`  ${detail}`);
}

/**
 * The short scalar fields of a typed failure's validated `data` (for example an
 * ordered edit's edit_index, path, expected, actual, conflicts_with) as one line
 * for text output. Only fields the error's own validator kept are present; a
 * line longer than 200 characters is left to --json.
 */
export function platformErrorDetail(cause: unknown): string | null {
  const data = platformErrorEnvelope(cause)?.extra.data;
  if (!data || typeof data !== 'object') return null;
  const parts = Object.entries(data as Record<string, unknown>)
    .filter(([, v]) => typeof v === 'number' || typeof v === 'string')
    .map(([k, v]) => `${k} ${v}`);
  const line = parts.join(' · ');
  return line && line.length <= 200 ? line : null;
}

/**
 * The platform's code and request/trace ids for a text-mode failure: an agent reading
 * text output gets the same handles `--json` carries. Only validated shapes are printed, so a server
 * cannot place arbitrary text here; the message above stays the platform's own.
 */
export function platformErrorIds(cause: unknown): string | null {
  const platform = platformErrorEnvelope(cause);
  if (!platform || !/^[A-Z][A-Z0-9_]{1,63}$/.test(platform.code)) return null;
  const id = (value: unknown) => (typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(value) ? value : null);
  const request = id(platform.extra.request_id), trace = id(platform.extra.trace_id);
  return [`code ${platform.code}`, request && `request ${request}`, trace && `trace ${trace}`].filter(Boolean).join(' · ');
}

/** Recovery is tied to this response's validated handle, never the shared last-error file. */
export function printSupportPacketRecovery(cause: unknown): void {
  const value = platformErrorEnvelope(cause)?.extra.request_id;
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(value)
      || /^(?:smt_|eyJ|sk_live_|sk_test_)/.test(value)) return;
  console.error(`  Recovery: ${cliInvocation()} support packet --request ${value} --json`);
}

/** Notices and warnings go to stderr: stdout carries only the output a command was asked for,
 *  so `somewhere api … | jq` and every --json command stay parseable. */
export function warn(msg: string) {
  console.error(`${yellow('!')} ${msg}`);
}

export function info(msg: string) {
  console.log(`  ${msg}`);
}

export function printJson(value: unknown): void {
  console.log(JSON.stringify(value ?? null, null, 2));
}

export function printJsonLine(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value ?? null)}\n`);
}

/**
 * Print a --json failure and record it in last-error.json, as error() does in text mode. `cause` is the platform
 * error behind it when there is one, so the record keeps its code and request id; without one the record is a
 * CLI failure.
 */
export function printJsonError(
  errorCode: string,
  message: string,
  /** Envelope fields worth machine-reading — today the correlation ids. */
  extra?: Record<string, unknown>,
  cause?: unknown,
): void {
  noteFailure(cause ?? { name: 'CliError', code: errorCode });
  writeJsonError(errorCode, message, extra);
}

function writeJsonError(errorCode: string, message: string, extra?: Record<string, unknown>): void {
  jsonErrorWritten = true;
  printJson({ ok: false, error: errorCode, message, ...(extra ?? {}) });
}

export function stripAnsi(value: string): string {
  return value.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
}

export function heading(msg: string) {
  console.log(`\n${bold(msg)}\n`);
}

export function table(
  headers: string[],
  rows: string[][],
  widths?: number[],
) {
  const colWidths = widths ??
    headers.map((h, i) =>
      Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)) + 2,
    );

  const headerLine = headers
    .map((h, i) => dim(i === headers.length - 1 ? h.toUpperCase() : h.toUpperCase().padEnd(colWidths[i])))
    .join('');
  console.log(`  ${headerLine}`);

  for (const row of rows) {
    const line = row
      .map((cell, i) => (cell ?? '').padEnd(colWidths[i]))
      .join('');
    console.log(`  ${line}`.trimEnd());
  }
}

// "2026-09-25 22:05:45" — the database's UTC timestamp, written without a zone.
const ZONELESS_TIMESTAMP = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

/** Epoch milliseconds for an API timestamp. Zoneless strings are UTC, never the
 *  machine's local time; ISO with Z/offset and epoch numbers
 *  keep their own meaning. */
export function parseApiTime(value: string | number): number {
  if (typeof value === 'number') return value;
  const text = value.trim();
  return new Date(ZONELESS_TIMESTAMP.test(text) ? `${text.replace(' ', 'T')}Z` : text).getTime();
}

export function timeAgo(dateStr: string | number): string {
  const diff = Date.now() - parseApiTime(dateStr);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return `${Math.floor(days / 30)}mo ago`;
}

export function statusDot(status: string): string {
  switch (status) {
    case 'deployed':
    case 'active':
    case 'ready':
      return `${green('●')} Production`;
    case 'draft':
      return `${dim('○')} Preview`;
    case 'archived':
      return `${dim('◌')} Archived`;
    case 'frozen':
      return `${yellow('●')} Frozen`;
    default:
      return status;
  }
}

/** Quote user text as data; terminal and direction controls cannot take effect. */
export function formatUserSuppliedNote(value: string): string {
  const quoted = JSON.stringify(value).replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, char =>
    `\\u${char.codePointAt(0)!.toString(16).padStart(4, '0')}`);
  return `User-supplied note (submitted): ${quoted}`;
}

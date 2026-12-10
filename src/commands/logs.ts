import { RECENT_FAILURE_DELAY_NOTE } from '../lib/recent-failure-delay.js';
import { runtimeRefusalMessage } from '../lib/runtime-refusals.js';
import { Command } from 'commander';
import { ApiClient } from '../lib/client.js';
import { getToken, loadProjectConfig } from '../lib/config.js';
import { dim, error, printJsonLine, red, teal, warn, yellow } from '../lib/output.js';
import { chooseProjectRef, projectRefConflictMessage } from '../lib/project-ref.js';
import { unlinkedFolderHint } from '../lib/link-hint.js';
import { terminalContinuation, terminalSafe } from '../lib/terminal-text.js';

export interface LogRow {
  id?: string;
  level: string;
  message: string;
  created_at: string;
  source?: string | null;
  data?: unknown;
}

export function registerLogs(program: Command) {
  program
    .command('logs [project]')
    .description('Show recent logs')
    .option('--project <ref>', 'Project ID, name, slug, or subdomain — the same flag every other command takes. The positional form still works.')
    .option('--level <level>', 'Filter by level (debug, info, warn, error)')
    .option('--source <source>', 'Filter by source (server, client, job, cron, queue, function, …)')
    .option('--function <route>', 'Filter to one function route path (e.g. /api/checkout)')
    .option('--endpoint <path>', 'Filter to one endpoint path (e.g. /api/checkout)')
    .option('--since <duration>', 'Only show logs since a duration or timestamp (e.g. 15m, 1h, 24h)')
    .option('--trace <id>', "Only one request's lines, with any recorded stack: the 32-character trace_id a failed response returned (also its X-Trace-Id header)")
    .option('--tail <n>', 'Number of lines', '20')
    .option('--follow', 'Keep polling for new logs')
    .option('--json', 'Print logs as newline-delimited JSON objects')
    .action(async (project: string | undefined, opts) => {
      // A bad --tail is refused, never silently replaced.
      if (!/^\d+$/.test(String(opts.tail)) || !Number.isSafeInteger(Number(opts.tail)) || Number(opts.tail) < 1) {
        error(`--tail must be a whole number of lines, from 1 to ${Number.MAX_SAFE_INTEGER} (got "${String(opts.tail)}").`);
        process.exit(1);
      }
      const token = getToken();

      const chosen = chooseProjectRef(project, opts.project);
      if (chosen.kind === 'conflict') {
        error(projectRefConflictMessage(chosen));
        process.exit(1);
      }
      let projectId = chosen.kind === 'ref' ? chosen.ref : undefined;
      if (!projectId) {
        const config = loadProjectConfig();
        if (!config) {
          error('No project. Pass a project ID (positionally or with --project) or run from a linked directory.' + unlinkedFolderHint());
          process.exit(1);
        }
        projectId = config.project_id;
      }

      const client = new ApiClient(token, chosen.kind === 'none' ? projectId : undefined);
      if (opts.function && opts.endpoint && opts.function !== opts.endpoint) {
        error('--function and --endpoint cannot specify different paths.');
        process.exit(1);
      }

      const traceId = parseTraceOption(opts.trace);
      const after = parseSinceOption(opts.since);
      const functionRoute = opts.function ?? opts.endpoint;
      const query: Record<string, string | number | undefined> = {
        project_id: projectId,
        limit: Number(opts.tail),
        level: opts.level,
        source: opts.source,
        function: functionRoute,
        trace_id: traceId,
        after,
      };

      try {
        const result = await client.call<{
          logs: LogRow[];
          has_more?: boolean;
        }>('GET', '/logs', undefined, query);

        const initialLogs = (result.logs ?? []).map(describeFunctionRefusal);
        if (initialLogs.length === 0 && !opts.follow) {
          if (opts.json) {
            console.log('[]');
          } else {
            console.log(dim(traceId
              ? `  No lines under that trace id yet. ${RECENT_FAILURE_DELAY_NOTE}`
              : '  No matching logs yet.'));
          }
          return;
        }

        const seenLogKeys = new Set<string>();
        rememberLogKeys(initialLogs, seenLogKeys);
        let lastSeen = newestCreatedAt(initialLogs, after);

        if (opts.json) {
          for (const log of initialLogs) printJsonLine(log);
        } else {
          for (const log of [...initialLogs].reverse()) {
            const time = new Date(log.created_at).toLocaleTimeString();
            const levelStr = formatLevel(log.level);
            console.log(`  ${dim(`[${levelStr}]`)}  ${dim(time)}  ${terminalSafe(log.message)}`);
            if (traceId) printStack(log);
          }
        }

        // Fewer lines than --tail asked for while the platform says older ones exist: one call's cap was reached.
        // Said on stderr, so --json output stays parseable.
        if (initialLogs.length < Number(opts.tail) && result.has_more === true) {
          warn(`Stopped at ${initialLogs.length} lines, the most one call returns; older matching lines exist and are not shown. Narrow with --level, --source, --function or --trace to reach them.`);
        }

        if (opts.follow) {
          if (!opts.json) console.log(dim('\n  Polling for new logs... (Ctrl+C to stop)\n'));

          const poll = async () => {
            try {
              const fresh = await client.call<{
                logs: LogRow[];
              }>('GET', '/logs', undefined, {
                project_id: projectId,
                limit: 50,
                level: opts.level,
                source: opts.source,
                function: functionRoute,
                trace_id: traceId,
                after: lastSeen,
              });
              const freshLogs = (fresh.logs ?? []).map(describeFunctionRefusal);
              const unseenLogs = takeUnseenLogs(freshLogs, seenLogKeys);
              lastSeen = newestCreatedAt(freshLogs, lastSeen);
              if (opts.json) {
                for (const log of unseenLogs) printJsonLine(log);
                return;
              }
              for (const log of [...unseenLogs].reverse()) {
                const time = new Date(log.created_at).toLocaleTimeString();
                const levelStr = formatLevel(log.level);
                console.log(
                  `  ${dim(`[${levelStr}]`)}  ${dim(time)}  ${terminalSafe(log.message)}`,
                );
                if (traceId) printStack(log);
              }
            } catch {}
          };

          setInterval(poll, 3000);
          await new Promise(() => {}); // hang forever
        }
      } catch (err) {
        error(err instanceof Error ? err.message : String(err), err);
        process.exit(1);
      }
    });
}

/** A trace id is the 32-hex id the platform returns; anything else is refused before any request. */
function parseTraceOption(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = String(value).trim();
  if (/^[0-9a-f]{32}$/i.test(trimmed)) return trimmed.toLowerCase();
  error('--trace takes the 32-character trace_id from the failed response (or its X-Trace-Id header).');
  process.exit(1);
}

/** The stack a crash report recorded for this request (the owner's own logs). */
function printStack(log: LogRow): void {
  const stack = log.data && typeof log.data === 'object' ? (log.data as { stack?: unknown }).stack : undefined;
  if (typeof stack !== 'string' || !stack) return;
  // Each stack line carries the fixed continuation marker and is escaped like a message:
  // indentation alone let a stack line pass as a record of its own.
  for (const line of terminalContinuation(stack, 30)) console.log(dim(line));
}

function parseSinceOption(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const duration = /^(\d+)(m|h|d)$/.exec(trimmed);
  if (duration) {
    const amount = Number(duration[1]);
    const unit = duration[2];
    const unitMs =
      unit === 'm' ? 60_000 :
        unit === 'h' ? 3_600_000 :
          86_400_000;
    return new Date(Date.now() - amount * unitMs).toISOString();
  }

  const parsed = new Date(trimmed).getTime();
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString();

  error('--since must be a duration like 15m, 1h, or 24h, or an ISO timestamp.');
  process.exit(1);
}

function formatLevel(level: string): string {
  switch (level) {
    case 'error':
      return red(level);
    case 'warn':
      return yellow(level);
    case 'info':
      return teal(level);
    default:
      return dim(level);
  }
}

function logDedupeKey(log: LogRow): string | undefined {
  if (log.id) return `id:${log.id}`;
  if (log.created_at && log.level && log.message) {
    return `fallback:${log.created_at}:${log.level}:${log.message}`;
  }
  return undefined;
}

function rememberLogKeys(logs: LogRow[], seen: Set<string>): void {
  for (const log of logs) {
    const key = logDedupeKey(log);
    if (key) seen.add(key);
  }
}

function takeUnseenLogs(logs: LogRow[], seen: Set<string>): LogRow[] {
  const out: LogRow[] = [];
  for (const log of logs) {
    const key = logDedupeKey(log);
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(log);
  }
  return out;
}

function newestCreatedAt(logs: LogRow[], fallback?: string): string | undefined {
  let newest = fallback;
  let newestMs = newest ? Date.parse(newest) : Number.NEGATIVE_INFINITY;
  if (!Number.isFinite(newestMs)) newestMs = Number.NEGATIVE_INFINITY;

  for (const log of logs) {
    const ms = Date.parse(log.created_at);
    if (Number.isFinite(ms) && ms > newestMs) {
      newestMs = ms;
      newest = log.created_at;
    }
  }

  return newest;
}

/** Expand only a known platform code, never arbitrary response-body text. */
export function describeFunctionRefusal(log: LogRow): LogRow {
  if (log.source !== 'function' || !log.data || typeof log.data !== 'object') return log;
  const data = log.data as Record<string, unknown>;
  const code = typeof data.error === 'string' ? data.error.split(':', 1)[0] : undefined;
  const message = runtimeRefusalMessage(code);
  return message ? { ...log, message: `${log.message} — ${message}`, data: { ...data, error_message: message } } : log;
}

import type { ApiClient } from './client.js';
import { cliInvocation } from './cli-invocation.js';
import type { CheckSummary } from './check-summary.js';
import {
  awaitDeployChecks, deployChecksSummary, lineOutcome, resultEvidence, runChecksNow, TEST_CHECKS_WAIT_MS,
  type AccessCheck, type CheckLine,
} from './deploy-checks.js';

/**
 * `somewhere test --only access`: the platform's access probes on the live app, one table per declared table and one
 * row per kind of caller. Every probe the platform sends is one the schema refuses to that caller (a stranger or a
 * signed-out visitor reaching someone else's row), so a cell that was allowed disagrees with the schema.
 * The source is the live release's own after-deploy run when it finished with its probes; otherwise the probes run now.
 */
export type Caller = 'stranger' | 'signed_out';
export type Op = 'read' | 'create' | 'update' | 'delete';
/** refused: as the schema says; allowed: against the schema; unclear: could not check; null: not tried. */
export type Cell = 'refused' | 'allowed' | 'unclear' | null;
export interface AccessTable { table: string; callers: Record<Caller, Record<Op, Cell>> }
export interface AccessGrid {
  source: 'after_deploy' | 'run_now';
  checked_at: string | null;
  tables: AccessTable[];
  /** Declared tables in the live release, when the record says (the probes skip public, shared and function-only ones). */
  declared_tables: number | null;
  not_tried: string[];
}

const CALLERS: Caller[] = ['stranger', 'signed_out'];
const OPS: Op[] = ['read', 'create', 'update', 'delete'];
const CALLER_WORDS: Record<Caller, string> = { stranger: 'signed-in stranger', signed_out: 'signed-out visitor' };
const OP_OF: Record<string, Op> = { list: 'read', get: 'read', create: 'create', update: 'update', delete: 'delete' };
export const CALLERS_NOT_TRIED = 'a member, a member with a higher role, and a member of another team';

/** The probe's table, operation and caller, or null for a line that is not an access probe on the data endpoint. */
function probeOf(line: CheckLine): { table: string; op: Op; caller: Caller } | null {
  const body = line.request?.body as { table?: unknown; operation?: unknown } | undefined;
  if (line.path !== '/__sw/data' || typeof body?.table !== 'string' || typeof body.operation !== 'string') return null;
  const op = OP_OF[body.operation];
  if (!op) return null;
  // The test person who makes rows is a fresh signed-in account with no team or role: its refused create is the
  // stranger's create.
  const caller = line.as === 'signed_out' ? 'signed_out' : line.as === 'stranger' || line.as === 'user_a' && op === 'create' ? 'stranger' : null;
  return caller ? { table: body.table, op, caller } : null;
}

export const accessLines = (check: AccessCheck | null) => (check?.checks ?? []).filter((line) => probeOf(line) !== null);

/** The access probes alone, judged alone: a failed page or saved check in the same stored run does not count here. */
export function accessOnly(check: AccessCheck | null): AccessCheck | null {
  if (!check || check.status !== 'checked') return check;
  const checks = accessLines(check);
  const findings = (check.findings ?? []).filter((f) => f.kind === 'read' || f.kind === 'write' || f.kind === 'cleanup');
  const passed = checks.length > 0 && checks.every((line) => lineOutcome(line) === 'passed') && !findings.some((f) => f.kind === 'cleanup');
  return { ...check, checks, findings, passed };
}

export function accessSummary(check: AccessCheck | null): CheckSummary {
  return deployChecksSummary(accessOnly(check));
}

export function accessGrid(check: AccessCheck | null, source: AccessGrid['source']): AccessGrid {
  const byTable = new Map<string, AccessTable>();
  for (const line of accessLines(check)) {
    const { table, op, caller } = probeOf(line)!;
    const entry = byTable.get(table) ?? { table, callers: { stranger: { read: null, create: null, update: null, delete: null }, signed_out: { read: null, create: null, update: null, delete: null } } };
    byTable.set(table, entry);
    const outcome = lineOutcome(line);
    const cell: Cell = outcome === 'passed' ? 'refused' : outcome === 'failed' ? 'allowed' : 'unclear';
    const was = entry.callers[caller][op];
    // A read is a list and a get: allowed if either was, unclear if either could not be checked.
    entry.callers[caller][op] = was === 'allowed' || cell === 'allowed' ? 'allowed' : was === 'unclear' || cell === 'unclear' ? 'unclear' : cell;
  }
  const other = check?.not_checked?.other ?? [];
  const tablesChecked = (check as { tables_checked?: unknown } | null)?.tables_checked;
  return {
    source,
    checked_at: check?.checked_at ?? null,
    tables: [...byTable.values()],
    declared_tables: typeof tablesChecked === 'number' && tablesChecked > 0 ? tablesChecked : null,
    not_tried: [
      `${CALLERS_NOT_TRIED} (the live check signs in only as a stranger)`,
      ...other.filter((item) => item.startsWith('Changes and deletes by others in') || item.startsWith('Not run: ')).map((item) => item.replace(/^Not run: /, '')),
    ],
  };
}

const CELL_WORDS: Record<Exclude<Cell, null>, string> = { refused: 'no', allowed: 'YES', unclear: '?' };

export function formatAccessReport(check: AccessCheck | null, source: AccessGrid['source']): string[] {
  const grid = accessGrid(check, source);
  const only = accessOnly(check);
  const summary = deployChecksSummary(only);
  const lines: string[] = [];
  const from = source === 'after_deploy' ? 'from the live release\'s after-deploy run' : 'run now on the live release';
  lines.push(`Access check ${from}${grid.checked_at ? `, checked ${grid.checked_at}` : ''}.`);
  if (!check || check.status === 'pending') {
    lines.push(`Could not check: the run did not finish within ${TEST_CHECKS_WAIT_MS / 1000} s. Run this again to read it.`);
  } else if (check.status !== 'checked') {
    lines.push(`Could not check: ${check.sentence ?? 'The check run is unavailable.'}`);
  } else if (!grid.tables.length) {
    lines.push('Could not check: no declared table has private rows for a stranger or a signed-out visitor to be refused.');
  } else {
    lines.push('Could each caller reach someone else\'s rows? The schema says no in every cell tried: no = refused as declared,'
      + ' YES = allowed against the schema, ? = could not check, - = not tried.');
    const width = Math.max(...CALLERS.map((c) => CALLER_WORDS[c].length));
    for (const table of grid.tables) {
      lines.push('', table.table, `  ${'caller'.padEnd(width)}  ${OPS.map((op) => op.padEnd(6)).join(' ')}`.trimEnd());
      for (const caller of CALLERS) {
        lines.push(`  ${CALLER_WORDS[caller].padEnd(width)}  ${OPS.map((op) => (table.callers[caller][op] ? CELL_WORDS[table.callers[caller][op]!] : '-').padEnd(6)).join(' ')}`.trimEnd());
      }
    }
    lines.push('');
    for (const line of accessLines(check).filter((item) => lineOutcome(item) !== 'passed')) {
      lines.push(`${lineOutcome(line) === 'failed' ? 'FAIL' : 'Could not check'} ${line.name}`, ...resultEvidence(line));
      if (line.detail) lines.push(`  ${line.detail}`);
    }
    for (const finding of (only?.findings ?? []).filter((f) => f.kind === 'cleanup')) {
      lines.push(`Could not check cleanup: ${finding.left_behind ?? `A test row in ${finding.table ?? 'a table'} may remain.`}`);
    }
    if (grid.declared_tables !== null && grid.declared_tables > grid.tables.length) {
      lines.push(`${grid.tables.length} of ${grid.declared_tables} declared tables tried. The others have no private rows to refuse here (public reads, shared(), or functions only); ${cliInvocation()} privacy says who can read each table.`);
    }
  }
  lines.push(...grid.not_tried.map((item) => `Not tried: ${item}.`.replace(/\.\.$/, '.')));
  return [...lines, JSON.stringify({ ...summary, source })];
}

/** The live release's after-deploy access probes when that run finished with them; otherwise (or with again) the
 *  probes run now. While the after-deploy run is still going it waits for it, as `somewhere test` does. */
export async function accessCheckNow(
  client: Pick<ApiClient, 'call'>,
  projectId: string,
  opts: Parameters<typeof awaitDeployChecks>[2] & { again?: boolean } = {},
): Promise<{ check: AccessCheck | null; source: AccessGrid['source'] }> {
  if (!opts.again) {
    const read = `GET /v1/deploy/log?project_id=${encodeURIComponent(projectId)}`;
    const stored = await awaitDeployChecks(client, { read }, { ...opts, readStored: true });
    if (stored?.status === 'checked' && stored.scope !== 'partial' && accessLines(stored).length) return { check: stored, source: 'after_deploy' };
  }
  return { check: await runChecksNow(client, projectId, { ...opts, only: 'access' }), source: 'run_now' };
}

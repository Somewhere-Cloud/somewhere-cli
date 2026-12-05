// "Needs attention": what is wrong with the live app, as GET /v1/deploy/status reports it (needs_attention).
// status prints the list; errors and cron runs print the rollback line for their own failure when the platform
// says the live release is the likely cause. The platform decides; the CLI only prints.
import type { ApiClient } from './client.js';
import { dim, info, yellow } from './output.js';
import { terminalSafe } from './terminal-text.js';

export interface AttentionItem {
  kind: string;
  line: string;
  command: string | null;
  rollback?: string;
  /** A cron_failing line's schedule name (its id when it has none). */
  name?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The items of a deploy/status answer; none when the answer has no list. */
export function attentionItems(deployment: unknown): AttentionItem[] {
  const list = isRecord(deployment) && isRecord(deployment.needs_attention) ? deployment.needs_attention.items : null;
  if (!Array.isArray(list)) return [];
  return list.filter((item): item is AttentionItem => isRecord(item) && typeof item.line === 'string' && typeof item.kind === 'string')
    .map((item) => ({
      kind: item.kind, line: item.line,
      command: typeof item.command === 'string' ? item.command : null,
      ...(typeof item.rollback === 'string' ? { rollback: item.rollback } : {}),
      ...(typeof item.name === 'string' ? { name: item.name } : {}),
    }));
}

export function rollbackLine(command: string): string {
  return `Roll back (the live release is the likely cause): ${command}`;
}

/** Lines status prints under "Needs attention"; nothing when all is well. A rollback command several items offer is
 *  printed once, under the first of them. */
export function formatNeedsAttention(items: readonly AttentionItem[]): string[] {
  if (!items.length) return [];
  const lines = ['Needs attention:'];
  const offered = new Set<string>();
  for (const item of items) {
    lines.push(`  ! ${terminalSafe(item.line)}`);
    if (item.command) lines.push(`    More: ${terminalSafe(item.command)}`);
    if (item.rollback && !offered.has(item.rollback)) {
      offered.add(item.rollback);
      lines.push(`    ${rollbackLine(terminalSafe(item.rollback))}`);
    }
  }
  return lines;
}

export function printNeedsAttention(deployment: unknown): void {
  const lines = formatNeedsAttention(attentionItems(deployment));
  if (!lines.length) return;
  console.log('');
  info(yellow(lines[0]));
  for (const line of lines.slice(1)) info(line.startsWith('    ') ? dim(line) : line);
}

/** The list for a project, or null when it could not be read (the caller's own answer stands without it). */
export async function readAttentionItems(client: ApiClient, projectId: string): Promise<AttentionItem[] | null> {
  try {
    return attentionItems(await client.call('GET', '/deploy/status', undefined, { project_id: projectId }));
  } catch {
    return null;
  }
}

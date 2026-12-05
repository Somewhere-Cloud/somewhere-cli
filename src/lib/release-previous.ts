import { cliInvocation } from './cli-invocation.js';
import { shellQuote } from './next-actions.js';

export interface ReleasePrevious {
  version: number;
  rollback_available: boolean;
  message: string;
  note?: string;
}

export function formatReleasePrevious(previous: ReleasePrevious, projectRef?: string): string {
  if (!previous.rollback_available) return previous.message;
  const target = projectRef ? ` --project ${shellQuote(projectRef)}` : '';
  const confirm = process.stdin.isTTY ? '' : ' --yes';
  const note = previous.note ? ` Note ${JSON.stringify(previous.note)}.` : '';
  return `Version ${previous.version} is kept; ${cliInvocation()} rollback${target}${confirm} returns to it.${note}`;
}

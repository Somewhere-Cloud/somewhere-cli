import { cliInvocation } from './cli-invocation.js';
import { shellQuote } from './next-actions.js';

export interface ReleasePrevious {
  version: number;
  rollback_available: boolean;
  message: string;
  note?: string;
}

/** Which version is live now and which is kept to go back to; the live one is named when the caller knows it. */
export function formatReleasePrevious(previous: ReleasePrevious, projectRef?: string, liveVersion?: number): string {
  if (!previous.rollback_available) return previous.message;
  const target = projectRef ? ` --project ${shellQuote(projectRef)}` : '';
  const confirm = process.stdin.isTTY ? '' : ' --yes';
  const note = previous.note ? ` Note ${JSON.stringify(previous.note)}.` : '';
  const live = Number.isSafeInteger(liveVersion) ? `Version ${liveVersion} is live. ` : '';
  return `${live}Version ${previous.version} is kept to go back to: ${cliInvocation()} rollback${target}${confirm}.${note}`;
}

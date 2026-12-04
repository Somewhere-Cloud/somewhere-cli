import type { ApiClient } from './client.js';
import { cliInvocation } from './cli-invocation.js';
import { error, printJsonError } from './output.js';

/**
 * A command that creates a project never lands on an existing one. For a temporary account the
 * platform answers a create with a name it already has by returning that project, so a create
 * call alone cannot tell "made" from "found". Ask first, by exact name (case-insensitive, as the
 * platform matches), and refuse before anything is created, linked or uploaded. `--force` and
 * `--yes` answer prompts; they never choose a different target.
 */
export async function refuseExistingProjectName(client: ApiClient, name: string): Promise<void> {
  const listed = await client.call<{ projects?: Array<{ id?: string; name?: string; status?: string }> }>(
    'GET', '/projects', undefined, { q: name });
  const wanted = name.trim().toLowerCase();
  const existing = (listed?.projects ?? []).find((p) => (p.name ?? '').trim().toLowerCase() === wanted
    && p.status !== 'deleting' && p.status !== 'delete_failed');
  if (existing) {
    throw Object.assign(new Error(
      `A project named "${name}" already exists (${existing.id}). Nothing was created or sent. `
      + `To work on it from this folder, link the folder first: \`${cliInvocation()} link --project ${existing.id}\`. `
      + 'For a new project, choose another name.'), { code: 'PROJECT_NAME_EXISTS' });
  }
}

/**
 * For a temporary account the platform answers a create with a name it already has by returning
 * that project with `created: false`. It is never adopted, draft or published; a published
 * project is refused even from a platform that does not send `created`. The CLI sends a
 * create once per command (the only resend is after an expired key, which the platform refused
 * before creating anything), so `created: false` is never this command's own project.
 */
export function refuseCreatedProjectThatExists(created: { id: string; name?: string; status?: string; created?: boolean }): void {
  // A published project is never one this command just made, whether or not the platform sends `created`.
  if (created.created === false || (created.status !== undefined && created.status !== 'draft')) {
    throw Object.assign(new Error(
      `A project named "${created.name ?? ''}" already exists (${created.id}). Nothing was sent. `
      + `To work on it from this folder, link the folder first: \`${cliInvocation()} link --project ${created.id}\`. `
      + 'For a new project, choose another name.'), { code: 'PROJECT_NAME_EXISTS' });
  }
}

/** A refused name is the whole story: print only its reason (JSON code PROJECT_NAME_EXISTS) and exit. Other errors return. */
export function exitIfProjectNameExists(err: unknown, json: boolean | undefined, spinner?: { stop(): unknown } | null): void {
  if ((err as { code?: string } | null)?.code !== 'PROJECT_NAME_EXISTS') return;
  spinner?.stop();
  const message = (err as Error).message;
  if (json) printJsonError('PROJECT_NAME_EXISTS', message);
  else error(message, err);
  process.exit(1);
}

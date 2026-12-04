import type { ApiClient } from './client.js';
import { cliInvocation } from './cli-invocation.js';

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

/** A create answered with a project that is already published is someone else's app, never this one. */
export function refuseCreatedProjectThatExists(created: { id: string; name?: string; status?: string }): void {
  if (created.status && created.status !== 'draft') {
    throw Object.assign(new Error(
      `A project named "${created.name ?? ''}" already exists (${created.id}) and is published. Nothing was sent. `
      + `To work on it from this folder, link the folder first: \`${cliInvocation()} link --project ${created.id}\`. `
      + 'For a new project, choose another name.'), { code: 'PROJECT_NAME_EXISTS' });
  }
}

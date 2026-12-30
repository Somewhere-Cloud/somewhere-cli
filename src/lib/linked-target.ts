import { cliInvocation } from './cli-invocation.js';
import { ApiClient, CliApiError, unclassifiedResponseMessage } from './client.js';
import { error, platformErrorEnvelope, printJsonError } from './output.js';

interface ProjectRead { id?: unknown; deleted?: unknown; note?: unknown }

/** Read the project that an explicit `--project <ref>` names, for a folder linked to a project. Throws unless the
 *  platform says which live project it is: without its id the link cannot be compared, so nothing may be uploaded. */
export async function readConfirmedProject<T extends object>(client: ApiClient, ref: string): Promise<T & { id: string }> {
  const project = await client.call<(T & ProjectRead) | null | undefined>('GET', `/projects/${encodeURIComponent(ref)}`);
  if (typeof project?.id !== 'string' || !project.id) {
    throw new CliApiError('INVALID_RESPONSE', unclassifiedResponseMessage(200, JSON.stringify(project) ?? ''), 200);
  }
  // The owner's read of a deleted project answers 200 with a note that says so and whether it can be restored.
  if (project.deleted === true) {
    throw new CliApiError('PROJECT_NOT_FOUND', typeof project.note === 'string' && project.note ? project.note : 'Project not found.', 404);
  }
  return project as T & { id: string };
}

/** Print the lookup's own error (code, hint and request ids included), then what it means for this folder. */
export function reportUnconfirmedTarget(err: unknown, command: 'deploy' | 'preview', linkedProjectId: string, ref: string, json: boolean): void {
  const consequence = `Nothing was uploaded. This folder is linked to project ${linkedProjectId}, and the CLI could not confirm that --project ${ref} is the same project. `
    + `To use the linked project, run \`${cliInvocation()} ${command}\` without --project.`;
  const message = err instanceof Error ? err.message : String(err);
  if (json) {
    const platform = platformErrorEnvelope(err);
    printJsonError(platform?.code ?? 'CLI_ERROR', `${platform?.message ?? message} ${consequence}`, platform?.extra, err);
    return;
  }
  error(message, err);
  console.error(`  ${consequence}`);
}

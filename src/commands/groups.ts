import { Command } from 'commander';
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ApiClient } from '../lib/client.js';
import { getToken } from '../lib/config.js';
import { error, printJson, success } from '../lib/output.js';
import { resolveProjectRef } from '../lib/platform-command.js';

interface GroupsExport {
  groups?: unknown[];
  members?: unknown[];
  app_roles?: unknown[];
}

const count = (list: unknown[] | undefined, one: string, many: string) => {
  const n = Array.isArray(list) ? list.length : 0;
  return `${n} ${n === 1 ? one : many}`;
};

/** `somewhere groups export`: the app's built-in groups, memberships and app-role grants as one JSON file,
 *  for the project owner. Users are ids, as `somewhere test-users` and the users inventory name them. */
export function registerGroups(program: Command): void {
  const groups = program.command('groups').description("Your app's built-in groups");

  groups
    .command('export')
    .description('Write the app\'s groups, memberships and app-role grants to a new JSON file (project owner only)')
    .option('-p, --project <project>', 'Project ID, name, slug, or subdomain (defaults to the linked project)')
    .requiredOption('-o, --output <file>', 'New local JSON file to create (an existing file is never overwritten)')
    .option('--json', 'Print the result as JSON')
    .allowExcessArguments(false)
    .action(async (opts: { project?: string; output: string; json?: boolean }) => {
      const destination = resolve(opts.output);
      try {
        if (existsSync(destination)) throw new Error(`${destination} already exists. Pass a new file name; nothing was exported.`);
        const projectId = resolveProjectRef(opts.project);
        const data = await new ApiClient(getToken()).call<GroupsExport>('GET', '/auth/groups/export', undefined, { project_id: projectId });
        writeFileSync(destination, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        const summary = `${count(data.groups, 'group', 'groups')}, ${count(data.members, 'membership', 'memberships')}, ${count(data.app_roles, 'app-role grant', 'app-role grants')}`;
        if (opts.json) printJson({ output: destination, groups: data.groups?.length ?? 0, members: data.members?.length ?? 0, app_roles: data.app_roles?.length ?? 0 });
        else success(`Wrote ${destination} (${summary})`);
      } catch (err) {
        error(err instanceof Error ? err.message : String(err), err);
        process.exitCode = 1;
      }
    });
}

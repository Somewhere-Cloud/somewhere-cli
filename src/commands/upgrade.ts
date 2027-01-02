import { cliInvocation } from '../lib/cli-invocation.js';
import { Command } from 'commander';
import semver from 'semver';
import { CLI_VERSION } from '../lib/version.js';
import {
  CLI_PACKAGE_NAME,
  changelogBetween,
  installedCliVersion,
  readBundledChangelog,
  readProjectPins,
  recordPinIfMissing,
  writeProjectPins,
  type ChangelogEntry,
} from '../lib/project-pin.js';
import { newerCliLine, versionNoticesOff } from '../lib/app-cli-notice.js';
import { latestKnownVersion } from '../lib/notify/providers/update.js';
import { bold, error, info, printJson, printJsonError, success, teal } from '../lib/output.js';

interface UpgradeOptions {
  json?: boolean;
}

export interface UpgradeResult {
  from: string | null;
  to: string;
  updated: string[];
  changes: ChangelogEntry[];
  next: string[];
  repairedStarter?: true;
}

/** Move this folder's CLI pin to the running CLI and list what changed. */
export function upgradeProject(dir: string, running: string, changelog: () => string = readBundledChangelog): UpgradeResult {
  if (!semver.valid(running)) throw new Error(`This CLI reports version ${running}, which cannot be recorded as a pin.`);
  const pins = readProjectPins(dir);
  if (!pins.length) {
    if (!recordPinIfMissing(dir, running)) {
      throw new Error(
        `This folder records no CLI version and is not a linked project. Add "${CLI_PACKAGE_NAME}": "${running}" to package.json devDependencies, or run \`${cliInvocation()} init --link\` first.`,
      );
    }
    return { from: null, to: running, updated: ['.somewhere.json'], changes: [], next: [] };
  }
  const current = pins[0].spec;
  const from = semver.valid(current) ?? semver.minVersion(current)?.version ?? null;
  if (!from) throw new Error(`The recorded CLI version "${current}" (${pins[0].source}) is not a version or range; set it to ${running} by hand.`);
  if (semver.lt(running, from)) {
    throw new Error(
      `This CLI (${running}) is older than the project's pin (${current}). Run the newer CLI's upgrade: \`npx -y ${CLI_PACKAGE_NAME}@latest upgrade\`.`,
    );
  }
  const alreadyExact = pins.every((pin) => pin.spec === running);
  const { updated, repairedStarter } = alreadyExact ? { updated: [], repairedStarter: false } : writeProjectPins(dir, pins, running);
  const installed = installedCliVersion(dir);
  const next = repairedStarter || pins.some(pin => pin.source === 'package.json' && !pin.versionOnly
    && (pin.spec !== running || (installed !== null && installed !== running)))
    ? ['npm install']
    : [];
  return { from, to: running, updated, changes: changelogBetween(changelog(), from, running), next, ...(repairedStarter ? { repairedStarter } : {}) };
}

export function registerUpgrade(program: Command) {
  program
    .command('upgrade')
    .description('Move this project to the CLI you are running: rewrite its recorded CLI version and print the changes in between')
    .option('--json', 'Print the result as JSON')
    .option('--yes', 'Accepted for scripts; upgrade does not prompt')
    .addHelpText(
      'after',
      '\nNew starters record somewhere.cli_version in package.json. The CLI uses the exact\n'
        + 'version from npm’s cache when needed. Existing package dependencies and .somewhere.json\n'
        + 'pins still work. To move to the newest release:\n'
        + `  npx -y ${CLI_PACKAGE_NAME}@latest upgrade\n`
        + `Agent skills are not changed; \`${cliInvocation()} skills update\` refreshes them.\n`,
    )
    .action(async (opts: UpgradeOptions) => {
      let result: UpgradeResult;
      try {
        result = upgradeProject(process.cwd(), CLI_VERSION);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (opts.json) printJsonError('UPGRADE_REFUSED', message);
        else error(message);
        process.exitCode = 1;
        return;
      }
      // The CLI that runs this may be the recorded one, or any release before the newest.
      const newer = versionNoticesOff() ? null : newerCliLine(process.cwd(), await latestKnownVersion());
      if (opts.json) {
        if (newer) console.error(newer);
        printJson(result);
        return;
      }
      if (!result.from) success(`Recorded somewhere CLI ${teal(result.to)} in ${result.updated.join(', ')}.`);
      else if (!result.updated.length) success(`This project is already pinned to ${teal(result.to)}.`);
      else success(`Moved this project from somewhere CLI ${result.from} to ${teal(result.to)} (${result.updated.join(', ')}).`);
      if (result.changes.length) {
        console.log('');
        for (const entry of result.changes) {
          console.log(bold(`## ${entry.version}`));
          console.log(entry.body);
          console.log('');
        }
      }
      if (result.repairedStarter) info(`Made React a required dependency for this starter. Run ${teal('npm install')} to refresh the lockfile before deploying.`);
      else if (result.next.includes('npm install')) info(`Run ${teal('npm install')} to install ${result.to} and its test kit in node_modules and update the lockfile.`);
      info(`Agent skills were not changed; \`${cliInvocation()} skills status\` compares them with the latest pack.`);
      if (newer) console.error(newer);
    });
}

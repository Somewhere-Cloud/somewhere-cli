import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import semver from 'semver';
import { cliConfigDir } from './config.js';
import { CLI_PACKAGE_NAME, declaresCliPackage, readProjectPin } from './project-pin.js';

const SHOWN_PATH = join(cliConfigDir(), 'app-cli-notice.json');
const ONE_DAY = 24 * 60 * 60 * 1000;

/** CI logs and the opt-out get no version lines. */
export function versionNoticesOff(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.CI || env.SOMEWHERE_NO_NOTIFICATIONS);
}

/** The one line for an app whose recorded CLI is older than a published release. Null when the folder records
 *  no version, and when what it records is as new as that release or newer: there is nothing to do then. */
export function newerCliLine(dir: string, latest: string | null): string | null {
  const pin = readProjectPin(dir);
  if (!pin || !semver.valid(latest) || !semver.gtr(latest!, pin.spec, { includePrerelease: true })) return null;
  return `This app is pinned to somewhere CLI ${pin.spec}; ${latest} is out, and the docs describe it. `
    + `To move: \`npx -y ${CLI_PACKAGE_NAME}@latest upgrade\`${declaresCliPackage(dir) ? ', then `npm install`' : ''}.`;
}

/** newerCliLine at most once a day per app folder. `known` is the last release npm reported; the running CLI
 *  counts too, because it can be newer than yesterday's lookup. Never reads the network. */
export function appCliNotice(
  dir: string,
  running: string,
  known: string | null,
  options: { shownPath?: string; now?: () => number; env?: NodeJS.ProcessEnv } = {},
): string | null {
  if (versionNoticesOff(options.env)) return null;
  const line = newerCliLine(dir, semver.valid(known) && semver.gt(known!, running) ? known : running);
  if (!line) return null;
  const path = options.shownPath ?? SHOWN_PATH;
  const now = (options.now ?? Date.now)();
  let today: [string, number][] = [];
  try {
    today = Object.entries(JSON.parse(readFileSync(path, 'utf8')) as Record<string, number>)
      .filter(([, at]) => now >= at && now - at < ONE_DAY);
  } catch {
    // nothing shown yet
  }
  if (today.some(([shown]) => shown === dir)) return null;
  try {
    if (!existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify(Object.fromEntries([...today, [dir, now]])) + '\n', { mode: 0o600 });
  } catch {
    // an unwritable config folder means the line may repeat
  }
  return line;
}

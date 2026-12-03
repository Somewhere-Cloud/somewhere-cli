import { CLI_PACKAGE_ROOT } from './package-root.js';
import { cliInvocation } from './cli-invocation.js';
import { loadConfig } from './config.js';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import semver from 'semver';

/**
 * A project records the CLI version it was built with. Moving the pin is a
 * deliberate `somewhere upgrade`.
 *
 * Where the pin lives, read in this order (the first one found is the pin):
 *   package.json   somewhere.cli_version — used by new starters
 *   package.json   devDependencies (or dependencies) "@somewhere-cloud/cli"
 *                  — used by older starters or explicitly installed tools
 *   .somewhere.json "cli_version" — for a linked folder whose package.json
 *                  does not declare the CLI (or that has none): written by
 *                  init --bare/link and by the first deploy, never into a
 *                  package.json the CLI did not write (a devDependency added
 *                  behind a lockfile would break the owner's `npm ci`).
 */

export const CLI_PACKAGE_NAME = '@somewhere-cloud/cli';
export const PIN_FILE_KEY = 'cli_version';

export type PinSource = 'package.json' | '.somewhere.json';

export interface ProjectPin {
  /** Exactly as written: an exact version, or a range someone chose. */
  spec: string;
  source: PinSource;
  versionOnly?: true;
}

function readJson(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function packageJsonSpec(pkg: Record<string, unknown> | null): string | null {
  for (const section of ['devDependencies', 'dependencies']) {
    const deps = pkg?.[section];
    if (deps && typeof deps === 'object' && !Array.isArray(deps)) {
      const spec = (deps as Record<string, unknown>)[CLI_PACKAGE_NAME];
      if (typeof spec === 'string' && spec.trim()) return spec.trim();
    }
  }
  return null;
}

/** Every place this folder records a CLI version, in precedence order. */
export function readProjectPins(dir: string): ProjectPin[] {
  const pins: ProjectPin[] = [];
  const pkg = readJson(join(dir, 'package.json'));
  const settings = pkg?.somewhere;
  const fromSettings = settings && typeof settings === 'object' && !Array.isArray(settings)
    ? (settings as Record<string, unknown>)[PIN_FILE_KEY]
    : undefined;
  if (typeof fromSettings === 'string' && fromSettings.trim()) {
    pins.push({ spec: fromSettings.trim(), source: 'package.json', versionOnly: true });
  }
  const fromPackage = packageJsonSpec(pkg);
  if (fromPackage) pins.push({ spec: fromPackage, source: 'package.json' });
  const recorded = readJson(join(dir, '.somewhere.json'))?.[PIN_FILE_KEY];
  if (typeof recorded === 'string' && recorded.trim()) pins.push({ spec: recorded.trim(), source: '.somewhere.json' });
  return pins;
}

/** The pin that governs this folder, or null when it records none (or one that
 *  is not a version or range, such as a tag or a file: path). */
export function readProjectPin(dir: string): ProjectPin | null {
  const pin = readProjectPins(dir)[0];
  return pin && semver.validRange(pin.spec) ? pin : null;
}

export function pinSatisfied(pin: ProjectPin, version: string): boolean {
  return semver.valid(version) !== null && semver.satisfies(version, pin.spec, { includePrerelease: true });
}

/** The CLI installed in this folder's node_modules, when it satisfies the pin
 *  and is not the one already running: the command is handed to it. */
export function installedPinnedCli(dir: string, pin: ProjectPin, running: string): { version: string; bin: string } | null {
  const root = join(dir, 'node_modules', ...CLI_PACKAGE_NAME.split('/'));
  const pkg = readJson(join(root, 'package.json'));
  const version = typeof pkg?.version === 'string' ? pkg.version : null;
  if (!version || version === running || !pinSatisfied(pin, version)) return null;
  const binField = pkg?.bin;
  const rel = typeof binField === 'string'
    ? binField
    : binField && typeof binField === 'object' ? (binField as Record<string, unknown>).somewhere : null;
  if (typeof rel !== 'string') return null;
  const bin = join(root, rel);
  return existsSync(bin) ? { version, bin } : null;
}

/** The one line a folder pinned to another CLI version prints, on stderr, or null when there is
 *  nothing to do: the command is handed to the project's own installed CLI and the running one is
 *  not newer (an older global CLI in a pinned project is the pin working as intended). */
export function pinNotice(pin: ProjectPin, running: string, delegatedTo: string | null): string | null {
  const head = `This project is pinned to somewhere CLI ${pin.spec} (${pin.source})`;
  const newer = semver.valid(running) !== null && semver.gtr(running, pin.spec, { includePrerelease: true });
  const move = `Run \`${cliInvocation()} upgrade\` to move the project to ${running}.`;
  if (delegatedTo) {
    return newer ? `${head}; running its installed ${delegatedTo}, not ${running}. ${move}` : null;
  }
  if (newer) return `${head}; you are running ${running}. ${move}`;
  const exact = semver.valid(pin.spec) ? pin.spec : semver.minVersion(pin.spec)?.version ?? pin.spec;
  return `${head}; you are running ${running}, which is older. `
    + (pin.source === 'package.json' && !pin.versionOnly ? 'Run `npm install` here, or use ' : 'Use ')
    + `\`npx -y ${CLI_PACKAGE_NAME}@${exact} <command>\`.`;
}

/** Commands that never follow a pin: they create, inspect or move it. */
const PIN_EXEMPT = new Set(['upgrade', 'update', 'init', '--version', '-V']);

/** Set on a command handed to the project's installed CLI, so it runs as is. */
export const PINNED_CHILD_ENV = 'SOMEWHERE_PINNED_CLI';

export interface PinDecision {
  notice: string | null;
  /** The installed pinned CLI's entrypoint to hand this command to. */
  delegate: string | null;
  delegateVersion?: string;
}

export function decidePin(dir: string, running: string, argv: string[], env: NodeJS.ProcessEnv): PinDecision {
  const none = { notice: null, delegate: null };
  if (env[PINNED_CHILD_ENV] === '1' || PIN_EXEMPT.has(argv[2] ?? '')) return none;
  const pin = readProjectPin(dir);
  if (!pin || pinSatisfied(pin, running)) return none;
  // Temporary credentials are shared across folders. Use the running CLI's
  // merge-aware login so an older starter pin cannot strand those projects.
  if (argv[2] === 'login' && loadConfig()?.temporary) return none;
  const installed = installedPinnedCli(dir, pin, running);
  if (pin.versionOnly) {
    if (installed) return { notice: pinNotice(pin, running, installed.version), delegate: installed.bin };
    const version = semver.valid(pin.spec);
    if (version) {
      return { notice: `This project is pinned to somewhere CLI ${version}. Running it through npm’s cache. Run \`${cliInvocation()} upgrade\` to move the pin.`,
        delegate: null, delegateVersion: version };
    }
  }
  if (argv[2] === 'deploy' && installed && semver.valid(running) && semver.lt(installed.version, running)) {
    return {
      notice: `This project is pinned to somewhere CLI ${pin.spec} (${pin.source}); deploy is using the running CLI ${running}.`,
      delegate: null,
    };
  }
  return { notice: pinNotice(pin, running, installed?.version ?? null), delegate: installed?.bin ?? null };
}

/** The npx invocation for a pinned version. `logsDir` gives npm its own log folder for this run, so a failed
 *  version lookup can be told apart from the pinned CLI's own failure (npmVersionNotFound). `offline: false`
 *  drops --prefer-offline, so npm refreshes a cached version list that predates the pin. */
export function pinnedNpx(version: string, options: { offline?: boolean; logsDir?: string } = {}): { command: string; args: string[] } | null {
  const args = ['--yes', ...(options.offline === false ? [] : ['--prefer-offline']), '--ignore-scripts',
    ...(options.logsDir ? [`--logs-dir=${options.logsDir}`] : []), `${CLI_PACKAGE_NAME}@${version}`];
  if (process.platform !== 'win32') return { command: 'npx', args };
  const besideNode = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  const besideNpm = process.env.npm_execpath?.endsWith('npm-cli.js')
    ? join(dirname(process.env.npm_execpath), 'npx-cli.js')
    : besideNode;
  const entry = [besideNpm, besideNode].find(path => existsSync(path));
  return entry ? { command: process.execPath, args: [entry, ...args] } : null;
}

function npmLogs(logsDir: string): string[] {
  try {
    return readdirSync(logsDir).map(name => readFileSync(join(logsDir, name), 'utf8'));
  } catch {
    return [];
  }
}

/** True when npm itself failed and its error message points the user at this folder's log.
 *  npm logs every run; a pinned CLI failing on its own adds no npm error lines. */
export function npmReportedError(logsDir: string): boolean {
  return npmLogs(logsDir).some(log => /^\d+ error /m.test(log));
}

/** True when npm's own log for the run says it found no matching version of the pinned CLI (ETARGET).
 *  Nothing ran then, so running again is safe. */
export function npmVersionNotFound(logsDir: string, version: string): boolean {
  const missing = `No matching version found for ${CLI_PACKAGE_NAME}@${version}.`;
  return npmLogs(logsDir).some(log => /\berror code ETARGET\b/.test(log) && log.includes(missing));
}

function repairStarterReact(json: Record<string, unknown>, from: string): boolean {
  if (from !== '0.38.123' && from !== '0.38.124') return false;
  const deps = json.dependencies as Record<string, unknown> | undefined;
  const optional = json.optionalDependencies as Record<string, unknown> | undefined;
  if (deps?.['@somewhere-cloud/sdk'] !== '0.14.2' || deps.react !== undefined
      || deps['react-dom'] !== undefined || optional?.react !== '19.2.7'
      || optional['react-dom'] !== '19.2.7') return false;
  deps.react = optional.react;
  deps['react-dom'] = optional['react-dom'];
  delete optional.react;
  delete optional['react-dom'];
  if (Object.keys(optional).length === 0) delete json.optionalDependencies;
  return true;
}

/** Write `version` into every place this folder records a pin. */
export function writeProjectPins(dir: string, pins: ProjectPin[], version: string): { updated: PinSource[]; repairedStarter: boolean } {
  const updated: PinSource[] = [];
  let repairedStarter = false;
  for (const pin of pins) {
    const path = join(dir, pin.source);
    const raw = readFileSync(path, 'utf8');
    const json = JSON.parse(raw) as Record<string, unknown>;
    if (pin.versionOnly) {
      repairedStarter = repairStarterReact(json, pin.spec);
      (json.somewhere as Record<string, unknown>)[PIN_FILE_KEY] = version;
    } else if (pin.source === 'package.json') {
      for (const section of ['devDependencies', 'dependencies']) {
        const deps = json[section] as Record<string, unknown> | undefined;
        if (deps && typeof deps === 'object' && typeof deps[CLI_PACKAGE_NAME] === 'string') deps[CLI_PACKAGE_NAME] = version;
      }
    } else {
      json[PIN_FILE_KEY] = version;
    }
    const indent = /^\{\s*\n(\s+)/.exec(raw)?.[1] ?? '  ';
    writeFileSync(path, JSON.stringify(json, null, indent) + '\n');
    if (!updated.includes(pin.source)) updated.push(pin.source);
  }
  return { updated, repairedStarter };
}

/** Record this CLI in a linked folder that records no version yet: the first
 *  deploy pins the project. Only .somewhere.json is written. */
export function recordPinIfMissing(dir: string, version: string): boolean {
  if (!semver.valid(version) || readProjectPins(dir).length) return false;
  const path = join(dir, '.somewhere.json');
  const config = readJson(path);
  if (!config) return false;
  config[PIN_FILE_KEY] = version;
  writeFileSync(path, JSON.stringify(config, null, 2) + '\n');
  return true;
}

export interface ChangelogEntry {
  version: string;
  body: string;
}

/** This CLI's own CHANGELOG.md, shipped in the package. */
export function readBundledChangelog(): string {
  return readFileSync(join(CLI_PACKAGE_ROOT, 'CHANGELOG.md'), 'utf8');
}

/** The `## x.y.z` sections above `from` up to and including `to`, newest first. */
export function changelogBetween(markdown: string, from: string, to: string): ChangelogEntry[] {
  const entries: ChangelogEntry[] = [];
  const parts = markdown.split(/^## /m).slice(1);
  for (const part of parts) {
    const newline = part.indexOf('\n');
    const version = (newline === -1 ? part : part.slice(0, newline)).trim();
    if (!semver.valid(version)) continue;
    if (semver.gt(version, from) && semver.lte(version, to)) {
      entries.push({ version, body: (newline === -1 ? '' : part.slice(newline + 1)).trim() });
    }
  }
  return entries;
}

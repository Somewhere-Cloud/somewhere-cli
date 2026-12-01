import { readdirSync } from 'node:fs';
import * as module from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { requireFixtureCliConfig } from './fixture-cli-config.mjs';

// Every shipped JavaScript entry point runs from the installed tarball.
// Tests of private helpers use the remaining compiled files from the checkout.
const installed = process.env.SOMEWHERE_TEST_PACKED_CLI;
const checkout = fileURLToPath(new URL('../', import.meta.url));
const cliEntries = [checkout, installed].filter(Boolean)
  .flatMap(root => ['bin/somewhere.js', 'dist/index.js'].map(entry => resolve(root, entry)));
const isCliEntry = (path, cwd = process.cwd()) => cliEntries.includes(resolve(cwd, path))
  || /[\\/]node_modules[\\/](?:\.bin[\\/]somewhere|@somewhere-cloud[\\/]cli[\\/]bin[\\/]somewhere\.js)$/.test(path);
const entrypoint = process.argv[1];
if (entrypoint && isCliEntry(entrypoint)) {
  try { requireFixtureCliConfig(process.env); }
  catch (error) { process.stderr.write(error.message + '\n'); process.exit(1); }
}
if (installed && process.env.NODE_TEST_CONTEXT && (!entrypoint || !isCliEntry(entrypoint))) {
  // Test fixtures sometimes replace the entire child environment. Validate the
  // launch here too, before a child can omit the loader in NODE_OPTIONS.
  const childProcess = module.createRequire(import.meta.url)('node:child_process');
  const guarded = launch => function (command, args, ...rest) {
    const options = Array.isArray(args) ? rest[0] : args;
    const cwd = options?.cwd instanceof URL ? fileURLToPath(options.cwd) : options?.cwd;
    const cli = isCliEntry(command, cwd) || /(?:^|[\\/])somewhere(?:\.cmd)?$/.test(command)
      || (Array.isArray(args) && args.some(arg => typeof arg === 'string' && isCliEntry(arg, cwd)));
    if (cli) requireFixtureCliConfig(options?.env ?? process.env);
    return launch.call(this, command, args, ...rest);
  };
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
    const launch = childProcess[name];
    const wrapped = guarded(launch);
    if (launch[promisify.custom]) {
      Object.defineProperty(wrapped, promisify.custom, { value: guarded(launch[promisify.custom]) });
    }
    childProcess[name] = wrapped;
  }
  module.syncBuiltinESMExports();
}
if (installed && typeof module.registerHooks === 'function') {
  const entries = readdirSync(installed, { recursive: true })
    .filter(entry => /\.[cm]?js$/.test(entry));
  const urls = new Map(entries.map(entry => [
    pathToFileURL(join(checkout, entry)).href,
    pathToFileURL(join(installed, entry)).href,
  ]));
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      const packed = urls.get(resolved.url);
      return packed ? { ...resolved, url: packed } : resolved;
    },
  });
}

import { cliInvocation } from './cli-invocation.js';

const SHELL_SAFE = /^[A-Za-z0-9@%_+=:,./-]+$/;

/** One argument as the shell needs it: plain when safe, otherwise single-quoted. */
export function shellQuote(arg: string): string {
  return SHELL_SAFE.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** The command the person just ran, as one line they can copy, with `extra` (a placeholder such as
 *  `--project <slug-or-id>`) appended as written. */
export function rerunCommand(args: string[] = process.argv.slice(2), extra = ''): string {
  return [cliInvocation(), ...args.map(shellQuote), ...(extra ? [extra] : [])].join(' ');
}

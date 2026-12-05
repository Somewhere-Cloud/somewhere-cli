/**
 * After a test kit's summary line (openTestApp's app.done(), openAppTest's app.finish()) the script ends
 * (tsk_68b0c27e). The kit closes what it opened itself; what keeps a finished script alive is something the
 * script opened and left open, usually its own Playwright browser. This waits a short moment without keeping
 * the process alive itself, so a script that ends normally is never touched; if the process is still alive
 * then, it says why in one line and exits with the code the kit already set.
 */

/** A finished script exits within milliseconds of the summary line: measured 0-2 ms on a live app and a
 *  preview, with the kit's own browser and with cleanup left unconfirmed (CLI 0.38.204, Dec 5 2026). A little
 *  over a second leaves room for a slow write after it and no more. */
export const FINISHED_SCRIPT_GRACE_MS = 1500;

let armed = false;

/** `call`: the kit call that printed the summary, named in the line. */
export function endFinishedScript(call: 'app.done()' | 'app.finish()', graceMs = FINISHED_SCRIPT_GRACE_MS): void {
  if (armed) return;
  armed = true;
  setTimeout(() => {
    process.stderr.write('The test finished, but something the script opened is still open, so the process would not end: '
      + 'usually a Playwright browser the script launched. Close it (await browser.close()) before ' + call + '. Ending the process now.\n');
    process.exit(process.exitCode ?? 0);
  }, graceMs).unref();
}

import type { InboxMessage } from './test-identities.js';
import { rememberSecrets } from './test-diagnostics.js';

export const CODE_WAIT_MS = 25_000;

/** The newest verification code in the messages `read` returns that `isNew` keeps, waiting up to `waitMs` for one.
 *  `read(since, ms)` is one long-poll of the test inbox for messages newer than `since`. Each read moves `since`
 *  past every message it saw, so a message without a code (a welcome email) does not end the next wait.
 *  It only reads: it never signs in, verifies or uses up a code, so it returns the same code until a newer one. */
export async function newestCode(
  read: (since: number, ms: number) => Promise<InboxMessage[]>,
  isNew: (message: InboxMessage) => boolean,
  since: number,
  failure: () => string,
  waitMs = CODE_WAIT_MS,
): Promise<string> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const fresh = (await read(since, Math.min(10_000, Math.max(1_000, deadline - Date.now())))).filter(isNew);
    const [newest] = fresh.filter(message => message.verification_code)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    if (newest?.verification_code) { rememberSecrets(newest.verification_code); return newest.verification_code; }
    since = Math.max(since, ...fresh.map(message => Date.parse(message.created_at)));
    if (Date.now() >= deadline) throw new Error(failure());
  }
}

/**
 * A refusal that left the new version live.
 *
 * Some failures happen after the platform switched production to the new
 * version: its page rendered blank and the automatic switch back was not
 * allowed (409 AUTO_ROLLBACK_BLOCKED, data.live true), or the post-live blank
 * check could not roll it back (DEPLOY_BLANK_PAGE with POSTVERIFY_ROLLBACK_BLOCKED
 * or POSTVERIFY_RECOVERY_FAILED). The platform names the release it published
 * (data.release_id) and the one serving now (data.active_release_id): when they
 * are the same, this version is live, whatever the code. The CLI then says so,
 * and a deploy records that release as the folder's base so the corrected
 * deploy the message asks for is admitted without --force.
 */
import { CliApiError } from './client.js';

export interface LiveRefusal {
  code: string;
  releaseId: string;
  /** The live version number when the platform stated it. */
  version: number | null;
}

/** The live release a refusal left behind, or null when it left production as it was (or did not say). */
export function liveRefusal(err: unknown): LiveRefusal | null {
  if (!(err instanceof CliApiError) || !err.data || typeof err.data !== 'object') return null;
  const data = err.data;
  const releaseId = typeof data.release_id === 'string' && data.release_id ? data.release_id : null;
  if (!releaseId) return null;
  const active = typeof data.active_release_id === 'string' && data.active_release_id ? data.active_release_id : null;
  // The pointer is the authority: a refusal is live only when production serves this very release.
  if (active !== releaseId) return null;
  return { code: err.code, releaseId, version: typeof data.version === 'number' ? data.version : null };
}

/**
 * The codes that mean this version failed its post-live check and could not be switched back: its page rendered
 * blank, or the switch back was refused (AUTO_ROLLBACK_BLOCKED, DEPLOY_BLANK_PAGE and its post-verify codes).
 * Every other live refusal did not fail a check: the publication is still finishing
 * (EXEC_CONTROL_PUBLICATION_PENDING), the deploy record could not be saved (RELEASE_NATIVE_RECOVERY_FAILED), or the
 * outcome is unknown (GROUPS_POLICY_TRANSITION_UNRESOLVED). Its platform message says what is true and what to do,
 * so it is printed as written.
 */
const FAILED_CHECK_CODES = new Set(['AUTO_ROLLBACK_BLOCKED', 'DEPLOY_BLANK_PAGE', 'POSTVERIFY_ROLLBACK_BLOCKED', 'POSTVERIFY_RECOVERY_FAILED']);

/** The spinner's one-line headline for a live refusal. */
export function liveRefusalHeadline(code: string): string {
  return FAILED_CHECK_CODES.has(code) ? 'Live, but this version failed its check' : 'Live, not yet confirmed';
}

/**
 * The plain statement for a live refusal. The platform's own message already says it when it begins with
 * "This version is live", or when the code is not a failed check; a failed check's other message is the
 * reason, framed so it never reads as "nothing happened".
 */
export function formatLiveRefusalMessage(message: string, code: string): string {
  const text = message.trim();
  if (!FAILED_CHECK_CODES.has(code) || /^This version is live\b/.test(text)) return text;
  const nextStep = /\bDeploy a (corrected|working) version\b|\bA deploy of a working version\b/i.test(text)
    ? '' : ' Deploy a corrected version to replace it.';
  return `This version is live, but it failed its check and could not be switched back automatically: ${text}${nextStep}`;
}

/**
 * A first deploy can go live while a service it needs is still being set up (today: the app's sign-in store). The
 * platform answers 503 EXEC_CONTROL_PUBLICATION_PENDING with data.live true and data.publication 'pending', and the
 * CLI confirms it for its retry window first. When the window ends still pending, the version is live and the rest
 * finishes on its own: that is a success, not a failed check. data.pending ({ stage, reason }) names what is still
 * finishing when the answer carries it; without it, or with another reason, the line is generic.
 */
export function publicationStillFinishing(err: unknown): { reason: string | null; pending: Record<string, unknown> | null } | null {
  if (!(err instanceof CliApiError) || err.code !== 'EXEC_CONTROL_PUBLICATION_PENDING') return null;
  const data = err.data;
  if (!data || typeof data !== 'object' || data.live !== true || data.publication !== 'pending') return null;
  const pending = data.pending && typeof data.pending === 'object' ? data.pending as Record<string, unknown> : null;
  return { reason: typeof pending?.reason === 'string' && pending.reason ? pending.reason : null, pending };
}

/** The line for a live version whose setup is still finishing, worded by the platform's reason when it gave one. */
export function formatPublicationStillFinishing(version: number | null, reason: string | null): string {
  const live = version !== null ? `v${version} is live` : 'This version is live';
  return reason === 'AUTH_STORE_READINESS_PENDING'
    ? `${live}. Sign-in is still being set up and finishes on its own; nothing needs to be deployed again.`
    : `${live}. It is still finishing setup, which completes on its own; nothing needs to be deployed again.`;
}

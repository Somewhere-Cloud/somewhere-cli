import type { ApiClient } from './client.js';

/** Bound on the prestart request; it answers at once, so this only caps a stalled connection. */
const DEPLOY_PRESTART_TIMEOUT_MS = 5_000;

/**
 * Prestart (, root decision 2026-11-04): ask the platform to start this project's compile container
 * now, so a cold one boots while the files are packed and uploaded instead of after the upload arrives. The
 * platform holds an instance it starts only until the deploy's compile (at most a minute) and only renews a warm
 * one. Sent once and never awaited or retried. Every outcome is ignored, including an older platform's 404 and a
 * refusal, which the deploy itself then reports. It never refreshes the login: the deploy's own calls do that.
 */
export function startDeployPrestart(client: ApiClient, projectId: string): () => void {
  const abandon = new AbortController();
  client.call('POST', '/deploy/prestart', { project_id: projectId }, undefined, {
    timeoutMs: DEPLOY_PRESTART_TIMEOUT_MS, refresh: false, signal: abandon.signal,
  }).catch(() => undefined);
  // Once the deploy request has its answer the prestart has no purpose left; abandoning it keeps a stalled one
  // from holding the process open.
  return () => abandon.abort();
}

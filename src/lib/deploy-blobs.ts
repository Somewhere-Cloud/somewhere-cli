import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { retryAfterMs } from './poll-delay.js';
import { ApiClient, CliApiError, LONG_CALL_TIMEOUT_MS } from './client.js';

const GRANTED_PARALLEL_UPLOADS = 32;
const LEGACY_PARALLEL_UPLOADS = 8;
const UPLOAD_ATTEMPTS = 3;

export async function uploadDeployBlobs(
  client: ApiClient,
  dir: string,
  projectId: string,
  paths: Map<string, number>,
  hashes: Record<string, string>,
): Promise<{ blobFiles: Record<string, string>; checkMs: number; uploadMs: number }> {
  const files = new Map<string, { sha256: string; size: number; path: string }>();
  for (const [path, size] of paths) {
    const sha256 = hashes[path];
    files.set(sha256, { sha256, size, path });
  }
  process.stderr.write(`Checking ${paths.size} static files...\n`);
  const checkStarted = performance.now();
  const { missing, upload_grant: grant } = await client.call<{
    missing: string[];
    upload_grant?: { project_id: string; proofs: Record<string, string> };
  }>('POST', '/deploy/blobs/check', {
    project_id: projectId,
    upload_grants: true,
    files: [...files.values()].map(({ sha256, size }) => ({ sha256, size })),
  }, undefined, { timeoutMs: LONG_CALL_TIMEOUT_MS });
  const checkMs = performance.now() - checkStarted;
  process.stderr.write(`Uploading ${missing.length} of ${files.size} distinct static files.\n`);

  const uploadStarted = performance.now();
  const queue = missing.map(sha256 => {
    const file = files.get(sha256);
    if (!file || (grant && !grant.proofs[sha256])) {
      throw new Error('The upload check returned an unexpected file or grant. Nothing was published.');
    }
    return file;
  });
  const query = new URLSearchParams({ project_id: grant?.project_id ?? projectId });
  const failures: Array<{ path: string; error: CliApiError }> = [];
  let next = 0;
  let concurrency = grant ? GRANTED_PARALLEL_UPLOADS : LEGACY_PARALLEL_UPLOADS;
  let active = 0;
  let transientFailures = 0;
  let waiters: Array<() => void> = [];

  async function send(file: typeof queue[number]): Promise<void> {
    while (active >= concurrency) await new Promise<void>(resolve => waiters.push(resolve));
    active++;
    try {
      const response = await client.callStream('PUT', `/deploy/blobs/${file.sha256}?${query}`,
        () => createReadStream(join(dir, file.path)), {
          headers: {
            'Content-Type': 'application/octet-stream', 'Content-Length': String(file.size),
            ...(grant ? { 'x-sw-deploy-upload-grant': grant.proofs[file.sha256] } : {}),
          },
          replayableBody: true,
          timeoutMs: LONG_CALL_TIMEOUT_MS,
        });
      const answer = await response.json().catch(() => null) as { ok?: boolean; error?: string; message?: string; retry_after_ms?: number } | null;
      if (!response.ok || answer?.ok !== true) {
        throw new CliApiError(answer?.error ?? (response.ok ? 'NETWORK_ERROR' : 'BLOB_UPLOAD_FAILED'),
          answer?.message ?? `Upload returned HTTP ${response.status}.`, response.status, undefined, undefined, {
            retryAfterMs: Math.max(retryAfterMs(response.headers.get('retry-after')) ?? 0, answer?.retry_after_ms ?? 0),
          });
      }
    } finally {
      active--;
      const waiting = waiters;
      waiters = [];
      for (const wake of waiting) wake();
    }
  }

  await Promise.all(Array.from({ length: Math.min(queue.length, concurrency) }, async () => {
    while (next < queue.length && !failures.length) {
      const file = queue[next++];
      for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt++) {
        try {
          await send(file);
          break;
        } catch (cause) {
          const error = cause instanceof CliApiError ? cause : new CliApiError('BLOB_UPLOAD_FAILED', String(cause), 0);
          const retryable = [429, 503].includes(error.statusCode) || ['NETWORK_ERROR', 'TIMEOUT', 'SERVER_SLOW'].includes(error.code);
          if (retryable && ++transientFailures >= 2 && concurrency > 4) {
            concurrency = Math.max(4, Math.floor(concurrency / 2));
            transientFailures = 0;
          }
          if (!retryable || attempt === UPLOAD_ATTEMPTS) {
            failures.push({ path: file.path, error });
            break;
          }
          await delay(Math.min(5_000, Math.max(200 * 2 ** (attempt - 1) + Math.random() * 100, error.meta.retryAfterMs ?? 0)));
        }
      }
    }
  }));
  if (failures.length) {
    const { error } = failures[0];
    const detail = failures.map(failure => `"${failure.path}": ${failure.error.message}`).join('\n');
    const remaining = next < queue.length ? ` ${queue.length - next} more files were held back.` : '';
    throw new CliApiError(error.code, `Could not upload static files. Nothing was published.${remaining}\n${detail}`, error.statusCode);
  }
  const uploadMs = performance.now() - uploadStarted;
  const blobFiles = Object.fromEntries([...paths.keys()].map(path => [path, `sha256:${hashes[path]}`]));
  return { blobFiles, checkMs, uploadMs };
}

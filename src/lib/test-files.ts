type Scope = Record<string, string | number>;

/** A collection's via key (team_id, …) goes beside the options, as in the browser's
 *  files.<name>.list({ team_id }), or under scope; scope wins when both name it. */
export type FilesRequest =
  | { operation: 'upload'; file: Blob; name?: string; contentType?: string; scope?: Scope; [via: string]: unknown }
  | { operation: 'list'; limit?: number; cursor?: string; scope?: Scope; [via: string]: unknown }
  | { operation: 'url' | 'delete'; id: string }
  | { operation: 'shareLink'; id: string; expiresIn?: number };

const FILES_OPTIONS = new Set(['operation', 'file', 'name', 'contentType', 'limit', 'cursor', 'scope']);

/** The parent row a list or upload names: top-level via keys, then scope over them. */
export function filesScope(request: Record<string, unknown>): Record<string, unknown> {
  const top = Object.entries(request).filter(([key, value]) => !FILES_OPTIONS.has(key) && value !== undefined);
  return { ...Object.fromEntries(top), ...(request.scope as Scope | undefined) };
}

export interface UploadLink {
  id: string;
  name?: string;
  url: string;
  multipart_url: string;
  /** A public collection's /storage address (the encoded stored path); null for a private collection. */
  public_url?: string | null;
}

/** The address an uploaded file is answered with, read from the upload answer's public_url: a public
 *  collection's /storage address, or the signed-in door (`door`) when public_url is null. An answer
 *  without public_url fails before any bytes are sent, since the platform always answers it. */
export function uploadedFileAddress(link: UploadLink, collection: string, door: string): string {
  if (link.public_url === undefined) {
    throw new Error('The upload answer has no public_url, so the test library cannot tell whether ' + collection + ' is public. The file was not uploaded.');
  }
  return link.public_url ?? door;
}

interface MultipartTransfer {
  part_size: number;
  part_count: number;
  parts_url: string;
  complete_url: string;
  abort_url: string;
}

// The file door returns signed transfer URLs. Send only the file bytes or
// transfer metadata to them. The app's cookies stay on the app's own origin.
function transfer(url: string, init: RequestInit): Promise<Response> {
  if (new URL(url).protocol !== 'https:') throw new Error('Expected an HTTPS file transfer URL.');
  return fetch(url, { ...init, credentials: 'omit', redirect: 'error' });
}

export async function transferTestFile(link: UploadLink, file: Blob, type: string, singleRequestMaxBytes: number): Promise<Response> {
  if (file.size <= singleRequestMaxBytes) {
    return transfer(link.url, { method: 'PUT', headers: { 'Content-Type': type }, body: file });
  }
  const start = await transfer(link.multipart_url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ size_bytes: file.size, content_type: type }),
  });
  if (!start.ok) return start;
  const { data } = await start.json() as { data: MultipartTransfer };
  const abort = async () => {
    await transfer(data.abort_url, { method: 'DELETE' }).catch(() => {});
  };
  try {
    for (let n = 1; n <= data.part_count; n++) {
      const from = (n - 1) * data.part_size;
      const part = await transfer(data.parts_url + '/' + n, {
        method: 'PUT', body: file.slice(from, from + data.part_size),
      });
      if (!part.ok) {
        await abort();
        return part;
      }
      await part.body?.cancel();
    }
    return await transfer(data.complete_url, { method: 'POST' });
  } catch (error) {
    await abort();
    throw error;
  }
}

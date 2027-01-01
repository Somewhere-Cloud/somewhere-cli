import { ApiClient } from './client.js';
import { productionOrigin } from './test-identities.js';
import { span } from './test-timeline.js';
import { TEST_PREVIEW_ENV } from './test-preview-env.js';

/** `releaseId`: the live release (production) or the preview's candidate (preview). A preview target
 *  names its preview session; it never carries a credential (it is passed to the test process in
 *  SW_TEST_TARGET, which is not a secret). `uniqueIds`: the live release's tables whose `id` cannot repeat. */
export interface TestTarget { projectId: string; origin: string; host: string; releaseId: string; contractDigest: string | null; environment?: 'production' | 'preview'; previewSessionId?: string; uniqueIds?: string[] }

interface DeclaredTable { name: string; columns: { name: string; helper: string; unique?: boolean }[]; uniques?: string[][] }
interface AccessMap {
  release: { id: string };
  browser_data: { contract_digest: string | null };
  app_description?: { data?: { declaration?: { value?: { tables?: DeclaredTable[] } | null } } };
}
/** The tables db/schema.ts declares with an `id` that is id() or unique. A table that is not named here may hold one id twice. */
const tablesWithUniqueId = (map: AccessMap): string[] => (map.app_description?.data?.declaration?.value?.tables ?? [])
  .filter(({ columns, uniques }) => columns.some(({ name, helper, unique }) => name === 'id' && (helper === 'id' || unique === true))
    || uniques?.some((group) => group.length === 1 && group[0] === 'id'))
  .map(({ name }) => name);

/** `onOrigin` is called as soon as the app's origin is known, before the access map arrives. */
export async function loadTestTarget(client: ApiClient, projectId: string, onOrigin?: (origin: string) => void): Promise<TestTarget> {
  const [urls, map] = await Promise.all([
    span('target:urls', {}, () => client.call<{ prod_fallback: string }>('GET', `/projects/${encodeURIComponent(projectId)}/urls`)).then(urls => { onOrigin?.(productionOrigin(urls.prod_fallback).origin); return urls; }),
    span('target:access-map', {}, () => client.call<AccessMap>('GET', '/db/access-map', undefined, { project_id: projectId })),
  ]);
  return { projectId, ...productionOrigin(urls.prod_fallback), releaseId: map.release.id, contractDigest: map.browser_data.contract_digest, uniqueIds: tablesWithUniqueId(map) };
}
const passedTarget = () => (process.env.SW_TEST_TARGET ? JSON.parse(process.env.SW_TEST_TARGET) as TestTarget : null);
/** The run's target as the Playwright runner passed it, or null. */
export function pinnedTarget(projectId: string): TestTarget | null {
  const target = passedTarget();
  if (target && target.projectId !== projectId) throw new Error('Test target belongs to a different project');
  return target;
}
/** The one answer to "is this a preview run?", for every test helper: started with somewhere test --preview, which marks
 *  its scripts (SOMEWHERE_TEST_PREVIEW=1) and passes Playwright its preview (`pinned`). Null when it is not. */
export function previewRun(projectId: string): { pinned: TestTarget | null } | null {
  const pinned = passedTarget()?.environment === 'preview' ? pinnedTarget(projectId) : null;
  return pinned || process.env[TEST_PREVIEW_ENV] === '1' ? { pinned } : null;
}
/** Whether a kit opens the preview: in a preview run always (nothing in the script turns it back to the live app),
 *  otherwise when the script asks. `call`: the function the script called. */
export function choosePreview(projectId: string, asked: boolean | string | undefined, call: string): { preview: boolean; pinned: TestTarget | null } {
  const run = previewRun(projectId);
  if (run && asked === false) throw new Error(`This run was started with somewhere test --preview, so ${call}({ preview: false }) would test the live app. Run without --preview to test the live app.`);
  return { preview: Boolean(run) || (asked !== undefined && asked !== false), pinned: run?.pinned ?? null };
}
export async function fixtureTestTarget(client: ApiClient, projectId: string): Promise<TestTarget> {
  return pinnedTarget(projectId) ?? loadTestTarget(client, projectId);
}

/** The release serving the app now (the same id the access map names), from the light URLs read. */
export async function liveReleaseId(client: ApiClient, projectId: string): Promise<string> {
  const urls = await client.call<{ active_release_id?: string | null }>('GET', `/projects/${encodeURIComponent(projectId)}/urls`);
  if (!urls.active_release_id) throw new Error('The project has no live release');
  return urls.active_release_id;
}

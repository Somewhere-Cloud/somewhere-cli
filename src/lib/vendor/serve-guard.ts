





export function isSecurityReviewArtifactPath(filePath: string): boolean {
  const f = filePath.replace(/^\/+/, '');
  return f === '_security-reviews' || f.startsWith('_security-reviews/');
}

function decodePathForInspection(path: string): string {
  try { return decodeURIComponent(path); } catch { return path; }
}


export function isDatabaseFilePath(path: string): boolean {
  const suffix = /\.(?:sql|sqlite|sqlite3|db|dump|prisma)$/i;
  return suffix.test(path) || suffix.test(decodePathForInspection(path));
}


export function isRootDatabaseProjectPath(sourcePath: string): boolean {
  return /^(?:supabase|prisma)\//i.test(decodePathForInspection(sourcePath));
}




export function isBlockedStaticPath(filePath: string): boolean {
  const f = filePath.replace(/^\/+/, '');
  return isDatabaseFilePath(f) || isSecurityReviewArtifactPath(f) || /(^|\/)_source\//.test(f) ||
    /(^|\/)_internal\//.test(f) || isPublicBuildInput(f);
}















export const TEST_TOOL_ARTIFACT_DIRS: readonly string[] = [
  'tests', '__tests__', 'e2e', 'playwright-report', 'test-results', '.playwright-mcp', 'cypress', 'coverage',
];
const TEST_TOOL_ARTIFACT_DIR_SET = new Set(TEST_TOOL_ARTIFACT_DIRS);



export function isTestToolArtifactPath(filePath: string): boolean {
  const segments = filePath.replace(/\\/g, '/').split('/');
  segments.pop();
  return segments.some((segment) => TEST_TOOL_ARTIFACT_DIR_SET.has(segment.toLowerCase()));
}









export function isPrivateProjectInputPath(sourcePath: string): boolean {
  return /^(?:somewhere\.auth\.json|(?:checks|flows)\/[^/]+\.json)$/.test(sourcePath);
}


















export const PLATFORM_GENERATED_SERVED_PREFIXES = ['_screenshots/', '_descriptions/', '_architecture/'] as const;




export function isPlatformGeneratedServedPath(filePath: string): boolean {
  const f = filePath.replace(/^\/+/, '');
  return PLATFORM_GENERATED_SERVED_PREFIXES.some((p) => f.startsWith(p));
}




































export const NON_PROD_SLOT_PREFIXES = ['dev/', 'prod-prev/', 'versions/', 'fs/'] as const;



const DEV_VERSION_SNAPSHOT_RE = /^dev-v\d+\//;



export function isNonProdSlotPath(filePath: string): boolean {
  const f = filePath.replace(/^\/+/, '');
  return NON_PROD_SLOT_PREFIXES.some((p) => f.startsWith(p)) || DEV_VERSION_SNAPSHOT_RE.test(f);
}






export function isRawSourceLeak(filePath: string, contentType: string | undefined): boolean {
  if (!/\.(ts|tsx|mts|cts)$/i.test(filePath.replace(/^\/+/, ''))) return false;
  const ct = (contentType || '').toLowerCase();
  return !ct.includes('javascript') && !ct.includes('ecmascript');
}










export function isPublicBuildInput(path: string): boolean {
  const base = (path.split('/').pop() || '').toLowerCase();
  return /^(package(-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|(ts|js)config(\.[\w-]+)?\.json)$/.test(base);
}

























export function isFunctionRoutePath(pathname: string): boolean {
  return pathname.startsWith('/api/') || pathname === '/api' ||
    pathname.startsWith('/_lib/') || pathname === '/_lib';
}







export function functionNotFoundBody(pathname: string): string {
  return JSON.stringify({
    ok: false,
    error: 'FUNCTION_NOT_FOUND',
    message: 'No function registered at ' + pathname,
  });
}

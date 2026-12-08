export interface CliConfig {
  token: string;
  /** Long-lived (30-day) cli-pair refresh token (smtr_…). When present, the
   *  API client swaps the access key on a 401 API_KEY_EXPIRED via
   *  POST /v1/keys/cli-pair/refresh instead of forcing a manual re-login
   *. Absent for login flows that don't yet return one. */
  refresh_token?: string;
  /** ISO expiry of a refreshable cli-pair access key. MCP uses this to renew
   *  shortly before expiry, avoiding replay of a request that reached the
   *  auth boundary at the same moment the 24-hour access key expired. */
  access_expires_at?: string;
  user: {
    email: string;
    username: string;
  };
  /** True when `token` is a temporary no-login credential
   *  rather than a real account login. Distinguishes the two so getToken()
   *  can give temp-aware expiry messaging and deploy can reuse/re-mint
   *  instead of ever prompting `somewhere login`. */
  temporary?: boolean;
  /** ISO expiry for a temporary credential, returned by the server. Unused
   *  when `temporary` is not set. */
  temp_expires_at?: string;
  /** Where claiming a temporary workspace happens — printed on every temp
   *  deploy so the dev can convert it into a real account. */
  claim_url?: string;
  /** Proof held only by the originating CLI. The claim link cannot exchange it. */
  claim_handoff?: ClaimCliHandoff;
  /** Kept until the server confirms it cleared the encrypted delivery. */
  claim_handoff_ack?: ClaimCliHandoffAck;
  /** Consent granted to a claim-link agent bearer. The server owns its current app list. */
  claim_access?: ClaimAppAccess;
}

export type ClaimAppAccess = 'new_projects' | 'all_projects';

export interface ClaimCliHandoff {
  project_id: string;
  verifier: string;
  handoff_id?: string;
  expires_at?: string;
}

export interface ClaimCliHandoffAck {
  handoff_id: string;
  verifier: string;
}

export interface ProjectConfig {
  project_id: string;
  name: string;
  subdomain: string;
  /** The app's URL exactly as the platform reported it (deploy response or
   *  GET /projects/:id/urls), for createClient(appUrl, key). Never built from
   *  a slug. Absent when the platform has not reported one. */
  app_url?: string;
  last_deploy?: ProjectDeployState;
  /** The published version this folder's source came from: null for a project
   *  created empty here (genesis), else the release that was pulled or last
   *  deployed. Deploy sends it as base_release_id; the CLI never fetches one. */
  source_base?: SourceBaseState;
  /** Set once the deploy output has explained the publish surface. */
  publish_notice_seen?: boolean;
  /** The CLI version this folder is pinned to when its package.json does not
   *  declare @somewhere-cloud/cli (lib/project-pin.ts, ). */
  cli_version?: string;
}

export interface SourceBaseState {
  project_id: string;
  release_id: string | null;
  at: string;
}

export interface ProjectDeployState {
  project_id: string;
  last_deployed_version: number;
  at: string;
  // The release this machine last put live. The platform enforces deploy
  // staleness on the release-native path via base_release_id (409
  // STALE_RELEASE_BASE), NOT via last_deployed_version — so this is the anchor
  // that actually protects against overwriting a remote MCP/dashboard edit.
  release_id?: string;
}

export interface ApiError {
  ok: false;
  error: string;
  message: string;
  retry?: boolean;
  retry_after_ms?: number;
}

export interface ApiSuccess<T = unknown> {
  ok: true;
  data: T;
}

export type ApiResponse<T = unknown> = ApiSuccess<T> | ApiError;

export type EnvScope = 'all' | 'dev' | 'prod';
export type EnvVisibility = 'server' | 'public';

export interface EnvKey {
  key: string;
  scope: EnvScope;
  visibility: EnvVisibility;
  provider: string | null;
  purpose: string | null;
  server_reference: string;
  browser_reference: string | null;
  browser_guidance: string | null;
  exposure_eligible: boolean;
  browser_exposed: boolean;
  created_at: string;
}

export interface EnvSetResult extends Omit<EnvKey, 'created_at'> {
  project_id: string;
  set: true;
  /** Whether the live app needs a deploy to use this change; left out for a preview-only change. */
  requires_deploy?: boolean;
  warnings?: string[];
}

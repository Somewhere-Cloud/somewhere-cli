import { cliInvocation } from './cli-invocation.js';
/**
 * Device-code login. Same pattern as `npm login` and `gh auth login`.
 *
 *   1. Generate a human-readable XXXX-XXXX code
 *   2. POST it to the platform — server stores it pending
 *   3. Print the URL + code, poll status
 *   4. When the user approves in a browser, the next poll returns the token
 *
 * Why over the localhost-callback flow:
 *   - works over SSH / cloud dev environments
 *   - no port binding, no firewall holes
 *   - browser and terminal can be on different machines
 */
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { arch, hostname, platform, release } from 'node:os';
import type { CliConfig } from '../types.js';
import { getDeviceKeyName } from './device.js';
import { CLI_VERSION } from './version.js';
import { API_BASE_URL } from './client.js';
import { fetchWithProxy as fetch } from './http.js';

// Same host the rest of the CLI talks to (SOMEWHERE_API_URL overrides it for
// staging / a local platform); this flow addresses /v1/auth/* itself.
const API_BASE = API_BASE_URL.replace(/\/v1$/, '');
const POLL_INTERVAL_MS = 1000;

// Skip ambiguous chars (no I, O, 0, 1) — same alphabet the worker validates.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateCode(): string {
  const chars: string[] = [];
  for (let i = 0; i < 8; i++) {
    chars.push(ALPHABET[randomInt(0, ALPHABET.length)]);
  }
  return `${chars.slice(0, 4).join('')}-${chars.slice(4).join('')}`;
}

interface StartResponse {
  ok: true;
  data: { code: string; expires_in: number; approval_url: string };
}

interface StatusPending {
  ok: true;
  data: { status: 'pending' };
}
interface StatusApproved {
  ok: true;
  // refresh_token is optional: the device-code approve flow returns it only
  // once the server mints a cli-pair (refreshable) key for device login.
  // When present, the CLI persists it so it can refresh on a 401 instead of
  // forcing a manual re-login.
  data: {
    status: 'approved';
    token: string;
    email: string;
    refresh_token?: string;
    expires_at?: string;
    /** Present once the platform reports the approved scope. */
    scope?: DeviceSessionScope | null;
    session_id?: string;
    merged_project_count?: number;
    /** What the approval page named this login (null: the lists show the hostname). */
    name?: string | null;
    /** Days unused before this login expires, as the approval page chose it; 0 = never. */
    idle_days?: number;
  };
}
interface StatusExpired {
  ok: true;
  data: { status: 'expired' };
}
/** The account owner clicked Deny in the browser. Distinct from a timeout so
 *  the terminal says what actually happened. */
interface StatusDenied {
  ok: true;
  data: { status: 'denied' };
}
type StatusResponse = StatusPending | StatusApproved | StatusExpired | StatusDenied;

/** What this session may touch, as approved in the browser. null = all projects. */
export interface DeviceSessionScope {
  projects: string[];
}

export interface DeviceLoginCallbacks {
  onPrompt: (info: { code: string; approvalUrl: string; expiresIn: number }) => void;
  onWaiting?: () => void;
}

export class DeviceLoginTimeout extends Error {
  constructor() {
    super(`Login timed out. Run \`${cliInvocation()} login\` to try again.`);
    this.name = 'DeviceLoginTimeout';
  }
}

export class DeviceCodeUnsupported extends Error {
  constructor() {
    super('Device-code endpoint not available on this platform.');
    this.name = 'DeviceCodeUnsupported';
  }
}

export class DeviceLoginDenied extends Error {
  constructor() {
    super(`Sign-in was denied in the browser. Nothing was granted. Run \`${cliInvocation()} login\` again if that was a mistake.`);
    this.name = 'DeviceLoginDenied';
  }
}

/**
 * What the approval page shows the account owner about THIS machine, so they
 * can tell their own VM from someone else's before allowing access. Only
 * facts the CLI can read locally; the platform adds the request's IP and
 * approximate location itself and never trusts these for anything but
 * display.
 */
export interface DeviceClientMeta {
  hostname: string;
  cli_version: string;
  runtime_version: string;
  platform: string;
  arch: string;
}

export function describeThisDevice(): DeviceClientMeta {
  const host = (hostname() || 'unknown').replace(/\.local$/i, '').slice(0, 64);
  return {
    hostname: host,
    cli_version: CLI_VERSION,
    runtime_version: `node ${process.versions.node}`,
    platform: `${platform()} ${release()}`.trim().slice(0, 64),
    arch: arch(),
  };
}

export interface DeviceLoginResult {
  config: CliConfig;
  scope: DeviceSessionScope | null;
  mergedProjectCount?: number;
  /** The login's name and expiry choice from the approval page; absent from an older platform. */
  name?: string | null;
  idleDays?: number;
}

export async function deviceLogin(callbacks: DeviceLoginCallbacks, temporaryToken?: string): Promise<DeviceLoginResult> {
  const code = generateCode();
  const verifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(verifier).digest('hex');
  const deviceName = getDeviceKeyName();

  const startRes = await fetch(`${API_BASE}/v1/auth/device-code`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(temporaryToken ? { Authorization: `Bearer ${temporaryToken}` } : {}),
    },
    body: JSON.stringify({
      code, code_challenge: codeChallenge, device_name: deviceName, client: describeThisDevice(),
      ...(temporaryToken ? { merge_temporary: true } : {}),
    }),
  });

  if (startRes.status === 404) {
    // An unsupported server must not downgrade the credential exchange.
    throw new DeviceCodeUnsupported();
  }
  if (!startRes.ok) {
    if (temporaryToken) {
      // Keep response bodies from credential-bearing requests out of output and capture.
      const reason = startRes.status === 401
        ? `Somewhere could not use this temporary workspace. Run \`${cliInvocation()} claim\` to find its claim link.`
        : `The server refused the request (HTTP ${startRes.status}).`;
      throw new Error(`Could not start sign-in to save temporary projects. ${reason}`);
    }
    const text = await startRes.text();
    // A sandbox proxy that blocks the host answers here too (often 403): name it.
    throw new Error(`Failed to start login: ${new URL(API_BASE).host} answered HTTP ${startRes.status} ${text.slice(0, 200)}. If this shell only allows listed sites (an agent sandbox), add ${new URL(API_BASE).host}, or run \`${cliInvocation()} login\` in your own terminal.`);
  }
  const start = (await startRes.json().catch(() => {
    throw new Error('The server returned an unreadable login registration. Start login again.');
  })) as StartResponse & { data: { verifier_bound?: boolean } };
  if (start.data.verifier_bound !== true) throw new Error('This server does not support secure device redemption. Update the platform before login.');
  const expiresIn = start.data.expires_in;
  if (!Number.isSafeInteger(expiresIn) || expiresIn <= 0) {
    throw new Error('The server did not say when the login code expires. Start login again.');
  }
  const deadline = performance.now() + expiresIn * 1000;
  callbacks.onPrompt({ code, approvalUrl: start.data.approval_url, expiresIn });
  callbacks.onWaiting?.();

  while (performance.now() < deadline) {
    await new Promise((r) => setTimeout(r, Math.min(POLL_INTERVAL_MS, Math.ceil(deadline - performance.now()))));
    if (performance.now() >= deadline) break;
    const pollRes = await fetch(
      `${API_BASE}/v1/auth/device-code/status`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, verifier }) }
    );
    if (!pollRes.ok) {
      throw new Error(`Login delivery could not be confirmed (HTTP ${pollRes.status}). Restart login; this redemption will not be retried.`);
    }
    const status = (await pollRes.json().catch(() => {
      throw new Error('Login delivery could not be confirmed. Restart login; this redemption will not be retried.');
    })) as StatusResponse;
    if (status.data.status === 'expired') {
      throw new DeviceLoginTimeout();
    }
    if (status.data.status === 'denied') {
      throw new DeviceLoginDenied();
    }
    if (status.data.status === 'approved') {
      if (typeof status.data.token !== 'string' || !status.data.token || typeof status.data.email !== 'string') {
        throw new Error('The server did not return a complete login session. Start login again.');
      }
      const config: CliConfig = {
        token: status.data.token,
        user: { email: status.data.email, username: '' },
      };
      if (status.data.refresh_token) config.refresh_token = status.data.refresh_token;
      if (status.data.expires_at) config.access_expires_at = status.data.expires_at;
      return {
        config, scope: status.data.scope ?? null, mergedProjectCount: status.data.merged_project_count,
        name: typeof status.data.name === 'string' ? status.data.name : null,
        idleDays: typeof status.data.idle_days === 'number' ? status.data.idle_days : undefined,
      };
    }
  }
  throw new DeviceLoginTimeout();
}

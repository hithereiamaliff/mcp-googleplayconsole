/**
 * MCP Key Service client (https://mcpkeys.techmavie.digital).
 *
 * Hosted users store their Google Play credentials (a service account key)
 * once in the key portal and get a personal key like `usr_0123...`. This module
 * swaps that usr_ key for the real credentials by calling /internal/resolve.
 * (Copied from mcp-googlesearchconsole; only the field names differ.)
 *
 * Key-service contract (mcp-key-service/src/server.ts):
 *   POST KEY_SERVICE_URL   Authorization: Bearer KEY_SERVICE_TOKEN
 *   body { key: "usr_...", server_id: "google-play-console" }
 *   200 { valid: true, credentials: { play_service_account_json, play_default_package?, play_allow_writes?, ... }, label, connector_id }
 *   401 → the user's key is invalid, revoked or suspended        → invalid_key
 *   403 → THIS server's token is wrong / server_id mismatch       → service_unavailable (our misconfiguration)
 *   404 → KEY_SERVICE_URL has the wrong path                      → service_unavailable (logged)
 *   5xx, timeout, network error                                   → service_unavailable
 *   non-JSON, or neither a service account key nor OAuth fields  → malformed_response
 *
 * The live `google-play-console` connector in mcp-key-service (fields listed in
 * deploy/DEPLOYMENT.md) stores a service account key or an OAuth client ID,
 * secret and refresh token, plus an optional default app, developer account ID,
 * bulk-reports bucket and allow-writes flag.
 *
 * Successful lookups are cached for 60s, rejected keys for 10s, and concurrent
 * lookups for the same key share one request.
 */

import { createHash } from 'node:crypto';
import { maskKey } from './security.js';

export interface ResolvedCredentials {
  /** Service account JSON key (as pasted; parsed and validated later). */
  serviceAccountJson?: string;
  /** OAuth sign-in: all three are needed together (checked later, with a clear message). */
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  /** App used when a tool call leaves out package_name. */
  defaultPackage?: string;
  /** Developer account ID used by the user and permission tools when a call leaves out developer_id. */
  developerId?: string;
  /** Cloud Storage bucket of Play's bulk reports (pubsite_prod_... or its gs:// URI), for the statistics tools. */
  reportsBucket?: string;
  /** Raw "Allow Write Tools" value from the portal ("yes" enables write tools). */
  allowWrites?: string;
}

export type ResolveFailureReason = 'invalid_key' | 'service_unavailable' | 'malformed_response';

export type ResolveResult = { ok: true; credentials: ResolvedCredentials } | { ok: false; reason: ResolveFailureReason };

export const DEFAULT_SERVER_ID = 'google-play-console';

const CACHE_TTL_MS = 60_000;
const NEGATIVE_CACHE_TTL_MS = 10_000;
const MAX_NEGATIVE_ENTRIES = 10_000;
const CLEANUP_INTERVAL_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 5_000;

/** Field names accepted for each value (the connector uses the first one). */
const SERVICE_ACCOUNT_FIELDS = ['play_service_account_json', 'service_account_json', 'serviceAccountJson', 'PLAY_SERVICE_ACCOUNT_JSON'];
const CLIENT_ID_FIELDS = ['play_oauth_client_id', 'oauth_client_id', 'client_id', 'clientId', 'PLAY_OAUTH_CLIENT_ID'];
const CLIENT_SECRET_FIELDS = ['play_oauth_client_secret', 'oauth_client_secret', 'client_secret', 'clientSecret', 'PLAY_OAUTH_CLIENT_SECRET'];
const REFRESH_TOKEN_FIELDS = ['play_oauth_refresh_token', 'oauth_refresh_token', 'refresh_token', 'refreshToken', 'PLAY_OAUTH_REFRESH_TOKEN'];
const DEFAULT_PACKAGE_FIELDS = ['play_default_package', 'default_package', 'package_name', 'defaultPackage', 'PLAY_DEFAULT_PACKAGE'];
const DEVELOPER_ID_FIELDS = ['play_developer_id', 'developer_id', 'developerId', 'PLAY_DEVELOPER_ID'];
const REPORTS_BUCKET_FIELDS = ['play_reports_bucket', 'reports_bucket', 'reportsBucket', 'PLAY_REPORTS_BUCKET'];
const ALLOW_WRITES_FIELDS = ['play_allow_writes', 'allow_writes', 'allowWrites', 'PLAY_ALLOW_WRITES'];

export interface KeyServiceConfig {
  url: string;
  token: string;
  serverId?: string;
  fetchImpl?: typeof fetch;
}

function firstString(creds: Record<string, unknown>, fields: string[]): string | undefined {
  for (const field of fields) {
    const value = creds[field];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

export class KeyServiceClient {
  private readonly cache = new Map<string, { credentials: ResolvedCredentials; expiresAt: number }>();
  /** Keys recently rejected as invalid → time until which we keep rejecting them locally. */
  private readonly invalid = new Map<string, number>();
  private readonly pending = new Map<string, Promise<ResolveResult>>();
  private readonly fetchImpl: typeof fetch;
  private readonly cleanupTimer: NodeJS.Timeout;
  readonly serverId: string;

  constructor(private readonly config: KeyServiceConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.serverId = config.serverId || DEFAULT_SERVER_ID;
    this.cleanupTimer = setInterval(() => this.sweep(), CLEANUP_INTERVAL_MS);
    this.cleanupTimer.unref?.();
  }

  get enabled(): boolean {
    return Boolean(this.config.url && this.config.token);
  }

  /** Resolve a usr_ key into Google credentials. */
  async resolve(userKey: string): Promise<ResolveResult> {
    if (!this.enabled) return { ok: false, reason: 'service_unavailable' };

    // Cache by hash so raw user keys are never kept as map keys.
    const cacheKey = createHash('sha256').update(userKey).digest('hex');
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) return { ok: true, credentials: cached.credentials };
    const invalidUntil = this.invalid.get(cacheKey);
    if (invalidUntil && Date.now() < invalidUntil) return { ok: false, reason: 'invalid_key' };

    const inflight = this.pending.get(cacheKey);
    if (inflight) return inflight;

    const promise = this.doResolve(userKey, cacheKey);
    this.pending.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      this.pending.delete(cacheKey);
    }
  }

  /** Used by tests and on shutdown. */
  dispose(): void {
    clearInterval(this.cleanupTimer);
    this.cache.clear();
    this.invalid.clear();
  }

  private sweep(): void {
    const now = Date.now();
    for (const [key, entry] of this.cache) if (now >= entry.expiresAt) this.cache.delete(key);
    for (const [key, until] of this.invalid) if (now >= until) this.invalid.delete(key);
  }

  /**
   * Briefly remember keys the key service rejected, so a client retrying a bad
   * key (or someone probing random usr_ keys) doesn't hit the key service every time.
   */
  private rememberInvalid(cacheKey: string): ResolveResult {
    if (this.invalid.size >= MAX_NEGATIVE_ENTRIES) this.invalid.clear();
    this.invalid.set(cacheKey, Date.now() + NEGATIVE_CACHE_TTL_MS);
    return { ok: false, reason: 'invalid_key' };
  }

  private async doResolve(userKey: string, cacheKey: string): Promise<ResolveResult> {
    const shortKey = maskKey(userKey);
    let res: Response;
    try {
      res = await this.fetchImpl(this.config.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.config.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: userKey, server_id: this.serverId }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      console.error(`Key service ${timedOut ? 'timed out' : 'request failed'} for key ${shortKey}`);
      return { ok: false, reason: 'service_unavailable' };
    }

    const contentType = res.headers.get('content-type') || '';
    const text = await res.text().catch(() => '');
    let body: { valid?: boolean; error?: string; credentials?: Record<string, unknown> } | undefined;
    if (contentType.includes('application/json')) {
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
    }

    if (!res.ok) {
      // 401 = the user's key is invalid, revoked or suspended (or not a Google Play Console connection).
      if (res.status === 401) return this.rememberInvalid(cacheKey);
      // 404 = KEY_SERVICE_URL points at the wrong path (should end in /internal/resolve).
      if (res.status === 404) {
        console.error('Key service returned 404. Check KEY_SERVICE_URL (expected .../internal/resolve).');
        return { ok: false, reason: 'service_unavailable' };
      }
      // 403 = the key service rejected THIS server (wrong KEY_SERVICE_TOKEN or server_id).
      // That's our configuration problem, not the user's, so don't tell them their key is invalid.
      if (res.status === 403) {
        console.error(`Key service rejected this server's credentials (check KEY_SERVICE_TOKEN): ${body?.error ?? res.status}`);
        return { ok: false, reason: 'service_unavailable' };
      }
      console.error(`Key service returned HTTP ${res.status} for key ${shortKey}`);
      return { ok: false, reason: 'service_unavailable' };
    }

    if (!body) {
      console.error(`Key service returned a non-JSON response (${contentType || 'no content-type'}) for key ${shortKey}`);
      return { ok: false, reason: 'malformed_response' };
    }
    if (body.valid !== true) return this.rememberInvalid(cacheKey);

    const creds = body.credentials ?? {};
    const credentials: ResolvedCredentials = {
      serviceAccountJson: firstString(creds, SERVICE_ACCOUNT_FIELDS),
      clientId: firstString(creds, CLIENT_ID_FIELDS),
      clientSecret: firstString(creds, CLIENT_SECRET_FIELDS),
      refreshToken: firstString(creds, REFRESH_TOKEN_FIELDS),
      defaultPackage: firstString(creds, DEFAULT_PACKAGE_FIELDS),
      developerId: firstString(creds, DEVELOPER_ID_FIELDS),
      reportsBucket: firstString(creds, REPORTS_BUCKET_FIELDS),
      allowWrites: firstString(creds, ALLOW_WRITES_FIELDS),
    };
    if (!credentials.serviceAccountJson && !credentials.clientId && !credentials.clientSecret && !credentials.refreshToken) {
      // Log field names only, never values.
      console.error(
        `Key service credentials for ${shortKey} have neither a service account key nor OAuth fields ` +
          `(fields: ${Object.keys(creds).join(', ') || 'none'})`,
      );
      return { ok: false, reason: 'malformed_response' };
    }

    this.cache.set(cacheKey, { credentials, expiresAt: Date.now() + CACHE_TTL_MS });
    return { ok: true, credentials };
  }
}

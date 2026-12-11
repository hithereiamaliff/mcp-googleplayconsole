/**
 * Google sign-in for the Play APIs, without the googleapis package.
 * (Reused from mcp-googlesearchconsole; only the scopes and messages differ.)
 *
 * Two kinds of credentials are supported:
 *
 *   1. Service account (recommended): the JSON key file of a Google Cloud
 *      service account. Its client_email must be invited in Play Console →
 *      Users and permissions, with permissions on the apps. We sign a
 *      short-lived JWT with the account's private key (RS256, node:crypto) and
 *      swap it for an access token.
 *
 *   2. OAuth refresh token: client ID + client secret + refresh token of a
 *      Google account that has Play Console access. We swap the refresh token
 *      for an access token. (A gcloud "authorized_user" JSON file holds the same
 *      three values, so it is accepted too.)
 *
 * Both Play APIs need their own scope: androidpublisher (publishing, reviews,
 * monetization, users) and playdeveloperreporting (vitals, crash reports, the
 * list of apps). Play's bulk reports (installs, store listing performance,
 * ratings) are files in Cloud Storage, read with devstorage.read_only.
 * Service accounts always ask for all three. Neither Play API has a read-only
 * scope, so read-only connections are enforced by which tools are registered,
 * not by the token. The Cloud Storage scope can only read, and reports.ts only
 * reads Play's own report buckets (gs://pubsite_prod_...).
 *
 * Tokens are only ever requested from Google's fixed token endpoint (TOKEN_URL).
 * The token_uri field inside a key file is ignored on purpose, so an edited file
 * can't send a signed assertion anywhere else.
 *
 * One TokenProvider lives inside one per-request server (see src/index.ts), so
 * an access token is reused only within a single MCP request (or one stdio
 * session) and is never shared between callers or kept in module-level state.
 */

import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import { PlayError } from './errors.js';

export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const ANDROID_PUBLISHER_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
export const REPORTING_SCOPE = 'https://www.googleapis.com/auth/playdeveloperreporting';
/** Read-only Cloud Storage, for Play's bulk reports (gs://pubsite_prod_...). */
export const STORAGE_READ_SCOPE = 'https://www.googleapis.com/auth/devstorage.read_only';
/** Every scope a service account asks for (space-separated, as Google expects). */
export const PLAY_SCOPES = `${ANDROID_PUBLISHER_SCOPE} ${REPORTING_SCOPE} ${STORAGE_READ_SCOPE}`;

/** Google caps service-account assertions at one hour. */
const ASSERTION_LIFETIME_S = 3600;
/** Sign the assertion slightly in the past so a server clock that runs a little fast still works. */
const CLOCK_SKEW_S = 30;
/** Renew a cached access token this long before Google's expiry time. */
const RENEW_BEFORE_MS = 60_000;

export interface ServiceAccountCredentials {
  kind: 'service_account';
  clientEmail: string;
  privateKey: KeyObject;
  privateKeyId?: string;
  projectId?: string;
}

export interface OAuthCredentials {
  kind: 'oauth';
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export type GoogleCredentials = ServiceAccountCredentials | OAuthCredentials;

/** Raised for credentials that can't be used as given (wrong file, missing field...). */
export class CredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialError';
  }
}

/** The raw credential values of a connection, as strings (all optional). */
export interface CredentialFields {
  serviceAccountJson?: string;
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
}

const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/**
 * Rebuild a PEM key whose line breaks were lost or escaped on the way
 * (pasted into a one-line field, stored in an env var as "\n", etc.).
 */
export function normalizePem(pem: string): string {
  const text = pem.replace(/\\n/g, '\n').replace(/\r\n?/g, '\n').trim();
  const match = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec(text);
  if (!match) return text;
  const body = match[2].replace(/\s+/g, '');
  const lines = body.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${match[1]}-----\n${lines.join('\n')}\n-----END ${match[1]}-----\n`;
}

/**
 * Accept JSON as-is, or base64-encoded JSON (handy for env vars and HTTP
 * headers, which can't easily hold quotes and line breaks).
 */
export function decodeJsonText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) return trimmed;
  if (/^[A-Za-z0-9+/=_-]+$/.test(trimmed)) {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim();
    if (decoded.startsWith('{')) return decoded;
  }
  return trimmed;
}

/**
 * Parse pasted key-file text: a service account key, or a gcloud
 * "authorized_user" file (which is really an OAuth client + refresh token).
 */
export function parseCredentialsJson(text: string): GoogleCredentials {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(decodeJsonText(text));
  } catch {
    throw new CredentialError(
      'The service account key is not valid JSON. Paste the whole contents of the .json key file you downloaded from Google Cloud.',
    );
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new CredentialError('The service account key must be a JSON object (the contents of the .json key file).');
  }

  if (data.type === 'authorized_user') {
    const clientId = str(data.client_id);
    const clientSecret = str(data.client_secret);
    const refreshToken = str(data.refresh_token);
    if (!clientId || !clientSecret || !refreshToken) {
      throw new CredentialError('This user credentials file is missing client_id, client_secret or refresh_token.');
    }
    return { kind: 'oauth', clientId, clientSecret, refreshToken };
  }

  if (data.type !== 'service_account') {
    if (data.installed || data.web) {
      throw new CredentialError(
        'This is an OAuth client file (client_secret_….json), not a service account key. Either create a service account key, ' +
          'or put that client\'s ID and secret in the OAuth fields together with a refresh token.',
      );
    }
    throw new CredentialError(
      `Expected a service account key ("type": "service_account"), but the JSON has ${data.type ? `"type": "${String(data.type)}"` : 'no "type" field'}.`,
    );
  }

  const clientEmail = str(data.client_email);
  const privateKeyPem = str(data.private_key);
  if (!clientEmail || !privateKeyPem) {
    throw new CredentialError(
      'The service account key has no client_email or private_key. Create a new JSON key in Google Cloud → IAM & Admin → ' +
        'Service accounts → (your account) → Keys → Add key.',
    );
  }

  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(normalizePem(privateKeyPem));
  } catch {
    throw new CredentialError(
      'The private_key in the service account key could not be read. Download a new JSON key and paste it without editing it.',
    );
  }
  if (privateKey.asymmetricKeyType !== 'rsa') {
    throw new CredentialError('The service account private key is not an RSA key, so Google would not accept it.');
  }

  return {
    kind: 'service_account',
    clientEmail,
    privateKey,
    privateKeyId: str(data.private_key_id),
    projectId: str(data.project_id),
  };
}

/**
 * Build credentials from a connection's fields. A service account key wins if
 * both kinds are filled in. Returns undefined when nothing is configured;
 * throws CredentialError when something is configured but unusable.
 */
export function credentialsFromFields(fields: CredentialFields): GoogleCredentials | undefined {
  const json = str(fields.serviceAccountJson);
  if (json) return parseCredentialsJson(json);

  const clientId = str(fields.clientId);
  const clientSecret = str(fields.clientSecret);
  const refreshToken = str(fields.refreshToken);
  if (!clientId && !clientSecret && !refreshToken) return undefined;

  const missing = [!clientId && 'client ID', !clientSecret && 'client secret', !refreshToken && 'refresh token'].filter(Boolean);
  if (missing.length) {
    throw new CredentialError(`OAuth sign-in needs a client ID, client secret and refresh token (missing: ${missing.join(', ')}).`);
  }
  return { kind: 'oauth', clientId: clientId!, clientSecret: clientSecret!, refreshToken: refreshToken! };
}

/** Who these credentials sign in as, for messages (never includes secrets). */
export function describeCredentials(credentials: GoogleCredentials): string {
  if (credentials.kind === 'service_account') return `service account ${credentials.clientEmail}`;
  // OAuth client IDs are public identifiers (they appear in every Google sign-in URL), so show them whole.
  return `OAuth client ${credentials.clientId}`;
}

// =============================================================================
// Access tokens
// =============================================================================

export interface TokenProviderOptions {
  /** Scopes service accounts ask for (PLAY_SCOPES). */
  scope: string;
  /** Where to fix the credentials (portal, headers or env vars), appended to sign-in errors. */
  credentialHint: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

const base64url = (value: string | Buffer) => Buffer.from(value).toString('base64url');

/** Build and sign the JWT a service account swaps for an access token. */
export function signServiceAccountAssertion(credentials: ServiceAccountCredentials, scope: string, nowMs = Date.now()): string {
  const issuedAt = Math.floor(nowMs / 1000) - CLOCK_SKEW_S;
  const header = { alg: 'RS256', typ: 'JWT', ...(credentials.privateKeyId ? { kid: credentials.privateKeyId } : {}) };
  const claims = {
    iss: credentials.clientEmail,
    scope,
    aud: TOKEN_URL,
    iat: issuedAt,
    exp: issuedAt + ASSERTION_LIFETIME_S,
  };
  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(credentials.privateKey);
  return `${unsigned}.${base64url(signature)}`;
}

/** Fetches (and briefly reuses) access tokens for ONE set of credentials. */
export class TokenProvider {
  private token?: { value: string; expiresAt: number };
  private pending?: Promise<string>;
  /** Scopes Google reported for the last OAuth token (service accounts get exactly what they ask for). */
  grantedScopes?: string[];

  constructor(
    private readonly credentials: GoogleCredentials,
    private readonly options: TokenProviderOptions,
  ) {}

  async getAccessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt - RENEW_BEFORE_MS) return this.token.value;
    // Concurrent tool work (e.g. the vitals summary's parallel queries) shares one token request.
    this.pending ??= this.fetchToken().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async fetchToken(): Promise<string> {
    const params = new URLSearchParams();
    if (this.credentials.kind === 'service_account') {
      params.set('grant_type', 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      params.set('assertion', signServiceAccountAssertion(this.credentials, this.options.scope));
    } else {
      params.set('grant_type', 'refresh_token');
      params.set('client_id', this.credentials.clientId);
      params.set('client_secret', this.credentials.clientSecret);
      params.set('refresh_token', this.credentials.refreshToken);
    }

    const fetchImpl = this.options.fetchImpl ?? fetch;
    const timeoutMs = this.options.timeoutMs ?? 15_000;
    let res: Response;
    try {
      res = await fetchImpl(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: params.toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new PlayError(
        timedOut ? 'timeout' : 'network',
        timedOut
          ? `Google's sign-in service did not answer within ${Math.round(timeoutMs / 1000)}s. Try again.`
          : 'Could not reach Google\'s sign-in service (oauth2.googleapis.com). Try again in a moment.',
      );
    }

    let body: TokenResponse = {};
    try {
      body = (await res.json()) as TokenResponse;
    } catch {
      body = {};
    }

    if (!res.ok || !body.access_token) {
      throw this.tokenError(res.status, body);
    }

    if (this.credentials.kind === 'oauth' && body.scope) {
      this.grantedScopes = body.scope.split(/\s+/).filter(Boolean);
      if (!this.grantedScopes.includes(ANDROID_PUBLISHER_SCOPE) && !this.grantedScopes.includes(REPORTING_SCOPE)) {
        throw new PlayError(
          'auth',
          'This refresh token was created without Google Play access. Create a new one with the ' +
            `${ANDROID_PUBLISHER_SCOPE} and ${REPORTING_SCOPE} scopes. ${this.options.credentialHint}`,
        );
      }
    }

    const lifetimeMs = (Number(body.expires_in) || 3600) * 1000;
    this.token = { value: body.access_token, expiresAt: Date.now() + lifetimeMs };
    return body.access_token;
  }

  private tokenError(status: number, body: TokenResponse): PlayError {
    const code = body.error ?? '';
    const description = (body.error_description ?? '').replace(/\s+/g, ' ').slice(0, 200);
    const hint = this.options.credentialHint;

    if (this.credentials.kind === 'service_account') {
      if (code === 'invalid_grant' && /signature/i.test(description)) {
        return new PlayError(
          'auth',
          'Google rejected the service account key ("Invalid JWT Signature"): the key was probably deleted or disabled in ' +
            `Google Cloud. Create a new JSON key for ${this.credentials.clientEmail} and update the connection. ${hint}`,
          status,
        );
      }
      if (code === 'invalid_grant' && /(time|iat|exp|clock)/i.test(description)) {
        return new PlayError('auth', `Google rejected the sign-in because of a clock problem (${description}). Check the server's clock.`, status);
      }
      if (code === 'invalid_client' || code === 'unauthorized_client' || code === 'invalid_grant') {
        return new PlayError(
          'auth',
          `Google rejected the service account ${this.credentials.clientEmail} (${code}${description ? `: ${description}` : ''}). ` +
            `It may have been deleted or disabled in Google Cloud. ${hint}`,
          status,
        );
      }
    } else {
      if (code === 'invalid_grant') {
        return new PlayError(
          'auth',
          'Google rejected the refresh token: it has expired or been revoked. Refresh tokens from an OAuth app left in ' +
            '"Testing" mode expire after 7 days, so publish the app (Google Auth Platform → Audience → Publish app), then ' +
            `create a new refresh token and update the connection. ${hint}`,
          status,
        );
      }
      if (code === 'invalid_client') {
        return new PlayError('auth', `Google rejected the OAuth client ID or client secret. Check both values. ${hint}`, status);
      }
      if (code === 'unauthorized_client') {
        return new PlayError(
          'auth',
          `This refresh token belongs to a different OAuth client. Use the client ID and secret that created it. ${hint}`,
          status,
        );
      }
    }

    if (code === 'invalid_scope') {
      return new PlayError('auth', `Google refused the requested access scope (${description || code}). ${hint}`, status);
    }
    if (status >= 500) {
      return new PlayError('upstream', `Google's sign-in service returned an error (HTTP ${status}). Try again in a moment.`, status);
    }
    return new PlayError(
      'auth',
      `Google sign-in failed (${code || `HTTP ${status}`}${description ? `: ${description}` : ''}). ${hint}`,
      status,
    );
  }
}

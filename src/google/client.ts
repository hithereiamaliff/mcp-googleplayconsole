/**
 * A small fetch-based client for the two Google Play APIs, and the Cloud
 * Storage JSON API for Play's bulk reports:
 *
 *   publisher  https://androidpublisher.googleapis.com/androidpublisher/v3
 *              (releases, listings, reviews, monetization, purchases, users...)
 *   reporting  https://playdeveloperreporting.googleapis.com/v1beta1
 *              (Android vitals, crash reports, the list of apps)
 *   storage    https://storage.googleapis.com/storage/v1
 *              (read-only: the monthly statistics CSVs Play writes to the
 *              developer account's gs://pubsite_prod_... bucket; see reports.ts)
 *
 * Why not the googleapis package: it is over 200 MB unpacked. Plain fetch keeps
 * the Docker image small and makes every request easy to see and test.
 *
 * Rules this client follows (the host allowlist, path checks and retry policy
 * are adapted from ilativity/play-console-mcp, MIT; see NOTICE):
 *   - The bearer token only ever goes to ALLOWED_HOSTS. Callers pass an API name
 *     and a path, never a URL, and every path segment built from user input goes
 *     through seg(), so no tool argument can point a request elsewhere or change
 *     the shape of the path ("..", "/" or "?" inside an ID).
 *   - Retries only for requests that are safe to repeat: GET, PUT, DELETE and
 *     POSTs that only read (vitals queries, price conversion). A 429 is retried
 *     for any method because Google refused it before doing anything. Other
 *     writes (POST, PATCH) are never retried: a write that timed out may have
 *     worked.
 *   - Every request has a timeout and a response-size limit, and redirects are
 *     refused (Google's APIs never redirect). Downloads (download()) are read
 *     into memory within the same limit, never written to disk.
 */

import type { TokenProvider } from './auth.js';
import { apiError, PlayError, type ApiName, type GoogleErrorBody } from './errors.js';

export const API_BASES: Record<ApiName, string> = {
  publisher: 'https://androidpublisher.googleapis.com/androidpublisher/v3',
  reporting: 'https://playdeveloperreporting.googleapis.com/v1beta1',
  storage: 'https://storage.googleapis.com/storage/v1',
};

/**
 * The only hosts an access token may be sent to (the token endpoint itself,
 * oauth2.googleapis.com, is fixed in auth.ts).
 */
export const ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  'androidpublisher.googleapis.com',
  'playdeveloperreporting.googleapis.com',
  'storage.googleapis.com',
]);

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Query values; arrays become repeated parameters (orderIds=a&orderIds=b). */
export type Query = Record<string, string | number | boolean | string[] | undefined>;

export interface RequestOptions {
  query?: Query;
  /** JSON body. */
  body?: unknown;
  /** True for a POST that only reads data (safe to retry like a GET). */
  readOnly?: boolean;
}

const RETRYABLE_SERVER_STATUSES = new Set([500, 502, 503, 504]);
/** Never wait longer than this for a Retry-After header. */
const MAX_RETRY_WAIT_MS = 10_000;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Encode ONE path segment (a package name, track, ID...). Refuses values that
 * would change the path's shape once decoded ("", "." and "..").
 */
export function seg(value: string | number): string {
  const text = String(value);
  if (text === '' || text === '.' || text === '..') throw new PlayError('invalid_request', `Invalid value for a URL path: ${JSON.stringify(text)}.`);
  return encodeURIComponent(text);
}

/** "/applications/com.example.app" */
export function appPath(packageName: string): string {
  return `/applications/${seg(packageName)}`;
}

/** Refuse anything but an API-relative path (no scheme, host, query, fragment or dot segments). */
function assertApiPath(path: string): void {
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('://') || /[?#\\]/.test(path)) {
    throw new PlayError('invalid_request', `Refusing request path ${JSON.stringify(path)}: only API-relative paths are allowed.`);
  }
  if (path.split('/').some(part => part === '.' || part === '..')) {
    throw new PlayError('invalid_request', `Refusing request path ${JSON.stringify(path)}: dot segments are not allowed.`);
  }
}

/** Throws unless the URL is https on an allowed Google host (no port, no user info). */
export function assertAllowedUrl(url: URL): URL {
  if (url.protocol !== 'https:' || !ALLOWED_HOSTS.has(url.hostname) || url.port !== '' || url.username || url.password) {
    throw new PlayError('invalid_request', `Refusing to send credentials to ${url.protocol}//${url.host}: that host is not on the allowlist.`);
  }
  return url;
}

export interface PlayClientOptions {
  tokens: TokenProvider;
  /** Who we sign in as, for error messages, e.g. "service account bot@proj.iam.gserviceaccount.com". */
  account: string;
  /** Where to fix the credentials, for error messages. */
  credentialHint: string;
  fetchImpl?: typeof fetch;
  /** Per request (default 60 s: committing a large edit can take a while). */
  timeoutMs?: number;
  /** Largest response body we read (default 20 MB). */
  maxResponseBytes?: number;
  /** Base delay before a retry (default 500 ms; tests use 0). */
  retryDelayMs?: number;
  /** Retries for requests that are safe to repeat (default 2). */
  maxRetries?: number;
}

export class PlayClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly retryDelayMs: number;
  private readonly maxRetries: number;

  constructor(private readonly options: PlayClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.maxResponseBytes = options.maxResponseBytes ?? 20 * 1024 * 1024;
    this.retryDelayMs = options.retryDelayMs ?? 500;
    this.maxRetries = options.maxRetries ?? 2;
  }

  /** Who this client signs in as (for messages). */
  get account(): string {
    return this.options.account;
  }

  /** Scopes Google granted to an OAuth token (undefined for service accounts, which get exactly what they ask for). */
  get grantedScopes(): string[] | undefined {
    return this.options.tokens.grantedScopes;
  }

  /** Build the full URL for an API path (exported for tests). */
  buildUrl(api: ApiName, path: string, query: Query = {}): URL {
    assertApiPath(path);
    const url = new URL(API_BASES[api] + path);
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === '') continue;
      if (Array.isArray(value)) for (const item of value) url.searchParams.append(key, item);
      else url.searchParams.set(key, String(value));
    }
    return assertAllowedUrl(url);
  }

  get<T>(api: ApiName, path: string, query?: Query): Promise<T | undefined> {
    return this.request<T>(api, 'GET', path, { query });
  }

  /**
   * Send one request and parse the JSON answer (undefined for an empty body).
   * Throws PlayError with a fix-it message for every failure.
   */
  async request<T>(api: ApiName, method: Method, path: string, opts: RequestOptions = {}): Promise<T | undefined> {
    const res = await this.send(api, method, path, opts, 'application/json');
    return res ? this.readJson<T>(res) : undefined;
  }

  /**
   * GET a file's bytes (a Cloud Storage object with alt=media), read into memory
   * within the response-size limit. Retried like any GET.
   */
  async download(api: ApiName, path: string, query?: Query): Promise<Buffer> {
    const res = await this.send(api, 'GET', path, { query }, '*/*');
    return res ? this.readBytes(res, api) : Buffer.alloc(0);
  }

  /**
   * Send a request, retrying when that is safe, and return the successful
   * response with its body unread (undefined for a DELETE that an earlier,
   * unclear attempt already carried out). Throws PlayError for every failure.
   */
  private async send(api: ApiName, method: Method, path: string, opts: RequestOptions, accept: string): Promise<Response | undefined> {
    const url = this.buildUrl(api, path, opts.query);
    const repeatable = opts.readOnly === true || method === 'GET' || method === 'PUT' || method === 'DELETE';
    // Set once an earlier attempt may have reached Google (timeout, dropped connection, 5xx).
    let unclearEarlierAttempt = false;

    for (let attempt = 0; ; attempt++) {
      const canRetry = attempt < this.maxRetries;
      const token = await this.options.tokens.getAccessToken();

      let res: Response;
      try {
        res = await this.fetchImpl(url.toString(), {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: accept,
            ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          redirect: 'error', // Google's APIs never redirect; refuse rather than follow
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (error) {
        if (repeatable && canRetry) {
          unclearEarlierAttempt = true;
          await sleep(this.backoff(attempt));
          continue;
        }
        throw this.networkError(error, api, method, opts.readOnly === true);
      }

      if (res.ok) return res;

      // Rate limited: Google refused the request before doing anything, so any method may try again.
      if (res.status === 429 && canRetry) {
        await res.body?.cancel().catch(() => undefined);
        await sleep(this.retryAfter(res) ?? this.backoff(attempt));
        continue;
      }
      if (repeatable && canRetry && RETRYABLE_SERVER_STATUSES.has(res.status)) {
        unclearEarlierAttempt = true;
        await res.body?.cancel().catch(() => undefined);
        await sleep(this.retryAfter(res) ?? this.backoff(attempt));
        continue;
      }
      // A DELETE retried after an unclear failure: "not found" means the first attempt already removed it.
      if (method === 'DELETE' && res.status === 404 && unclearEarlierAttempt) {
        await res.body?.cancel().catch(() => undefined);
        return undefined;
      }

      let body: GoogleErrorBody | undefined;
      try {
        body = (await res.json()) as GoogleErrorBody;
      } catch {
        body = undefined;
      }
      throw apiError(res.status, body, { api, account: this.options.account, credentialHint: this.options.credentialHint });
    }
  }

  /** Read a JSON body within the size limit. Empty bodies (DELETE, some POSTs) give undefined. */
  private async readJson<T>(res: Response): Promise<T | undefined> {
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > this.maxResponseBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw this.tooLarge();
    }
    const text = await res.text();
    if (text.length > this.maxResponseBytes) throw this.tooLarge();
    if (!text.trim()) return undefined;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new PlayError('upstream', 'Google sent a response that is not valid JSON. Try again in a moment.', res.status);
    }
  }

  /** Read a file's bytes, stopping as soon as they pass the size limit (also when Google sends no Content-Length). */
  private async readBytes(res: Response, api: ApiName): Promise<Buffer> {
    const hint = 'Ask for a smaller breakdown (for example country instead of device) or fewer months.';
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > this.maxResponseBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw this.tooLarge(hint);
    }
    if (!res.body) return Buffer.alloc(0);
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > this.maxResponseBytes) {
          await reader.cancel().catch(() => undefined);
          throw this.tooLarge(hint);
        }
        chunks.push(Buffer.from(value));
      }
    } catch (error) {
      if (error instanceof PlayError) throw error;
      throw new PlayError('network', `The download from ${new URL(API_BASES[api]).host} was cut off. Try again in a moment.`);
    }
    return Buffer.concat(chunks, total);
  }

  private tooLarge(hint = 'Ask for fewer results (a smaller page size).'): PlayError {
    const mb = this.maxResponseBytes / 1024 / 1024;
    const limit = mb >= 1 ? `${Math.round(mb)} MB` : `${Math.ceil(this.maxResponseBytes / 1024)} KB`;
    return new PlayError('upstream', `Google's response is larger than this server's ${limit} limit. ${hint}`);
  }

  private networkError(error: unknown, api: ApiName, method: Method, readOnly: boolean): PlayError {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    const write = method !== 'GET' && !readOnly;
    const unsure = write ? ' The change may or may not have been made: check before trying again.' : '';
    const host = new URL(API_BASES[api]).host;
    return timedOut
      ? new PlayError('timeout', `Google did not answer within ${Math.round(this.timeoutMs / 1000)}s.${unsure || ' Try again in a moment.'}`)
      : new PlayError('network', `Could not reach ${host}.${unsure || ' Try again in a moment.'}`);
  }

  /** Wait before repeating a read at a higher level (same backoff as request retries; 0 in tests). */
  async pause(attempt: number): Promise<void> {
    await sleep(this.backoff(attempt));
  }

  /** Exponential backoff: 500 ms, 1 s, 2 s... (0 in tests). */
  private backoff(attempt: number): number {
    return this.retryDelayMs * 2 ** attempt;
  }

  /** Honour Retry-After (seconds) when Google sends one, within a cap. */
  private retryAfter(res: Response): number | undefined {
    const seconds = Number(res.headers.get('retry-after'));
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
    return Math.min(seconds * 1000, MAX_RETRY_WAIT_MS);
  }
}

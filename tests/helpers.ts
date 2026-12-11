/**
 * Test helpers: a test service account (real RSA key), a fake Google (token
 * endpoint + both Play APIs, with a working edits workflow, + Cloud Storage for
 * Play's bulk reports) and an in-memory MCP client.
 */

import { createVerify, generateKeyPairSync } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { TOKEN_URL } from '../src/google/auth.js';
import { createPlayServer, type CreateServerOptions } from '../src/index.js';
import type { AppDetails, Bundle, Listing, ListingImage, Release, Track } from '../src/google/types.js';

// One RSA key pair for the whole run, like a real service account key.
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

export const TEST_SA_EMAIL = 'play-publisher@test-project.iam.gserviceaccount.com';
export const TEST_ACCESS_TOKEN = 'ya29.test-access-token';
export const PKG = 'com.example.app';
/** Path prefixes of the two APIs, as the fake sees them. */
export const P = `/androidpublisher/v3/applications/${PKG}`;
export const R = `/v1beta1/apps/${PKG}`;

/** A service account key file, as Google Cloud would download it. */
export const SERVICE_ACCOUNT_JSON = JSON.stringify({
  type: 'service_account',
  project_id: 'test-project',
  private_key_id: 'key-id-123',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  client_email: TEST_SA_EMAIL,
  client_id: '1234567890',
  // Deliberately wrong: the server must ignore it and only use Google's real token URL.
  token_uri: 'https://attacker.example.com/token',
});

export interface RecordedRequest {
  url: string;
  method: string;
  host: string;
  /** Decoded path, e.g. /androidpublisher/v3/applications/com.example.app/edits */
  path: string;
  /** Path exactly as sent (still percent-encoded). */
  rawPath: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json?: any;
}

export type Responder = (req: RecordedRequest) => Response | Promise<Response>;

function record(input: string | URL | Request, init: RequestInit = {}): RecordedRequest {
  const url = String(input);
  const parsed = new URL(url);
  const headers = Object.fromEntries(new Headers(init.headers as HeadersInit).entries());
  const body = typeof init.body === 'string' ? init.body : '';
  let parsedJson: unknown;
  try {
    parsedJson = body ? JSON.parse(body) : undefined;
  } catch {
    parsedJson = undefined;
  }
  return {
    url,
    method: init.method || 'GET',
    host: parsed.host,
    path: parsed.pathname.split('/').map(part => decodeURIComponent(part)).join('/'),
    rawPath: parsed.pathname,
    query: parsed.searchParams,
    headers,
    body,
    json: parsedJson,
  };
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

export function text(body: string, status = 200, contentType = 'text/plain'): Response {
  return new Response(body, { status, headers: { 'content-type': contentType } });
}

export const empty = () => new Response(null, { status: 204 });

/** A Google-style JSON error. */
export function googleError(status: number, message: string, extra: Record<string, unknown> = {}): Response {
  return json({ error: { code: status, message, ...extra } }, status);
}

/** A fetch replacement that records requests and answers from a list of responders (the last one repeats). */
export function fakeFetch(...responders: Responder[]) {
  const requests: RecordedRequest[] = [];
  let call = 0;
  const fn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const req = record(input, init);
    requests.push(req);
    const responder = responders[Math.min(call, responders.length - 1)];
    call++;
    return responder(req);
  }) as typeof fetch;
  return { fetch: fn, requests };
}

/** Check a service-account assertion the way Google does: signature first, then the claims. */
export function verifyAssertion(assertion: string) {
  const [header, claims, signature] = assertion.split('.');
  const valid = createVerify('RSA-SHA256').update(`${header}.${claims}`).verify(publicKey, Buffer.from(signature, 'base64url'));
  return {
    valid,
    header: JSON.parse(Buffer.from(header, 'base64url').toString()),
    claims: JSON.parse(Buffer.from(claims, 'base64url').toString()),
  };
}

/** Default token endpoint: accepts our test service account and any refresh token. */
const defaultToken: Responder = req => {
  const form = new URLSearchParams(req.body);
  if (form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
    const { valid, claims } = verifyAssertion(form.get('assertion') ?? '');
    if (!valid) return json({ error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }, 400);
    return json({ access_token: TEST_ACCESS_TOKEN, expires_in: 3599, token_type: 'Bearer', granted_scope: claims.scope });
  }
  if (form.get('grant_type') === 'refresh_token') {
    return json({
      access_token: TEST_ACCESS_TOKEN,
      expires_in: 3599,
      token_type: 'Bearer',
      scope: 'https://www.googleapis.com/auth/androidpublisher https://www.googleapis.com/auth/playdeveloperreporting',
    });
  }
  return json({ error: 'unsupported_grant_type' }, 400);
};

// =============================================================================
// Fake Play: both APIs plus a working edits workflow
// =============================================================================

/** An app's setup as the edits API sees it. */
export interface FakeApp {
  tracks?: Track[];
  listings?: Listing[];
  details?: AppDetails;
  testers?: Record<string, string[]>;
  bundles?: Bundle[];
  /** Images by "language/imageType". */
  images?: Record<string, ListingImage[]>;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export const APPS = [
  { name: `apps/${PKG}`, packageName: PKG, displayName: 'Example App' },
  { name: 'apps/com.example.other', packageName: 'com.example.other', displayName: 'Other App' },
];

/**
 * A fake Google. Extra routes are keyed "METHOD /decoded/path" (the full path,
 * e.g. "GET /v1beta1/apps/com.example.app/crashRateMetricSet") and win over the
 * built-in edits simulation. Unknown routes → Google-style 404. Any host other
 * than Google's token endpoint, the two Play APIs and Cloud Storage throws, so a
 * test fails if the server ever sends a request (or a token) somewhere else.
 * Cloud Storage routes come from fakeBucket().
 *
 * Edits: POST .../edits opens an edit holding a copy of the app; changes go to
 * the copy; :commit replaces the app with it (unless options.commit answers);
 * DELETE removes an open edit. `state(pkg)` is the committed setup. Like
 * Google, it keeps one open edit per app for its single account: opening an
 * edit deletes the app's other open edit, a commit discards every other edit of
 * the app, and using a deleted edit answers 400 "This Edit has been deleted."
 */
export function fakeGoogle(
  routes: Record<string, Responder> = {},
  options: { token?: Responder; apps?: Record<string, FakeApp>; commit?: Responder } = {},
) {
  const requests: RecordedRequest[] = [];
  const committed = new Map<string, FakeApp>(Object.entries(clone(options.apps ?? {})));
  const edits = new Map<string, { pkg: string; app: FakeApp }>();
  let nextEdit = 1;
  /** Drop every open edit of an app (what Google does on a new edit, a commit or a Play Console change). */
  const discardEdits = (pkg: string) => {
    for (const [id, edit] of edits) if (edit.pkg === pkg) edits.delete(id);
  };

  const all: Record<string, Responder> = {
    'GET /v1beta1/apps:search': () => json({ apps: APPS }),
    ...routes,
  };

  function editRoute(req: RecordedRequest): Response | undefined {
    const m = /^\/androidpublisher\/v3\/applications\/([^/]+)\/edits(?:\/([^/:]+)(:validate|:commit)?(\/.*)?)?$/.exec(req.path);
    if (!m) return undefined;
    const [, pkg, editId, action, rest = ''] = m;
    if (!editId) {
      if (req.method !== 'POST') return undefined;
      const app = committed.get(pkg);
      if (!app) return googleError(404, `Package not found: ${pkg}.`);
      discardEdits(pkg); // one open edit per account and app
      const id = `edit-${nextEdit++}`;
      edits.set(id, { pkg, app: clone(app) });
      return json({ id, expiryTimeSeconds: '1999999999' });
    }
    const edit = edits.get(editId);
    if (!edit) return googleError(400, 'This Edit has been deleted.');
    const app = edit.app;
    if (action === ':validate') return json({ id: editId });
    if (action === ':commit') {
      if (options.commit) return undefined; // the test's commit responder answers instead
      committed.set(edit.pkg, edit.app);
      discardEdits(edit.pkg); // a commit invalidates every other edit of the app
      return json({ id: editId });
    }
    if (!rest && req.method === 'DELETE') {
      edits.delete(editId);
      return empty();
    }

    // Tracks
    if (rest === '/tracks' && req.method === 'GET') return json({ kind: 'androidpublisher#tracksListResponse', tracks: app.tracks ?? [] });
    if (rest === '/tracks' && req.method === 'POST') {
      const track: Track = { track: req.json.track, releases: [] };
      app.tracks = [...(app.tracks ?? []), track];
      return json(track);
    }
    let t = /^\/tracks\/([^/]+)$/.exec(rest);
    if (t) {
      const name = t[1];
      if (req.method === 'GET') {
        const track = (app.tracks ?? []).find(x => x.track === name);
        return track ? json(track) : googleError(404, `Track not found: ${name}`);
      }
      if (req.method === 'PUT') {
        const releases: Release[] = req.json.releases ?? [];
        for (const r of releases) {
          if (r.status === 'inProgress' && !(typeof r.userFraction === 'number' && r.userFraction > 0 && r.userFraction < 1)) {
            return googleError(400, 'Release userFraction must be between 0 and 1 (exclusive) for inProgress releases.');
          }
        }
        const track: Track = { track: name, releases };
        const tracks = app.tracks ?? [];
        app.tracks = tracks.some(x => x.track === name) ? tracks.map(x => (x.track === name ? track : x)) : [...tracks, track];
        return json(track);
      }
    }
    t = /^\/testers\/([^/]+)$/.exec(rest);
    if (t) {
      app.testers ??= {};
      if (req.method === 'GET') return json({ googleGroups: app.testers[t[1]] ?? [] });
      if (req.method === 'PUT' || req.method === 'PATCH') {
        app.testers[t[1]] = req.json.googleGroups ?? [];
        return json({ googleGroups: app.testers[t[1]] });
      }
    }
    if (rest === '/bundles' && req.method === 'GET') return json({ kind: 'androidpublisher#bundlesListResponse', bundles: app.bundles ?? [] });
    if (rest === '/apks' && req.method === 'GET') return json({ apks: [] });
    if (rest === '/details') {
      if (req.method === 'GET') return json(app.details ?? {});
      if (req.method === 'PATCH') {
        app.details = { ...(app.details ?? {}), ...req.json };
        return json(app.details);
      }
    }
    if (rest === '/listings') {
      if (req.method === 'GET') return json({ listings: app.listings ?? [] });
      if (req.method === 'DELETE') {
        app.listings = [];
        return empty();
      }
    }
    const l = /^\/listings\/([^/]+)$/.exec(rest);
    if (l) {
      const language = l[1];
      const current = (app.listings ?? []).find(x => x.language === language);
      if (req.method === 'GET') return current ? json(current) : googleError(404, `Listing not found: ${language}`);
      if (req.method === 'PATCH') {
        if (!current) return googleError(404, `Listing not found: ${language}`);
        Object.assign(current, req.json);
        return json(current);
      }
      if (req.method === 'PUT') {
        const listing = { ...req.json, language };
        app.listings = [...(app.listings ?? []).filter(x => x.language !== language), listing];
        return json(listing);
      }
      if (req.method === 'DELETE') {
        app.listings = (app.listings ?? []).filter(x => x.language !== language);
        return empty();
      }
    }
    const img = /^\/listings\/([^/]+)\/([^/]+)(?:\/([^/]+))?$/.exec(rest);
    if (img) {
      const key = `${img[1]}/${img[2]}`;
      app.images ??= {};
      const images = app.images[key] ?? [];
      if (req.method === 'GET' && !img[3]) return json({ images });
      if (req.method === 'DELETE' && !img[3]) {
        app.images[key] = [];
        return json({ deleted: images });
      }
      if (req.method === 'DELETE' && img[3]) {
        app.images[key] = images.filter(i => i.id !== img[3]);
        return empty();
      }
    }
    t = /^\/countryAvailability\/([^/]+)$/.exec(rest);
    if (t && req.method === 'GET') return json({ countries: [{ countryCode: 'MY' }, { countryCode: 'SG' }], restOfWorld: false });
    return undefined;
  }

  const fn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const req = record(input, init);
    requests.push(req);
    if (req.url === TOKEN_URL) return (options.token ?? defaultToken)(req);
    if (!['androidpublisher.googleapis.com', 'playdeveloperreporting.googleapis.com', 'storage.googleapis.com'].includes(req.host)) {
      throw new Error(`Unexpected request to ${req.url}`);
    }
    const route = all[`${req.method} ${req.path}`];
    if (route) return route(req);
    if (options.commit && req.path.endsWith(':commit')) return options.commit(req);
    const fromEdits = editRoute(req);
    if (fromEdits) return fromEdits;
    return googleError(404, `Requested entity was not found: ${req.method} ${req.path}`);
  }) as typeof fetch;

  /** Calls to the Play APIs (not the token endpoint). */
  const apiCalls = () => requests.filter(r => r.url !== TOKEN_URL);
  const tokenCalls = () => requests.filter(r => r.url === TOKEN_URL);
  /** Calls whose method and path match, e.g. calls('POST', /:commit$/). */
  const calls = (method: string, path: RegExp) => apiCalls().filter(r => r.method === method && path.test(r.path));
  return {
    fetch: fn,
    requests,
    apiCalls,
    tokenCalls,
    calls,
    state: (pkg = PKG) => committed.get(pkg),
    openEdits: () => [...edits.keys()],
    /** Simulate a Play Console change (or another account's commit): every open edit of the app is discarded. */
    discardEdits,
  };
}

/** Connect an MCP client to a fresh server over an in-memory transport (service account, default app, writes on). */
export async function connect(options: Partial<CreateServerOptions> = {}) {
  const server = createPlayServer({
    connection: { credentials: { serviceAccountJson: SERVICE_ACCOUNT_JSON }, defaultPackage: PKG, allowWrites: true },
    transport: 'http',
    authMode: 'test',
    retryDelayMs: 0,
    ...options,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = (await client.callTool({ name, arguments: args })) as {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    };
    const textOut = result.content.map(c => c.text).join('\n');
    let parsed: any; // eslint-disable-line @typescript-eslint/no-explicit-any
    try {
      parsed = JSON.parse(textOut);
    } catch {
      parsed = undefined;
    }
    return { text: textOut, json: parsed, isError: Boolean(result.isError) };
  }

  return { client, server, call, close: () => client.close() };
}

/** A production track in the middle of a staged rollout: 414 completed, 415 at 10%. */
export function stagedProduction(): FakeApp {
  return {
    tracks: [
      {
        track: 'production',
        releases: [
          { name: '1.4.0', versionCodes: ['414'], status: 'completed', releaseNotes: [{ language: 'en-US', text: 'Old notes' }] },
          { name: '1.5.0', versionCodes: ['415'], status: 'inProgress', userFraction: 0.1, releaseNotes: [{ language: 'en-US', text: 'New notes' }] },
        ],
      },
      { track: 'beta', releases: [{ name: '1.6.0', versionCodes: ['416'], status: 'completed', releaseNotes: [{ language: 'en-US', text: 'Beta notes' }] }] },
      { track: 'internal', releases: [] },
    ],
    testers: { alpha: ['qa@googlegroups.com'] },
    bundles: [{ versionCode: 414, sha256: 'a'.repeat(64) }, { versionCode: 416, sha256: 'b'.repeat(64) }, { versionCode: 415, sha256: 'c'.repeat(64) }],
    listings: [{ language: 'en-US', title: 'Example', shortDescription: 'Short', fullDescription: 'Full description', video: '' }],
    details: { defaultLanguage: 'en-US', contactEmail: 'dev@example.com' },
  };
}

// =============================================================================
// Fake Cloud Storage: a bulk-reports bucket
// =============================================================================

/** Report text as Play usually writes it: UTF-16 little endian with a byte order mark. */
export function utf16(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
}

/**
 * Routes for fakeGoogle that serve a Cloud Storage bucket: object listings
 * (prefix, maxResults, paging) and downloads with alt=media. `files` maps
 * object names to their bytes (a string is sent as UTF-8).
 */
export function fakeBucket(bucket: string, files: Record<string, string | Buffer>, options: { pageSize?: number } = {}): Record<string, Responder> {
  const base = `/storage/v1/b/${bucket}/o`;
  const routes: Record<string, Responder> = {
    [`GET ${base}`]: req => {
      const prefix = req.query.get('prefix') ?? '';
      const pageSize = Math.min(Number(req.query.get('maxResults') ?? 1000), options.pageSize ?? 1000);
      const names = Object.keys(files)
        .filter(name => name.startsWith(prefix))
        .sort();
      const start = Number(req.query.get('pageToken') ?? 0);
      const page = names.slice(start, start + pageSize);
      return json({
        kind: 'storage#objects',
        ...(page.length ? { items: page.map(name => ({ name, size: String(Buffer.byteLength(files[name])), updated: '2026-11-30T12:00:00.000Z' })) } : {}),
        ...(start + pageSize < names.length ? { nextPageToken: String(start + pageSize) } : {}),
      });
    },
  };
  for (const [name, content] of Object.entries(files)) {
    routes[`GET ${base}/${name}`] = req =>
      req.query.get('alt') === 'media'
        ? new Response(typeof content === 'string' ? content : new Uint8Array(content), { status: 200, headers: { 'content-type': 'text/csv' } })
        : json({ name, bucket });
  }
  return routes;
}

/** Cloud Storage's answer for a bucket that doesn't exist. */
export const NO_SUCH_BUCKET: Responder = () => googleError(404, 'The specified bucket does not exist.', { errors: [{ reason: 'notFound', message: 'The specified bucket does not exist.' }] });

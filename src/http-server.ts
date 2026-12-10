#!/usr/bin/env node

/**
 * Google Play Console MCP Server - Streamable HTTP entry point (VPS / Docker).
 *
 * Follows the TechMavie MCP pattern (mcp-forgejo v3 / mcp-zerobounce v2 /
 * mcp-googlesearchconsole):
 *   - A brand-new McpServer + transport for EVERY request (stateless), so one
 *     caller's Google credentials can never leak into another caller's request.
 *   - Ways to authenticate:
 *       hosted       /mcp/usr_xxx, Authorization: Bearer usr_xxx, X-API-Key: usr_xxx
 *                    or /mcp?api_key=usr_xxx  → resolved via mcp-key-service
 *       self-hosted  X-API-Key: <MCP_API_KEY> + X-Play-Service-Account (JSON or base64)
 *                    or X-Play-Client-Id + X-Play-Client-Secret + X-Play-Refresh-Token
 *                    (falling back to the server's PLAY_* variables)
 *   - Per-request read-only mode: ?read_only=true (or the X-Play-Read-Only header).
 *   - The server only calls Google's fixed endpoints and never reads or writes
 *     local files on behalf of callers (no bundle, APK or image uploads, no
 *     binary downloads). Play's bulk-report CSVs are read into memory only.
 *   - Optional self-hosted headers: X-Play-Default-Package, X-Play-Developer-Id,
 *     X-Play-Reports-Bucket, X-Play-Allow-Writes.
 *
 * Usage:
 *   npm run build && node dist/http-server.js
 */

import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import type { Server } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ALL_TOOLS, SERVER_NAME, SERVER_VERSION, createPlayServer, type ConnectionSettings } from './index.js';
import { TOOL_GROUPS } from './tools/shared.js';
import { nonEmpty, numberFromEnv, parseBoolean } from './config.js';
import { KeyServiceClient } from './utils/key-service.js';
import { Analytics, dashboardHtml } from './utils/analytics.js';
import { safeEqual, sanitizeUrlForLogs } from './utils/security.js';

// =============================================================================
// Configuration
// =============================================================================

const PORT = parseInt(process.env.PORT || '8080', 10);
const HOST = process.env.HOST || '0.0.0.0';
const MCP_API_KEY = process.env.MCP_API_KEY || '';
const MCP_PROTOCOL_VERSION = process.env.MCP_PROTOCOL_VERSION || '2025-11-25';
const ENABLE_MCP_DIAGNOSTICS = process.env.ENABLE_MCP_DIAGNOSTICS === 'true';
const MCP_TRACE_HTTP = process.env.MCP_TRACE_HTTP === 'true';
const KEY_SERVICE_URL = process.env.KEY_SERVICE_URL || '';
const KEY_SERVICE_TOKEN = process.env.KEY_SERVICE_TOKEN || '';
const KEY_SERVICE_SERVER_ID = process.env.KEY_SERVICE_SERVER_ID || 'google-play-console';
const ANALYTICS_DIR = process.env.ANALYTICS_DIR || '/app/data';
const PUBLIC_BASE_PATH = normalizePublicBasePath(process.env.PUBLIC_BASE_PATH || '');
const KEY_PORTAL_URL = process.env.KEY_PORTAL_URL || 'https://mcpkeys.techmavie.digital';
// Optional single-tenant fallback for self-hosted mode (still requires MCP_API_KEY).
const SERVER_CREDENTIALS = {
  serviceAccountJson: nonEmpty(process.env.PLAY_SERVICE_ACCOUNT_JSON),
  clientId: nonEmpty(process.env.PLAY_OAUTH_CLIENT_ID),
  clientSecret: nonEmpty(process.env.PLAY_OAUTH_CLIENT_SECRET),
  refreshToken: nonEmpty(process.env.PLAY_OAUTH_REFRESH_TOKEN),
};
const HAS_SERVER_CREDENTIALS = Object.values(SERVER_CREDENTIALS).some(Boolean);
const SERVER_DEFAULT_PACKAGE = nonEmpty(process.env.PLAY_DEFAULT_PACKAGE);
const SERVER_DEVELOPER_ID = nonEmpty(process.env.PLAY_DEVELOPER_ID);
const SERVER_REPORTS_BUCKET = nonEmpty(process.env.PLAY_REPORTS_BUCKET);
const SERVER_ALLOW_WRITES = parseBoolean(process.env.PLAY_ALLOW_WRITES, false);
// MCP requests are small JSON-RPC messages (a Data safety CSV is the largest argument).
const BODY_LIMIT = process.env.MCP_BODY_LIMIT || '1mb';
const TIMEOUT_MS = numberFromEnv(process.env.PLAY_TIMEOUT_MS, 60_000, 1000);
const MAX_RESPONSE_BYTES = numberFromEnv(process.env.PLAY_MAX_RESPONSE_MB, 20) * 1024 * 1024;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*')
  .split(',')
  .map(origin => origin.trim())
  .filter(Boolean);
const ALLOW_ALL_ORIGINS = ALLOWED_ORIGINS.length === 0 || ALLOWED_ORIGINS.includes('*');

if ((KEY_SERVICE_URL && !KEY_SERVICE_TOKEN) || (!KEY_SERVICE_URL && KEY_SERVICE_TOKEN)) {
  console.error('KEY_SERVICE_URL and KEY_SERVICE_TOKEN must both be set (hosted mode) or both be unset.');
  process.exit(1);
}

if (!MCP_API_KEY) {
  console.warn('MCP_API_KEY is not set: self-hosted /mcp access and /analytics are disabled.');
}

const keyService = new KeyServiceClient({ url: KEY_SERVICE_URL, token: KEY_SERVICE_TOKEN, serverId: KEY_SERVICE_SERVER_ID });
const analytics = new Analytics(ANALYTICS_DIR);
analytics.startAutoSave();

// =============================================================================
// Helpers
// =============================================================================

class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function normalizePublicBasePath(basePath: string): string {
  const trimmed = basePath.trim();
  if (!trimmed || trimmed === '/') return '';
  return (trimmed.startsWith('/') ? trimmed : `/${trimmed}`).replace(/\/+$/, '');
}

function withPublicBasePath(route: string): string {
  return `${PUBLIC_BASE_PATH}${route}`;
}

/**
 * Map a request to a fixed route name for analytics and logs.
 * Express matches routes case-insensitively, so compare case-insensitively too,
 * and never record raw paths: they could contain usr_ keys (/MCP/usr_...) or
 * scanner noise that would grow analytics.json forever.
 */
const KNOWN_ROUTES = new Set(['/', '/health', '/mcp', '/mcp-debug/open', '/.well-known/mcp/server-card.json']);

function normalizeRoute(req: Request): string {
  const p = req.path.toLowerCase().replace(/\/+$/, '') || '/';
  if (p.startsWith('/mcp/')) return '/mcp/:userKey';
  if (KNOWN_ROUTES.has(p)) return p;
  if (p.startsWith('/.well-known/oauth-')) return '/.well-known/oauth-*';
  if (p.startsWith('/analytics')) return '/analytics';
  return '(other)';
}

function traceHttp(req: Request, res: Response, details: Record<string, unknown> = {}): void {
  if (!MCP_TRACE_HTTP) return;
  console.log('[mcp-http]', {
    method: req.method,
    path: normalizeRoute(req),
    accept: req.get('accept'),
    contentType: req.get('content-type'),
    protocolVersion: req.get('mcp-protocol-version'),
    rpcMethod: req.body?.method,
    status: res.statusCode,
    ...details,
  });
}

/** JSON-RPC shaped error so MCP clients can show the message. */
function sendError(req: Request, res: Response, error: HttpError): void {
  if (res.headersSent) return;
  const id = req.body && (typeof req.body.id === 'string' || typeof req.body.id === 'number') ? req.body.id : null;
  res.status(error.status).json({
    jsonrpc: '2.0',
    error: {
      code: error.status >= 500 ? -32603 : -32600,
      message: error.message,
      data: { reason: error.code },
    },
    id,
  });
}

/**
 * The SDK rejects requests whose Accept header doesn't list both
 * application/json and text/event-stream. Some clients omit one, so add them.
 * Patches both req.headers and req.rawHeaders (the SDK's Hono adapter reads both).
 */
function ensureAcceptHeader(req: Request): void {
  const current = req.headers.accept || '';
  const missing = ['application/json', 'text/event-stream'].filter(type => !current.includes(type));
  if (!missing.length) return;
  const value = [current, ...missing].filter(Boolean).join(', ');
  req.headers.accept = value;
  const index = req.rawHeaders.findIndex((name, i) => i % 2 === 0 && name.toLowerCase() === 'accept');
  if (index >= 0) req.rawHeaders[index + 1] = value;
  else req.rawHeaders.push('Accept', value);
}

function queryString(req: Request, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = req.query[name];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

// =============================================================================
// Credential resolution
// =============================================================================

interface Credentials {
  connection: ConnectionSettings;
  authMode: string;
  credentialHint: string;
  setupHint: string;
}

/** ?read_only=true (or X-Play-Read-Only: true) hides the write tools for this request. */
function applyReadOnly(req: Request, credentials: Credentials): Credentials {
  const readOnly = parseBoolean(queryString(req, 'read_only', 'readonly', 'readOnly') ?? req.get('X-Play-Read-Only'), false);
  if (!readOnly) return credentials;
  return { ...credentials, connection: { ...credentials.connection, allowWrites: false } };
}

/** Hosted mode: swap a usr_ key for the caller's Google credentials. */
async function resolveHosted(userKey: string): Promise<Credentials> {
  if (!userKey.startsWith('usr_')) {
    throw new HttpError(401, 'invalid_key', `Expected a personal key starting with "usr_". Create one for Google Play Console at ${KEY_PORTAL_URL}`);
  }
  if (!keyService.enabled) {
    throw new HttpError(503, 'service_unavailable', 'Hosted key mode is not configured on this server.');
  }

  const result = await keyService.resolve(userKey);
  if (!result.ok) {
    if (result.reason === 'invalid_key') {
      throw new HttpError(
        403,
        'invalid_key',
        `This key is invalid, revoked or suspended, or it is not a Google Play Console connection. Check your connection at ${KEY_PORTAL_URL}`,
      );
    }
    if (result.reason === 'malformed_response') {
      throw new HttpError(
        502,
        'malformed_response',
        `The key service returned no Google credentials for this key. Re-save your Google Play Console connection ` +
          `(the service account JSON key) at ${KEY_PORTAL_URL}`,
      );
    }
    throw new HttpError(503, 'service_unavailable', 'The key service is temporarily unavailable. Please try again shortly.');
  }

  const c = result.credentials;
  const hint = `Update your Google Play Console connection at ${KEY_PORTAL_URL}.`;
  return {
    connection: {
      credentials: { serviceAccountJson: c.serviceAccountJson, clientId: c.clientId, clientSecret: c.clientSecret, refreshToken: c.refreshToken },
      defaultPackage: c.defaultPackage,
      defaultDeveloperId: c.developerId,
      reportsBucket: c.reportsBucket,
      allowWrites: parseBoolean(c.allowWrites, false),
    },
    authMode: 'hosted (mcp-key-service)',
    credentialHint: hint,
    setupHint: hint,
  };
}

/** Self-hosted mode: shared MCP_API_KEY gate + the caller's Google credentials in headers (or the server's own). */
function resolveSelfHosted(req: Request): Credentials {
  if (!MCP_API_KEY) {
    throw new HttpError(503, 'server_misconfigured', 'Self-hosted mode is disabled: MCP_API_KEY is not set on this server.');
  }
  if (!safeEqual(req.get('X-API-Key'), MCP_API_KEY)) {
    throw new HttpError(401, 'unauthorized', 'Invalid or missing X-API-Key header.');
  }

  const fromHeaders = {
    serviceAccountJson: nonEmpty(req.get('X-Play-Service-Account')),
    clientId: nonEmpty(req.get('X-Play-Client-Id')),
    clientSecret: nonEmpty(req.get('X-Play-Client-Secret')),
    refreshToken: nonEmpty(req.get('X-Play-Refresh-Token')),
  };
  const callerSentCredentials = Object.values(fromHeaders).some(Boolean);
  if (!callerSentCredentials && !HAS_SERVER_CREDENTIALS) {
    throw new HttpError(
      400,
      'missing_config',
      'Send Google credentials: X-Play-Service-Account (the key JSON, or base64 of it), or X-Play-Client-Id + ' +
        'X-Play-Client-Secret + X-Play-Refresh-Token.',
    );
  }

  return {
    connection: {
      credentials: callerSentCredentials ? fromHeaders : SERVER_CREDENTIALS,
      defaultPackage: nonEmpty(req.get('X-Play-Default-Package')) ?? SERVER_DEFAULT_PACKAGE,
      defaultDeveloperId: nonEmpty(req.get('X-Play-Developer-Id')) ?? SERVER_DEVELOPER_ID,
      reportsBucket: nonEmpty(req.get('X-Play-Reports-Bucket')) ?? SERVER_REPORTS_BUCKET,
      // Callers decide for their own credentials; the server's credentials follow PLAY_ALLOW_WRITES.
      allowWrites: callerSentCredentials ? parseBoolean(req.get('X-Play-Allow-Writes'), false) : SERVER_ALLOW_WRITES,
    },
    authMode: callerSentCredentials ? 'self-hosted (X-API-Key + credential headers)' : 'self-hosted (X-API-Key + server credentials)',
    credentialHint: callerSentCredentials ? 'Send corrected credentials in the X-Play-* headers.' : 'Fix the PLAY_* variables on the server.',
    setupHint: 'Send X-Play-Service-Account, or X-Play-Client-Id + X-Play-Client-Secret + X-Play-Refresh-Token.',
  };
}

const CREDENTIAL_HEADERS = ['X-Play-Service-Account', 'X-Play-Client-Id', 'X-Play-Client-Secret', 'X-Play-Refresh-Token'];

/** Pick the auth mode for a request to /mcp (no key in the path). */
async function resolveFromRequest(req: Request): Promise<Credentials> {
  // A usr_ key sent in a header (for clients that support custom headers) keeps it out of URLs entirely.
  const bearerKey = /^Bearer\s+(usr_\S+)$/i.exec(req.get('Authorization') || '')?.[1];
  if (bearerKey) return resolveHosted(bearerKey);
  const headerKey = req.get('X-API-Key');
  if (headerKey?.startsWith('usr_')) return resolveHosted(headerKey);

  if (headerKey || CREDENTIAL_HEADERS.some(name => req.get(name))) return resolveSelfHosted(req);

  const queryKey = queryString(req, 'api_key', 'apiKey');
  if (queryKey !== undefined && queryKey.trim()) {
    if (!queryKey.startsWith('usr_')) {
      // Raw secrets in URLs end up in proxy logs, so only usr_ keys are accepted there.
      throw new HttpError(
        400,
        'raw_key_not_supported',
        `Only personal usr_ keys are accepted in the URL. Create one at ${KEY_PORTAL_URL} and connect to /mcp/usr_..., ` +
          'or use the X-API-Key + X-Play-* headers on a self-hosted server.',
      );
    }
    return resolveHosted(queryKey);
  }

  throw new HttpError(
    401,
    'missing_auth',
    `Authentication required. Connect to ${withPublicBasePath('/mcp/usr_...')} (or send "Authorization: Bearer usr_...") with your personal key from ${KEY_PORTAL_URL}, ` +
      'or (self-hosted) send X-API-Key plus the X-Play-* credential headers.',
  );
}

// =============================================================================
// Per-request MCP handling
// =============================================================================

function createDiagnosticsServer(): McpServer {
  const server = new McpServer({ name: `${SERVER_NAME} (diagnostics)`, version: SERVER_VERSION });
  server.registerTool(
    'diagnostics_ping',
    { title: 'Diagnostics ping', description: 'Returns "pong". Verifies transport and initialization only.', annotations: { readOnlyHint: true } },
    async () => ({ content: [{ type: 'text', text: 'pong' }] }),
  );
  return server;
}

async function serveMcp(req: Request, res: Response, credentials: Credentials | null): Promise<void> {
  const server = credentials
    ? createPlayServer({
        connection: credentials.connection,
        transport: 'http',
        authMode: credentials.authMode,
        credentialHint: credentials.credentialHint,
        setupHint: credentials.setupHint,
        timeoutMs: TIMEOUT_MS,
        maxResponseBytes: MAX_RESPONSE_BYTES,
        onToolComplete: event => analytics.trackToolCall(event.tool, event.isError, event.durationMs),
      })
    : createDiagnosticsServer();

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
    enableJsonResponse: true, // plain JSON responses: simpler for proxies and curl
  });

  // Idempotent cleanup once the response is done (not before: tearing down in a
  // `finally` can drop the body of a response whose headers were already sent).
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    void transport.close();
    void server.close();
  };
  res.once('finish', cleanup);
  res.once('close', cleanup);

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** Express handler factory for the MCP endpoints. */
function mcpHandler(getCredentials: ((req: Request) => Promise<Credentials>) | null) {
  return async (req: Request, res: Response) => {
    // Stateless server: there is no session to stream (GET) or terminate (DELETE).
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendError(req, res, new HttpError(405, 'method_not_allowed', 'Method not allowed. Send MCP JSON-RPC requests with POST.'));
      return;
    }

    try {
      ensureAcceptHeader(req);
      const credentials = getCredentials ? applyReadOnly(req, await getCredentials(req)) : null;
      await serveMcp(req, res, credentials);
      traceHttp(req, res, { authMode: credentials?.authMode ?? 'diagnostics' });
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.status >= 500) console.error(`[mcp] ${error.code}: ${error.message} (${sanitizeUrlForLogs(req.originalUrl)})`);
        traceHttp(req, res, { error: error.code });
        sendError(req, res, error);
        return;
      }
      console.error(`[mcp] Unhandled error for ${sanitizeUrlForLogs(req.originalUrl)}:`, error);
      sendError(req, res, new HttpError(500, 'internal_error', 'Unexpected server error.'));
    }
  };
}

// =============================================================================
// Express app
// =============================================================================

const app = express();

// Only trust X-Forwarded-For from local proxies (nginx on the host / Docker network).
app.set('trust proxy', 'loopback, linklocal, uniquelocal');
app.disable('x-powered-by');

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || ALLOW_ALL_ORIGINS || ALLOWED_ORIGINS.includes(origin)) callback(null, true);
      else callback(new Error('Not allowed by CORS'));
    },
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Accept',
      'Authorization',
      'Mcp-Session-Id',
      'Mcp-Protocol-Version',
      'Last-Event-ID',
      'X-API-Key',
      ...CREDENTIAL_HEADERS,
      'X-Play-Default-Package',
      'X-Play-Developer-Id',
      'X-Play-Reports-Bucket',
      'X-Play-Allow-Writes',
      'X-Play-Read-Only',
    ],
    exposedHeaders: ['Mcp-Session-Id', 'Mcp-Protocol-Version'],
    maxAge: 86400,
  }),
);

app.use(express.json({ limit: BODY_LIMIT }));

// Track every request except the analytics endpoints themselves.
app.use((req: Request, _res: Response, next: NextFunction) => {
  if (!req.path.startsWith('/analytics')) {
    analytics.trackRequest({
      method: req.method,
      endpoint: normalizeRoute(req),
      ip: req.ip || req.socket.remoteAddress || 'unknown',
      userAgent: req.get('user-agent'),
    });
  }
  next();
});

// ---- Info & health -----------------------------------------------------------

app.get('/', (_req: Request, res: Response) => {
  res.json({
    name: SERVER_NAME,
    version: SERVER_VERSION,
    description:
      'MCP server for the Google Play Console: releases and staged rollouts, tracks and testers, store listings, reviews, ' +
      'Android vitals, install and store listing statistics, subscriptions and one-time products, orders and purchases, ' +
      'users and permissions',
    transport: 'streamable-http',
    protocolVersion: MCP_PROTOCOL_VERSION,
    tools: ALL_TOOLS.length,
    endpoints: {
      mcp: withPublicBasePath('/mcp/{usr_key}'),
      mcpSelfHosted: withPublicBasePath('/mcp'),
      health: withPublicBasePath('/health'),
      serverCard: withPublicBasePath('/.well-known/mcp/server-card.json'),
      analytics: withPublicBasePath('/analytics'),
      analyticsDashboard: withPublicBasePath('/analytics/dashboard'),
      ...(ENABLE_MCP_DIAGNOSTICS ? { diagnostics: withPublicBasePath('/mcp-debug/open') } : {}),
    },
    options: { readOnly: '?read_only=true' },
    getAKey: KEY_PORTAL_URL,
    documentation: 'https://github.com/hithereiamaliff/mcp-googleplayconsole',
  });
});

app.get('/health', (_req: Request, res: Response) => {
  res.json({
    status: 'healthy',
    server: SERVER_NAME,
    version: SERVER_VERSION,
    transport: 'streamable-http',
    protocolVersion: MCP_PROTOCOL_VERSION,
    uptime: analytics.uptime(),
    keyService: keyService.enabled ? 'configured' : 'not configured',
    timestamp: new Date().toISOString(),
  });
});

// ---- Discovery ---------------------------------------------------------------

app.get('/.well-known/mcp/server-card.json', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.json({
    $schema: 'https://static.modelcontextprotocol.io/schemas/mcp-server-card/v1.json',
    version: '1.0',
    protocolVersion: MCP_PROTOCOL_VERSION,
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    description:
      'Google Play Console: releases and staged rollouts (production changes are a dry run unless confirmed), tracks and ' +
      'testers, store listings, reviews and replies, Android vitals and crash reports, install, store listing and rating ' +
      'statistics from Play\'s bulk reports, subscriptions, one-time products, orders and purchases, users and permissions, ' +
      'app recovery and Data safety. Write tools appear only for connections that allow writes.',
    transport: { type: 'streamable-http', endpoint: withPublicBasePath('/mcp') },
    authentication: { required: true },
    tools: ALL_TOOLS.map(tool => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      group: TOOL_GROUPS[tool.group],
      requiresWriteAccess: tool.annotations.readOnlyHint !== true,
      annotations: tool.annotations,
    })),
  });
});

// This server doesn't implement OAuth; answer clearly so clients don't keep probing.
app.all(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/{*path}'], (_req: Request, res: Response) => {
  res.status(404).json({ error: 'oauth_metadata_not_supported' });
});
app.all(['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/{*path}'], (_req: Request, res: Response) => {
  res.status(404).json({ error: 'oauth_metadata_not_supported' });
});

// ---- Analytics (data requires MCP_API_KEY) --------------------------------------

function requireApiKey(req: Request, res: Response): boolean {
  if (!MCP_API_KEY) {
    res.status(503).json({ error: 'server_misconfigured', message: 'Set MCP_API_KEY to enable analytics.' });
    return false;
  }
  if (safeEqual(req.get('X-API-Key'), MCP_API_KEY)) return true;
  res.status(401).json({ error: 'unauthorized', message: 'Valid X-API-Key header required.' });
  return false;
}

app.get('/analytics', (req: Request, res: Response) => {
  if (!requireApiKey(req, res)) return;
  res.json(analytics.summary(SERVER_NAME));
});

app.get('/analytics/tools', (req: Request, res: Response) => {
  if (!requireApiKey(req, res)) return;
  res.json(analytics.toolStats());
});

app.get('/analytics/dashboard', (_req: Request, res: Response) => {
  res.type('html').send(dashboardHtml(SERVER_NAME));
});

// ---- MCP endpoints -------------------------------------------------------------

if (ENABLE_MCP_DIAGNOSTICS) {
  app.all('/mcp-debug/open', mcpHandler(null));
}

// Hosted (recommended): https://mcp.techmavie.digital/googleplayconsole/mcp/usr_xxx
app.all('/mcp/:userKey', mcpHandler(async req => resolveHosted(String(req.params.userKey))));

// Hosted via header or ?api_key=usr_xxx, or self-hosted via headers.
app.all('/mcp', mcpHandler(resolveFromRequest));

// ---- Fallbacks -------------------------------------------------------------------

app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: 'not_found', message: 'Unknown endpoint. See / for available endpoints.' });
});

// Body-parser and CORS errors → JSON instead of an HTML stack trace.
app.use((error: Error & { status?: number; type?: string }, req: Request, res: Response, _next: NextFunction) => {
  if (error.type === 'entity.too.large') {
    sendError(req, res, new HttpError(413, 'payload_too_large', `Request body is larger than ${BODY_LIMIT}.`));
  } else if (error.type === 'entity.parse.failed') {
    if (!res.headersSent) res.status(400).json({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error: invalid JSON' }, id: null });
  } else if (error.message === 'Not allowed by CORS') {
    if (!res.headersSent) res.status(403).json({ error: 'cors_rejected', message: 'Origin not allowed.' });
  } else {
    console.error('Unhandled HTTP error:', error);
    if (!res.headersSent) res.status(500).json({ error: 'internal_error', message: 'Unexpected server error.' });
  }
});

// =============================================================================
// Start & graceful shutdown
// =============================================================================

const httpServer: Server = app.listen(PORT, HOST, (error?: Error) => {
  // Express 5 passes startup errors (e.g. port already in use) to this callback.
  if (error) {
    console.error(`Failed to start on ${HOST}:${PORT}: ${error.message}`);
    process.exit(1);
  }
  const line = '='.repeat(64);
  console.log(line);
  console.log(`${SERVER_NAME} (Streamable HTTP) v${SERVER_VERSION}`);
  console.log(line);
  console.log(`Listening:        http://${HOST}:${PORT}`);
  console.log(`MCP (hosted):     ${withPublicBasePath('/mcp/usr_...')}  or  ${withPublicBasePath('/mcp?api_key=usr_...')}`);
  console.log(`MCP (self-host):  ${withPublicBasePath('/mcp')} with X-API-Key + X-Play-* credential headers`);
  console.log(`Health:           ${withPublicBasePath('/health')}`);
  console.log(`Server card:      ${withPublicBasePath('/.well-known/mcp/server-card.json')}`);
  console.log(`Analytics:        ${withPublicBasePath('/analytics/dashboard')}`);
  console.log(`Tools:            ${ALL_TOOLS.length} total (write tools only for connections that allow writes)`);
  console.log(`Key service:      ${keyService.enabled ? `configured (${KEY_SERVICE_URL}, server_id=${KEY_SERVICE_SERVER_ID})` : 'not configured'}`);
  console.log(`Self-hosted auth: ${MCP_API_KEY ? 'enabled' : 'disabled (set MCP_API_KEY)'}`);
  console.log(`Server creds:     ${HAS_SERVER_CREDENTIALS ? `set (self-hosted fallback, writes ${SERVER_ALLOW_WRITES ? 'on' : 'off'})` : 'not set'}`);
  console.log(`Diagnostics:      ${ENABLE_MCP_DIAGNOSTICS ? 'enabled' : 'disabled'} | HTTP tracing: ${MCP_TRACE_HTTP ? 'on' : 'off'}`);
  console.log(`CORS origins:     ${ALLOW_ALL_ORIGINS ? '*' : ALLOWED_ORIGINS.join(', ')}`);
  console.log(line);
});

function shutdown(signal: string): void {
  console.log(`Received ${signal}, saving analytics and shutting down...`);
  analytics.save();
  keyService.dispose();
  httpServer.close(() => process.exit(0));
  // Don't hang forever on open connections.
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

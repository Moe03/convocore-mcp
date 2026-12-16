#!/usr/bin/env node

/**
 * Convocore MCP — hosted Streamable HTTP transport
 *
 * Deploy behind HTTPS (https://mcp.convocore.ai/mcp and https://mcp.convocore.app/mcp). Clients authenticate with:
 *   Authorization: Bearer <WORKSPACE_SECRET>
 *   or (Claude connectors) ?token=<WORKSPACE_SECRET> on the MCP URL
 *   or x-api-key / x-auth-token headers
 *
 * Optional per-request region override:
 *   X-Convocore-Region: eu-gcp | na-gcp
 *   or ?region=eu-gcp|na-gcp
 *
 * Stdio / npx entrypoint (dist/index.js) is unchanged.
 */

import { RegionDetectionError, resolveApiRegion } from './region-detect.js';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { createMcpServer } from './index.js';
import { buildConfig } from './config.js';
import {
  createRequestContext,
  runWithRequestContext,
  type RequestContextStore,
} from './request-context.js';
import { isMcpPathname, isOfficialMcpHost, OFFICIAL_MCP_HOSTS } from './connector-url.js';
import { resolveHostedWorkspaceSecret } from './hosted-auth.js';
import { handleHostedOAuth, requestHost, wwwAuthenticateChallenge } from './hosted-oauth.js';
import { buildInstallLinks, normalizeRegion } from './install-links.js';
import { ConvocoreApiRequestError, ConvocoreClient } from './convocore-client.js';
import {
  grayLabelDisplayName,
  grayLabelHosts,
  isClientToken,
  isGrayLabelHost,
  parseGrayLabelSession,
  regionFromClientToken,
  type GrayLabelSession,
} from './gray-label.js';
import {
  extractWorkspaceNameFromPayload,
  formatMcpDisplayName,
  sanitizeWorkspaceName,
} from './mcp-display-name.js';
import { PACKAGE_VERSION } from './package-meta.js';
import { pickForwardedApiHeaders } from './forwarded-api-headers.js';
import { EXIT_FLUSH_TIMEOUT_MS, flushTelemetry } from './telemetry.js';

const PORT = Number(process.env.PORT || 3009);
const HOST = process.env.HOST || '0.0.0.0';
const MCP_PATH = process.env.MCP_HTTP_PATH || '/mcp';
/** Default ~1 year. Set CONVOCORE_HOSTED_SESSION_IDLE_MS=0 to disable idle eviction. */
const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;
const SESSION_IDLE_MS = (() => {
  const raw = process.env.CONVOCORE_HOSTED_SESSION_IDLE_MS;
  if (raw === undefined || raw === '') return ONE_YEAR_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : ONE_YEAR_MS;
})();
const STARTED_AT = Date.now();
const INSTALL_LINKS_PATH = '/v1/install-links';

function resolveRequestSecret(req: IncomingMessage): string | null {
  return resolveHostedWorkspaceSecret(req.headers.authorization, {
    requestUrl: req.url,
    hostHeader: typeof req.headers.host === 'string' ? req.headers.host : undefined,
    apiKeyHeader: req.headers['x-api-key'],
    authTokenHeader: req.headers['x-auth-token'],
  });
}

type SessionRecord = {
  transport: StreamableHTTPServerTransport;
  server: Server;
  context: RequestContextStore;
  workspaceSecret: string;
  lastSeenAt: number;
  /** Gray-label client session (agency host + `gl_` token). Mutated in place on refresh. */
  grayLabel?: GrayLabelSession;
  grayLabelRefreshedAt?: number;
};

/** How long a gray-label session trusts its agent list / brand before re-reading it. */
const GRAY_LABEL_REFRESH_MS = 60_000;

class GrayLabelAuthError extends Error {}

function isGrayLabelRequest(req: IncomingMessage): boolean {
  return isGrayLabelHost(requestHost(req));
}

/** Scope + brand for a client token. Throws GrayLabelAuthError when the API refuses it. */
async function loadGrayLabelSession(client: ConvocoreClient): Promise<GrayLabelSession> {
  try {
    return parseGrayLabelSession(await client.getClientMcpSession());
  } catch (error) {
    if (error instanceof ConvocoreApiRequestError && (error.status === 401 || error.status === 403)) {
      throw new GrayLabelAuthError(error.message || 'This connection is no longer valid.');
    }
    throw error;
  }
}

const sessions = new Map<string, SessionRecord>();

function parseAllowedHosts(): string[] {
  const raw = process.env.CONVOCORE_HOSTED_ALLOWED_HOSTS?.trim();
  const fromEnv = raw
    ? raw.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)
    : [];
  return [...new Set([...OFFICIAL_MCP_HOSTS, ...grayLabelHosts(), ...fromEnv])];
}

function secretsEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

function parseRegionValue(raw: string | undefined): 'eu-gcp' | 'na-gcp' | undefined {
  if (!raw) return undefined;
  const value = raw.trim().toLowerCase();
  if (value === 'eu-gcp' || value === 'eu') return 'eu-gcp';
  if (value === 'na-gcp' || value === 'na') return 'na-gcp';
  return undefined;
}

/** Prefer X-Convocore-Region; fall back to ?region= on the request URL (Claude connectors). */
function parseApiRegion(req: IncomingMessage): 'eu-gcp' | 'na-gcp' | undefined {
  const headerRaw = req.headers['x-convocore-region'];
  const fromHeader = parseRegionValue(
    Array.isArray(headerRaw) ? headerRaw[0] : headerRaw
  );
  if (fromHeader) return fromHeader;

  try {
    const host = req.headers.host || 'localhost';
    const url = new URL(req.url || '/', `http://${host}`);
    return parseRegionValue(url.searchParams.get('region') ?? undefined);
  } catch {
    return undefined;
  }
}

/**
 * Best-effort workspace label for connector / MCP display names.
 * Prefer explicit input; otherwise try GET /workspaces/{id} or list.
 */
async function resolveWorkspaceName(args: {
  workspaceSecret: string;
  apiRegion?: 'eu-gcp' | 'na-gcp';
  workspaceName?: string;
  workspaceId?: string;
}): Promise<string | undefined> {
  const explicit = sanitizeWorkspaceName(args.workspaceName);
  if (explicit) return explicit;

  const config = buildConfig({
    workspaceSecret: args.workspaceSecret,
    apiRegion: args.apiRegion,
    workspaceId: args.workspaceId,
  });
  const client = new ConvocoreClient(config);
  const workspaceId = config.workspaceId?.trim() || args.workspaceId?.trim();

  try {
    if (workspaceId) {
      const single = await client.getWorkspace(workspaceId);
      const fromSingle = extractWorkspaceNameFromPayload(single);
      if (fromSingle) return fromSingle;
    }
  } catch {
    // fall through to list
  }

  try {
    const listed = await client.listWorkspaces();
    return extractWorkspaceNameFromPayload(listed);
  } catch {
    return undefined;
  }
}

function isInitBody(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  if (isInitializeRequest(body)) return true;
  if (Array.isArray(body)) {
    return body.some((item) => isInitializeRequest(item));
  }
  return false;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return undefined;
  return JSON.parse(text) as unknown;
}

function applyCors(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    [
      'Content-Type',
      'Accept',
      'Authorization',
      'X-Api-Key',
      'X-Auth-Token',
      'Mcp-Session-Id',
      'MCP-Protocol-Version',
      'Last-Event-ID',
      'X-Convocore-Region',
      'X-VG-Ai-Wizard',
      'X-VG-Workspace-Id',
    ].join(', ')
  );
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, MCP-Protocol-Version');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function authRequiredMessage(req: IncomingMessage): string {
  return isGrayLabelRequest(req)
    ? 'Authorization required: connect from your dashboard to get a connection link.'
    : 'Authorization required: Bearer <WORKSPACE_SECRET> or ?token=<WORKSPACE_SECRET> on the MCP URL';
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (!res.getHeader('Content-Type')) {
    res.setHeader('Content-Type', 'application/json');
  }
  res.writeHead(status);
  res.end(JSON.stringify(payload));
}

function sendUnauthorized(
  req: IncomingMessage,
  res: ServerResponse,
  message: string
): void {
  res.setHeader('WWW-Authenticate', wwwAuthenticateChallenge(req));
  sendJson(res, 401, {
    jsonrpc: '2.0',
    error: { code: -32001, message },
    id: null,
  });
}

function getHeaderSessionId(req: IncomingMessage): string | undefined {
  const headerSessionId = req.headers['mcp-session-id'];
  if (typeof headerSessionId === 'string') return headerSessionId;
  if (Array.isArray(headerSessionId)) return headerSessionId[0];
  return undefined;
}

async function destroySession(sessionId: string): Promise<void> {
  const record = sessions.get(sessionId);
  if (!record) return;
  sessions.delete(sessionId);
  try {
    await record.transport.close();
  } catch {
    // ignore
  }
  try {
    await record.server.close();
  } catch {
    // ignore
  }
}

async function createSession(
  workspaceSecret: string,
  apiRegion?: 'eu-gcp' | 'na-gcp',
  displayHints?: { workspaceName?: string; displayName?: string },
  extraApiHeaders?: Record<string, string>,
  grayLabel = false
): Promise<SessionRecord> {
  // The session keeps the region for its whole life: explicit (?region= / X-Convocore-Region), the client
  // token's own region, or the region that owns the secret (detected once, never a silent EU default).
  const sessionRegion = grayLabel
    ? regionFromClientToken(workspaceSecret)
    : await resolveApiRegion(workspaceSecret, apiRegion);
  const config = buildConfig({
    workspaceSecret,
    apiRegion: sessionRegion,
    extraApiHeaders: grayLabel ? undefined : extraApiHeaders,
    clientScoped: grayLabel,
  });
  const context = createRequestContext(config);

  let grayLabelSession: GrayLabelSession | undefined;
  if (grayLabel) {
    grayLabelSession = await loadGrayLabelSession(context.client);
    if (grayLabelSession.workspaceId) config.workspaceId = grayLabelSession.workspaceId;
  }

  let record!: SessionRecord;

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    enableDnsRebindingProtection: process.env.CONVOCORE_HOSTED_DNS_PROTECTION === 'true',
    allowedHosts: parseAllowedHosts(),
    onsessioninitialized: (sessionId) => {
      sessions.set(sessionId, record);
    },
    onsessionclosed: (sessionId) => {
      sessions.delete(sessionId);
    },
  });

  let displayName: string;
  if (grayLabelSession) {
    displayName = grayLabelDisplayName(grayLabelSession);
  } else {
    const workspaceName =
      sanitizeWorkspaceName(displayHints?.workspaceName) ||
      (await resolveWorkspaceName({
        workspaceSecret,
        apiRegion: sessionRegion,
        workspaceId: config.workspaceId,
      }));
    displayName = formatMcpDisplayName({
      name: displayHints?.displayName,
      workspaceName,
    });
  }

  const server = createMcpServer({ name: displayName, hosted: true, grayLabel: grayLabelSession });
  record = {
    transport,
    server,
    context,
    workspaceSecret,
    lastSeenAt: Date.now(),
    grayLabel: grayLabelSession,
    grayLabelRefreshedAt: grayLabelSession ? Date.now() : undefined,
  };
  await server.connect(transport);
  return record;
}

/**
 * Keep a long-lived gray-label session in step with the agency: newly assigned / removed
 * agents, brand changes, and revoked connections (→ GrayLabelAuthError).
 */
async function refreshGrayLabelSession(record: SessionRecord): Promise<void> {
  if (!record.grayLabel) return;
  if (Date.now() - (record.grayLabelRefreshedAt || 0) < GRAY_LABEL_REFRESH_MS) return;
  const fresh = await runWithRequestContext(record.context, () => loadGrayLabelSession(record.context.client));
  Object.assign(record.grayLabel, fresh);
  record.grayLabelRefreshedAt = Date.now();
}

async function resolveSession(
  req: IncomingMessage,
  res: ServerResponse,
  parsedBody?: unknown
): Promise<SessionRecord | null> {
  const sessionId = getHeaderSessionId(req);
  const secret = resolveRequestSecret(req);

  if (sessionId) {
    const existing = sessions.get(sessionId);
    if (!existing) {
      sendJson(res, 404, {
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unknown MCP session' },
        id: null,
      });
      return null;
    }

    if (
      !secret ||
      !secretsEqual(secret, existing.workspaceSecret) ||
      Boolean(existing.grayLabel) !== isGrayLabelRequest(req)
    ) {
      sendUnauthorized(req, res, authRequiredMessage(req));
      return null;
    }

    if (existing.grayLabel) {
      try {
        await refreshGrayLabelSession(existing);
      } catch (error) {
        if (error instanceof GrayLabelAuthError) {
          await destroySession(sessionId);
          sendUnauthorized(req, res, error.message);
          return null;
        }
        // API hiccup: keep serving with the last known scope (the API still enforces it).
        console.error('[hosted] gray-label refresh failed:', error);
      }
    }

    existing.lastSeenAt = Date.now();
    const forwarded = existing.grayLabel ? {} : pickForwardedApiHeaders(req);
    if (Object.keys(forwarded).length > 0) {
      const merged = {
        ...(existing.context.config.extraApiHeaders || {}),
        ...forwarded,
      };
      existing.context.config.extraApiHeaders = merged;
      existing.context.client.setExtraApiHeaders(merged);
    }
    return existing;
  }

  if (!isInitBody(parsedBody)) {
    sendJson(res, 400, {
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message:
          'Missing Mcp-Session-Id header. Send an initialize request with Authorization (or ?token=) first.',
      },
      id: null,
    });
    return null;
  }

  if (!secret) {
    // Claude custom connectors require OAuth DCR. WWW-Authenticate points at our AS.
    // Install links include ?token= so /oauth/authorize can auto-approve.
    sendUnauthorized(req, res, authRequiredMessage(req));
    return null;
  }

  // Agency host takes client tokens only; client tokens work only on the agency host.
  const grayLabel = isGrayLabelRequest(req);
  if (grayLabel !== isClientToken(secret)) {
    sendUnauthorized(
      req,
      res,
      grayLabel
        ? 'This address only accepts connection links created from your dashboard.'
        : 'This token is a client connection token; use the connection link it was issued with.'
    );
    return null;
  }

  try {
    return await createSession(
      secret,
      parseApiRegion(req),
      parseDisplayHints(req),
      pickForwardedApiHeaders(req),
      grayLabel
    );
  } catch (error) {
    if (error instanceof GrayLabelAuthError) {
      sendUnauthorized(req, res, error.message);
      return null;
    }
    if (error instanceof RegionDetectionError) {
      console.error('[hosted] region detection failed:', error.message);
      sendUnauthorized(req, res, error.message);
      return null;
    }
    throw error;
  }
}

function parseDisplayHints(req: IncomingMessage): {
  workspaceName?: string;
  displayName?: string;
} {
  try {
    const host = req.headers.host || 'localhost';
    const url = new URL(req.url || '/', `http://${host}`);
    return {
      workspaceName:
        url.searchParams.get('workspaceName')?.trim() ||
        url.searchParams.get('workspace_name')?.trim() ||
        undefined,
      displayName:
        url.searchParams.get('mcpName')?.trim() ||
        url.searchParams.get('name')?.trim() ||
        undefined,
    };
  } catch {
    return {};
  }
}

async function handleMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  parsedBody?: unknown
): Promise<void> {
  const session = await resolveSession(req, res, parsedBody);
  if (!session) return;

  await runWithRequestContext(session.context, async () => {
    await session.transport.handleRequest(req, res, parsedBody);
  });
}

/**
 * Install links for a client connection token on the agency host. Name = "{Agency} - {Client}",
 * no platform-named headers. Body: { token } (or { workspaceSecret } for parity).
 */
async function handleGrayLabelInstallLinks(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method === 'GET') {
    sendJson(res, 200, { ok: true, method: 'POST', path: INSTALL_LINKS_PATH, body: { token: '<connection token>' } });
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'GET, POST, OPTIONS' });
    res.end();
    return;
  }
  try {
    const body = (await readJsonBody(req)) as Record<string, unknown> | undefined;
    const token =
      typeof body?.token === 'string' ? body.token.trim() : typeof body?.workspaceSecret === 'string' ? body.workspaceSecret.trim() : '';
    if (!isClientToken(token)) {
      sendJson(res, 400, { error: 'A connection token from your dashboard is required.' });
      return;
    }
    const region = regionFromClientToken(token);
    if (!region) {
      sendJson(res, 400, { error: 'Invalid connection token.' });
      return;
    }
    const client = new ConvocoreClient(buildConfig({ workspaceSecret: token, apiRegion: region, clientScoped: true }));
    const session = await loadGrayLabelSession(client);
    const host = requestHost(req).split(',')[0].trim();
    const links = buildInstallLinks({
      mcpUrl: `https://${host}${MCP_PATH}`,
      workspaceSecret: token,
      region,
      name: grayLabelDisplayName(session),
      grayLabel: true,
    });
    sendJson(res, 200, { ok: true, ...links });
  } catch (error) {
    const status = error instanceof GrayLabelAuthError ? 401 : 400;
    sendJson(res, status, { error: error instanceof Error ? error.message : 'Invalid request' });
  }
}

function normalizePath(url: string | undefined): string {
  if (!url) return '/';
  const q = url.indexOf('?');
  return q === -1 ? url : url.slice(0, q);
}

if (SESSION_IDLE_MS > 0) {
  setInterval(() => {
    const now = Date.now();
    for (const [sessionId, record] of sessions.entries()) {
      if (now - record.lastSeenAt > SESSION_IDLE_MS) {
        void destroySession(sessionId);
      }
    }
  }, Math.min(60_000, Math.max(5_000, Math.floor(SESSION_IDLE_MS / 6)))).unref();
}

const httpServer = createServer(async (req, res) => {
  applyCors(req, res);

  const pathname = normalizePath(req.url);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Glama connector ownership claim for mcp.convocore.app; must stay published to stay verified.
  if (req.method === 'GET' && pathname === '/.well-known/glama.json') {
    sendJson(res, 200, {
      $schema: 'https://glama.ai/mcp/schemas/connector.json',
      claim: 'glama_claim_ib3xsWxe6Kx5JCOCkPL_JVoEMNiZttUi',
    });
    return;
  }

  // OpenAI plugin directory domain verification for mcp.convocore.ai: the token alone, as plain text.
  if (req.method === 'GET' && pathname === '/.well-known/openai-apps-challenge') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('uxXiM_BooIBrOR7PEB7S36-35RKLubPmyOiw7oXzVkE');
    return;
  }

  if (req.method === 'GET' && (pathname === '/health' || pathname === '/') && isGrayLabelRequest(req)) {
    sendJson(res, 200, { ok: true, service: 'mcp', path: MCP_PATH });
    return;
  }

  if (req.method === 'GET' && (pathname === '/health' || pathname === '/')) {
    sendJson(res, 200, {
      ok: true,
      service: 'convocore-mcp-hosted',
      version: PACKAGE_VERSION,
      path: MCP_PATH,
      installLinksPath: INSTALL_LINKS_PATH,
      oauth: true,
      sessionIdleMs: SESSION_IDLE_MS,
      port: PORT,
      sessions: sessions.size,
      uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
    });
    return;
  }

  if (await handleHostedOAuth(req, res, pathname, MCP_PATH)) {
    return;
  }

  if (pathname === INSTALL_LINKS_PATH && isGrayLabelRequest(req)) {
    await handleGrayLabelInstallLinks(req, res);
    return;
  }

  if (pathname === INSTALL_LINKS_PATH) {
    if (req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        method: 'POST',
        path: INSTALL_LINKS_PATH,
        body: {
          mcpUrl: 'https://mcp.convocore.ai/mcp',
          workspaceSecret: '<WORKSPACE_SECRET>',
          region: 'eu-gcp | na-gcp',
          workspaceName: 'Acme Corp (optional — builds name "Convocore Acme Corp")',
          name: 'Full override (optional)',
          workspaceId: 'optional — used to look up workspaceName when omitted',
        },
        notes: [
          'Default connector display name is `Convocore {workspaceName}` for Claude / Cursor / ChatGPT-style installs.',
          'Cursor deeplink embeds Authorization + X-Convocore-Region (true one-click).',
          'Claude connectorUrl uses /t/<base64url(secret)>/mcp?region=… (path survives OAuth resource stripping of ?token=).',
          'Authorize shows a one-click Connect page (auto-submits); no secret paste when path token is present.',
          'OAuth access_token is the workspace secret; expires_in ~10 years + refresh_token.',
        ],
      });
      return;
    }

    if (req.method === 'POST') {
      try {
        const body = (await readJsonBody(req)) as Record<string, unknown> | undefined;
        if (!body || typeof body !== 'object') {
          sendJson(res, 400, { error: 'JSON body required' });
          return;
        }

        const mcpUrl =
          typeof body.mcpUrl === 'string'
            ? body.mcpUrl
            : typeof body.url === 'string'
              ? body.url
              : '';
        const workspaceSecret =
          typeof body.workspaceSecret === 'string'
            ? body.workspaceSecret
            : typeof body.secret === 'string'
              ? body.secret
              : '';
        const regionRaw =
          typeof body.region === 'string' ? body.region : '';
        const name = typeof body.name === 'string' ? body.name : undefined;
        const workspaceNameInput =
          typeof body.workspaceName === 'string'
            ? body.workspaceName
            : typeof body.workspace_name === 'string'
              ? body.workspace_name
              : undefined;
        const workspaceId =
          typeof body.workspaceId === 'string'
            ? body.workspaceId
            : typeof body.workspace_id === 'string'
              ? body.workspace_id
              : undefined;

        const region = normalizeRegion(regionRaw);
        const workspaceName =
          (await resolveWorkspaceName({
            workspaceSecret,
            apiRegion: region,
            workspaceName: workspaceNameInput,
            workspaceId,
          })) || workspaceNameInput;

        const links = buildInstallLinks({
          mcpUrl,
          workspaceSecret,
          region,
          name,
          workspaceName,
        });
        sendJson(res, 200, { ok: true, ...links });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Invalid request';
        sendJson(res, 400, { error: message });
      }
      return;
    }

    res.writeHead(405, { Allow: 'GET, POST, OPTIONS' });
    res.end();
    return;
  }

  // /mcp or /t/<secret>/mcp (Claude connector path form)
  if (!isMcpPathname(pathname, MCP_PATH)) {
    sendJson(res, 404, {
      error: 'Not found',
      hint: `MCP endpoint is ${MCP_PATH} or /t/<token>/mcp; install links at ${INSTALL_LINKS_PATH}`,
    });
    return;
  }

  try {
    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      await handleMcpRequest(req, res, body);
      return;
    }

    if (req.method === 'GET' || req.method === 'DELETE') {
      await handleMcpRequest(req, res);
      return;
    }

    res.writeHead(405, { Allow: 'GET, POST, DELETE, OPTIONS' });
    res.end();
  } catch (error) {
    console.error('[hosted] request error:', error);
    if (!res.headersSent) {
      sendJson(res, 500, {
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null,
      });
    }
  }
});

httpServer.listen(PORT, HOST, () => {
  console.error(
    `Convocore MCP hosted server listening on http://${HOST}:${PORT}${MCP_PATH}`
  );
});

async function shutdown(): Promise<void> {
  for (const sessionId of [...sessions.keys()]) {
    await destroySession(sessionId);
  }
  // Bounded: a slow telemetry endpoint can never hold up a deploy.
  await flushTelemetry(EXIT_FLUSH_TIMEOUT_MS).catch(() => {});
  httpServer.close(() => process.exit(0));
}

process.on('SIGTERM', () => {
  void shutdown();
});
process.on('SIGINT', () => {
  void shutdown();
});

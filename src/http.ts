/**
 * Brain MCP HTTP/SSE Transport
 *
 * Adds HTTP endpoints alongside the stdio transport:
 * - POST/GET/DELETE /mcp — MCP Streamable HTTP protocol
 * - GET /sse/events — Server-Sent Events for real-time dashboard updates
 * - GET /api/* — REST endpoints for dashboard reads
 * - GET /health — Health check (no auth; reveals only uptime)
 *
 * Security model (the server exposes brain memory/messages, so treat it as
 * sensitive even on loopback — any web page the user visits can reach
 * 127.0.0.1):
 * - Binds to 127.0.0.1 unless BRAIN_HTTP_HOST says otherwise.
 * - Host header must be localhost / 127.0.0.1 / [::1] (or the bind host, or
 *   BRAIN_HTTP_ALLOWED_HOSTS) — blocks DNS rebinding.
 * - Requests carrying an Origin header are rejected (403) unless the origin is
 *   listed in BRAIN_HTTP_ALLOWED_ORIGINS. No wildcard CORS.
 * - Every endpoint except /health requires `Authorization: Bearer <token>`.
 *   GET /sse/events also accepts `?token=` because EventSource cannot set
 *   headers. The token comes from BRAIN_HTTP_TOKEN, or is generated once and
 *   stored (mode 0600) in `<db dir>/http-token`.
 * - JSON bodies are capped at 1MB; MCP sessions are capped and idle-evicted.
 *
 * Zero new dependencies — uses Express 5 and StreamableHTTPServerTransport
 * from the MCP SDK (already transitive deps).
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainDB } from './db.js';
import { createServerLogger } from './server-log.js';

// Dynamic imports to avoid breaking stdio-only mode if deps are missing
async function loadDeps() {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const { isInitializeRequest } = await import('@modelcontextprotocol/sdk/types.js');
  // express ships without bundled types and @types/express is not installed;
  // a non-literal specifier keeps tsc from demanding a declaration file.
  const expressSpecifier = 'express';
  const expressMod: any = await import(expressSpecifier);
  const express = expressMod.default ?? expressMod;
  return { McpServer, StreamableHTTPServerTransport, isInitializeRequest, express };
}

interface HttpSession {
  transport: InstanceType<any>;
  server: InstanceType<any>;
  createdAt: number;
  lastActivity: number;
}

export interface HttpServerOptions {
  /** Bearer token. Defaults to BRAIN_HTTP_TOKEN, then the persisted token file. */
  token?: string;
  /** Directory holding the auto-generated `http-token` file. */
  tokenDir?: string;
  /** Origins allowed to make (CORS) requests. Defaults to BRAIN_HTTP_ALLOWED_ORIGINS. */
  allowedOrigins?: string[];
  /** Extra Host header hostnames to accept. Defaults to BRAIN_HTTP_ALLOWED_HOSTS. */
  allowedHosts?: string[];
  /** Max concurrent MCP sessions (default 100). */
  maxSessions?: number;
  /** Idle time after which an MCP session is closed (default 30 min). */
  sessionIdleMs?: number;
  /** Max JSON body size, express/body-parser syntax (default '1mb'). */
  bodyLimit?: string;
}

export interface HttpServerHandle {
  /** Actual bound port (useful when `port` was 0). 0 if listening failed. */
  port: number;
  host: string;
  listening: boolean;
  /** Path of the token file, or null when the token came from env/options. */
  tokenPath: string | null;
  token: string;
  close(): Promise<void>;
}

const DEFAULT_MAX_SESSIONS = 100;
const DEFAULT_SESSION_IDLE_MS = 30 * 60 * 1000;
const LOOPBACK_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]'];

function splitList(value: string | undefined): string[] {
  return (value ?? '').split(',').map(s => s.trim()).filter(Boolean);
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '').toLowerCase();
}

/** Default directory for the token file: next to the brain DB. */
export function defaultTokenDir(): string {
  const dbPath = process.env.BRAIN_DB_PATH;
  return dbPath ? dirname(dbPath) : join(homedir(), '.claude', 'brain');
}

/**
 * Resolve the HTTP bearer token. Explicit token/env wins; otherwise reuse the
 * persisted token file (so dashboards survive restarts) or create a new one
 * with mode 0600.
 */
export function resolveHttpToken(opts: { token?: string; tokenDir?: string } = {}): { token: string; tokenPath: string | null } {
  const explicit = (opts.token ?? process.env.BRAIN_HTTP_TOKEN ?? '').trim();
  if (explicit) return { token: explicit, tokenPath: null };

  const dir = opts.tokenDir ?? defaultTokenDir();
  const tokenPath = join(dir, 'http-token');
  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, 'utf8').trim();
    if (existing.length >= 32) {
      try { chmodSync(tokenPath, 0o600); } catch { /* best effort */ }
      return { token: existing, tokenPath };
    }
  }
  mkdirSync(dir, { recursive: true });
  const token = randomBytes(32).toString('hex');
  writeFileSync(tokenPath, token + '\n', { mode: 0o600 });
  chmodSync(tokenPath, 0o600); // mode is ignored if the file already existed
  return { token, tokenPath };
}

function tokenMatches(candidate: string | undefined, expectedDigest: Buffer): boolean {
  if (!candidate) return false;
  const digest = createHash('sha256').update(candidate).digest();
  return timingSafeEqual(digest, expectedDigest);
}

export async function startHttpServer(
  db: BrainDB,
  room: string,
  port: number,
  host = '127.0.0.1',
  options: HttpServerOptions = {},
): Promise<HttpServerHandle> {
  const serverLog = createServerLogger({ component: 'brain-http', room });
  const { McpServer, StreamableHTTPServerTransport, isInitializeRequest, express } = await loadDeps();

  const { token, tokenPath } = resolveHttpToken(options);
  const tokenDigest = createHash('sha256').update(token).digest();
  const allowedOrigins = new Set(
    (options.allowedOrigins ?? splitList(process.env.BRAIN_HTTP_ALLOWED_ORIGINS)).map(normalizeOrigin),
  );
  const allowedHosts = new Set<string>([
    ...LOOPBACK_HOSTNAMES,
    ...(options.allowedHosts ?? splitList(process.env.BRAIN_HTTP_ALLOWED_HOSTS)).map(h => h.toLowerCase()),
  ]);
  // Binding to a specific non-loopback address implies requests will name it.
  if (host && host !== '0.0.0.0' && host !== '::') {
    const h = host.toLowerCase();
    allowedHosts.add(h.includes(':') && !h.startsWith('[') ? `[${h}]` : h);
  }
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const sessionIdleMs = options.sessionIdleMs ?? DEFAULT_SESSION_IDLE_MS;
  const jsonParser = express.json({ limit: options.bodyLimit ?? '1mb' });

  const app = express();
  app.disable('x-powered-by');
  const sessions = new Map<string, HttpSession>();
  const sseClients = new Set<any>();

  // ── Host header validation (DNS rebinding) ──────────────────────────────

  app.use((req: any, res: any, next: () => void) => {
    const hostHeader = req.headers.host as string | undefined;
    let hostname: string | null = null;
    if (hostHeader) {
      try { hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase(); } catch { hostname = null; }
    }
    if (!hostname || !allowedHosts.has(hostname)) {
      res.status(403).json({ error: 'Forbidden host' });
      return;
    }
    next();
  });

  // ── Origin check + CORS (allow-list only, never `*`) ────────────────────

  app.use((req: any, res: any, next: () => void) => {
    const origin = req.headers.origin as string | undefined;
    if (origin !== undefined) {
      if (!allowedOrigins.has(normalizeOrigin(origin))) {
        res.status(403).json({ error: 'Origin not allowed' });
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
    }
    if (req.method === 'OPTIONS') {
      if (origin !== undefined) {
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
        );
        res.setHeader('Access-Control-Max-Age', '600');
      }
      res.status(204).end();
      return;
    }
    next();
  });

  // ── Bearer auth (everything except /health) ─────────────────────────────

  app.use((req: any, res: any, next: () => void) => {
    if (req.path === '/health') { next(); return; }
    const authHeader = req.headers.authorization as string | undefined;
    let candidate: string | undefined;
    if (authHeader && /^Bearer\s+/i.test(authHeader)) {
      candidate = authHeader.replace(/^Bearer\s+/i, '').trim();
    } else if (req.method === 'GET' && req.path === '/sse/events' && typeof req.query?.token === 'string') {
      // EventSource can't send headers; allow the query param for SSE only.
      candidate = req.query.token;
    }
    if (!tokenMatches(candidate, tokenDigest)) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="brain-mcp"');
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    next();
  });

  // ── MCP session housekeeping ────────────────────────────────────────────

  async function closeSession(sessionId: string, reason: string): Promise<void> {
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    serverLog.log(`Closing MCP session ${sessionId} (${reason})`);
    try { await session.server.close(); } catch { /* best effort */ }
    try { await session.transport.close(); } catch { /* best effort */ }
  }

  function sweepIdleSessions(): void {
    const cutoff = Date.now() - sessionIdleMs;
    for (const [sid, s] of sessions) {
      if (s.lastActivity < cutoff) void closeSession(sid, 'idle');
    }
  }

  /** Make room for one more session: drop idle ones, then the least recently used. */
  async function ensureSessionCapacity(): Promise<void> {
    sweepIdleSessions();
    while (sessions.size >= maxSessions) {
      let oldestId: string | null = null;
      let oldest = Infinity;
      for (const [sid, s] of sessions) {
        if (s.lastActivity < oldest) { oldest = s.lastActivity; oldestId = sid; }
      }
      if (!oldestId) break;
      await closeSession(oldestId, 'session cap reached');
    }
  }

  const sweeper = setInterval(sweepIdleSessions, Math.min(60_000, Math.max(1_000, sessionIdleMs / 2)));
  sweeper.unref();

  function getSession(req: any): HttpSession | undefined {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    const session = sessionId ? sessions.get(sessionId) : undefined;
    if (session) session.lastActivity = Date.now();
    return session;
  }

  // ── MCP Streamable HTTP endpoint ────────────────────────────────────────

  app.post('/mcp', jsonParser, async (req: any, res: any) => {
    try {
      const sessionId = req.headers['mcp-session-id'] as string | undefined;
      const existing = getSession(req);
      if (existing) {
        await existing.transport.handleRequest(req, res, req.body);
        return;
      }
      if (sessionId) {
        res.status(404).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
        return;
      }
      // Only an initialize request may create a session — otherwise we'd build
      // (and leak) a fresh McpServer for every stray POST.
      if (!isInitializeRequest(req.body)) {
        res.status(400).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Missing session ID or not an initialize request' }, id: null });
        return;
      }

      await ensureSessionCapacity();

      const server = new McpServer(
        { name: 'brain-http', version: '1.0.0' },
        { instructions: 'Brain MCP via HTTP transport.' },
      );
      const transport: any = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid: string) => {
          const now = Date.now();
          sessions.set(sid, { transport, server, createdAt: now, lastActivity: now });
        },
      });
      transport.onclose = () => {
        const sid = transport.sessionId as string | undefined;
        if (sid && sessions.get(sid)?.transport === transport) sessions.delete(sid);
      };

      // Register a minimal set of tools for HTTP sessions
      // (tools are registered on the server instance — import registerAllTools when extracted)
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err: any) {
      serverLog.log(`MCP POST failed: ${err?.message ?? err}`);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Internal server error' });
      }
    }
  });

  app.get('/mcp', async (req: any, res: any) => {
    const session = getSession(req);
    if (session) {
      await session.transport.handleRequest(req, res);
    } else {
      res.status(400).json({ error: 'Missing or invalid session ID' });
    }
  });

  app.delete('/mcp', async (req: any, res: any) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (sessionId && sessions.has(sessionId)) {
      await closeSession(sessionId, 'client DELETE');
      res.json({ ok: true });
    } else {
      res.status(404).json({ error: 'Session not found' });
    }
  });

  // ── SSE Events endpoint ─────────────────────────────────────────────────

  app.get('/sse/events', (req: any, res: any) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });
    sseClients.add(res);

    const sendEvent = (event: string, data: any) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    // Forward DB events to SSE
    const onMessage = (data: any) => sendEvent('message', data);
    const onPulse = (data: any) => sendEvent('pulse', data);
    const onMemory = (data: any) => sendEvent('memory', data);
    const onMetric = (data: any) => sendEvent('metric', data);

    db.events.on('message', onMessage);
    db.events.on('pulse', onPulse);
    db.events.on('memory', onMemory);
    db.events.on('metric', onMetric);

    // Heartbeat every 30s
    const heartbeat = setInterval(() => {
      res.write(': heartbeat\n\n');
    }, 30000);

    // Cleanup on disconnect
    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
      db.events.off('message', onMessage);
      db.events.off('pulse', onPulse);
      db.events.off('memory', onMemory);
      db.events.off('metric', onMetric);
    });
  });

  // ── REST API endpoints (read-only, for dashboards) ──────────────────────

  app.get('/api/sessions', (_req: any, res: any) => {
    res.json(db.getSessions(room));
  });

  app.get('/api/agents', (_req: any, res: any) => {
    res.json(db.getAgentHealth(room));
  });

  app.get('/api/messages/:channel', (req: any, res: any) => {
    const sinceId = req.query.since_id ? Number(req.query.since_id) : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    res.json(db.getMessages(req.params.channel, room, sinceId, limit));
  });

  app.get('/api/memory', async (req: any, res: any) => {
    const query = req.query.query as string | undefined;
    const category = req.query.category as string | undefined;
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    const results = await db.recallMemory(room, query, category, limit);
    res.json(results);
  });

  app.get('/api/metrics', (_req: any, res: any) => {
    const agentName = _req.query.agent as string | undefined;
    if (agentName) {
      res.json(db.getMetrics(room, agentName));
    } else {
      res.json(db.getMetricsSummary(room));
    }
  });

  app.get('/api/plan/:planId', (req: any, res: any) => {
    res.json(db.getPlanStatus(room, req.params.planId));
  });

  // ── Health check ────────────────────────────────────────────────────────

  app.get('/health', (_req: any, res: any) => {
    res.json({
      status: 'ok',
      uptime: Math.round(process.uptime()),
    });
  });

  // ── Errors (body too large, bad JSON, …) — never leak stack traces ─────

  app.use((err: any, _req: any, res: any, _next: any) => {
    const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 500;
    if (status >= 500) serverLog.log(`HTTP handler error: ${err?.message ?? err}`);
    if (res.headersSent) return;
    const message = err?.type === 'entity.too.large' ? 'Request body too large'
      : status < 500 ? 'Bad request' : 'Internal server error';
    res.status(status).json({ error: message });
  });

  // ── Start ───────────────────────────────────────────────────────────────

  const httpServer: Server = createServer(app);
  const close = async (): Promise<void> => {
    clearInterval(sweeper);
    for (const sid of [...sessions.keys()]) await closeSession(sid, 'server shutdown');
    for (const res of sseClients) { try { res.end(); } catch { /* ignore */ } }
    sseClients.clear();
    await new Promise<void>(resolve => {
      if (!httpServer.listening) { resolve(); return; }
      httpServer.close(() => resolve());
      httpServer.closeAllConnections?.();
    });
  };

  return new Promise<HttpServerHandle>((resolve) => {
    const onError = (err: NodeJS.ErrnoException) => {
      // Don't take down the stdio MCP server because the optional HTTP port is busy.
      serverLog.log(`HTTP server failed to listen on ${host}:${port}: ${err.message}`);
      clearInterval(sweeper);
      resolve({ port: 0, host, listening: false, tokenPath, token, close });
    };
    httpServer.once('error', onError);
    httpServer.listen(port, host, () => {
      httpServer.off('error', onError);
      httpServer.on('error', (err) => serverLog.log(`HTTP server error: ${err.message}`));
      const boundPort = (httpServer.address() as AddressInfo).port;
      const displayHost = host.includes(':') ? `[${host}]` : host;
      serverLog.log(`HTTP server listening on http://${displayHost}:${boundPort}`);
      serverLog.log(tokenPath
        ? `  Auth: Bearer token stored in ${tokenPath} (mode 0600)`
        : '  Auth: Bearer token from BRAIN_HTTP_TOKEN');
      serverLog.log(`  Allowed origins: ${allowedOrigins.size ? [...allowedOrigins].join(', ') : '(none — browser requests rejected)'}`);
      if (host === '0.0.0.0' || host === '::') {
        serverLog.log('  WARNING: bound to all interfaces; protect the token and set BRAIN_HTTP_ALLOWED_HOSTS.');
      }
      serverLog.log('  MCP endpoint: POST/GET/DELETE /mcp');
      serverLog.log('  SSE events:   GET /sse/events (Bearer header or ?token=)');
      serverLog.log('  REST API:     GET /api/{sessions,agents,messages,memory,metrics,plan}');
      serverLog.log('  Health:       GET /health (no auth)');
      resolve({ port: boundPort, host, listening: true, tokenPath, token, close });
    });
  });
}

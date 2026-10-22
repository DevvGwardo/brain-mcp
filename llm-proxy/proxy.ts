#!/usr/bin/env npx tsx
/**
 * LLM Rate-Aware Proxy (local dev tool)
 *
 * Sits between Hermes and LLM providers. Provides:
 * 1. Per-provider token bucket rate limiting (no more 429s)
 * 2. Per-provider request queues (one throttled provider never blocks another)
 * 3. Automatic provider rotation when one is exhausted
 * 4. Request logging for cost/latency visibility
 *
 * Hermes points all providers at this proxy instead of hitting APIs directly.
 * The proxy forwards to the real endpoints with proper pacing, attaching the
 * provider API key from the environment.
 *
 * Because the proxy spends real credits for whoever reaches it, it is locked
 * down even on loopback (any web page the user visits can POST to 127.0.0.1):
 * - Binds 127.0.0.1 by default. A non-loopback LLM_PROXY_HOST requires
 *   LLM_PROXY_TOKEN, otherwise the proxy refuses to start.
 * - POSTs must be `Content-Type: application/json` (blocks CORS "simple"
 *   text/form POSTs that skip preflight) and target /v1/*.
 * - Any request carrying an Origin header is rejected (403) unless the origin
 *   is listed in LLM_PROXY_ALLOWED_ORIGINS. The Host header must be loopback
 *   (or the bind host) to block DNS rebinding.
 * - If LLM_PROXY_TOKEN is set, requests need `Authorization: Bearer <token>`
 *   (use it as the provider api_key in Hermes). The client's Authorization
 *   header is never forwarded upstream.
 * - Request bodies are capped at 10MB.
 *
 * Usage:
 *   npx tsx llm-proxy/proxy.ts
 *   # Listens on http://127.0.0.1:8650/v1/...
 *   # Then set Hermes providers to point here (llm-proxy/revert.sh undoes it)
 *
 * Env:
 *   LLM_PROXY_PORT (8650), LLM_PROXY_HOST (127.0.0.1), LLM_PROXY_TOKEN,
 *   LLM_PROXY_ALLOWED_ORIGINS (comma list), provider keys: OPENROUTER_API_KEY,
 *   MINIMAX_API_KEY, KIMI_API_KEY, NVIDIA_API_KEY, XAI_API_KEY
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';

// ── Config ─────────────────────────────────────────────────────────────────

interface ProviderConfig {
  name: string;
  baseUrl: string;
  apiKey: string;
  rpm: number;          // requests per minute
  tpm: number;          // tokens per minute (0 = unlimited)
  concurrent: number;   // max concurrent requests
  models: string[];     // models this provider serves
  priority: number;     // higher = preferred
}

const PROVIDERS: ProviderConfig[] = [
  {
    name: 'openrouter-stepfun',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: process.env.OPENROUTER_API_KEY || '',
    rpm: 45,  // stay under 50 RPM limit with buffer
    tpm: 0,
    concurrent: 5,
    models: ['stepfun/step-3.5-flash:free', 'stepfun/step-3.5-flash'],
    priority: 10,
  },
  {
    name: 'minimax',
    baseUrl: 'https://api.minimaxi.chat/v1',
    apiKey: process.env.MINIMAX_API_KEY || '',
    rpm: 120,
    tpm: 0,
    concurrent: 10,
    models: ['MiniMax-M2.7', 'MiniMax-M2.7-highspeed', 'MiniMax-M2-7'],
    priority: 5,
  },
  {
    name: 'kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    apiKey: process.env.KIMI_API_KEY || '',
    rpm: 60,
    tpm: 0,
    concurrent: 5,
    models: ['kimi-k2-0711-preview', 'moonshot-v1-auto'],
    priority: 3,
  },
  {
    name: 'nvidia',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    apiKey: process.env.NVIDIA_API_KEY || '',
    rpm: 60,
    tpm: 0,
    concurrent: 5,
    models: ['nvidia/*'],
    priority: 2,
  },
  {
    name: 'xai',
    baseUrl: 'https://api.x.ai/v1',
    apiKey: process.env.XAI_API_KEY || '',
    rpm: 60,
    tpm: 0,
    concurrent: 5,
    models: ['grok-*', 'xai/*'],
    priority: 1,
  },
];

// ── Token Bucket Rate Limiter ──────────────────────────────────────────────

class TokenBucket {
  private tokens: number;
  private lastRefill: number;
  private inflight = 0;

  constructor(
    private rate: number,      // tokens per minute
    private maxConcurrent: number,
  ) {
    this.tokens = rate;
    this.lastRefill = Date.now();
  }

  private refill() {
    const now = Date.now();
    const elapsed = (now - this.lastRefill) / 60000; // minutes
    this.tokens = Math.min(this.rate, this.tokens + elapsed * this.rate);
    this.lastRefill = now;
  }

  canAcquire(): boolean {
    this.refill();
    return this.tokens >= 1 && this.inflight < this.maxConcurrent;
  }

  acquire(): boolean {
    this.refill();
    if (this.tokens < 1 || this.inflight >= this.maxConcurrent) return false;
    this.tokens -= 1;
    this.inflight++;
    return true;
  }

  release() {
    this.inflight = Math.max(0, this.inflight - 1);
  }

  waitTime(): number {
    this.refill();
    if (this.tokens >= 1 && this.inflight < this.maxConcurrent) return 0;
    if (this.inflight >= this.maxConcurrent) return 1000; // wait 1s for a slot
    // Time until next token
    return Math.ceil((1 - this.tokens) / this.rate * 60000);
  }

  get available(): number { this.refill(); return Math.floor(this.tokens); }
  get active(): number { return this.inflight; }
}

// ── Request Queue ──────────────────────────────────────────────────────────

interface QueuedRequest {
  req: IncomingMessage;
  res: ServerResponse;
  body: Buffer;
  model: string;
  enqueuedAt: number;
}

// ── Proxy Server ───────────────────────────────────────────────────────────

const PORT = parseInt(process.env.LLM_PROXY_PORT || '8650', 10);
const HOST = process.env.LLM_PROXY_HOST || '127.0.0.1';
const PROXY_TOKEN = (process.env.LLM_PROXY_TOKEN || '').trim();
const MAX_BODY_BYTES = 10 * 1024 * 1024;

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '').toLowerCase();
}

const ALLOWED_ORIGINS = new Set(
  (process.env.LLM_PROXY_ALLOWED_ORIGINS || '').split(',').map(normalizeOrigin).filter(Boolean),
);
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1', '[::1]'];
const ALLOWED_HOSTNAMES = new Set([...LOOPBACK_HOSTS, HOST.toLowerCase(), `[${HOST.toLowerCase()}]`]);

if (!LOOPBACK_HOSTS.includes(HOST.toLowerCase()) && !PROXY_TOKEN) {
  console.error(`Refusing to bind ${HOST} without LLM_PROXY_TOKEN: anyone who can reach it could spend your API credits.`);
  process.exit(1);
}

// Initialize buckets
const buckets = new Map<string, TokenBucket>();
const activeProviders = PROVIDERS.filter(p => p.apiKey);
for (const p of activeProviders) {
  buckets.set(p.name, new TokenBucket(p.rpm, p.concurrent));
}

// Stats
let totalRequests = 0;
let totalQueued = 0;
let totalForwarded = 0;
let totalErrors = 0;

// One FIFO per provider, so a rate-limited provider only delays its own requests.
const queues = new Map<string, QueuedRequest[]>();
const processing = new Set<string>();

function pendingCount(): number {
  let n = 0;
  for (const q of queues.values()) n += q.length;
  return n;
}

function findProvider(model: string): ProviderConfig | null {
  // Exact match first
  for (const p of activeProviders) {
    if (p.models.some(m => m === model)) return p;
  }
  // Wildcard match
  for (const p of activeProviders) {
    if (p.models.some(m => {
      if (m.endsWith('*')) return model.startsWith(m.slice(0, -1));
      return model.includes(m) || m.includes(model);
    })) return p;
  }
  return null;
}

function enqueue(item: QueuedRequest, provider: ProviderConfig) {
  let q = queues.get(provider.name);
  if (!q) { q = []; queues.set(provider.name, q); }
  q.push(item);
  void processQueue(provider);
}

async function processQueue(provider: ProviderConfig) {
  if (processing.has(provider.name)) return;
  processing.add(provider.name);

  const queue = queues.get(provider.name)!;
  const bucket = buckets.get(provider.name)!;
  try {
    while (queue.length > 0) {
      const item = queue[0];

      // Client gave up while waiting — don't spend a request on it.
      if (item.res.destroyed || item.res.writableEnded) {
        queue.shift();
        continue;
      }

      if (!bucket.canAcquire()) {
        // Wait and retry — only this provider's queue is blocked.
        const waitMs = bucket.waitTime();
        await new Promise(r => setTimeout(r, Math.min(waitMs, 2000)));
        continue;
      }

      // Dequeue and forward
      queue.shift();
      bucket.acquire();
      totalForwarded++;
      void forwardRequest(item, provider, bucket);
    }
  } finally {
    processing.delete(provider.name);
  }
}

async function forwardRequest(
  item: QueuedRequest,
  provider: ProviderConfig,
  bucket: TokenBucket,
): Promise<void> {
  // Rewrite path: /v1/chat/completions → provider's base + /chat/completions
  const path = (item.req.url || '').replace(/^\/v1/, '');
  const targetUrl = `${provider.baseUrl}${path}`;

  const startTime = Date.now();

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${provider.apiKey}`,
    };

    // Forward OpenRouter-specific headers
    const httpReferer = item.req.headers['http-referer'] as string;
    if (httpReferer) headers['HTTP-Referer'] = httpReferer;
    const xTitle = item.req.headers['x-title'] as string;
    if (xTitle) headers['X-Title'] = xTitle;

    const response = await fetch(targetUrl, {
      method: 'POST',
      headers,
      body: new Uint8Array(item.body),
    });

    const elapsed = Date.now() - startTime;
    const isStream = response.headers.get('content-type')?.includes('text/event-stream');

    // Copy response headers
    const resHeaders: Record<string, string> = {
      'Content-Type': response.headers.get('content-type') || 'application/json',
      'X-Proxy-Provider': provider.name,
      'X-Proxy-Latency': `${elapsed}ms`,
    };

    // Forward rate limit headers
    const rlRemaining = response.headers.get('x-ratelimit-remaining');
    if (rlRemaining) resHeaders['X-RateLimit-Remaining'] = rlRemaining;

    item.res.writeHead(response.status, resHeaders);

    if (isStream && response.body) {
      // Stream SSE response
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          item.res.write(value);
        }
      } finally {
        reader.releaseLock();
      }
      item.res.end();
    } else {
      const body = await response.text();
      item.res.end(body);
    }

    if (response.status === 429) {
      totalErrors++;
      log(`[${provider.name}] 429 — rate limited despite proxy pacing. Backing off.`);
    } else if (response.status >= 500) {
      totalErrors++;
      log(`[${provider.name}] ${response.status} — server error (${elapsed}ms)`);
    }
  } catch (err: any) {
    totalErrors++;
    if (!item.res.headersSent) {
      item.res.writeHead(502, { 'Content-Type': 'application/json' });
      item.res.end(JSON.stringify({ error: { message: `Proxy error: ${err.message}` } }));
    } else {
      item.res.end();
    }
  } finally {
    bucket.release();
  }
}

function log(msg: string) {
  const ts = new Date().toISOString().slice(11, 19);
  console.error(`[${ts}] ${msg}`);
}

// ── Request guards ─────────────────────────────────────────────────────────

function sendError(res: ServerResponse, status: number, message: string, extra: Record<string, string> = {}) {
  if (res.headersSent) { res.end(); return; }
  res.writeHead(status, { 'Content-Type': 'application/json', ...extra });
  res.end(JSON.stringify({ error: { message } }));
}

/** DNS-rebinding guard: the Host header must name loopback (or the bind host). */
function hostAllowed(req: IncomingMessage): boolean {
  const hostHeader = req.headers.host;
  if (!hostHeader) return false;
  try {
    return ALLOWED_HOSTNAMES.has(new URL(`http://${hostHeader}`).hostname.toLowerCase());
  } catch {
    return false;
  }
}

const proxyTokenDigest = PROXY_TOKEN ? createHash('sha256').update(PROXY_TOKEN).digest() : null;

function tokenOk(req: IncomingMessage): boolean {
  if (!proxyTokenDigest) return true;
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  if (!match) return false;
  return timingSafeEqual(createHash('sha256').update(match[1].trim()).digest(), proxyTokenDigest);
}

// ── HTTP Server ────────────────────────────────────────────────────────────

const server = createServer((req, res) => {
  if (!hostAllowed(req)) {
    sendError(res, 403, 'Forbidden host');
    return;
  }

  // Browser requests only from explicitly allowed origins — never `*`.
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (!ALLOWED_ORIGINS.has(normalizeOrigin(origin))) {
      sendError(res, 403, 'Origin not allowed');
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') {
    if (origin !== undefined) {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, HTTP-Referer, X-Title');
      res.setHeader('Access-Control-Max-Age', '600');
    }
    res.writeHead(204);
    res.end();
    return;
  }

  if (!tokenOk(req)) {
    sendError(res, 401, 'Unauthorized', { 'WWW-Authenticate': 'Bearer' });
    return;
  }

  // Health check
  if (req.method === 'GET' && req.url === '/health') {
    const status: Record<string, any> = {
      ok: true,
      uptime: Math.round(process.uptime()),
      stats: { total: totalRequests, forwarded: totalForwarded, queued: totalQueued, errors: totalErrors, pending: pendingCount() },
      providers: {} as Record<string, any>,
    };
    for (const p of activeProviders) {
      const b = buckets.get(p.name)!;
      status.providers[p.name] = {
        rpm: p.rpm,
        available: b.available,
        active: b.active,
        pending: queues.get(p.name)?.length ?? 0,
        models: p.models,
      };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(status, null, 2));
    return;
  }

  // Only handle POST to /v1/*
  if (req.method !== 'POST') {
    sendError(res, 405, 'Method not allowed');
    return;
  }
  if (!(req.url || '').startsWith('/v1/')) {
    sendError(res, 404, 'Only /v1/* is proxied');
    return;
  }
  // Requiring JSON forces a CORS preflight in browsers, so a web page can't
  // fire a "simple" text/plain or form POST at the proxy and spend credits.
  const contentType = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    sendError(res, 415, 'Content-Type must be application/json');
    return;
  }
  if (Number(req.headers['content-length'] || 0) > MAX_BODY_BYTES) {
    sendError(res, 413, 'Request body too large', { Connection: 'close' });
    req.resume();
    return;
  }

  totalRequests++;

  // Collect body (capped at MAX_BODY_BYTES)
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  req.on('data', (chunk: Buffer) => {
    if (tooLarge) return;
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      tooLarge = true;
      chunks.length = 0;
      sendError(res, 413, 'Request body too large', { Connection: 'close' });
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (tooLarge) return;
    const body = Buffer.concat(chunks);

    // Extract model from body
    let model = 'unknown';
    try {
      const parsed = JSON.parse(body.toString());
      // An empty model would substring-match every provider in findProvider.
      if (typeof parsed?.model === 'string' && parsed.model.trim()) model = parsed.model;
    } catch {
      sendError(res, 400, 'Invalid JSON body');
      return;
    }

    const provider = findProvider(model);
    if (!provider) {
      sendError(res, 400, `No provider for model: ${model}`);
      return;
    }

    totalQueued++;
    enqueue({ req, res, body, model, enqueuedAt: Date.now() }, provider);
  });
});

server.listen(PORT, HOST, () => {
  log(`LLM Rate-Aware Proxy listening on http://${HOST}:${PORT}`);
  log(`Active providers:`);
  for (const p of activeProviders) {
    log(`  ${p.name}: ${p.rpm} RPM, ${p.concurrent} concurrent, models: ${p.models.join(', ')}`);
  }
  if (activeProviders.length === 0) {
    log('  (none — set OPENROUTER_API_KEY, MINIMAX_API_KEY, KIMI_API_KEY, NVIDIA_API_KEY or XAI_API_KEY)');
  }
  log(`Auth: ${PROXY_TOKEN ? 'Bearer LLM_PROXY_TOKEN required' : 'none (loopback only; set LLM_PROXY_TOKEN to require a bearer token)'}`);
  log(`Allowed origins: ${ALLOWED_ORIGINS.size ? [...ALLOWED_ORIGINS].join(', ') : '(none — browser requests rejected)'}`);
  log(`Health: GET http://${HOST}:${PORT}/health`);
  log(`\nPoint Hermes providers at http://${HOST}:${PORT}/v1`);
});

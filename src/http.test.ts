/**
 * Brain MCP HTTP server security tests
 *
 * Run:
 *   npm run build && node dist/http.test.js
 *   npx tsx src/http.test.ts
 */

import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrainDB } from './db.js';
import { startHttpServer, type HttpServerHandle } from './http.js';

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(`FAIL: ${message}`);
  console.log(`  PASS: ${message}`);
}

const tests: Array<{ name: string; fn: () => void | Promise<void> }> = [];

function test(name: string, fn: () => void | Promise<void>) {
  tests.push({ name, fn });
}

interface Res { status: number; headers: Record<string, string | string[] | undefined>; body: string }

function http(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
  opts: { firstChunkOnly?: boolean } = {},
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        data += chunk;
        if (opts.firstChunkOnly) {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data });
          req.destroy();
        }
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }));
      if (opts.firstChunkOnly) {
        // SSE: headers are enough; don't wait for a body that never ends.
        setTimeout(() => { resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }); req.destroy(); }, 200);
      }
    });
    req.on('error', (err: any) => {
      if (opts.firstChunkOnly && err.code === 'ECONNRESET') return;
      reject(err);
    });
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const initializeBody = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'http-test', version: '0.0.0' } },
});
const mcpHeaders = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

// ── Shared fixture ──────────────────────────────────────────────────────────

const dir = mkdtempSync(join(tmpdir(), 'brain-http-test-'));
process.env.BRAIN_DB_PATH = join(dir, 'brain.db');
process.env.BRAIN_LOG_PATH = join(dir, 'brain-http.log');
delete process.env.BRAIN_HTTP_TOKEN;
delete process.env.BRAIN_HTTP_ALLOWED_ORIGINS;
const db = new BrainDB(process.env.BRAIN_DB_PATH);
const room = dir;
let srv: HttpServerHandle;
let auth: Record<string, string>;

test('auto-generates a 0600 token file next to the DB', () => {
  assert(srv.listening && srv.port > 0, `listening on ephemeral port ${srv.port}`);
  assert(srv.tokenPath === join(dir, 'http-token'), 'token file lives next to BRAIN_DB_PATH');
  const mode = statSync(srv.tokenPath!).mode & 0o777;
  assert(mode === 0o600, `token file mode is 0600 (got ${mode.toString(8)})`);
  assert(readFileSync(srv.tokenPath!, 'utf8').trim() === srv.token, 'file holds the token');
  assert(srv.token.length >= 32, 'token is long enough');
});

test('requires a bearer token', async () => {
  for (const path of ['/api/memory', '/api/sessions', '/api/messages/general', '/sse/events']) {
    const r = await http(srv.port, 'GET', path);
    assert(r.status === 401, `401 without token on ${path}`);
  }
  const wrong = await http(srv.port, 'GET', '/api/memory', { Authorization: 'Bearer nope' });
  assert(wrong.status === 401, '401 with wrong token');
  const mcp = await http(srv.port, 'POST', '/mcp', mcpHeaders, initializeBody);
  assert(mcp.status === 401, '401 on POST /mcp without token');
  const health = await http(srv.port, 'GET', '/health');
  assert(health.status === 200, '/health stays open');
});

test('accepts the token', async () => {
  const mem = await http(srv.port, 'GET', '/api/memory', auth);
  assert(mem.status === 200, '200 on /api/memory with token');
  assert(Array.isArray(JSON.parse(mem.body)), '/api/memory returns JSON array');
  const sessions = await http(srv.port, 'GET', '/api/sessions', auth);
  assert(sessions.status === 200, '200 on /api/sessions with token');
});

test('?token= works for SSE only', async () => {
  const sse = await http(srv.port, 'GET', `/sse/events?token=${srv.token}`, {}, undefined, { firstChunkOnly: true });
  assert(sse.status === 200, 'SSE accepts ?token=');
  assert(String(sse.headers['content-type']).includes('text/event-stream'), 'SSE content type');
  assert(sse.headers['access-control-allow-origin'] === undefined, 'SSE sends no CORS header without Origin');
  const api = await http(srv.port, 'GET', `/api/memory?token=${srv.token}`);
  assert(api.status === 401, '?token= rejected on REST endpoints');
});

test('no wildcard CORS; foreign Origin rejected', async () => {
  const plain = await http(srv.port, 'GET', '/api/memory', auth);
  assert(plain.headers['access-control-allow-origin'] !== '*', 'no Access-Control-Allow-Origin: *');
  const evil = await http(srv.port, 'GET', '/api/memory', { ...auth, Origin: 'https://evil.example' });
  assert(evil.status === 403, '403 for foreign Origin even with token');
  assert(evil.headers['access-control-allow-origin'] === undefined, 'no CORS header for foreign Origin');
  const evilSse = await http(srv.port, 'GET', `/sse/events?token=${srv.token}`, { Origin: 'https://evil.example' });
  assert(evilSse.status === 403, '403 for foreign Origin on SSE');
  const preflight = await http(srv.port, 'OPTIONS', '/mcp', {
    Origin: 'https://evil.example',
    'Access-Control-Request-Method': 'POST',
  });
  assert(preflight.status === 403, 'preflight from foreign Origin rejected');
  const nullOrigin = await http(srv.port, 'GET', '/api/memory', { ...auth, Origin: 'null' });
  assert(nullOrigin.status === 403, '403 for Origin: null');
});

test('allow-listed Origin gets an exact CORS echo', async () => {
  const ok = await http(srv.port, 'GET', '/api/memory', { ...auth, Origin: 'http://localhost:5173' });
  assert(ok.status === 200, '200 for allow-listed Origin');
  assert(ok.headers['access-control-allow-origin'] === 'http://localhost:5173', 'echoes the allowed origin, not *');
  const preflight = await http(srv.port, 'OPTIONS', '/mcp', {
    Origin: 'http://localhost:5173',
    'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'authorization, content-type',
  });
  assert(preflight.status === 204, 'preflight answered for allowed Origin');
  assert(String(preflight.headers['access-control-allow-headers']).includes('Authorization'), 'preflight allows Authorization');
});

test('Host header must be loopback (DNS rebinding)', async () => {
  const rebound = await http(srv.port, 'GET', '/api/memory', { ...auth, Host: `attacker.example:${srv.port}` });
  assert(rebound.status === 403, '403 for non-loopback Host');
  const localhost = await http(srv.port, 'GET', '/api/memory', { ...auth, Host: `localhost:${srv.port}` });
  assert(localhost.status === 200, 'localhost Host accepted');
});

test('JSON bodies are capped at 1MB', async () => {
  const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { pad: 'x'.repeat(1_100_000) } });
  const r = await http(srv.port, 'POST', '/mcp', { ...auth, ...mcpHeaders }, big);
  assert(r.status === 413, `413 for >1MB body (got ${r.status})`);
  assert(!r.body.includes('at '), 'no stack trace in error body');
});

test('/mcp: no session for stray POSTs; sessions capped with LRU eviction', async () => {
  const stray = await http(srv.port, 'POST', '/mcp', { ...auth, ...mcpHeaders },
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
  assert(stray.status === 400, 'non-initialize POST without session is rejected');
  const unknown = await http(srv.port, 'POST', '/mcp', { ...auth, ...mcpHeaders, 'Mcp-Session-Id': 'does-not-exist' }, initializeBody);
  assert(unknown.status === 404, 'unknown session id → 404');

  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const r = await http(srv.port, 'POST', '/mcp', { ...auth, ...mcpHeaders }, initializeBody);
    assert(r.status === 200, `initialize #${i + 1} succeeds`);
    ids.push(String(r.headers['mcp-session-id']));
  }
  // maxSessions = 2 → the first session was evicted to make room for the third.
  const del0 = await http(srv.port, 'DELETE', '/mcp', { ...auth, 'Mcp-Session-Id': ids[0] });
  assert(del0.status === 404, 'oldest session evicted at the cap');
  const del2 = await http(srv.port, 'DELETE', '/mcp', { ...auth, 'Mcp-Session-Id': ids[2] });
  assert(del2.status === 200, 'newest session still alive');
});

test('BRAIN_HTTP_TOKEN overrides the token file', async () => {
  process.env.BRAIN_HTTP_TOKEN = 'env-token-for-test-0123456789abcdef';
  const other = await startHttpServer(db, room, 0, '127.0.0.1');
  try {
    assert(other.tokenPath === null, 'no token file used when env token set');
    const r = await http(other.port, 'GET', '/api/sessions', { Authorization: 'Bearer env-token-for-test-0123456789abcdef' });
    assert(r.status === 200, 'env token accepted');
    const r2 = await http(other.port, 'GET', '/api/sessions', auth);
    assert(r2.status === 401, 'file token rejected when env token set');
  } finally {
    delete process.env.BRAIN_HTTP_TOKEN;
    await other.close();
  }
});

async function run() {
  srv = await startHttpServer(db, room, 0, '127.0.0.1', {
    allowedOrigins: ['http://localhost:5173'],
    maxSessions: 2,
  });
  auth = { Authorization: `Bearer ${srv.token}` };
  try {
    for (const { name, fn } of tests) {
      process.stdout.write(`\n${name}\n`);
      try {
        await fn();
      } catch (e: any) {
        console.error(`  FAIL: ${e.message}`);
        process.exitCode = 1;
      }
    }
  } finally {
    await srv.close();
    try { db.close(); } catch { /* best effort */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

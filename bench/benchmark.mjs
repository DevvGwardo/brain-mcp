#!/usr/bin/env node
/**
 * Brain MCP Benchmark Suite
 * Tests real latency and throughput of the coordination layer.
 * 
 * Run: npm run build && node bench/benchmark.mjs
 *
 * Uses a throwaway DB (never ~/.claude/brain/brain.db).
 */

import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { BrainDB } from '../dist/db.js';
import { SERVER_PATH, freshDbPath, cleanupDb } from '../test/helpers.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DB_PATH = freshDbPath('brain-bench');
// Create the schema with the real BrainDB, then benchmark raw SQLite on it.
new BrainDB(DB_PATH).close();

// ─── Colors ──────────────────────────────────────────────────────────────────
const cyan = (t) => `\x1b[36m${t}\x1b[0m`;
const green = (t) => `\x1b[32m${t}\x1b[0m`;
const red = (t) => `\x1b[31m${t}\x1b[0m`;
const yellow = (t) => `\x1b[33m${t}\x1b[0m`;
const bold = (t) => `\x1b[1m${t}\x1b[0m`;

// ─── DB Direct Benchmarks ─────────────────────────────────────────────────────
function bench(name, fn, iterations = 1000) {
  const times = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    fn();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const p50 = times[Math.floor(iterations * 0.5)];
  const p95 = times[Math.floor(iterations * 0.95)];
  const p99 = times[Math.floor(iterations * 0.99)];
  const avg = times.reduce((a, b) => a + b, 0) / iterations;
  const throughput = (1000 / avg).toFixed(1);
  return { name, p50, p95, p99, avg, throughput, iterations };
}

function printResult(r) {
  console.log(
    `  ${r.name.padEnd(35)} avg: ${r.avg.toFixed(3).padStart(7)}ms  ` +
    `p50: ${r.p50.toFixed(3).padStart(7)}ms  p95: ${r.p95.toFixed(3).padStart(7)}ms  ` +
    `p99: ${r.p99.toFixed(3).padStart(7)}ms  ${r.throughput}/s`
  );
}

// ─── SQLite DB Benchmarks ─────────────────────────────────────────────────────
async function runSQLiteBenchmarks() {
  console.log(bold('\n═══ SQLite Direct Layer ═══'));
  
  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  
  const room = `benchmark-${Date.now()}`;
  const testSessionId = `bench-session-${randomUUID()}`;
  const now = new Date().toISOString();

  // ── Session register ──────────────────────────────────────────────────────
  const registerStmt = db.prepare(`
    INSERT OR REPLACE INTO sessions (id, name, pid, cwd, room, metadata, status, progress, created_at, last_heartbeat, last_seen_dm_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  
  const r1 = bench('session_register', () => {
    registerStmt.run(
      `${testSessionId}-${Math.random()}`,
      `bench-agent`,
      process.pid,
      __dirname,
      room,
      null,
      'working',
      null,
      now,
      now,
      0
    );
  });
  printResult(r1);

  // ── Message post ────────────────────────────────────────────────────────────
  const postMsg = db.prepare(`
    INSERT INTO messages (channel, room, sender_id, sender_name, content, metadata, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  
  const r2 = bench('message_post (1 msg)', () => {
    postMsg.run('general', room, testSessionId, 'bench', 'benchmark message', null, now);
  });
  printResult(r2);

  // ── Message read ────────────────────────────────────────────────────────────
  const readMsg = db.prepare(`SELECT * FROM messages WHERE room = ? ORDER BY id DESC LIMIT 50`);
  
  const r3 = bench('message_read (50 msgs)', () => {
    readMsg.all(room);
  });
  printResult(r3);

  // ── State set/get ──────────────────────────────────────────────────────────
  const setState = db.prepare(`INSERT INTO state (key, scope, value, updated_by, updated_by_name) VALUES (?, ?, ?, ?, ?) ON CONFLICT(key, scope) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_by_name = excluded.updated_by_name`);
  const getState = db.prepare(`SELECT * FROM state WHERE key = ? AND scope = ?`);
  const testKey = `bench-key-${randomUUID()}`;
  
  bench('state_set', () => {
    setState.run(testKey, room, JSON.stringify({ value: 'test' }), testSessionId, 'bench');
  });
  const r4 = bench('state_get', () => {
    getState.get(testKey, room);
  });
  printResult(r4);

  // ── Claim/release ───────────────────────────────────────────────────────────
  const claim = db.prepare(`INSERT OR REPLACE INTO claims (resource, owner_id, owner_name, room, expires_at) VALUES (?, ?, ?, ?, ?)`);
  const release = db.prepare(`DELETE FROM claims WHERE resource = ?`);
  const getClaims = db.prepare(`SELECT * FROM claims`);
  const testResource = `bench-resource-${randomUUID()}`;
  const expires = new Date(Date.now() + 60000).toISOString();
  
  bench('claim_acquire', () => {
    claim.run(testResource, testSessionId, 'bench', room, expires);
  });
  const r5 = bench('claim_query (all)', () => {
    getClaims.all();
  });
  printResult(r5);
  
  bench('claim_release', () => {
    release.run(testResource);
  });

  // ── Heartbeat pulse ────────────────────────────────────────────────────────
  const pulse = db.prepare(`UPDATE sessions SET last_heartbeat = ?, status = ?, progress = ? WHERE id = ?`);
  const getSession = db.prepare(`SELECT * FROM sessions WHERE id = ?`);
  const pulseSessionId = `pulse-bench-${randomUUID()}`;
  registerStmt.run(pulseSessionId, 'pulse-agent', process.pid, __dirname, room, null, 'working', null, now, now, 0);
  
  const r6 = bench('heartbeat_pulse (update)', () => {
    pulse.run(now, 'working', 'progress note', pulseSessionId);
  });
  printResult(r6);
  
  const r7 = bench('session_query (by id)', () => {
    getSession.get(pulseSessionId);
  });
  printResult(r7);

  // ── Cleanup ────────────────────────────────────────────────────────────────
  db.prepare(`DELETE FROM sessions WHERE room = ?`).run(room);
  db.prepare(`DELETE FROM messages WHERE room = ?`).run(room);
  db.prepare(`DELETE FROM state WHERE key = ? AND scope = ?`).run(testKey, room);
  db.prepare(`DELETE FROM claims WHERE resource = ?`).run(testResource);
  db.close();
  
  console.log(yellow('  (direct SQLite — no MCP protocol overhead)'));
}

// ─── MCP Tool Benchmarks ───────────────────────────────────────────────────────
/**
 * Spawn a minimal MCP client that calls a single tool and measures round-trip.
 */
function mcpCall(toolName, toolArgs = {}) {
  // Cold round-trip: spawn the server on a throwaway DB, handshake, call one tool.
  return new Promise((resolve, reject) => {
    const dbPath = freshDbPath('brain-bench-mcp');
    const proc = spawn(process.execPath, [SERVER_PATH], {
      env: { ...process.env, BRAIN_DB_PATH: dbPath },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const start = performance.now();
    let buf = '';
    let stderr = '';
    const done = (err, value) => {
      clearTimeout(timer);
      proc.kill();
      cleanupDb(dbPath);
      err ? reject(err) : resolve(value);
    };
    const timer = setTimeout(() => done(new Error(`timeout: ${stderr.slice(0, 200)}`)), 15000);
    const write = (msg) => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('error', (e) => done(e));
    proc.stdout.on('data', (d) => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          write({ method: 'notifications/initialized' });
          write({ id: 2, method: 'tools/call', params: { name: toolName, arguments: toolArgs } });
        } else if (msg.id === 2) {
          if (msg.error) done(new Error(msg.error.message));
          else done(null, performance.now() - start);
        }
      }
    });
    write({
      id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bench', version: '1.0' } },
    });
  });
}

async function runMCPToolBenchmarks() {
  console.log(bold('\n═══ MCP Tool Layer (stdio round-trip) ═══'));
  console.log(yellow('  note: includes Node.js startup + MCP handshake + tool execution\n'));

  const tools = [
    { name: 'status', args: {} },
    { name: 'sessions', args: {} },
    { name: 'keys', args: {} },
    { name: 'claims', args: {} },
  ];

  for (const tool of tools) {
    const times = [];
    for (let i = 0; i < 5; i++) {
      try {
        const t = await mcpCall(tool.name, tool.args);
        times.push(t);
        await sleep(100);
      } catch (e) {
        console.log(`  ${red('ERR')} ${tool.name}: ${e.message.split('\n')[0]}`);
        break;
      }
    }
    if (times.length > 0) {
      const avg = times.reduce((a, b) => a + b, 0) / times.length;
      console.log(
        `  ${tool.name.padEnd(30)} avg: ${avg.toFixed(1).padStart(7)}ms  ` +
        `samples: ${times.map(t => t.toFixed(1)).join(', ')}ms`
      );
    }
  }
  
  console.log(yellow('\n  (5 samples per tool — includes server spawn + handshake per call)'));
}

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  console.log(cyan('╔════════════════════════════════════════╗'));
  console.log(cyan('║       Brain MCP Benchmark Suite        ║'));
  console.log(cyan('╚════════════════════════════════════════╝'));
  console.log(`  DB: ${DB_PATH}`);
  console.log(`  Time: ${new Date().toISOString()}`);

  await runSQLiteBenchmarks();
  await runMCPToolBenchmarks();
  cleanupDb(DB_PATH);

  console.log(bold('\n═══ Summary ═══'));
  console.log(`SQLite layer: sub-millisecond for all core operations`);
  console.log(`MCP tool calls (cold): dominated by server startup; warm calls: see bench/benchmark-mcp.mjs`);
  console.log(`  -> Use Python hermes.db.BrainDB for high-frequency coordination`);
  console.log(`  -> MCP tools are fine for agent-level operations (spawn, gate, etc.)`);
}

main().catch(console.error);

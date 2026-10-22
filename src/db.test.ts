import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrainDB, SCHEMA_VERSION } from './db.js';

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(`FAIL: ${message}`);
  console.log(`  PASS: ${message}`);
}

function test(name: string, fn: () => void) {
  process.stdout.write(`\n${name}\n`);
  try {
    fn();
  } catch (e: any) {
    console.error(`  FAIL: ${e.message}`);
    process.exitCode = 1;
  }
}

function withDb(fn: (db: BrainDB, raw: Database.Database, path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'brain-db-test-'));
  const path = join(dir, 'brain.db');
  const db = new BrainDB(path);
  const raw = new Database(path);
  try {
    fn(db, raw, path);
  } finally {
    try { raw.close(); } catch { /* best effort */ }
    try { db.close(); } catch { /* best effort */ }
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeStale(raw: Database.Database, id: string, pid: number | null) {
  raw.prepare(`UPDATE sessions SET last_heartbeat = datetime('now', '-30 minutes'), pid = ? WHERE id = ?`).run(pid, id);
}

test('claims survive a stale heartbeat while the owner pid is alive', () => withDb((db, raw) => {
  db.registerSession('builder', 'room', undefined, 'builder-1');
  db.registerSession('other', 'room', undefined, 'other-1');
  assert(db.claim('src/a.ts', 'builder-1', 'builder', 'room').claimed, 'builder claims file');
  makeStale(raw, 'builder-1', process.pid);

  const attempt = db.claim('src/a.ts', 'other-1', 'other', 'room');
  assert(!attempt.claimed, 'another agent cannot steal the claim');
  assert(attempt.owner === 'builder', 'reports the current owner');
  assert(db.getClaims('room').some((c) => c.owner_id === 'builder-1'), 'claim still listed');
}));

test('claims survive a stale heartbeat when the owner pid is unknown', () => withDb((db, raw) => {
  db.registerSession('builder', 'room', undefined, 'builder-2');
  db.claim('src/b.ts', 'builder-2', 'builder', 'room');
  makeStale(raw, 'builder-2', null);
  assert(db.getClaims('room').length === 1, 'claim kept without a confirmed-dead pid');
}));

test('claims drop when a stale owner pid is confirmed dead', () => withDb((db, raw) => {
  db.registerSession('builder', 'room', undefined, 'builder-3');
  db.registerSession('other', 'room', undefined, 'other-3');
  db.claim('src/c.ts', 'builder-3', 'builder', 'room');
  makeStale(raw, 'builder-3', 999999);
  assert(db.claim('src/c.ts', 'other-3', 'other', 'room').claimed, 'claim released for dead owner');
}));

test('claims drop when the owner session is terminal or removed', () => withDb((db) => {
  db.registerSession('done-agent', 'room', undefined, 'done-1');
  db.registerSession('failed-agent', 'room', undefined, 'failed-1');
  db.claim('src/d.ts', 'done-1', 'done-agent', 'room');
  db.claim('src/e.ts', 'failed-1', 'failed-agent', 'room');
  db.claim('src/f.ts', 'ghost-owner', 'ghost', 'room');
  db.markDone('done-1', 0, false, 'finished');
  db.markDone('failed-1', 1, true, 'crashed');
  const left = db.getClaims('room').map((c) => c.resource);
  assert(!left.includes('src/d.ts'), 'done owner releases claim');
  assert(!left.includes('src/e.ts'), 'failed owner releases claim');
  assert(!left.includes('src/f.ts'), 'unregistered owner releases claim');
}));

test('claims still expire by their own TTL', () => withDb((db, raw) => {
  db.registerSession('builder', 'room', undefined, 'builder-4');
  db.claim('src/g.ts', 'builder-4', 'builder', 'room', 60);
  assert(db.getClaims('room').length === 1, 'claim active before expiry');
  raw.prepare(`UPDATE claims SET expires_at = datetime('now', '-1 seconds') WHERE resource = ?`).run('src/g.ts');
  assert(db.getClaims('room').length === 0, 'expired claim pruned');
}));

test('schema version, WAL and busy_timeout are set and migrations are idempotent', () => withDb((db, raw, path) => {
  assert(SCHEMA_VERSION >= 1, 'schema version constant is positive');
  assert(db.schemaVersion() === SCHEMA_VERSION, 'user_version matches SCHEMA_VERSION');
  assert(raw.pragma('user_version', { simple: true }) === SCHEMA_VERSION, 'user_version persisted on disk');
  assert(String(raw.pragma('journal_mode', { simple: true })).toLowerCase() === 'wal', 'journal_mode is WAL');
  assert(Number((db as any).db.pragma('busy_timeout', { simple: true })) === 5000, 'busy_timeout is 5000ms');

  db.registerSession('keep', 'room', undefined, 'keep-1');
  const again = new BrainDB(path);
  try {
    assert(again.schemaVersion() === SCHEMA_VERSION, 'reopen keeps the version');
    assert(again.getSession('keep-1')?.name === 'keep', 'reopen keeps data');
  } finally {
    again.close();
  }

  raw.pragma(`user_version = ${SCHEMA_VERSION + 5}`);
  const newer = new BrainDB(path);
  try {
    assert(newer.schemaVersion() === SCHEMA_VERSION + 5, 'never downgrades a newer user_version');
  } finally {
    newer.close();
  }
}));

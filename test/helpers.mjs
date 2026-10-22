/**
 * Shared helpers for the node test scripts in test/ and bench/.
 *
 * - SERVER_PATH resolves the built server relative to this file, so tests
 *   work from any cwd and any checkout location.
 * - freshDbPath() returns a DB path inside a fresh temp directory. Tests MUST
 *   always pass it as BRAIN_DB_PATH so they never touch the real brain DB.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const SERVER_PATH = fileURLToPath(new URL('../dist/index.js', import.meta.url));

/** Path to a fresh, empty SQLite DB file in its own temp directory. */
export function freshDbPath(prefix = 'brain-test') {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  return join(dir, 'brain.db');
}

/** Remove the temp directory created by freshDbPath(). */
export function cleanupDb(dbPath) {
  try {
    rmSync(dirname(dbPath), { recursive: true, force: true });
  } catch {}
}

#!/usr/bin/env node
/**
 * Runs every compiled unit test (dist/**\/*.test.js) in its own Node process
 * and exits non-zero if any of them fails. Run `npm run build` first.
 *
 * Each test gets a throwaway BRAIN_DB_PATH as a safety net so nothing can
 * fall back to the real ~/.claude/brain/brain.db.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { REPO_ROOT, freshDbPath, cleanupDb } from './helpers.mjs';

const DIST = join(REPO_ROOT, 'dist');
const TIMEOUT_MS = Number(process.env.BRAIN_UNIT_TIMEOUT_MS || 120_000);

function findTests(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...findTests(p));
    else if (entry.name.endsWith('.test.js')) out.push(p);
  }
  return out.sort();
}

if (!existsSync(DIST)) {
  console.error('dist/ not found — run `npm run build` first.');
  process.exit(1);
}

const tests = findTests(DIST);
if (tests.length === 0) {
  console.error('No dist/**/*.test.js files found.');
  process.exit(1);
}

const failures = [];
for (const file of tests) {
  const name = relative(REPO_ROOT, file);
  const dbPath = freshDbPath('brain-unit');
  console.log(`\n▶ ${name}`);
  const started = Date.now();
  const res = spawnSync(process.execPath, [file], {
    cwd: REPO_ROOT,
    env: { ...process.env, BRAIN_DB_PATH: dbPath },
    stdio: 'inherit',
    timeout: TIMEOUT_MS,
  });
  cleanupDb(dbPath);
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  if (res.status === 0) {
    console.log(`✔ ${name} (${secs}s)`);
  } else {
    const why = res.error ? res.error.message : res.signal ? `signal ${res.signal}` : `exit ${res.status}`;
    console.log(`✘ ${name} (${why}, ${secs}s)`);
    failures.push(name);
  }
}

console.log(`\n${tests.length - failures.length}/${tests.length} unit test files passed`);
if (failures.length) {
  for (const f of failures) console.log(`  ✘ ${f}`);
  process.exit(1);
}

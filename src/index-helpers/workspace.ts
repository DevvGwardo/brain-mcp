import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

export type IsolationMode = 'shared' | 'snapshot';

export const WORKSPACE_TMP_PREFIX = 'brain-ws-';
const LEGACY_WORKSPACE_ROOT = 'brain-isolated-workspaces';
const SKIP_NAMES = new Set(['node_modules', '.git', '.DS_Store', '.cron-logs', '.npmrc', '.netrc', '.pypirc']);

export function sanitizeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'agent';
}

/** Entries never copied into a snapshot workspace (deps, VCS, secrets). */
export function isExcludedWorkspaceEntry(name: string): boolean {
  if (SKIP_NAMES.has(name)) return true;
  if (/^\.env(\..+)?$/.test(name) && !/\.(example|sample|template)$/.test(name)) return true;
  if (/\.(pem|key|p12|pfx)$/i.test(name)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)$/.test(name)) return true;
  return false;
}

/**
 * Shared: returns baseCwd. Snapshot: copies baseCwd (minus deps, .git and
 * secret files) into a private 0700 temp dir and symlinks dependency dirs back.
 */
export function prepareAgentWorkspace(baseCwd: string, agentName: string, isolation: IsolationMode): string {
  if (isolation === 'shared') return baseCwd;

  const workspacePath = mkdtempSync(join(tmpdir(), `${WORKSPACE_TMP_PREFIX}${sanitizeName(agentName)}-`));
  cpSync(baseCwd, workspacePath, {
    recursive: true,
    force: true,
    filter: (src) => src === baseCwd || !isExcludedWorkspaceEntry(basename(src)),
  });

  for (const sharedName of ['node_modules', '.venv', 'venv']) {
    const source = join(baseCwd, sharedName);
    const target = join(workspacePath, sharedName);
    if (!existsSync(source) || existsSync(target)) continue;
    const type = lstatSync(source).isDirectory() ? 'dir' : 'file';
    symlinkSync(source, target, type as 'dir' | 'file');
  }

  return workspacePath;
}

function newestMtime(dir: string): number {
  let max = 0;
  try { max = statSync(dir).mtimeMs; } catch { return 0; }
  try {
    for (const name of readdirSync(dir)) {
      try {
        const m = lstatSync(join(dir, name)).mtimeMs;
        if (m > max) max = m;
      } catch { /* skip */ }
    }
  } catch { /* skip */ }
  return max;
}

/**
 * Remove snapshot workspaces untouched for `maxAgeMs` that no live session
 * still references. Completed agents' snapshots are kept until then so the
 * lead can inspect or merge their output.
 */
export function sweepStaleWorkspaces(inUse: Set<string>, maxAgeMs: number, root = tmpdir()): number {
  const candidates: string[] = [];
  try {
    for (const name of readdirSync(root)) {
      if (name.startsWith(WORKSPACE_TMP_PREFIX)) candidates.push(join(root, name));
    }
  } catch { return 0; }
  const legacy = join(root, LEGACY_WORKSPACE_ROOT);
  try {
    for (const name of readdirSync(legacy)) candidates.push(join(legacy, name));
  } catch { /* none */ }

  const now = Date.now();
  let removed = 0;
  for (const path of candidates) {
    if (inUse.has(path)) continue;
    try {
      if (!lstatSync(path).isDirectory()) continue;
    } catch { continue; }
    if (now - newestMtime(path) <= maxAgeMs) continue;
    try {
      rmSync(path, { recursive: true, force: true });
      removed++;
    } catch { /* skip */ }
  }
  try {
    if (readdirSync(legacy).length === 0) rmSync(legacy, { recursive: true, force: true });
  } catch { /* none */ }
  return removed;
}

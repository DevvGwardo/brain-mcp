import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sh } from '../tmux-runtime.js';

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Split a CLI string like "aider --yes" into argv and shell-quote each part. */
export function cliCommand(cli: string): string {
  const parts = cli.trim().split(/\s+/).filter(Boolean);
  return parts.map(sh).join(' ');
}

/** `env K='v' ...` prefix for non-secret vars; empty string when there are none. */
export function envPrefix(vars: Record<string, string | undefined>): string {
  const pairs = Object.entries(vars)
    .filter(([k, v]) => v != null && ENV_KEY.test(k))
    .map(([k, v]) => `${k}=${sh(v!)}`);
  return pairs.length ? `env ${pairs.join(' ')} ` : '';
}

/**
 * Wrap a bash command so the whole process group is SIGTERMed after
 * `timeoutSec`. Requires the wrapper to run as its own process group
 * leader (spawn detached). The watchdog is killed when the command ends.
 */
export function withShellTimeout(cmd: string, timeoutSec: number, logFile: string): string {
  if (!(timeoutSec > 0)) return cmd;
  const t = Math.floor(timeoutSec);
  return [
    `( trap 'kill $__brain_s 2>/dev/null; exit 0' TERM; sleep ${t} & __brain_s=$!; wait $__brain_s; echo "[brain] agent timed out after ${t}s" >> ${sh(logFile)}; kill -TERM 0 ) </dev/null >/dev/null 2>&1 &`,
    '__brain_wd=$!',
    cmd,
    '__brain_ec=$?',
    'kill $__brain_wd 2>/dev/null',
    '(exit $__brain_ec)',
  ].join('\n');
}

/**
 * Write a self-deleting /bin/sh launcher (0600, inside the caller's 0700
 * spawn dir) that exports `env`, cds into `cwd` and execs `command`.
 * Keeps secret env values off the tmux pane command line (and out of `ps`).
 */
export function writeLauncher(dir: string, env: Record<string, string>, cwd: string, command: string): string {
  const path = join(dir, 'launch.sh');
  const exports = Object.entries(env)
    .filter(([k]) => ENV_KEY.test(k))
    .map(([k, v]) => `export ${k}=${sh(v)}`);
  const script = ['rm -f "$0"', ...exports, `cd ${sh(cwd)} || exit 1`, `exec ${command}`, ''].join('\n');
  writeFileSync(path, script, { mode: 0o600 });
  return path;
}

export function launcherPaneCommand(launcherPath: string): string {
  return `/bin/sh ${sh(launcherPath)}`;
}

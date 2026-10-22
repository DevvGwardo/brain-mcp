import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BrainDB } from './db.js';
import { cliCommand, envPrefix, withShellTimeout, writeLauncher } from './index-helpers/spawn-cmd.js';
import { isExcludedWorkspaceEntry, prepareAgentWorkspace, sweepStaleWorkspaces } from './index-helpers/workspace.js';

const SERVER = fileURLToPath(new URL('./index.js', import.meta.url));
// Paths containing "claude"/"hermes"/"codex" would change wake's CLI detection.
const TMP = /claude|hermes|codex/.test(tmpdir()) ? '/tmp' : tmpdir();

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(`FAIL: ${message}`);
  console.log(`  PASS: ${message}`);
}

const tests: Array<{ name: string; fn: () => void | Promise<void> }> = [];
function test(name: string, fn: () => void | Promise<void>) {
  tests.push({ name, fn });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function tempDir(prefix: string): string {
  return mkdtempSync(join(TMP, prefix));
}

async function withServer<T>(
  env: Record<string, string>,
  fn: (client: Client, dbPath: string) => Promise<T>,
): Promise<T> {
  const dir = tempDir('brain-index-test-');
  const dbPath = join(dir, 'brain.db');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...(process.env as Record<string, string>), BRAIN_DB_PATH: dbPath, BRAIN_ROOM: dir, ...env },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'index-server-test', version: '1.0.0' });
  await client.connect(transport);
  try {
    return await fn(client, dbPath);
  } finally {
    try { await client.close(); } catch { /* best effort */ }
    rmSync(dir, { recursive: true, force: true });
  }
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const res: any = await client.callTool({ name, arguments: args });
  const text = res.content?.[0]?.text ?? '';
  try { return JSON.parse(text); } catch { return text; }
}

function waitForExit(proc: ReturnType<typeof spawn>, ms: number): Promise<number | null | 'timeout'> {
  return new Promise((resolve) => {
    if (proc.exitCode !== null) return resolve(proc.exitCode);
    const timer = setTimeout(() => resolve('timeout'), ms);
    proc.once('exit', (code) => { clearTimeout(timer); resolve(code); });
  });
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// ── Tool registration / aliases ──

test('default tool list: only brain_wake/brain_swarm aliases, merged metrics', async () => {
  await withServer({}, async (client) => {
    const names = new Set((await client.listTools()).tools.map((t) => t.name));
    for (const n of ['wake', 'swarm', 'brain_wake', 'brain_swarm', 'metrics', 'metric_record', 'control']) {
      assert(names.has(n), `registers ${n}`);
    }
    for (const n of ['tmux_wake', 'claude_code_wake', 'claude_session_wake', 'tmux_swarm', 'claude_code_swarm', 'claude_session_swarm', 'brain_metrics', 'brain_metric_record', 'brain_status']) {
      assert(!names.has(n), `does not register ${n}`);
    }
  });
});

test('BRAIN_LEGACY_ALIASES=1 starts without duplicate registration', async () => {
  await withServer({ BRAIN_LEGACY_ALIASES: '1' }, async (client) => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert(new Set(names).size === names.length, 'no duplicate tool names');
    for (const n of ['brain_swarm', 'brain_wake', 'brain_status', 'brain_metrics', 'status']) {
      assert(names.includes(n), `legacy mode registers ${n}`);
    }
    assert(!names.includes('brain_control'), 'control is not prefixed');
    const status = await call(client, 'brain_status');
    assert(typeof status === 'object' || typeof status === 'string', 'legacy alias is callable');
  });
});

test('metrics + metric_record merged schema', async () => {
  await withServer({}, async (client) => {
    const rec = await call(client, 'metric_record', { agent_name: 'worker-a', duration_seconds: 12 });
    assert(rec.ok === true && rec.outcome === 'success' && typeof rec.metric_id === 'number', 'outcome defaults to success');
    await call(client, 'metric_record', { agent_name: 'worker-a', outcome: 'partial' });
    const byAgent = await call(client, 'metrics', { agent_name: 'worker-a' });
    assert(byAgent.agent === 'worker-a' && byAgent.metrics.length === 2, 'agent_name without view returns agent history');
    const summary = await call(client, 'metrics', {});
    assert(Array.isArray(summary.summary) && Array.isArray(summary.recent) && 'spawn_metrics' in summary, 'default view has summary, recent and spawn metrics');
    const daemon = await call(client, 'metrics', { view: 'daemon_summary' });
    assert(Array.isArray(daemon), 'daemon_summary view works');
    const hist = await call(client, 'metrics', { view: 'history', agent: 'worker-a' });
    assert(Array.isArray(hist) && hist.length === 2, 'history view honours agent alias');
  });
});

// ── Lifecycle ──

test('server exits cleanly when stdin closes', async () => {
  const dir = tempDir('brain-index-test-');
  const proc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, BRAIN_DB_PATH: join(dir, 'brain.db'), BRAIN_ROOM: dir },
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  await sleep(500);
  proc.stdin!.end();
  const code = await waitForExit(proc, 5000);
  if (code === 'timeout') proc.kill('SIGKILL');
  assert(code === 0, `exits 0 within 5s of stdin close (got ${code})`);
  rmSync(dir, { recursive: true, force: true });
});

test('SIGTERM keeps pre-registered session rows, removes ad-hoc ones', async () => {
  const dir = tempDir('brain-index-test-');
  const dbPath = join(dir, 'brain.db');
  const seed = new BrainDB(dbPath);
  const childId = seed.registerSession('child', dir, JSON.stringify({ parent_session_id: 'lead-x' }));
  seed.pulse(childId, 'queued', 'spawn queued');
  seed.close();

  const runServer = async (env: Record<string, string>) => {
    const proc = spawn(process.execPath, [SERVER], {
      env: { ...process.env, BRAIN_DB_PATH: dbPath, BRAIN_ROOM: dir, ...env },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const lines: string[] = [];
    let buf = '';
    proc.stdout!.on('data', (d) => {
      buf += d.toString();
      const parts = buf.split('\n');
      buf = parts.pop()!;
      lines.push(...parts);
    });
    const send = (msg: object) => proc.stdin!.write(`${JSON.stringify(msg)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'pulse', arguments: { status: 'working', progress: 'busy' } } });
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'status', arguments: {} } });
    const deadline = Date.now() + 5000;
    while (!lines.some((l) => l.includes('"id":3')) && Date.now() < deadline) await sleep(50);
    const statusLine = lines.find((l) => l.includes('"id":3')) ?? '';
    proc.kill('SIGTERM');
    const code = await waitForExit(proc, 5000);
    return { code, statusLine };
  };

  const spawned = await runServer({ BRAIN_SESSION_ID: childId, BRAIN_SESSION_NAME: 'child' });
  assert(spawned.code === 0, 'spawned server exits 0 on SIGTERM');
  let check = new BrainDB(dbPath);
  const row = check.getSession(childId);
  assert(!!row, 'pre-registered child row survives SIGTERM');
  assert(row?.status === 'working' && row?.progress === 'busy', 'child status/progress preserved');
  check.close();

  const adhoc = await runServer({ BRAIN_SESSION_NAME: 'adhoc-session' });
  assert(adhoc.code === 0, 'ad-hoc server exits 0 on SIGTERM');
  check = new BrainDB(dbPath);
  const remaining = check.getAgentHealth().map((a) => a.name);
  assert(!remaining.includes('adhoc-session'), 'ad-hoc session row removed');
  assert(remaining.includes('child'), 'child row still present');
  check.close();
  rmSync(dir, { recursive: true, force: true });
});

// ── clean_branches ──

function gitIn(cwd: string, args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

test('clean_branches honours dry_run and parses worktree paths', async () => {
  const root = tempDir('brain-index-git-');
  const remote = join(root, 'remote.git');
  const repo = join(root, 'repo');
  gitIn(root, ['init', '-q', '--bare', remote]);
  gitIn(root, ['clone', '-q', remote, repo]);
  gitIn(repo, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  gitIn(repo, ['push', '-q', 'origin', 'HEAD']);
  gitIn(repo, ['checkout', '-q', '-b', 'feature-gone']);
  gitIn(repo, ['push', '-q', '-u', 'origin', 'feature-gone']);
  gitIn(repo, ['checkout', '-q', '-']);
  gitIn(repo, ['push', '-q', 'origin', '--delete', 'feature-gone']);
  const wt = join(root, 'wt-stale');
  gitIn(repo, ['worktree', 'add', '-q', '-b', 'wt-branch', wt]);
  rmSync(wt, { recursive: true, force: true });

  await withServer({ BRAIN_ROOM: repo }, async (client) => {
    const dry = await call(client, 'clean_branches', { delete_worktrees: true });
    assert(dry.mode === 'dry-run', 'defaults to dry run');
    assert(dry.deleted_branches.includes('feature-gone'), 'dry run reports the gone branch');
    assert(gitIn(repo, ['branch', '--list', 'feature-gone']).includes('feature-gone'), 'dry run does not delete the branch');
    assert(dry.deleted_worktrees.length === 1 && dry.deleted_worktrees[0].endsWith('wt-stale'), `dry run reports the exact stale worktree path (${dry.deleted_worktrees})`);
    assert(!dry.deleted_worktrees.some((p: string) => p.endsWith('/repo')), 'main worktree never reported');

    const live = await call(client, 'clean_branches', { dry_run: false, delete_worktrees: true, force: true });
    assert(live.deleted_branches.includes('feature-gone'), 'live run deletes the gone branch');
    assert(!gitIn(repo, ['branch', '--list', 'feature-gone']).includes('feature-gone'), 'branch is gone');
    assert(!gitIn(repo, ['worktree', 'list', '--porcelain']).includes('wt-stale'), 'stale worktree removed');
    assert(existsSync(repo), 'main worktree untouched');
  });
  rmSync(root, { recursive: true, force: true });
});

// ── security_scan ──

test('security_scan DMs the claim owner by session id and redacts secrets', async () => {
  await withServer({}, async (client, dbPath) => {
    const room = JSON.parse(JSON.stringify(await call(client, 'status'))).room as string;
    const token = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
    writeFileSync(join(room, 'leak.ts'), `const t = "${token}";\n`);
    const side = new BrainDB(dbPath);
    const ownerId = side.registerSession('owner-agent', room);
    side.claim('leak.ts', ownerId, 'owner-agent', room);
    const res = await call(client, 'security_scan', { files: ['leak.ts'], severity: 'critical' });
    const finding = res.findings.find((f: any) => f.category === 'github_token');
    assert(!!finding, 'critical github token reported at default/critical threshold');
    assert(!finding.line_content.includes(token), 'line content redacted');
    const inbox = side.getInbox(ownerId);
    assert(inbox.length === 1, 'DM delivered to the claim owner session id');
    assert(!inbox[0].content.includes(token) && inbox[0].content.includes('leak.ts:1'), 'DM has file:line and no secret');
    side.close();
  });
});

// ── Headless spawn: env reaches CLI, multi-word CLI, timeout ──

test('headless wake: env applies to multi-word CLI and timeout kills it', async () => {
  const dir = tempDir('brain-index-cli-');
  const out = join(dir, 'out.txt');
  const script = join(dir, 'fake-cli.sh');
  writeFileSync(script, `echo "sid=$BRAIN_SESSION_ID key=$ANTHROPIC_API_KEY" > ${JSON.stringify(out)}\nhead -c 40 >> ${JSON.stringify(out)}\nsleep 30\n`);
  await withServer({ ANTHROPIC_API_KEY: 'sk-test-not-real', BRAIN_ROOM: dir }, async (client, dbPath) => {
    const res = await call(client, 'wake', { task: 'say hi', name: 'fake', layout: 'headless', cli: `/bin/sh ${script}`, timeout: 3 });
    assert(res.ok === true, `headless wake succeeded (${res.error ?? ''})`);
    const body = readFileSync(out, 'utf8');
    assert(body.includes(`sid=${res.agentSessionId}`), 'BRAIN_SESSION_ID reached the CLI (not just cat)');
    assert(body.includes('key=sk-test-not-real'), 'allowlisted key reached the CLI via env');
    assert(body.split('\n')[1]?.length > 0, 'prompt arrived on stdin');
    const deadline = Date.now() + 8000;
    while (pidAlive(res.pid) && Date.now() < deadline) await sleep(200);
    assert(!pidAlive(res.pid), 'agent process group killed after timeout');
    assert(readFileSync(res.logFile, 'utf8').includes('timed out after 3s'), 'timeout noted in agent log');
    await sleep(300);
    const db = new BrainDB(dbPath);
    const row = db.getSession(res.agentSessionId);
    assert(row?.status === 'failed', `timed-out agent marked failed (${row?.status})`);
    db.close();
  });
  rmSync(dir, { recursive: true, force: true });
});

// ── Helpers ──

test('cliCommand / envPrefix quoting', () => {
  assert(cliCommand('aider --yes') === `'aider' '--yes'`, 'multi-word CLI split into argv');
  assert(cliCommand('  claude ') === `'claude'`, 'trims whitespace');
  assert(envPrefix({ A: "x'y", B: undefined }) === `env A='x'\\''y' `, 'env prefix quotes values and skips undefined');
  assert(envPrefix({}) === '', 'empty env prefix');
});

test('withShellTimeout: no-op for 0, kills group otherwise', async () => {
  assert(withShellTimeout('true', 0, '/dev/null') === 'true', 'timeout 0 leaves command unchanged');
  const dir = tempDir('brain-index-to-');
  const log = join(dir, 'log');
  const fast = spawn('bash', ['-c', withShellTimeout('echo ok', 5, log)], { detached: true, stdio: 'ignore' });
  const fastCode = await waitForExit(fast, 3000);
  assert(fastCode === 0, 'fast command exits with its own status');
  const failing = spawn('bash', ['-c', withShellTimeout('exit 7', 5, log)], { detached: true, stdio: 'ignore' });
  assert(await waitForExit(failing, 3000) === 7, 'exit code preserved');
  const slow = spawn('bash', ['-c', withShellTimeout('sleep 30', 1, log)], { detached: true, stdio: 'ignore' });
  const slowCode = await waitForExit(slow, 5000);
  assert(slowCode !== 'timeout', 'slow command killed by watchdog');
  assert(readFileSync(log, 'utf8').includes('timed out after 1s'), 'watchdog logs the timeout');
  rmSync(dir, { recursive: true, force: true });
});

test('writeLauncher keeps secrets off argv and self-deletes', () => {
  const dir = tempDir('brain-index-launch-');
  const outFile = join(dir, 'out');
  const launcher = writeLauncher(dir, { SECRET_KEY: "s3cr3t'x", 'bad-key': 'no' }, dir, `sh -c 'echo "$SECRET_KEY $PWD" > ${outFile}'`);
  assert((statSync(launcher).mode & 0o777) === 0o600, 'launcher is 0600');
  execFileSync('/bin/sh', [launcher]);
  assert(!existsSync(launcher), 'launcher deleted itself');
  const body = readFileSync(outFile, 'utf8');
  assert(body.startsWith("s3cr3t'x "), 'env exported to the CLI');
  rmSync(dir, { recursive: true, force: true });
});

test('snapshot workspace excludes secrets, is private, and stale sweep removes it', () => {
  for (const n of ['.env', '.env.local', 'server.pem', 'tls.key', 'node_modules', '.git']) {
    assert(isExcludedWorkspaceEntry(n), `excludes ${n}`);
  }
  for (const n of ['.env.example', 'src', 'keys.ts', 'README.md']) {
    assert(!isExcludedWorkspaceEntry(n), `keeps ${n}`);
  }
  const base = tempDir('brain-index-ws-src-');
  writeFileSync(join(base, '.env'), 'SECRET=1');
  writeFileSync(join(base, 'app.ts'), 'export {}');
  mkdirSync(join(base, 'node_modules'));
  const ws = prepareAgentWorkspace(base, 'agent/x', 'snapshot');
  assert((statSync(ws).mode & 0o777) === 0o700, 'workspace dir is 0700');
  assert(existsSync(join(ws, 'app.ts')) && !existsSync(join(ws, '.env')), 'copies sources but not .env');
  assert(existsSync(join(ws, 'node_modules')), 'node_modules symlinked back');
  assert(prepareAgentWorkspace(base, 'a', 'shared') === base, 'shared returns base');
  rmSync(ws, { recursive: true, force: true });
  rmSync(base, { recursive: true, force: true });

  const root = tempDir('brain-index-sweep-');
  const live = join(root, 'brain-ws-live');
  const stale = join(root, 'brain-ws-stale');
  const legacy = join(root, 'brain-isolated-workspaces', '123-old');
  const other = join(root, 'unrelated');
  for (const d of [live, stale, legacy, other]) mkdirSync(d, { recursive: true });
  const removed = sweepStaleWorkspaces(new Set([live]), -1, root);
  assert(removed === 2, `removes stale + legacy workspaces (${removed})`);
  assert(existsSync(live) && existsSync(other), 'keeps in-use workspace and unrelated dirs');
  assert(!existsSync(join(root, 'brain-isolated-workspaces')), 'empty legacy root removed');
  rmSync(root, { recursive: true, force: true });
});

async function run() {
  for (const { name, fn } of tests) {
    process.stdout.write(`\n${name}\n`);
    try {
      await fn();
    } catch (e: any) {
      console.error(`  FAIL: ${e.message}`);
      process.exitCode = 1;
    }
  }
}

run().catch((e: any) => {
  console.error(`  FAIL: ${e.message}`);
  process.exitCode = 1;
});

/**
 * Issue #4814 (PR-B of design-4525-4683r2-v2.md: table T2, M4・N1, `up_refuse`, M5): `run-server.sh` acts
 * on its own run only.
 *
 * Before the fix:
 *   - `up`'s failure trap read uat-run.state again (`sock_dir`, then down's procedure on the whole file):
 *     when another run had rewritten the state meanwhile (another lock on the same run dir, or the same
 *     lock after a `down` let a second `up` in), the trap stopped that run's server or child, killed its
 *     tmux, removed its socket directory and wrote `status` into its state. Without lock_token in the state
 *     (the new run between its server_pid and its lock_token) it fell to the older form and stopped a child
 *     it never checked to lead its group.
 *   - `down` released the lock first and then wrote `status`, `shared_changed`, `opencode_v1_real_changed`
 *     and compared the shared-file record: a second `up` let in by the release had its fresh state and
 *     record read and written by the old `down`.
 *   - `up`'s success end wrote `db_path`, `up_pid` and `status=up` into whatever state was there.
 *   - `up_refuse_live_run_dir` let an ended status (stopped / cleaned / failed) through whoever was alive.
 *   - a lock moved by CM_RUN_LOCK_DIR alone left the sockets it guards under /tmp.
 *
 * Two tables (tests/helpers/table-test) held to run-owner-race-4814.oracle.ts, which imports neither src/
 * nor scripts/: T2 (by row: the actor, the lock, the run and its stage, the act) and M5 (by the two
 * variables of the place); then three `it`s that show `up`, `cleanup` and product/lib.sh's reclaim ask M5.
 *
 * How the rows are made: the run that acts (O) is a real `run-server.sh up` with a small node server where
 * its server must be real (1, 1r, 2k, 5, 6, 7*, 8), and run-server.sh sourced where one function is the
 * row (up_on_exit with the memory of a run set by hand, cmd_down with run_lock_release_as_head wrapped to
 * snapshot the state at the release and put another run's state — and record — in right after it,
 * up_refuse_live_run_dir, cmd_cleanup). The run that came after (N) is a real `up` (2, 3, 4) or written by
 * hand at its stage (4p: run_id … sock_dir; 4t: server_pid without lock_token). No seam is added to the
 * product: the order is made by the wrapper, by the --wait-listen of a server that listens on a file (5),
 * or by running the functions one after the other.
 *
 * Safety: every call runs with CM_UAT_SOCK_BASE and CM_RUN_LOCK_DIR inside this test's mkdtemp dir
 * (asserted before each call), with HOME / CODEX_HOME there too; tmux always with `-S` on a socket in it.
 * Every run of run-server.sh — the real `up` and `cleanup` too — is one script made by guardedScript:
 * run-server.sh sourced, then the guards, then the body (`main up …`, `main cleanup`, `cmd_down`, a function).
 * The guards wrap run_lock_dir and the lock section's entry points that take a place: lock_acquire_path
 * (lock, queue), lock_release_held (lock), lock_release_as_head (lock, queue). They call the real one only
 * when the lock and its queue are, letter for letter, this sandbox's a.lock / b.lock and their own queues
 * (a.queue / b.queue); anything else — the default /tmp/commandmate-run.*, an empty value, a path with `..`,
 * a prefix of the sandbox — prints OUTSIDE_SANDBOX and exits 64 before anything is done, and the test fails
 * on that word. SOCK_BASE is checked the same way. The test below (I-2) holds by a scan of this file that
 * no line runs run-server.sh by its path.
 * The server's child (cm-uat-child: it sources scripts/lib/machine-lock.sh and execs the server) is started
 * by `up` under `env -i`, so no wrapper reaches it. It takes no lock: it only waits for <run dir>/handoff-
 * <run id>.go and makes .ack (lock_child_wait). That its environment carries no lock place is shown
 * otherwise: the test's server (LISTEN_JS, what the child execs into with the same environment) writes the
 * values it was given to child-env.json, and realUp checks them (no CM_RUN_LOCK_*, no CM_UAT_SOCK_BASE;
 * HOME, CODEX_HOME and CM_DB_PATH inside the sandbox).
 * The real /tmp lock, its queue, /tmp/cmuat-*, the user's tmux and port 3000 are never touched. Every
 * process started here is killed in afterEach.
 * The record's place (rows rec-*): something swapped in between write_shared_record's look and its mv is a
 * deliberate swap with the same user's rights, out of scope; the rows put what they put before `up` starts.
 *
 * Skipped where tmux or lsof is absent.
 *
 * @vitest-environment node
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { defineTableTest, type TableRow } from '../../../helpers/table-test';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS, assertSubprocessCompleted } from '@tests/helpers/real-shell-budget';
import { deadPid } from '@tests/helpers/dead-pid';
import { removeTempDir } from '@tests/helpers/temp-dir';
import { BASE_VALUES, ROW_VALUES, ownerRaceOracle, sameBaseOracle, type Outcome } from './run-owner-race-4814.oracle';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const RUN_SERVER = path.join(REPO_ROOT, 'scripts/uat/run-server.sh');
const RUN_LOCK = path.join(REPO_ROOT, 'scripts/uat/run-lock.sh');
const PRODUCT_LIB = path.join(REPO_ROOT, 'scripts/agent-health/product/lib.sh');

const has = (command: string): boolean =>
  spawnSync('sh', ['-c', `command -v ${command}`], { encoding: 'utf8' }).status === 0;
const HAS_TOOLS = has('tmux') && has('lsof');

const LISTEN_JS = `
const fs = require('fs');
const net = require('net');
const path = require('path');
if (process.env.CM_DB_PATH) {
  const pick = ['CM_RUN_LOCK_DIR', 'CM_RUN_LOCK_TOKEN', 'CM_UAT_SOCK_BASE', 'HOME', 'CODEX_HOME', 'CM_DB_PATH'];
  const seen = {};
  for (const key of pick) seen[key] = process.env[key] === undefined ? null : process.env[key];
  fs.writeFileSync(path.join(path.dirname(process.env.CM_DB_PATH), 'child-env.json'), JSON.stringify(seen));
}
const server = net.createServer((s) => s.end());
server.listen(Number(process.env.CM_PORT || 0), '127.0.0.1');
setInterval(() => {}, 1 << 30);
`;
/** Listens only once <dir of CM_DB_PATH>/listen.go exists (row 5 holds `up` in its --wait-listen). */
const GATED_LISTEN_JS = `
const fs = require('fs');
const net = require('net');
const path = require('path');
const gate = path.join(path.dirname(process.env.CM_DB_PATH), 'listen.go');
const t = setInterval(() => {
  if (!fs.existsSync(gate)) return;
  clearInterval(t);
  net.createServer((s) => s.end()).listen(Number(process.env.CM_PORT || 0), '127.0.0.1');
}, 50);
setInterval(() => {}, 1 << 30);
`;
const IDLE_JS = `setInterval(() => {}, 1 << 30);\n`;

/** The run id of the run that acts when it is not a real `up` (O), and of a hand-written later run (N). */
const OLD_ID = '261220000000-0a1d';
const NEW_ID = '261220000001-0e0f';

let root = '';
let listenJs = '';
let gatedJs = '';
let idleJs = '';
const children: ChildProcess[] = [];
const realServers: number[] = [];

beforeEach(() => {
  // Short: a socket path under it must stay within macOS's 104 bytes.
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'w'));
  listenJs = path.join(root, 'listen.js');
  gatedJs = path.join(root, 'gated.js');
  idleJs = path.join(root, 'idle.js');
  fs.writeFileSync(listenJs, LISTEN_JS);
  fs.writeFileSync(gatedJs, GATED_LISTEN_JS);
  fs.writeFileSync(idleJs, IDLE_JS);
  fs.mkdirSync(path.join(root, 'codex'));
  fs.mkdirSync(path.join(root, 'home'));
});

/** Running: kill -0 answers and ps does not call it a zombie (a child of this test that was stopped is one until reaped). */
function alive(pid: number): boolean {
  if (!(pid > 0)) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return !spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim().startsWith('Z');
}

function killHard(pid: number, group: boolean): void {
  if (!(pid > 0)) return;
  try {
    process.kill(group ? -pid : pid, 'SIGKILL');
  } catch {
    // gone already
  }
}

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.pid) {
      killHard(child.pid, true);
      killHard(child.pid, false);
    }
  }
  for (const pid of realServers.splice(0)) {
    if (alive(pid)) {
      killHard(pid, true);
      killHard(pid, false);
    }
  }
  if (root && fs.existsSync(root)) {
    for (const name of fs.readdirSync(root)) {
      if (name.startsWith('cmuat-')) {
        const sock = path.join(root, name, 'tmux.sock');
        spawnSync('tmux', ['-S', sock, 'kill-server'], { stdio: 'ignore' });
      }
    }
  }
  removeTempDir(root);
});

// ------------------------------------------------------------------ helpers

const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

function lockPath(name: 'a' | 'b'): string {
  return path.join(root, `${name}.lock`);
}

/** CM_UAT_SOCK_BASE and CM_RUN_LOCK_DIR must be inside the sandbox: the defaults are the real /tmp. */
function assertSandboxed(env: NodeJS.ProcessEnv): void {
  const tmp = fs.realpathSync(os.tmpdir());
  if (!fs.realpathSync(root).startsWith(tmp)) throw new Error(`the sandbox ${root} is not under ${tmp}`);
  for (const key of ['CM_UAT_SOCK_BASE', 'CM_RUN_LOCK_DIR'] as const) {
    const value = env[key];
    if (!value || (!value.startsWith(`${root}/`) && value !== root)) {
      throw new Error(`${key}=${value ?? '(unset)'} is not inside the sandbox ${root}`);
    }
  }
}

function baseEnv(lock: 'a' | 'b', extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.TMUX;
  delete env.TMUX_PANE;
  delete env.CM_RUN_LOCK_TOKEN;
  for (const key of Object.keys(env)) if (key.startsWith('CM_VERIFY_TEST_')) delete env[key];
  Object.assign(env, {
    CM_RUN_LOCK_DIR: lockPath(lock),
    CM_UAT_SOCK_BASE: root,
    CM_UAT_SERVER_ENTRY: listenJs,
    CODEX_HOME: path.join(root, 'codex'),
    HOME: path.join(root, 'home'),
  });
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  assertSandboxed(env);
  return env;
}

interface Ran {
  status: number;
  stdout: string;
  stderr: string;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(check: () => boolean, ms = 15_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

function readState(dir: string): Record<string, string> {
  return readStateFile(path.join(dir, 'uat-run.state'));
}

function readStateFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) out[line.slice(0, at)] = line.slice(at + 1);
  }
  return out;
}

function writeState(dir: string, fields: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'uat-run.state'), Object.entries(fields).map(([k, v]) => `${k}=${v}\n`).join(''));
}

function stateText(fields: Record<string, string>): string {
  return Object.entries(fields).map(([k, v]) => `${k}=${v}\n`).join('');
}

function tmuxAlive(sockDir: string): 'alive' | 'dead' {
  const sock = path.join(sockDir, 'tmux.sock');
  if (!fs.existsSync(sock)) return 'dead';
  return spawnSync('tmux', ['-S', sock, 'has-session'], { stdio: 'ignore' }).status === 0 ? 'alive' : 'dead';
}

function present(file: string): 'present' | 'absent' {
  return fs.existsSync(file) ? 'present' : 'absent';
}

function lockToken(lock: 'a' | 'b'): string | null {
  const owner = path.join(lockPath(lock), 'owner');
  if (!fs.existsSync(owner)) return null;
  const match = /^token=(.*)$/m.exec(fs.readFileSync(owner, 'utf8'));
  return match ? match[1] : '';
}

/** A live process; `leader` makes it lead a group of its own, `db` sets its CM_DB_PATH. */
function startIdle(opts: { leader?: boolean; db?: string } = {}): number {
  const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', PATH: process.env.PATH ?? '/usr/bin:/bin' };
  if (opts.db) env.CM_DB_PATH = opts.db;
  const child = spawn(process.execPath, [idleJs], { env, stdio: 'ignore', detached: opts.leader === true });
  children.push(child);
  return child.pid!;
}

/** A socket directory as `up` makes it (with its `run-dir` pointer) and a private tmux server in it. */
function makeSockDir(sockDir: string, runDir: string): void {
  fs.mkdirSync(sockDir, { mode: 0o700 });
  fs.writeFileSync(path.join(sockDir, 'run-dir'), `${runDir}\n`);
  const result = spawnSync('tmux', ['-S', path.join(sockDir, 'tmux.sock'), 'new-session', '-d', '-s', 'keepalive', 'sleep 600'], {
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
  assertSubprocessCompleted(result, 'tmux new-session');
  expect(result.status, result.stderr).toBe(0);
}

/** Another run's record on <lock> (a live holder that is none of this test's runs). */
function giveLockToAnother(lock: 'a' | 'b'): void {
  const other = spawn('sleep', ['3600'], { stdio: 'ignore', detached: true });
  children.push(other);
  fs.writeFileSync(
    path.join(lockPath(lock), 'owner'),
    `pid=${other.pid}\nhost=${os.hostname()}\ntoken=another-run\nstarted_at=2026-01-01T00:00:00Z\nlabel=uat\n`
  );
}

/** A real `run-server.sh up` on <runDir> under <lock>; its server is killed in afterEach. */
async function realUp(runDir: string, lock: 'a' | 'b', extra: Record<string, string> = {}): Promise<Record<string, string>> {
  const result = runGuarded(`main up --port ${await freePort()} --run-dir ${shq(runDir)}`, baseEnv(lock, extra), 'run-server.sh up');
  const state = readState(runDir);
  const pid = Number(state.server_pid);
  if (pid > 0) realServers.push(pid);
  expect(result.status, result.stderr).toBe(0);
  expect(alive(pid)).toBe(true);
  if (extra.CM_UAT_SERVER_ENTRY === undefined) {
    // The default fixture (LISTEN_JS) writes child-env.json as it starts: wait for it, and a missing one fails.
    await waitFor(() => fs.existsSync(path.join(runDir, 'child-env.json')), 10_000);
    expect(childEnvView(runDir)).toStrictEqual(CHILD_ENV_SANDBOXED);
  }
  return state;
}

/** What the server's child was started with (see the header), as the test compares it. */
const CHILD_ENV_SANDBOXED = { file: 'present', lockDir: null, lockToken: null, sockBase: null, home: 'inside', codexHome: 'inside', db: 'inside' };

/** The environment the server's child was started with: no lock place, the rest in the sandbox; a missing file says so. */
function childEnvView(runDir: string): Record<string, string | null> {
  const file = path.join(runDir, 'child-env.json');
  if (!fs.existsSync(file)) return { file: 'missing' };
  const seen = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string | null>;
  const inside = (value: string | null): string => (value !== null && value.startsWith(`${root}/`) ? 'inside' : `outside: ${String(value)}`);
  return {
    file: 'present',
    lockDir: seen.CM_RUN_LOCK_DIR,
    lockToken: seen.CM_RUN_LOCK_TOKEN,
    sockBase: seen.CM_UAT_SOCK_BASE,
    home: inside(seen.HOME),
    codexHome: inside(seen.CODEX_HOME),
    db: inside(seen.CM_DB_PATH),
  };
}

interface GuardOpts {
  /** The SOCK_BASE run-server.sh must have computed (default: the sandbox root). */
  sockBase?: string;
}

/**
 * The guards (see the header): the lock's place and its queue must be this sandbox's, letter for letter, or
 * nothing of the lock runs (OUTSIDE_SANDBOX, exit 64).
 */
function guards(opts: GuardOpts = {}): string {
  const a = lockPath('a');
  const b = lockPath('b');
  return [
    `SB_A=${shq(a)}`,
    `SB_B=${shq(b)}`,
    `SB_QA=${shq(`${a.replace(/\.lock$/, '')}.queue`)}`,
    `SB_QB=${shq(`${b.replace(/\.lock$/, '')}.queue`)}`,
    'sb_outside() { echo "OUTSIDE_SANDBOX:$*" >&2; exit 64; }',
    'sb_lock() { if [ "$1" != "$SB_A" ] && [ "$1" != "$SB_B" ]; then sb_outside "lock=$1"; fi; }',
    'sb_pair() { if ! { [ "$1" = "$SB_A" ] && [ "$2" = "$SB_QA" ]; } && ! { [ "$1" = "$SB_B" ] && [ "$2" = "$SB_QB" ]; }; then sb_outside "lock=$1 queue=$2"; fi; }',
    'eval "sb_real_run_lock_dir() $(declare -f run_lock_dir | sed 1d)"',
    'run_lock_dir() { local d; d=$(sb_real_run_lock_dir); sb_lock "$d"; printf "%s\\n" "$d"; }',
    'for sb_f in lock_acquire_path lock_release_held lock_release_as_head; do eval "sb_real_$sb_f() $(declare -f "$sb_f" | sed 1d)"; done',
    'lock_acquire_path() { sb_pair "$1" "$2"; sb_real_lock_acquire_path "$@"; }',
    'lock_release_held() { sb_lock "$1"; sb_real_lock_release_held "$@"; }',
    'lock_release_as_head() { sb_pair "$1" "$2"; sb_real_lock_release_as_head "$@"; }',
    `[ "$SOCK_BASE" = ${shq(opts.sockBase ?? root)} ] || sb_outside "SOCK_BASE=$SOCK_BASE"`,
  ].join('\n');
}

/** The one script every run of run-server.sh is: sourced, the guards installed, then <body>. */
function guardedScript(body: string, opts: GuardOpts = {}): string {
  return ['set -u', `. ${shq(RUN_SERVER)}`, guards(opts), body].join('\n');
}

function throwIfOutside(stderr: string): void {
  if (stderr.includes('OUTSIDE_SANDBOX')) throw new Error(`a lock call outside the sandbox was refused:\n${stderr}`);
}

interface RunOpts extends GuardOpts {
  cwd?: string;
  /** false for an env whose place is relative on purpose (M5): the guards still stand. */
  assertEnv?: boolean;
}

/** guardedScript(<body>) run to its end. */
function runGuarded(body: string, env: NodeJS.ProcessEnv, label: string, opts: RunOpts = {}): Ran {
  if (opts.assertEnv !== false) assertSandboxed(env);
  const result = spawnSync('bash', ['-c', guardedScript(body, opts)], {
    cwd: opts.cwd ?? REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
  assertSubprocessCompleted(result, label);
  throwIfOutside(result.stderr);
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

/** guardedScript(<body>) started in the background (its stderr collected; killed in afterEach). */
function spawnGuarded(body: string, env: NodeJS.ProcessEnv): { exited: Promise<number>; stderr: () => string } {
  assertSandboxed(env);
  const child = spawn('bash', ['-c', guardedScript(body)], { cwd: REPO_ROOT, env, stdio: ['ignore', 'ignore', 'pipe'] });
  children.push(child);
  let err = '';
  child.stderr!.on('data', (chunk: Buffer) => {
    err += chunk.toString();
  });
  const exited = new Promise<number>((resolve) => child.once('exit', (code) => resolve(code ?? -1)));
  return { exited, stderr: () => err };
}

/** run-server.sh sourced, the guards installed, then <body>. */
function sourced(body: string, env: NodeJS.ProcessEnv): Ran {
  return runGuarded(body, env, 'run-server.sh (sourced)');
}

interface Memory {
  runId: string;
  serverPid: string;
  lstart: string;
  lockToken: string;
  port: string;
  runDir: string;
  sockDir: string;
}

/** The memory of an `up` from its state (what it fixed when it forked). */
function memoryOf(state: Record<string, string>): Memory {
  return {
    runId: state.run_id,
    serverPid: state.server_pid ?? '',
    lstart: state.server_lstart ?? '',
    lockToken: state.lock_token ?? '',
    port: state.port,
    runDir: state.run_dir,
    sockDir: state.sock_dir,
  };
}

/** The memory of an `up` whose server is gone (O when N is the real one). */
async function goneMemory(runDir: string): Promise<Memory> {
  const port = String(await freePort());
  const dead = String(deadPid());
  return { runId: OLD_ID, serverPid: dead, lstart: '', lockToken: `${OLD_ID}-g${dead}`, port, runDir, sockDir: path.join(root, `cmuat-${port}-${OLD_ID}`) };
}

interface TrapOpts {
  /** Before go: the child the trap meets (unreaped), its pid and start time from the memory. */
  child?: boolean;
  /** The shell takes <lock> under its run id first (as `up` does before the fork). */
  acquire?: boolean;
  fault?: string;
}

/** `up`'s failure trap of the run in <memory>, on <runDir>'s state, under <lock>. */
function trap(memory: Memory, lock: 'a' | 'b', phase: 'after-go' | 'before-go' = 'after-go', opts: TrapOpts = {}): Ran {
  const body = [
    `UP_TOKEN=${shq(memory.runId)}`,
    `UP_STATE=${shq(path.join(memory.runDir, 'uat-run.state'))}`,
    `UP_PHASE=${phase}`,
    `UP_SERVER_PID=${shq(phase === 'after-go' || opts.child ? memory.serverPid : '')}`,
    `UP_SERVER_LSTART=${shq(memory.lstart)}`,
    `UP_LOCK_TOKEN=${shq(phase === 'after-go' ? memory.lockToken : '')}`,
    `UP_PORT=${shq(memory.port)}`,
    `UP_RUN_DIR=${shq(memory.runDir)}`,
    `UP_SOCK_DIR=${shq(memory.sockDir)}`,
    `RUN_DIR=${shq(memory.runDir)}`,
    `PORT=${shq(memory.port)}`,
    opts.acquire ? 'run_lock_acquire uat $$ "$UP_TOKEN" "$RUN_DIR" || { echo "acquire: $RUN_LOCK_ERROR" >&2; exit 9; }' : ':',
    'false',
    'up_on_exit',
  ].join('\n');
  return sourced(body, baseEnv(lock, opts.fault ? { CM_VERIFY_TEST_OBS_FAULT: opts.fault } : {}));
}

interface DownPlan {
  /** Another run's state put in right after the release. */
  swap?: Record<string, string>;
  /** Rewrite the shared-file record as that run's `up` would, right after the release. */
  swapRecord?: boolean;
  fault?: string;
  /** Bash run right after down_stop returns (down_stop wrapped), before the writes and the release. */
  afterStop?: string;
  /** Bash run before cmd_down (after the guards): a function replaced for the row. */
  preamble?: string;
}

/** `down` on <runDir> (cmd_down sourced) with run_lock_release_as_head wrapped: a snapshot at the release, then the plan. */
function down(runDir: string, lock: 'a' | 'b', plan: DownPlan = {}): Ran & { snap: Record<string, string> } {
  const state = path.join(runDir, 'uat-run.state');
  const snap = path.join(root, 'at-release.state');
  const swap = path.join(root, 'swap.state');
  if (plan.swap) fs.writeFileSync(swap, stateText(plan.swap));
  const body = [
    'eval "t_orig_release() $(declare -f run_lock_release_as_head | sed 1d)"',
    'run_lock_release_as_head() {',
    `  cat ${shq(state)} > ${shq(snap)} 2>/dev/null`,
    '  t_orig_release "$@"',
    '  local t_rc=$?',
    plan.swap ? `  cat ${shq(swap)} > ${shq(state)}` : '  :',
    plan.swapRecord
      ? `  decide_codex_home && write_shared_record ${shq(path.join(runDir, 'codex-shared.sha256'))} ${shq(NEW_ID)}`
      : '  :',
    '  return $t_rc',
    '}',
    'eval "t_orig_down_stop() $(declare -f down_stop | sed 1d)"',
    'down_stop() {',
    '  t_orig_down_stop "$@"',
    '  local t_rc=$?',
    plan.afterStop ? `  ${plan.afterStop}` : '  :',
    '  return $t_rc',
    '}',
    plan.preamble ?? ':',
    `RUN_DIR=${shq(runDir)}`,
  ].join('\n');
  const ran = sourced(`${body}\ncmd_down`, baseEnv(lock, plan.fault ? { CM_VERIFY_TEST_OBS_FAULT: plan.fault } : {}));
  return { ...ran, snap: readStateFile(snap) };
}

/** N's state as a later `up` writes it before its server (run_id … status starting). */
function laterState(runDir: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    run_id: NEW_ID,
    up_pid: String(startIdle()),
    port: '1',
    run_dir: runDir,
    sock_dir: path.join(root, `cmuat-1-${NEW_ID}`),
    isolation: '1',
    status: 'starting',
    ...extra,
  };
}

function setStateKey(runDir: string, key: string, value: string): void {
  const file = path.join(runDir, 'uat-run.state');
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line !== '' && !line.startsWith(`${key}=`));
  fs.writeFileSync(file, `${lines.join('\n')}\n${key}=${value}\n`);
}

/** A shared file the record watches, changed during the run (antigravity's, under the sandbox HOME). */
function changeSharedFile(): string {
  const file = path.join(root, 'home', '.gemini', 'config', 'hooks.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"changed":true}\n');
  return file;
}

// ------------------------------------------------------------------ T2 rows

async function row(name: string): Promise<Outcome> {
  const runDir = path.join(root, 'r');
  switch (name) {
    case '1': {
      const o = await realUp(runDir, 'a');
      trap(memoryOf(o), 'a');
      const s = readState(runDir);
      return { server: alive(Number(o.server_pid)) ? 'alive' : 'dead', sockDir: present(o.sock_dir), lock: present(lockPath('a')), status: s.status };
    }
    case '1r':
    case '1e': {
      const o = await realUp(runDir, 'a');
      trap({ ...memoryOf(o), lstart: name === '1r' ? 'Thu Jan 1 00:00:00 1970' : '' }, 'a');
      return {
        server: alive(Number(o.server_pid)) ? 'alive' : 'dead',
        sockDir: present(o.sock_dir),
        tmux: tmuxAlive(o.sock_dir),
        lock: present(lockPath('a')),
        status: readState(runDir).status,
      };
    }
    case '2h': {
      // N holds lock a (a real up); the state is N's; O's trap (its server gone) runs under the same lock.
      const n = await realUp(runDir, 'a');
      trap(await goneMemory(runDir), 'a');
      return { ...newRunKept(n, 'a'), status: readState(runDir).status, runId: readState(runDir).run_id === n.run_id ? 'new' : 'other' };
    }
    case '3l':
    case '3l-same': {
      // Before go, the trap meets a child (not reaped) by the memory's pid: a live process whose start time is
      // not the memory's (its number used again) is not signalled; the same start time is.
      const memory = await goneMemory(runDir);
      const child = startIdle();
      writeState(runDir, { run_id: OLD_ID, up_pid: String(process.pid), port: memory.port, run_dir: runDir, sock_dir: memory.sockDir, status: 'starting' });
      const lstart = name === '3l' ? 'Thu Jan 1 00:00:00 1970' : lstartOf(child);
      trap({ ...memory, serverPid: String(child), lstart }, 'a', 'before-go', { child: true });
      await waitFor(() => !alive(child), name === '3l' ? 500 : 5_000);
      return { child: alive(child) ? 'alive' : 'dead', status: readState(runDir).status };
    }
    case '3k': {
      // Before go, the release does not release (the owner cannot be read): the status is written again.
      const memory = await goneMemory(runDir);
      writeState(runDir, { run_id: OLD_ID, up_pid: String(process.pid), port: memory.port, run_dir: runDir, sock_dir: memory.sockDir, status: 'starting' });
      trap(memory, 'a', 'before-go', { acquire: true, fault: 'release-owner=EIO' });
      return { status: readState(runDir).status, lock: present(lockPath('a')) };
    }
    case '2': {
      // O: a `down` stopped its server and wrote stopped; O's `up` itself is still alive (held), its up_pid kept.
      const memory = await goneMemory(runDir);
      writeState(runDir, {
        run_id: OLD_ID,
        up_pid: String(startIdle()),
        port: memory.port,
        run_dir: runDir,
        sock_dir: memory.sockDir,
        isolation: '1',
        server_pid: memory.serverPid,
        lock_token: memory.lockToken,
        server_pid_stopped: memory.serverPid,
        status: 'stopped',
      });
      const up = runGuarded(`main up --port ${await freePort()} --run-dir ${shq(runDir)}`, baseEnv('a'), 'run-server.sh up (N)');
      const n = readState(runDir);
      const newPid = n.run_id !== OLD_ID ? Number(n.server_pid) : 0;
      if (newPid > 0) realServers.push(newPid);
      // O's `up` goes on and fails: its trap.
      trap(memory, 'a');
      const s = readState(runDir);
      return {
        upExit: up.status ?? -1,
        newServer: newPid > 0 ? (alive(newPid) ? 'alive' : 'dead') : 'none',
        runId: s.run_id === OLD_ID ? 'old' : 'new',
        status: s.status,
      };
    }
    case '2k': {
      const o = await realUp(runDir, 'a');
      giveLockToAnother('a');
      trap(memoryOf(o), 'a');
      return {
        server: alive(Number(o.server_pid)) ? 'alive' : 'dead',
        status: readState(runDir).status,
        sockDir: present(o.sock_dir),
        tmux: tmuxAlive(o.sock_dir),
        lockToken: lockToken('a') === 'another-run' ? 'another' : String(lockToken('a')),
      };
    }
    case '3':
    case '4': {
      const n = await realUp(runDir, 'b');
      trap(await goneMemory(runDir), 'a', name === '3' ? 'before-go' : 'after-go');
      const s = readState(runDir);
      const out: Outcome = {
        newServer: alive(Number(n.server_pid)) ? 'alive' : 'dead',
        newTmux: tmuxAlive(n.sock_dir),
        newSockDir: present(n.sock_dir),
        status: s.status,
      };
      if (name === '4') out.lockB = lockToken('b') === n.lock_token ? 'new' : lockToken('b') === null ? 'none' : 'other';
      return out;
    }
    case '4p': {
      const sockDir = path.join(root, `cmuat-1-${NEW_ID}`);
      const n = laterState(runDir, { created: sockDir });
      writeState(runDir, n);
      makeSockDir(sockDir, runDir);
      trap(await goneMemory(runDir), 'a');
      return {
        newUp: alive(Number(n.up_pid)) ? 'alive' : 'dead',
        newTmux: tmuxAlive(sockDir),
        newSockDir: present(sockDir),
        status: readState(runDir).status,
      };
    }
    case '4t': {
      const sockDir = path.join(root, `cmuat-1-${NEW_ID}`);
      fs.mkdirSync(runDir, { recursive: true });
      const child = startIdle({ leader: true, db: path.join(runDir, 'uat.db') });
      const n = laterState(runDir, { port: String(await freePort()), created: sockDir, server_pid: String(child) });
      writeState(runDir, n);
      makeSockDir(sockDir, runDir);
      trap(await goneMemory(runDir), 'a');
      return { newServer: alive(child) ? 'alive' : 'dead', newTmux: tmuxAlive(sockDir), status: readState(runDir).status };
    }
    case '5':
      return successEndMeetsAnother(runDir);
    case '5d':
      return dbPathMeetsAnother(runDir);
    case '6k': {
      // The look again just before the signal sees another start time (server_lstart_of wrapped: the first call
      // answers the real one, every later call another): nothing is sent.
      const o = await realUp(runDir, 'a');
      const count = path.join(root, 'lstart.count');
      const preamble = [
        'eval "t_real_lstart() $(declare -f server_lstart_of | sed 1d)"',
        `server_lstart_of() { local n; n=$(cat ${shq(count)} 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > ${shq(count)}; if [ "$n" -ge 2 ]; then echo 'Thu Jan 1 00:00:00 1970'; else t_real_lstart "$1"; fi; }`,
      ].join('\n');
      const d = down(runDir, 'a', { preamble });
      return {
        exit: d.status,
        server: alive(Number(o.server_pid)) ? 'alive' : 'dead',
        status: readState(runDir).status,
        lock: present(lockPath('a')),
        looks: fs.existsSync(count) ? Number(fs.readFileSync(count, 'utf8').trim()) >= 2 ? 'again' : 'once' : 'none',
        firstLook: d.stderr.includes('not at the recorded') ? 'refused' : 'passed',
        refusalsOnTheLookAgain: d.stderr.split('\n').filter((line) => line.includes('no longer started at the recorded')).length,
      };
    }
    case 'u-alive':
    case 'u-ended':
      return lstartUnreadable(runDir, name);
    case 'rec-dir-items':
    case 'rec-fifo': {
      // The record's place holds a directory with an item of the temporary file's name (`<record>.tmp.<the up
      // shell's $$>`, made in the same shell) and one other item / a FIFO: refused before anything is written.
      const rec = path.join(runDir, 'codex-shared.sha256');
      const prepare =
        name === 'rec-fifo'
          ? `mkdir -p ${shq(runDir)} && mkfifo ${shq(rec)}`
          : `mkdir -p ${shq(rec)} && printf 'a' > ${shq(rec)}/codex-shared.sha256.tmp.$$ && printf 'b' > ${shq(rec)}/other`;
      const up = runGuarded(`${prepare} || exit 9\nmain up --port ${await freePort()} --run-dir ${shq(runDir)}`, baseEnv('a'), 'up (record place not a file)');
      const s = readState(runDir);
      if (Number(s.server_pid) > 0) realServers.push(Number(s.server_pid));
      const out: Outcome = { exit: up.status, server: s.server_pid ? 'started' : 'none', status: s.status ?? 'absent', lock: present(lockPath('a')) };
      if (name === 'rec-fifo') {
        out.place = fs.lstatSync(rec).isFIFO() ? 'fifo' : fs.lstatSync(rec).isFile() ? 'file' : 'other';
      } else {
        const items = fs.readdirSync(rec).sort();
        const read = (item: string): string => fs.readFileSync(path.join(rec, item), 'utf8');
        const same = items.length === 2 && /^codex-shared\.sha256\.tmp\.\d+$/.test(items[0]) && read(items[0]) === 'a' && items[1] === 'other' && read(items[1]) === 'b';
        out.items = same ? 'as-before' : `changed: ${items.join(',')}`;
      }
      return out;
    }
    case 'rec-dir': {
      // Something that is not a file stands where the shared-file record goes: `up` fails, it does not go on
      // without its record (r3 4-1).
      fs.mkdirSync(path.join(runDir, 'codex-shared.sha256'), { recursive: true });
      const up = runGuarded(`main up --port ${await freePort()} --run-dir ${shq(runDir)}`, baseEnv('a'), 'up (record place a directory)');
      const s = readState(runDir);
      if (Number(s.server_pid) > 0) realServers.push(Number(s.server_pid));
      return {
        exit: up.status,
        server: s.server_pid ? 'started' : 'none',
        recordInside: fs.readdirSync(path.join(runDir, 'codex-shared.sha256')).length > 0 ? 'present' : 'absent',
        status: s.status ?? 'absent',
        lock: present(lockPath('a')),
      };
    }
    case '6': {
      const o = await realUp(runDir, 'a');
      const d = down(runDir, 'a');
      return {
        exit: d.status,
        server: alive(Number(o.server_pid)) ? 'alive' : 'dead',
        status: readState(runDir).status,
        lock: present(lockPath('a')),
        sockDir: present(o.sock_dir),
      };
    }
    case '7': {
      await realUp(runDir, 'a');
      const d = down(runDir, 'a', { swap: laterState(runDir) });
      const s = readState(runDir);
      return { exit: d.status, atRelease: d.snap.status ?? '(none)', status: s.status, runId: s.run_id === NEW_ID ? 'new' : 'old' };
    }
    case '7u': {
      await realUp(runDir, 'a');
      const d = down(runDir, 'a', { fault: 'release-owner=EIO' });
      return { exit: d.status, atRelease: d.snap.status ?? '(none)', status: readState(runDir).status };
    }
    case '7k': {
      await realUp(runDir, 'a');
      giveLockToAnother('a');
      const d = down(runDir, 'a');
      return { exit: d.status, atRelease: d.snap.status ?? '(none)', status: readState(runDir).status };
    }
    case '7a': {
      const o = await realUp(runDir, 'a');
      const d = down(runDir, 'a');
      return { exit: d.status, atReleaseStopped: d.snap.server_pid_stopped === o.server_pid ? 'recorded' : 'absent' };
    }
    case '7b': {
      await realUp(runDir, 'a');
      setStateKey(runDir, 'isolation', 'own-home');
      changeSharedFile();
      const d = down(runDir, 'a', { swap: laterState(runDir) });
      return { exit: d.status, atReleaseShared: d.snap.shared_changed ?? 'absent' };
    }
    case '7c': {
      await realUp(runDir, 'a');
      setStateKey(runDir, 'isolation', 'own-home');
      const d = down(runDir, 'a', { swap: laterState(runDir, { isolation: 'own-home' }) });
      const s = readState(runDir);
      return {
        atReleaseShared: d.snap.shared_changed ?? 'absent',
        atReleaseOpencode: d.snap.opencode_v1_real_changed ?? 'absent',
        newShared: s.shared_changed ?? 'absent',
        newOpencode: s.opencode_v1_real_changed ?? 'absent',
      };
    }
    case '7d': {
      await realUp(runDir, 'a');
      const file = changeSharedFile();
      const d = down(runDir, 'a', { swap: laterState(runDir), swapRecord: true });
      return { exit: d.status, named: d.stderr.includes(`shared agent hook file changed during the run: ${file}`) ? 'yes' : 'no' };
    }
    case '7b-i': {
      // isolation is the copy's: the file's is changed after the stop, before the writes.
      await realUp(runDir, 'a');
      setStateKey(runDir, 'isolation', 'own-home');
      changeSharedFile();
      const d = down(runDir, 'a', { afterStop: 'state_set "$RUN_DIR/uat-run.state" isolation 1' });
      return { exit: d.status, shared: readState(runDir).shared_changed ?? 'absent' };
    }
    case '7d-r': {
      // Before the comparison, the record is another run's (its RUN_ID, the files as they are now).
      await realUp(runDir, 'a');
      setStateKey(runDir, 'isolation', 'own-home');
      changeSharedFile();
      const d = down(runDir, 'a', { afterStop: `decide_codex_home && write_shared_record "$RUN_DIR/codex-shared.sha256" ${shq(NEW_ID)}` });
      const s = readState(runDir);
      return {
        exit: d.status,
        otherRun: d.stderr.includes(`is run ${NEW_ID}'s`) ? 'yes' : 'no',
        shared: s.shared_changed ?? 'absent',
        opencode: s.opencode_v1_real_changed ?? 'absent',
      };
    }
    case '7d-o': {
      // A record of the older form (no RUN_ID line) is compared as before.
      await realUp(runDir, 'a');
      const file = changeSharedFile();
      const rec = '"$RUN_DIR/codex-shared.sha256"';
      const d = down(runDir, 'a', { afterStop: `grep -v '^RUN_ID ' ${rec} > "$RUN_DIR/rec.old"; cat "$RUN_DIR/rec.old" > ${rec}` });
      return { exit: d.status, named: d.stderr.includes(`shared agent hook file changed during the run: ${file}`) ? 'yes' : 'no' };
    }
    case '7n':
      return downMeetsSameLockUp(runDir);
    case '8': {
      const o = await realUp(runDir, 'a');
      fs.rmSync(path.join(runDir, 'uat-run.state'));
      trap(memoryOf(o), 'a');
      return {
        server: alive(Number(o.server_pid)) ? 'alive' : 'dead',
        lock: present(lockPath('a')),
        sockDir: present(o.sock_dir),
        stateFile: present(path.join(runDir, 'uat-run.state')),
      };
    }
    case '9':
    case '9-cleaned':
    case '9-failed':
    case '9r':
    case '9n':
    case '9d':
      return refuse(name, runDir);
    case '10':
      return cleanupGone();
    default:
      throw new Error(`unknown row ${name}`);
  }
}

/** Row 5: O's `up` waits for its server to listen; N's state is put in; then the server listens. */
async function successEndMeetsAnother(runDir: string): Promise<Outcome> {
  const env = baseEnv('a', { CM_UAT_SERVER_ENTRY: gatedJs });
  const up = spawnGuarded(`main up --port ${await freePort()} --run-dir ${shq(runDir)} --wait-listen 30`, env);
  const { exited } = up;
  expect(await waitFor(() => (readState(runDir).db_path ?? '') !== ''), up.stderr()).toBe(true);
  const o = readState(runDir);
  realServers.push(Number(o.server_pid));
  const n = laterState(runDir);
  writeState(runDir, n);
  fs.writeFileSync(path.join(runDir, 'listen.go'), '');
  const exit = await Promise.race([exited, new Promise<number>((resolve) => setTimeout(() => resolve(-2), 40_000))]);
  throwIfOutside(up.stderr());
  const s = readState(runDir);
  return {
    exit,
    reason: up.stderr().includes('state-owned-by-another-run') ? 'owned-by-another' : 'none',
    status: s.status,
    upPid: s.up_pid === n.up_pid ? 'kept' : 'emptied',
    oldServer: alive(Number(o.server_pid)) ? 'alive' : 'dead',
    lockA: present(lockPath('a')),
  };
}

/**
 * Row 5d: N's state is put in before O's `up` writes db_path. O is held by the existing seams of the handover
 * (CM_VERIFY_TEST_HANDOFF: the child pauses before its first look at go, `up` pauses in its wait for ack).
 */
async function dbPathMeetsAnother(runDir: string): Promise<Outcome> {
  const seams = path.join(root, 'hs');
  fs.mkdirSync(seams);
  const env = baseEnv('a', { CM_VERIFY_TEST_HANDOFF: 'pause:child-first-go,pause:up-ack-wait', CM_VERIFY_TEST_HANDOFF_DIR: seams });
  const up = spawnGuarded(`main up --port ${await freePort()} --run-dir ${shq(runDir)}`, env);
  expect(await waitFor(() => fs.existsSync(path.join(seams, 'up-ack-wait.reached'))), up.stderr()).toBe(true);
  const o = readState(runDir);
  realServers.push(Number(o.server_pid));
  const n = laterState(runDir);
  writeState(runDir, n);
  fs.writeFileSync(path.join(seams, 'child-first-go.go'), '');
  fs.writeFileSync(path.join(seams, 'up-ack-wait.go'), '');
  const exit = await Promise.race([up.exited, new Promise<number>((resolve) => setTimeout(() => resolve(-2), 40_000))]);
  throwIfOutside(up.stderr());
  const s = readState(runDir);
  return {
    exit,
    reason: up.stderr().includes('state-owned-by-another-run') ? 'owned-by-another' : 'none',
    dbPath: s.db_path === undefined ? 'absent' : 'written',
    status: s.status,
    oldServer: alive(Number(o.server_pid)) ? 'alive' : 'dead',
    lockA: present(lockPath('a')),
  };
}

/**
 * Rows u-alive / u-ended (r3b §1): `up` cannot read the start time of the child it forked (server_lstart_of
 * wrapped to answer nothing). Every `kill` but `kill -0` of the `up` shell is logged. u-alive: the child waits
 * for go; u-ended: the child has ended already (it withdrew at once: its look at this shell is made to answer
 * ESRCH by the existing fault seam), and the wrapper answers only once it has ended.
 */
async function lstartUnreadable(runDir: string, name: string): Promise<Outcome> {
  const seams = path.join(root, 'hs');
  fs.mkdirSync(seams);
  const klog = path.join(root, 'kill.log');
  const childFile = path.join(root, 'child.pid');
  const extra: Record<string, string> = { CM_VERIFY_TEST_HANDOFF: 'mark:child-withdrew', CM_VERIFY_TEST_HANDOFF_DIR: seams };
  if (name === 'u-ended') extra.CM_VERIFY_TEST_OBS_FAULT = 'handoff-self=ESRCH';
  const wait = name === 'u-ended' ? 'local i=0; while [ $i -lt 100 ] && ! run_lock_child_ended "$1"; do sleep 0.05; i=$((i + 1)); done; ' : '';
  const wrappers = [
    `kill() { case "$1" in -0) ;; *) printf '%s\\n' "$*" >> ${shq(klog)} ;; esac; builtin kill "$@"; }`,
    `server_lstart_of() { printf '%s\\n' "$1" > ${shq(childFile)}; ${wait}:; }`,
  ].join('\n');
  const up = runGuarded(`${wrappers}\nmain up --port ${await freePort()} --run-dir ${shq(runDir)}`, baseEnv('a', extra), 'up (start time unreadable)');
  const child = fs.existsSync(childFile) ? Number(fs.readFileSync(childFile, 'utf8').trim()) : 0;
  const withdrew = await waitFor(() => fs.existsSync(path.join(seams, 'child-withdrew.reached')) && !alive(child), 10_000);
  const sent = fs.existsSync(klog) ? fs.readFileSync(klog, 'utf8').split('\n').filter((line) => child > 0 && new RegExp(`(^|[ -])${child}$`).test(line)) : [];
  const out: Outcome = {
    exit: up.status,
    childSignalled: sent.length > 0 ? 'yes' : 'no',
    childWithdrew: withdrew ? 'yes' : 'no',
    lock: present(lockPath('a')),
  };
  if (name === 'u-alive') out.reason = up.stderr.includes('server-lstart-unreadable') ? 'server-lstart-unreadable' : 'other';
  else out.reason = up.stderr.includes('exited at once; see') && up.stderr.includes('handoff-failed') ? 'exited-at-once' : 'other';
  return out;
}

/** What a later run N kept: its server, its lock (<lock>'s token is N's), its socket dir and tmux. */
function newRunKept(n: Record<string, string>, lock: 'a' | 'b'): Outcome {
  const token = lockToken(lock);
  return {
    newServer: alive(Number(n.server_pid)) ? 'alive' : 'dead',
    [`lock${lock.toUpperCase()}`]: token === n.lock_token ? 'new' : token === null ? 'none' : 'other',
    newSockDir: present(n.sock_dir),
    newTmux: tmuxAlive(n.sock_dir),
  };
}

/** The start time as run-server.sh's server_lstart_of prints it. */
function lstartOf(pid: number): string {
  const out = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' } }).stdout;
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Row 7n (a known limit, r2 §0): after O's `down` stopped its server and group — before its writes and its
 * release — a real `up` of N under the same lock comes in (the lock's records are all gone: it recovers it),
 * cleans O's leftover and makes the state again. In this order (N's `up` ends before O writes) O writes
 * nothing (the state records N), compares no record (N's RUN_ID), and its release answers kept. Nothing of N
 * is stopped, released or removed. An `up` that comes between state_set_owned's look at run_id and its write
 * could still get O's values written into N's state: that window is not closed here (#4906).
 */
async function downMeetsSameLockUp(runDir: string): Promise<Outcome> {
  const o = await realUp(runDir, 'a');
  const nScript = path.join(root, 'n-up.sh');
  const nLog = path.join(root, 'n-up.log');
  fs.writeFileSync(nScript, guardedScript(`main up --port ${await freePort()} --run-dir ${shq(runDir)}`));
  const d = down(runDir, 'a', { afterStop: `bash ${shq(nScript)} > ${shq(nLog)} 2>&1 || echo "n-up exit $?" >&2` });
  const nErr = fs.existsSync(nLog) ? fs.readFileSync(nLog, 'utf8') : '';
  throwIfOutside(nErr);
  const n = readState(runDir);
  if (Number(n.server_pid) > 0) realServers.push(Number(n.server_pid));
  expect(d.stderr, nErr).not.toContain('n-up exit');
  const runId = n.run_id === o.run_id ? 'old' : n.run_id ? 'new' : 'none';
  return { exit: d.status, ...newRunKept(n, 'a'), status: n.status, runId };
}

/** Rows 9*: up_refuse_live_run_dir on a state written by hand. */
function refuse(name: string, runDir: string): Outcome {
  const dead = String(deadPid());
  const base = { run_id: OLD_ID, port: '1', run_dir: runDir, sock_dir: path.join(root, `cmuat-1-${OLD_ID}`), isolation: '1' };
  let fields: Record<string, string>;
  switch (name) {
    case '9':
    case '9-cleaned':
    case '9-failed': {
      const status = name === '9' ? 'stopped' : name.slice(2);
      fields = { ...base, up_pid: String(startIdle()), server_pid: dead, lock_token: `${OLD_ID}-g${dead}`, status };
      break;
    }
    case '9r':
      // a recorded pid that is alive now: its number used again by a process of nobody's run (this test's own)
      fields = { ...base, server_pid: String(process.pid), lock_token: `${OLD_ID}-g${process.pid}`, up_pid: '', status: 'cleaned' };
      break;
    case '9n':
      fields = { ...base, status: 'failed' };
      break;
    case '9d': {
      const dead2 = String(deadPid());
      fields = { ...base, up_pid: dead2, server_pid: dead, lock_token: `${OLD_ID}-g${dead}`, status: 'stopped' };
      break;
    }
    default:
      throw new Error(`unknown row ${name}`);
  }
  writeState(runDir, fields);
  const ran = sourced([`RUN_DIR=${shq(runDir)}`, 'up_refuse_live_run_dir', 'echo PASSED'].join('\n'), baseEnv('a'));
  let verdict = 'other';
  if (ran.stdout.includes('PASSED')) verdict = 'passed';
  else if (ran.stderr.includes('is not shown gone')) verdict = 'refused';
  return { verdict, offersAnotherRunDir: ran.stderr.includes('use another --run-dir') ? 'yes' : 'no' };
}

/** Row 10: a leftover whose owners are gone, met by cleanup (cmd_cleanup sourced). */
async function cleanupGone(): Promise<Outcome> {
  const port = await freePort();
  const runDir = path.join(root, 'left');
  const sockDir = path.join(root, `cmuat-${port}-${OLD_ID}`);
  const dead = String(deadPid());
  writeState(runDir, {
    run_id: OLD_ID,
    port: String(port),
    run_dir: runDir,
    sock_dir: sockDir,
    status: 'up',
    server_pid: dead,
    lock_token: `${OLD_ID}-g${dead}`,
  });
  makeSockDir(sockDir, runDir);
  const ran = sourced('cmd_cleanup', baseEnv('a'));
  return { exit: ran.status, sockDir: present(sockDir), tmux: tmuxAlive(sockDir), status: readState(runDir).status };
}

// ------------------------------------------------------------------ M5

function classifyBaseError(text: string): string {
  if (text === '') return 'none';
  if (text.includes('not an absolute path')) return 'relative';
  if (text.includes('CM_UAT_SOCK_BASE is not')) return 'lock-without-sock';
  return `other: ${text}`;
}

function sameBase(base: string): Outcome {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CM_RUN_LOCK_DIR;
  delete env.CM_UAT_SOCK_BASE;
  const abs = (name: string) => path.join(root, name);
  switch (base) {
    case 'lock-only':
      env.CM_RUN_LOCK_DIR = abs('a.lock');
      break;
    case 'relative-lock':
      env.CM_RUN_LOCK_DIR = 'a.lock';
      env.CM_UAT_SOCK_BASE = root;
      break;
    case 'relative-sock':
      env.CM_RUN_LOCK_DIR = abs('a.lock');
      env.CM_UAT_SOCK_BASE = 'sock';
      break;
    case 'both':
      env.CM_RUN_LOCK_DIR = abs('a.lock');
      env.CM_UAT_SOCK_BASE = root;
      break;
    case 'sock-only':
      env.CM_UAT_SOCK_BASE = root;
      break;
    case 'neither':
      break;
    default:
      throw new Error(`unknown base ${base}`);
  }
  // Only the judgement runs (run-lock.sh sourced, nothing taken): no place is made or read.
  const result = spawnSync(
    'bash',
    ['-c', `. ${shq(RUN_LOCK)}; run_lock_require_same_base; printf 'rc=%s\\n%s' "$?" "$RUN_LOCK_ERROR"`],
    { cwd: root, env, encoding: 'utf8', timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS }
  );
  assertSubprocessCompleted(result, 'run_lock_require_same_base');
  const [first, ...rest] = result.stdout.split('\n');
  const rc = Number(/^rc=(\d+)$/.exec(first)?.[1] ?? -1);
  return { rc, error: classifyBaseError(rest.join('\n').trim()) };
}

// ------------------------------------------------------------------ the tests

describe.skipIf(!HAS_TOOLS)('run-server.sh acts on its own run only (#4814 PR-B: T2, M4・N1, up_refuse)', () => {
  defineTableTest<Outcome>({
    name: 'run-server.sh × T2 row (actor × lock × run・stage × act) → what is stopped, released, removed and written (#4814)',
    axes: {
      row: { values: ROW_VALUES, neutral: '6' },
    },
    oracle: ownerRaceOracle,
    run: (r: TableRow) => row(r.row as string),
  });
});

describe('the lock and the sockets it guards are placed on one basis (#4814 M5)', () => {
  defineTableTest<Outcome>({
    name: 'run_lock_require_same_base × CM_RUN_LOCK_DIR / CM_UAT_SOCK_BASE → refused (exit 2 in up / cleanup) or let through (#4814 M5)',
    axes: {
      base: {
        values: BASE_VALUES,
        neutral: 'both',
        alike: [
          { value: 'neither', reason: 'both at their defaults (/tmp): the same basis, nothing to refuse (§3-4)' },
          { value: 'sock-only', reason: 'the socket base alone (deadline-guard.sh) is not refused: §3-4 refuses the lock without the socket base' },
        ],
      },
    },
    oracle: sameBaseOracle,
    run: (r: TableRow) => sameBase(r.base as string),
  });

  it('up refuses a relative CM_UAT_SOCK_BASE with exit 2 before it makes the run dir or takes the lock', async () => {
    const runDir = path.join(root, 'm5');
    const env: NodeJS.ProcessEnv = { ...baseEnv('a'), CM_UAT_SOCK_BASE: 'rel' };
    // cwd: the relative base would resolve inside the sandbox
    const result = runGuarded(`main up --port ${await freePort()} --run-dir ${shq(runDir)}`, env, 'run-server.sh up (relative socket base)', {
      cwd: root,
      sockBase: 'rel',
      assertEnv: false,
    });
    const pid = Number(readState(runDir).server_pid);
    if (pid > 0) realServers.push(pid);
    expect({ exit: result.status, runDir: present(runDir), lock: present(lockPath('a')), rel: present(path.join(root, 'rel')) }).toStrictEqual({
      exit: 2,
      runDir: 'absent',
      lock: 'absent',
      rel: 'absent',
    });
  });

  it('cleanup refuses a relative CM_RUN_LOCK_DIR with exit 2 before it takes the lock', () => {
    const env: NodeJS.ProcessEnv = { ...baseEnv('a'), CM_RUN_LOCK_DIR: 'rel.lock' };
    // cwd: the relative lock would be made inside the sandbox (and the guards refuse it before)
    const result = runGuarded('main cleanup', env, 'run-server.sh cleanup (relative lock)', { cwd: root, assertEnv: false });
    expect({ exit: result.status, lock: present(path.join(root, 'rel.lock')) }).toStrictEqual({ exit: 2, lock: 'absent' });
  });

  it("product/lib.sh's reclaim of a planned tmux does not look under a socket base that is not on the lock's basis", () => {
    const runDir = path.join(root, 'run');
    fs.mkdirSync(runDir);
    const ledgerLog = path.join(root, 'ledger.log');
    const env: NodeJS.ProcessEnv = { ...baseEnv('a'), CM_UAT_SOCK_BASE: 'rel', LIB: PRODUCT_LIB, LEDGER_LOG: ledgerLog, RUN: runDir };
    const result = spawnSync(
      'bash',
      ['-c', ['. "$LIB"', 'ledger() { printf \'%s\\n\' "$*" >> "$LEDGER_LOG"; }', 'reclaim_tmux "$LEDGER_LOG.json" tmux-4814 planned - "$RUN"', 'echo "rc=$?"'].join('\n')],
      { cwd: root, env, encoding: 'utf8', timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS }
    );
    assertSubprocessCompleted(result, 'reclaim_tmux (relative socket base)');
    const ledger = fs.existsSync(ledgerLog) ? fs.readFileSync(ledgerLog, 'utf8').trim().split('\n') : [];
    expect({ rc: result.stdout.trim(), unknown: ledger.filter((line) => / unknown /.test(` ${line} `)).length }).toStrictEqual({ rc: 'rc=1', unknown: 1 });
  });
});

// ------------------------------------------------------------------ I-2: no entry without the guards

/** The 1-based line of <at> in <text>. */
function lineAt(text: string, at: number): number {
  return text.slice(0, at).split('\n').length;
}

describe('every real entry of run-server.sh in this file goes through the sandbox guards (#4814 r2 I-2)', () => {
  // The words are built here so that this scan does not find itself.
  const pathName = ['RUN', 'SERVER'].join('_');
  const helperName = ['guarded', 'Script'].join('');

  it('no line runs run-server.sh by its path (bash <path> up / cleanup, execFile, an argv holding the path)', () => {
    const src = fs.readFileSync(__filename, 'utf8');
    const direct = [
      new RegExp(`\\[\\s*${pathName}\\b`, 'g'), // spawn('bash', [<path>, 'up', …])
      new RegExp(`execFile\\w*\\([^)]*(${pathName}|run-server)`, 'g'),
      new RegExp(`bash\\s+[^\\n'"\`]*run-server\\.sh\\s+(up|down|cleanup)\\b`, 'g'),
    ];
    const found = direct.flatMap((re) => [...src.matchAll(re)].map((m) => `${lineAt(src, m.index ?? 0)}: ${m[0]}`));
    expect(found).toStrictEqual([]);
  });

  it(`the path of run-server.sh is used once, in ${['guarded', 'Script'].join('')}, which installs the guards before any body`, () => {
    const src = fs.readFileSync(__filename, 'utf8');
    const uses = [...src.matchAll(new RegExp(`\\b${pathName}\\b`, 'g'))].map((m) => m.index ?? 0);
    const definition = src.indexOf(`const ${pathName} = `) + 'const '.length;
    const helperAt = src.indexOf(`function ${helperName}(`);
    const helperEnd = helperAt < 0 ? -1 : src.indexOf('\n}\n', helperAt);
    const helper = helperAt < 0 ? '' : src.slice(helperAt, helperEnd);
    // Reading the script's text (a scan) is not running it.
    const reads = (at: number): boolean => src.slice(Math.max(0, at - 'readFileSync('.length), at) === 'readFileSync(';
    const outside = uses.filter((at) => at !== definition && !(at > helperAt && at < helperEnd) && !reads(at)).map((at) => lineAt(src, at));
    expect({
      helper: helperAt >= 0 ? 'defined' : 'missing',
      sourcesThenGuards: helper.indexOf(pathName) >= 0 && helper.indexOf('guards(') > helper.indexOf(pathName) ? 'yes' : 'no',
      usesOutsideTheHelper: outside,
    }).toStrictEqual({ helper: 'defined', sourcesThenGuards: 'yes', usesOutsideTheHelper: [] });
  });
});

// ------------------------------------------------------------------ r3b: the look again, then the send

/**
 * The problems of stop_recorded's look again at the start time and its send, in <src> (run-server.sh's text):
 * the `fi` of the last `if` that calls server_lstart_of "$pid" is followed at once by the send, and nothing
 * between the look and the send runs a command, logs or describes (r3b §1).
 */
function lookThenSendProblems(src: string): string[] {
  const start = src.indexOf('\nstop_recorded() {');
  if (start < 0) return ['no stop_recorded'];
  const end = src.indexOf('\n}\n', start + 1);
  const lines = src
    .slice(start + 1, end)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  const looks = lines.map((line, i) => (line.startsWith('if ') && line.includes('server_lstart_of "$pid"') ? i : -1)).filter((i) => i >= 0);
  if (looks.length === 0) return ['no look at the start time'];
  const look = looks[looks.length - 1];
  const fi = lines.indexOf('fi', look);
  if (fi < 0) return ['the look has no fi'];
  const problems: string[] = [];
  if (lines[fi + 1] !== 'kill "$pid" 2>/dev/null || true') problems.push(`after the look's fi: ${lines[fi + 1] ?? '(nothing)'}`);
  const send = lines.indexOf('kill "$pid" 2>/dev/null || true');
  for (const line of lines.slice(fi + 1, send < 0 ? undefined : send)) {
    if (/describe_pid|(^|[\s;(])log\s|(^|[\s;($])ps\s/.test(line)) problems.push(`between the look and the send: ${line}`);
  }
  const described = lines.findIndex((line) => line.includes('describe_pid'));
  const stopping = lines.findIndex((line) => line.startsWith('log "stopping'));
  if (stopping > look || (described > look && described < send)) problems.push('the description of the pid comes after the look');
  return problems;
}

describe("stop_recorded looks at the start time again and sends at once, nothing between (#4814 r3b)", () => {
  const src = fs.readFileSync(RUN_SERVER, 'utf8');
  const sendLine = '    kill "$pid" 2>/dev/null || true\n';

  it('the fi of the look again is followed by kill "$pid" 2>/dev/null || true; describe_pid and the log come before the look', () => {
    expect(lookThenSendProblems(src)).toStrictEqual([]);
  });

  it('negative controls: a log or a describe_pid put between the look and the send is found', () => {
    expect(src.includes(sendLine)).toBe(true);
    for (const between of ['    log "x"\n', '    describe_pid "$pid" >/dev/null\n', '    x=$(ps -o stat= -p "$pid")\n']) {
      expect(lookThenSendProblems(src.replace(sendLine, `${between}${sendLine}`)).length, between).toBeGreaterThan(0);
    }
  });
});

// ------------------------------------------------------------------ r3 4-2: the scans of I-2, made stricter

/** <src> without its block comments and its whole-line // comments. */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

/** The script's name, built so that this file holds it once (its definition). */
const SCRIPT_WORD = ['run', 'server'].join('-');

/** A literal's text (a template's parts joined by ${}), or null for a node that is not a string literal. */
function literalText(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join('${}');
  return null;
}

/** The name a call is made by: describe for describe.skipIf(…)(…), runGuarded for runGuarded(…). */
function calleeName(expr: ts.Expression): string {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr) || ts.isCallExpression(expr)) return calleeName(expr.expression);
  return '';
}

/** A name tag: a test's name, a table's name, a label given to runGuarded / assertSubprocessCompleted. */
function isNameTag(node: ts.Node): boolean {
  const parent = node.parent;
  if (ts.isPropertyAssignment(parent) && parent.initializer === node && parent.name.getText() === 'name') return true;
  if (!ts.isCallExpression(parent)) return false;
  const at = parent.arguments.indexOf(node as ts.Expression);
  const callee = calleeName(parent.expression);
  if ((callee === 'describe' || callee === 'it') && at === 0) return true;
  if (callee === ['run', 'Guarded'].join('') && at === 2) return true;
  return callee === 'assertSubprocessCompleted' && at === 1;
}

/** Every string literal of <src> (comments are not literals) with its node, name tags left out. */
function codeLiterals(src: string): { text: string; node: ts.Node; line: number }[] {
  const file = ts.createSourceFile('scan.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: { text: string; node: ts.Node; line: number }[] = [];
  const visit = (node: ts.Node): void => {
    const text = literalText(node);
    if (text !== null) {
      if (!isNameTag(node)) out.push({ text, node, line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

/** The places in <src>'s code that spell run-server.sh's path: a literal holding it (name tags aside), or the name cut up. */
function pathSpellings(src: string): string[] {
  const code = codeOnly(src);
  const cut = [new RegExp(`(['"\`])run-\\1\\s*\\+`, 'g'), new RegExp(`(['"\`])server\\.sh\\1`, 'g')];
  return [
    ...codeLiterals(src).filter((l) => l.text.includes(`${SCRIPT_WORD}.sh`)).map((l) => `${l.line}: ${l.text}`),
    ...cut.flatMap((re) => [...code.matchAll(re)].map((m) => m[0])),
  ];
}

const HELPERS = new Set([['run', 'Guarded'].join(''), ['spawn', 'Guarded'].join(''), ['guarded', 'Script'].join(''), 'sourced']);
const ENTRY = new RegExp(`\\b${'main'} (up|down|cleanup)\\b|\\b${'cmd'}_(up|down|cleanup)\\b|(^|[\\s;&|(])(\\.|source)\\s+\\S*${SCRIPT_WORD}`);

/** The entries (main / cmd_ with up, down or cleanup, or a source of run-server.sh) in a literal not inside a guarded helper's arguments. */
function entriesOutsideHelpers(src: string): string[] {
  const out: string[] = [];
  for (const literal of codeLiterals(src)) {
    const m = ENTRY.exec(literal.text);
    if (!m) continue;
    let node: ts.Node = literal.node;
    let inside = false;
    while (node.parent) {
      const parent = node.parent;
      if (ts.isCallExpression(parent) && HELPERS.has(calleeName(parent.expression)) && parent.arguments.some((arg) => arg === node)) {
        inside = true;
        break;
      }
      node = parent;
    }
    if (!inside) out.push(`${literal.line}: ${m[0].trim()}`);
  }
  return out;
}

/** In the helper that makes the script: run-server.sh sourced, then the guards, then the body — in that order. */
function guardedOrderProblems(src: string): string[] {
  const name = ['guarded', 'Script'].join('');
  const at = src.indexOf(`function ${name}(`);
  if (at < 0) return ['no helper'];
  const helper = src.slice(at, src.indexOf('\n}\n', at));
  const sourced = helper.indexOf(['RUN', 'SERVER'].join('_'));
  const guarded = helper.indexOf('guards(');
  const body = helper.search(/\bbody\]/);
  if (sourced < 0 || guarded < 0 || body < 0) return ['a part is missing'];
  return sourced < guarded && guarded < body ? [] : [`order: source ${sourced}, guards ${guarded}, body ${body}`];
}

describe('the scans of I-2, made stricter (#4814 r3 4-2)', () => {
  const src = fs.readFileSync(__filename, 'utf8');

  it("run-server.sh's path is spelled once in the code (its definition), whole or cut up", () => {
    expect(pathSpellings(src).length).toBe(1);
  });

  it('every entry (`main` with up, down or cleanup) is inside the arguments of a guarded helper', () => {
    expect(entriesOutsideHelpers(src)).toStrictEqual([]);
  });

  it('the helper sources run-server.sh, then installs the guards, then puts the body last', () => {
    expect(guardedOrderProblems(src)).toStrictEqual([]);
  });

  it('negative controls: one more spelling of the path, an entry outside the helpers, a body before the guards are found', () => {
    const q = "'";
    const spelled = `${q}scripts/uat/${SCRIPT_WORD}.sh${q}`;
    expect(pathSpellings(`${src}\nconst again = ${spelled};\n`).length).toBe(2);
    expect(pathSpellings(`${src}\nconst cut = path.join(${q}uat${q}, ${q}run-${q} + ${q}server.sh${q});\n`).length).toBeGreaterThan(1);
    const entry = ['main', 'up'].join(' ');
    expect(entriesOutsideHelpers(`${src}\nspawnSync('bash', ['-c', ${q}${entry} --port 1${q}]);\n`).length).toBe(1);
    expect(src.includes('guards(opts), body]')).toBe(true);
    expect(guardedOrderProblems(src.replace('guards(opts), body]', 'body, guards(opts)]')).length).toBe(1);
  });

  it('negative controls (r4): a function that sources run-server.sh and runs cmd_down / cmd_up outside the helpers is found', () => {
    const q = "'";
    const dot = `${q}. scripts/uat/${SCRIPT_WORD}.sh; ${['cmd', 'down'].join('_')}${q}`;
    const source = `${q}source scripts/uat/${SCRIPT_WORD}.sh && RUN_DIR=x ${['cmd', 'up'].join('_')}${q}`;
    const injected = `${src}\nfunction injected(): void {\n  spawnSync('bash', ['-c', ${dot}]);\n  spawnSync('bash', ['-c', ${source}]);\n}\n`;
    expect(entriesOutsideHelpers(injected).length).toBe(2);
    expect(pathSpellings(injected).length).toBe(3);
    const cmdOnly = `${src}\nspawnSync('bash', ['-c', ${q}${['cmd', 'cleanup'].join('_')}${q}]);\n`;
    expect(entriesOutsideHelpers(cmdOnly).length).toBe(1);
  });

  it('negative control: a run dir without child-env.json is not taken for a sandboxed child', () => {
    const dir = path.join(root, 'no-child-env');
    fs.mkdirSync(dir);
    expect(childEnvView(dir)).not.toStrictEqual(CHILD_ENV_SANDBOXED);
  });
});

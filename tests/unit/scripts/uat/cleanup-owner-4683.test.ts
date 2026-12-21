/**
 * Issue #4683 (acceptance 2・3): `run-server.sh cleanup_leftovers` stops a leftover only when its
 * owners are shown gone.
 *
 * Before the fix, taking the lock was read as "every `cmuat-*` under the socket base is an earlier
 * run's": the leftover's recorded server was stopped (when it could be verified) and its socket
 * directory removed, without asking whether it was alive. A run under another lock (another
 * CM_RUN_LOCK_DIR) shares the socket base (/tmp), so its live server, private tmux server and state
 * were taken down by a second `up`.
 *
 * Two tables (tests/helpers/table-test) held to cleanup-owner-4683.oracle.ts, which imports neither
 * src/ nor scripts/:
 *
 *   - table 1, the Issue's 12 rows: TMPDIR of the two callers (none / same / different) × the
 *     leftover's owner (alive / dead) × the lock's generation (the first `up` under the same lock as
 *     the second, or another). Every row is two real `run-server.sh up`s with a small node server;
 *   - table 2, C2・C4: shapes of a leftover made by hand and met by `run-server.sh cleanup`, plus a
 *     live `up` paused in its handover and a second `up` on a live run's run dir.
 *
 * And one `it` for C3: the state is swapped for another live server's record between the judgement
 * and the act (run-server.sh sourced, its observation wrapped).
 *
 * Safety: every call runs with CM_UAT_SOCK_BASE and CM_RUN_LOCK_DIR inside this test's mkdtemp dir
 * (asserted before each call, {@link assertSandboxed}), with HOME / CODEX_HOME there too; tmux always
 * with `-S` on a socket in it. The real /tmp lock, the user's tmux and port 3000 are never touched.
 * Every process started here is killed in afterEach.
 *
 * Skipped where tmux or lsof is absent.
 *
 * Known limits (not fixed, not tested here): two calls that use the same run dir under two different
 * locks at the same time are not excluded from each other. There are two windows: in `up`, between
 * up_refuse_live_run_dir's judgement and its `rm -f` of the state; and in cleanup_leftovers, between
 * the check that the state's run_id is the judged one and the `state_set status cleaned` that follows.
 *
 * @vitest-environment node
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { defineTableTest, type TableRow } from '../../../helpers/table-test';
import {
  REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  assertSubprocessCompleted,
} from '@tests/helpers/real-shell-budget';
import { deadPid } from '@tests/helpers/dead-pid';
import { removeTempDir } from '@tests/helpers/temp-dir';
import {
  GENERATION_VALUES,
  LEFTOVER_VALUES,
  OWNER_VALUES,
  TMPDIR_VALUES,
  cleanupTableOracle,
  leftoverOracle,
  swapOracle,
  type CleanupOutcome,
  type Liveness,
  type SwapOutcome,
} from './cleanup-owner-4683.oracle';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const RUN_SERVER = path.join(REPO_ROOT, 'scripts/uat/run-server.sh');

const has = (command: string): boolean =>
  spawnSync('sh', ['-c', `command -v ${command}`], { encoding: 'utf8' }).status === 0;
const HAS_TOOLS = has('tmux') && has('lsof');

const LISTEN_JS = `
const net = require('net');
const port = Number(process.env.CM_PORT || 0);
const server = net.createServer((s) => s.end());
server.listen(port, '127.0.0.1');
setInterval(() => {}, 1 << 30);
`;
const IDLE_JS = `setInterval(() => {}, 1 << 30);\n`;
/** A leader that leaves one member behind in its group and exits; prints the member's pid. */
const LEAVE_MEMBER_JS = `
const { spawn } = require('child_process');
const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore' });
c.unref();
process.stdout.write(String(c.pid) + '\\n', () => process.exit(0));
`;

let root = '';
/** The run dirs a real `run-server.sh up` writes in this file (afterEach stops their servers). */
const REAL_UP_RUN_DIRS = ['run1', 'run2', 'run3'];
let listenJs = '';
let idleJs = '';
const children: ChildProcess[] = [];
const extraPids: number[] = [];

beforeEach(() => {
  // Short: a socket path under it must stay within macOS's 104 bytes.
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'u'));
  listenJs = path.join(root, 'listen.js');
  idleJs = path.join(root, 'idle.js');
  fs.writeFileSync(listenJs, LISTEN_JS);
  fs.writeFileSync(idleJs, IDLE_JS);
  fs.mkdirSync(path.join(root, 'codex'));
  fs.mkdirSync(path.join(root, 'home'));
  fs.mkdirSync(path.join(root, 'ta'));
  fs.mkdirSync(path.join(root, 'tb'));
});

function alive(pid: number): boolean {
  if (!(pid > 0)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killHard(pid: number, group: boolean): void {
  if (!(pid > 0)) return;
  try {
    process.kill(group ? -pid : pid, 'SIGKILL');
  } catch {
    // gone already
  }
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.pid) {
      killHard(child.pid, true);
      killHard(child.pid, false);
    }
  }
  for (const pid of extraPids.splice(0)) killHard(pid, false);
  if (root && fs.existsSync(root)) {
    for (const name of fs.readdirSync(root)) {
      if (name.startsWith('cmuat-')) {
        const sock = path.join(root, name, 'tmux.sock');
        spawnSync('tmux', ['-S', sock, 'kill-server'], { stdio: 'ignore' });
      }
      const state = path.join(root, name, 'uat-run.state');
      if (fs.existsSync(state)) fs.chmodSync(state, 0o600);
    }
    // Only the server_pid a real `up` wrote: a hand-made state holds dead pids (deadPid()) that may be
    // somebody else's by now, and its live processes are in children / extraPids already.
    for (const name of REAL_UP_RUN_DIRS) {
      const pid = Number(readState(path.join(root, name)).server_pid);
      if (pid > 0 && alive(pid)) {
        killHard(pid, true);
        killHard(pid, false);
      }
    }
  }
  removeTempDir(root);
});

// ------------------------------------------------------------------ helpers

/** CM_UAT_SOCK_BASE and CM_RUN_LOCK_DIR must be inside the sandbox: the defaults are the real /tmp. */
function assertSandboxed(env: NodeJS.ProcessEnv): void {
  const tmp = fs.realpathSync(os.tmpdir());
  for (const key of ['CM_UAT_SOCK_BASE', 'CM_RUN_LOCK_DIR'] as const) {
    const value = env[key];
    if (!value || !value.startsWith(`${root}/`) && value !== root) {
      throw new Error(`${key}=${value ?? '(unset)'} is not inside the sandbox ${root}`);
    }
    if (!fs.realpathSync(root).startsWith(tmp)) throw new Error(`the sandbox ${root} is not under ${tmp}`);
  }
}

function lockPath(name: 'a' | 'b'): string {
  return path.join(root, `${name}.lock`);
}

function baseEnv(lock: 'a' | 'b', extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.TMUX;
  delete env.TMUX_PANE;
  delete env.CM_RUN_LOCK_TOKEN;
  delete env.TMPDIR;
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
  stderr: string;
}

function runServer(args: string[], env: NodeJS.ProcessEnv): Ran {
  assertSandboxed(env);
  const result = spawnSync('bash', [RUN_SERVER, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
  assertSubprocessCompleted(result, `run-server.sh ${args[0]}`);
  return { status: result.status ?? -1, stderr: result.stderr };
}

function readState(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const file = path.join(dir, 'uat-run.state');
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) out[line.slice(0, at)] = line.slice(at + 1);
  }
  return out;
}

/** The state's status and run_id as the table writes them. */
function observeState(runDir: string, runIdBefore: string): Pick<CleanupOutcome, 'status' | 'runId'> {
  const file = path.join(runDir, 'uat-run.state');
  if (!fs.existsSync(file)) return { status: '(no state)', runId: '(no state)' };
  try {
    fs.accessSync(file, fs.constants.R_OK);
  } catch {
    return { status: '(unreadable)', runId: '(no state)' };
  }
  const state = readState(runDir);
  return { status: state.status ?? '(none)', runId: state.run_id === runIdBefore ? 'same' : 'changed' };
}

function tmuxAlive(sockDir: string): 'alive' | 'dead' {
  const sock = path.join(sockDir, 'tmux.sock');
  if (!fs.existsSync(sock)) return 'dead';
  return spawnSync('tmux', ['-S', sock, 'has-session'], { stdio: 'ignore' }).status === 0 ? 'alive' : 'dead';
}

function lockOwnerToken(lock: 'a' | 'b'): string | null {
  const owner = path.join(lockPath(lock), 'owner');
  if (!fs.existsSync(owner)) return null;
  const match = /^token=(.*)$/m.exec(fs.readFileSync(owner, 'utf8'));
  return match ? match[1] : '';
}

function classifyLock(token: string | null, first: string, second: string | undefined): CleanupOutcome['lock'] {
  if (token === null) return 'none';
  if (token === first) return 'first';
  if (second && token === second) return 'second';
  return 'other';
}

function classifyReason(stderr: string): CleanupOutcome['reason'] {
  if (stderr.includes('another run holds')) return 'held';
  if (stderr.includes('is not shown gone')) return 'run-dir-live';
  return 'none';
}

function keptLog(stderr: string, sockDir: string): boolean {
  return stderr.split('\n').some((line) => line.includes('leftover kept') && line.includes(sockDir));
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

async function waitFor(check: () => boolean, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

function processArgs(pid: number): string {
  return spawnSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
}

/** The pid runs the server entry (it exec'd), and is no longer the child waiting for `go`. */
function serverExeced(pid: number): boolean {
  const args = processArgs(pid);
  return args.includes(listenJs) && !args.includes('cm-uat-child');
}

/** A live process; `leader` makes it lead a group of its own, `db` sets its CM_DB_PATH. */
function startIdle(opts: { leader?: boolean; db?: string } = {}): number {
  const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', PATH: process.env.PATH ?? '/usr/bin:/bin' };
  if (opts.db) env.CM_DB_PATH = opts.db;
  const child = spawn(process.execPath, [idleJs], { env, stdio: 'ignore', detached: opts.leader === true });
  children.push(child);
  return child.pid!;
}

function startTmux(sockDir: string): void {
  const sock = path.join(sockDir, 'tmux.sock');
  const result = spawnSync('tmux', ['-S', sock, 'new-session', '-d', '-s', 'keepalive', 'sleep 600'], {
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
  assertSubprocessCompleted(result, 'tmux new-session');
  expect(result.status, result.stderr).toBe(0);
}

/** The owner column: the leftover's live process, if it ever had one. */
function liveness(pid: number | undefined): Liveness {
  if (pid === undefined) return 'none';
  return alive(pid) ? 'alive' : 'dead';
}

// ------------------------------------------------------------------ table 1

function tmpdirsOf(value: string): [string | undefined, string | undefined] {
  if (value === 'same') return [path.join(root, 'ta'), path.join(root, 'ta')];
  if (value === 'different') return [path.join(root, 'ta'), path.join(root, 'tb')];
  return [undefined, undefined];
}

async function twoUps(row: TableRow): Promise<CleanupOutcome> {
  const [t1, t2] = tmpdirsOf(row.TMPDIR as string);
  const firstLock = row.generation === 'same' ? 'a' : 'b';
  const run1 = path.join(root, 'run1');
  const run2 = path.join(root, 'run2');
  const up1 = runServer(['up', '--port', String(await freePort()), '--run-dir', run1], baseEnv(firstLock, { TMPDIR: t1 }));
  expect(up1.status, up1.stderr).toBe(0);
  const first = readState(run1);
  const serverPid = Number(first.server_pid);
  expect(alive(serverPid)).toBe(true);
  // #4859: the first `up` said `up` only once its child took the handover — the pid runs the server entry
  // (exec'd), not the waiting bash (whose own argv also names the entry, after `cm-uat-child`). Waited for (S5).
  expect(await waitFor(() => serverExeced(serverPid)), `pid ${serverPid}: ${processArgs(serverPid)}\n${up1.stderr}`).toBe(true);
  if (row.owner === 'dead') {
    killHard(serverPid, true);
    expect(await waitFor(() => !alive(serverPid))).toBe(true);
  }

  const up2 = runServer(['up', '--port', String(await freePort()), '--run-dir', run2], baseEnv('a', { TMPDIR: t2 }));

  return {
    exit: up2.status,
    reason: classifyReason(up2.stderr),
    keptLog: keptLog(up2.stderr, first.sock_dir),
    owner: liveness(serverPid),
    sockDir: fs.existsSync(first.sock_dir) ? 'present' : 'absent',
    tmux: tmuxAlive(first.sock_dir),
    ...observeState(run1, first.run_id),
    lock: classifyLock(lockOwnerToken('a'), first.lock_token, readState(run2).lock_token),
  };
}

const TMPDIR_ALIKE =
  'the lock lives at CM_RUN_LOCK_DIR (or the one fixed /tmp path), never under TMPDIR (#4683 I1): every TMPDIR answers alike';

describe.skipIf(!HAS_TOOLS)('cleanup_leftovers stops only a leftover whose owners are gone (#4683)', () => {
  defineTableTest<CleanupOutcome>({
    name: 'run-server.sh up × up: TMPDIR × owner × lock generation → refuse / keep / stop (#4683 acceptance 2・3)',
    axes: {
      TMPDIR: {
        values: TMPDIR_VALUES,
        neutral: 'none',
        alike: TMPDIR_VALUES.filter((value) => value !== 'none').map((value) => ({ value, reason: TMPDIR_ALIKE })),
      },
      owner: { values: OWNER_VALUES, neutral: 'dead' },
      generation: { values: GENERATION_VALUES, neutral: 'different' },
    },
    oracle: cleanupTableOracle,
    run: twoUps,
  });

  defineTableTest<CleanupOutcome>({
    name: 'run-server.sh cleanup / up × the shape of a leftover: what cannot be told is kept (#4683 C2・C4)',
    axes: {
      leftover: {
        values: LEFTOVER_VALUES,
        neutral: 'server-dead',
        alike: [
          { value: 'up-only-dead', reason: 'a dead up with no server recorded is gone like a dead server (C5)' },
          { value: 'up-pid-retired', reason: 'an emptied up_pid is no owner: a dead server is all there is (C5)' },
        ],
      },
    },
    oracle: leftoverOracle,
    run: (row) => leftover(row.leftover as string),
  });

  it('C3: acts on what it judged — a state swapped for a live server after the judgement is not touched', async () => {
    const outcome = await swapAfterJudgement();
    expect(outcome).toStrictEqual(swapOracle());
  });

  it('up writes its own live up_pid before the socket directory exists, and empties it where it writes status=up', async () => {
    // A `mkdir` on PATH that looks at the state when `up` makes the socket directory, then runs the real one.
    const realMkdir = spawnSync('sh', ['-c', 'command -v mkdir'], { encoding: 'utf8' }).stdout.trim();
    const stubDir = path.join(root, 'stub');
    const log = path.join(root, 'mkdir.log');
    const run3 = path.join(root, 'run3');
    fs.mkdirSync(stubDir);
    fs.writeFileSync(
      path.join(stubDir, 'mkdir'),
      [
        '#!/bin/bash',
        'for a in "$@"; do',
        '  case "$a" in',
        `    '${root}'/cmuat-*)`,
        `      u=$(sed -n 's/^up_pid=//p' '${run3}/uat-run.state' 2>/dev/null | tail -n 1)`,
        `      if [ -n "$u" ] && kill -0 "$u" 2>/dev/null; then echo "alive:$u" >> '${log}'; else echo "missing:$u" >> '${log}'; fi`,
        '      ;;',
        '  esac',
        'done',
        `exec '${realMkdir}' "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    const env = baseEnv('a', { PATH: `${stubDir}:${process.env.PATH ?? '/usr/bin:/bin'}` });
    assertSandboxed(env);
    const result = spawnSync('bash', [RUN_SERVER, 'up', '--port', String(await freePort()), '--run-dir', run3], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
    });
    assertSubprocessCompleted(result, 'run-server.sh up');
    expect(result.status, result.stderr).toBe(0);
    // The socket directory was made once, and at that moment the state named this `up` (alive) as up_pid.
    expect(fs.readFileSync(log, 'utf8').trim().split('\n')).toStrictEqual([`alive:${result.pid}`]);
    const state = readState(run3);
    expect(state.status).toBe('up');
    // Retired with status=up: a reused pid must not keep a dead run's leftover alive.
    expect(state.up_pid ?? '').toBe('');
  });

  it('up refuses, and writes nothing, when the state in its own run dir cannot be read', async () => {
    const run3 = path.join(root, 'run3');
    fs.mkdirSync(run3);
    const file = path.join(run3, 'uat-run.state');
    fs.writeFileSync(file, `run_id=${RUN_ID}\nstatus=up\n`);
    fs.chmodSync(file, 0o000);

    const up = runServer(['up', '--port', String(await freePort()), '--run-dir', run3], baseEnv('a'));

    expect(up.status).toBe(1);
    expect(classifyReason(up.stderr)).toBe('run-dir-live');
    fs.chmodSync(file, 0o600);
    expect(fs.readFileSync(file, 'utf8')).toBe(`run_id=${RUN_ID}\nstatus=up\n`);
    expect(fs.existsSync(lockPath('a'))).toBe(false);
  });

  it('the refusal of a live run dir does not tell the caller to `down` it unconditionally', async () => {
    const run1 = path.join(root, 'run1');
    expect(runServer(['up', '--port', String(await freePort()), '--run-dir', run1], baseEnv('b')).status).toBe(0);

    const up2 = runServer(['up', '--port', String(await freePort()), '--run-dir', run1], baseEnv('a'));

    expect(up2.status).toBe(1);
    const line = up2.stderr.split('\n').find((text) => text.includes('is not shown gone')) ?? '';
    expect(line, up2.stderr).not.toBe('');
    // The owner is alive: it reads as a run that may be live, perhaps under another lock.
    expect(line).toContain('may be a live run');
    expect(line).not.toMatch(/stop it with/);
    // The first way out is another run dir; `down` comes after it, and only with its condition.
    const another = line.indexOf('use another --run-dir');
    expect(another).toBeGreaterThanOrEqual(0);
    expect(another).toBeLessThan(line.indexOf('down --run-dir'));
    const downs = line.match(/down --run-dir/g) ?? [];
    const conditioned = line.match(/down --run-dir \S+ only if you know that run is yours/g) ?? [];
    expect(downs.length).toBeGreaterThan(0);
    expect(conditioned.length).toBe(downs.length);
  });
});

// ------------------------------------------------------------------ table 2

const RUN_ID = '261205000000-4683';

interface Crafted {
  sockDir: string;
  runDir: string;
}

/** A socket dir with its `run-dir` pointer and a private tmux server, and the state it points to. */
function craft(opts: {
  state: Record<string, string> | 'missing' | 'unreadable';
  runDirText?: string;
  port: number;
}): Crafted {
  const runDir = path.join(root, 'left');
  const sockDir = path.join(root, `cmuat-${opts.port}-${RUN_ID}`);
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(sockDir, { mode: 0o700 });
  fs.writeFileSync(path.join(sockDir, 'run-dir'), opts.runDirText ?? `${runDir}\n`);
  if (opts.state !== 'missing') {
    const fields: Record<string, string> =
      opts.state === 'unreadable'
        ? { run_id: RUN_ID, port: String(opts.port), run_dir: runDir, sock_dir: sockDir, status: 'up' }
        : { run_id: RUN_ID, port: String(opts.port), run_dir: runDir, sock_dir: sockDir, status: 'up', ...opts.state };
    const file = path.join(runDir, 'uat-run.state');
    fs.writeFileSync(file, Object.entries(fields).map(([k, v]) => `${k}=${v}\n`).join(''));
    if (opts.state === 'unreadable') fs.chmodSync(file, 0o000);
  }
  startTmux(sockDir);
  return { sockDir, runDir };
}

function observeCleanup(ran: Ran, crafted: Crafted, owner: number | undefined): CleanupOutcome {
  return {
    exit: ran.status,
    reason: classifyReason(ran.stderr),
    keptLog: keptLog(ran.stderr, crafted.sockDir),
    owner: liveness(owner),
    sockDir: fs.existsSync(crafted.sockDir) ? 'present' : 'absent',
    tmux: tmuxAlive(crafted.sockDir),
    ...observeState(crafted.runDir, RUN_ID),
    lock: classifyLock(lockOwnerToken('a'), RUN_ID, undefined),
  };
}

async function leftover(shape: string): Promise<CleanupOutcome> {
  if (shape === 'live-up-paused') return liveUpPaused();
  if (shape === 'second-up-same-run-dir') return secondUpSameRunDir();
  const port = await freePort();
  const runDirOf = path.join(root, 'left');
  const fault: Record<string, string> = {};
  let owner: number | undefined;
  let state: Record<string, string> | 'missing' | 'unreadable' = {};
  let runDirText: string | undefined;
  switch (shape) {
    case 'server-dead':
      owner = deadPid();
      state = { server_pid: String(owner), lock_token: `${RUN_ID}-g${owner}` };
      break;
    case 'server-alive':
      owner = startIdle({ leader: true, db: `${runDirOf}/uat.db` });
      state = { server_pid: String(owner), lock_token: `${RUN_ID}-g${owner}` };
      break;
    case 'up-only-alive':
      owner = startIdle();
      state = { up_pid: String(owner) };
      break;
    case 'up-pid-retired':
      owner = deadPid();
      state = { server_pid: String(owner), lock_token: `${RUN_ID}-g${owner}`, up_pid: '' };
      break;
    case 'up-only-dead':
      owner = deadPid();
      state = { up_pid: String(owner) };
      break;
    case 'no-owner-record':
      state = {};
      break;
    case 'pid-not-a-number':
      state = { server_pid: 'abc' };
      break;
    case 'pid-eperm': {
      owner = deadPid();
      state = { server_pid: String(owner) };
      fault.CM_VERIFY_TEST_OBS_FAULT = `pid@@${owner}=EPERM`;
      break;
    }
    case 'group-eperm': {
      owner = deadPid();
      state = { server_pid: String(owner), lock_token: `${RUN_ID}-g${owner}` };
      fault.CM_VERIFY_TEST_OBS_FAULT = `group@@-${owner}=EPERM`;
      break;
    }
    case 'group-member-alive': {
      const leader = spawn(process.execPath, ['-e', LEAVE_MEMBER_JS], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
      const member = await new Promise<number>((resolve, reject) => {
        leader.once('error', reject);
        leader.stdout!.once('data', (chunk: Buffer) => resolve(Number(chunk.toString().trim())));
      });
      extraPids.push(member);
      const leaderPid = leader.pid!;
      expect(await waitFor(() => !alive(leaderPid))).toBe(true);
      owner = member;
      state = { server_pid: String(leaderPid), lock_token: `${RUN_ID}-g${leaderPid}` };
      break;
    }
    case 'state-missing':
      state = 'missing';
      break;
    case 'state-unreadable':
      state = 'unreadable';
      break;
    case 'sock-dir-mismatch':
      state = { server_pid: String(deadPid()), sock_dir: path.join(root, `cmuat-${port}-261205000000-0000`) };
      break;
    case 'run-dir-empty':
      state = { server_pid: String(deadPid()) };
      runDirText = '';
      break;
    case 'run-dir-relative':
      state = { server_pid: String(deadPid()) };
      runDirText = 'no-such-run-dir-4683\n';
      break;
    default:
      throw new Error(`unknown shape ${shape}`);
  }
  const crafted = craft({ state, runDirText, port });
  const ran = runServer(['cleanup'], baseEnv('a', fault));
  return observeCleanup(ran, crafted, owner);
}

/** A live `up` (lock b) paused in its handover; `cleanup` under lock a meets its socket dir. */
async function liveUpPaused(): Promise<CleanupOutcome> {
  const run1 = path.join(root, 'run1');
  const pause = path.join(root, 'pause');
  fs.mkdirSync(pause);
  const env = baseEnv('b', { CM_VERIFY_TEST_HANDOFF: 'pause:tmp', CM_VERIFY_TEST_HANDOFF_DIR: pause });
  const up = spawn('bash', [RUN_SERVER, 'up', '--port', String(await freePort()), '--run-dir', run1], {
    cwd: REPO_ROOT,
    env,
    stdio: 'ignore',
  });
  children.push(up);
  const exited = new Promise<void>((resolve) => up.once('exit', () => resolve()));
  expect(await waitFor(() => fs.existsSync(path.join(pause, 'tmp.reached')), 30_000)).toBe(true);
  const first = readState(run1);
  const serverPid = Number(first.server_pid);
  const ran = runServer(['cleanup'], baseEnv('a'));
  const outcome: CleanupOutcome = {
    exit: ran.status,
    reason: classifyReason(ran.stderr),
    keptLog: keptLog(ran.stderr, first.sock_dir),
    owner: liveness(serverPid),
    sockDir: fs.existsSync(first.sock_dir) ? 'present' : 'absent',
    tmux: tmuxAlive(first.sock_dir),
    ...observeState(run1, first.run_id),
    lock: classifyLock(lockOwnerToken('a'), first.run_id, undefined),
  };
  // Let the paused `up` go on, and wait for it to end (it succeeds or undoes itself).
  fs.writeFileSync(path.join(pause, 'tmp.go'), '');
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 30_000))]);
  return outcome;
}

/** A live run (lock b) on run1; a second `up` under lock a names the same run dir. */
async function secondUpSameRunDir(): Promise<CleanupOutcome> {
  const run1 = path.join(root, 'run1');
  const up1 = runServer(['up', '--port', String(await freePort()), '--run-dir', run1], baseEnv('b'));
  expect(up1.status, up1.stderr).toBe(0);
  const first = readState(run1);
  const serverPid = Number(first.server_pid);
  const up2 = runServer(['up', '--port', String(await freePort()), '--run-dir', run1], baseEnv('a'));
  return {
    exit: up2.status,
    reason: classifyReason(up2.stderr),
    keptLog: keptLog(up2.stderr, first.sock_dir),
    owner: liveness(serverPid),
    sockDir: fs.existsSync(first.sock_dir) ? 'present' : 'absent',
    tmux: tmuxAlive(first.sock_dir),
    ...observeState(run1, first.run_id),
    lock: classifyLock(lockOwnerToken('a'), first.lock_token, undefined),
  };
}

// ------------------------------------------------------------------ C3

/**
 * A leftover whose recorded server is dead. run-server.sh is sourced and lock_obs_kill0 wrapped: the
 * first `gone` it answers is followed, before it returns, by the state being replaced with the record of
 * another live server (another run_id, a pid whose CM_DB_PATH is under the run dir and that leads its
 * group — one `stop_recorded` would verify and stop).
 */
async function swapAfterJudgement(): Promise<SwapOutcome> {
  const port = await freePort();
  const crafted = craft({ state: { server_pid: String(deadPid()) }, port });
  const other = startIdle({ leader: true, db: `${crafted.runDir}/uat.db` });
  const swap = path.join(root, 'swap.state');
  fs.writeFileSync(
    swap,
    `run_id=261205000000-0ther\nport=${port}\nrun_dir=${crafted.runDir}\nsock_dir=${crafted.sockDir}\nstatus=up\nserver_pid=${other}\n`
  );
  const env = baseEnv('a', {
    C3_SWAP: swap,
    C3_STATE: path.join(crafted.runDir, 'uat-run.state'),
    C3_MARK: path.join(root, 'swapped'),
  });
  const script = [
    'set -u',
    `. '${RUN_SERVER}'`,
    'eval "c3_orig_kill0() $(declare -f lock_obs_kill0 | sed 1d)"',
    'lock_obs_kill0() { local r; r=$(c3_orig_kill0 "$@"); if [ "$r" = gone ] && [ ! -e "$C3_MARK" ]; then cp "$C3_SWAP" "$C3_STATE"; : > "$C3_MARK"; fi; printf "%s\\n" "$r"; }',
    'cleanup_leftovers',
  ].join('\n');
  assertSandboxed(env);
  const result = spawnSync('bash', ['-c', script], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
  assertSubprocessCompleted(result, 'cleanup_leftovers (sourced)');
  // The wrapper must have fired, or the row says nothing.
  expect(fs.existsSync(path.join(root, 'swapped')), result.stderr).toBe(true);
  const state = readState(crafted.runDir);
  return {
    exit: result.status ?? -1,
    sockDir: fs.existsSync(crafted.sockDir) ? 'present' : 'absent',
    otherServer: alive(other) ? 'alive' : 'dead',
    swappedStatus: state.status ?? '(none)',
    swappedRunId: state.run_id === '261205000000-0ther' ? 'swapped' : 'other',
  };
}

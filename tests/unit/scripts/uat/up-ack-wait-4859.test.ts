/**
 * Issue #4859 (K16, recommendation A): `run-server.sh up` waits for the child's receipt (`ack`) before it
 * says the server started — and every way out of its after-go part answers the specification's atoms.
 *
 * Before the fix `up` made `go`, read CM_DB_PATH from the child's environment (the waiting bash already
 * has it), removed `go` and `ack` and ended with 0 without waiting. A child whose first look at `go` came
 * after that found no `go` and no parent, withdrew (75) and never exec'd the server: `up` said the run was
 * up and there was no server (Linux, the fast machine; workspace/orchestration/bug-rca/k16-…).
 *
 * One table (tests/helpers/table-test) held to up-ack-wait-4859.oracle.ts, which imports neither src/ nor
 * scripts/. reinst-4858-r3: the rows are "way out × atom" — each way from `UP_PHASE=after-go` to `UP_DONE=1`
 * (E1〜E10, OK) has a row, and each atom that has that way has a row whose observation changes without it; every
 * failure after `go` also has a `-group-unknown` row (W4). The oracle's head holds the atoms' table and the
 * way × atom → row table. The ways are counted at run time, never from the source: `up` marks each one it passes
 * (mark:up-exit → run-server.sh's up_exit_mark writes <dir>/up-exits), a row observes the sequence (`exits`), and
 * the `it` after the table checks that each of the 11 ways was passed by a row and that every row's `exits` is the
 * oracle's.
 *
 * Every row is a real `run-server.sh up` with a small node server. Seams (all in CM_VERIFY_TEST_HANDOFF with
 * CM_VERIFY_TEST_HANDOFF_DIR; none in ack-no-seams):
 *   - pause:child-first-go — the child (lock_child_wait) stops before its first look at `go`;
 *   - pause:acked — the child stops right after it made `ack` (dies-after-ack*: never let go);
 *   - pause:up-ack-wait — `up` stops right after its wait read no `ack` (ends-after-ack*, acks-at-limit);
 *   - pause:handoff-linked — `up`'s hand-off held before `go` (outlives-slow-handoff);
 *   - fault:up-db-unreadable — `up`'s read of CM_DB_PATH answers empty (ends-in-db-wait*, db-unreadable*);
 *   - fault:child-member-lingers — the child leaves a 30 s sleep in its own group, its pid in <dir>/member.pid
 *     (outlives-pgid-unknown-member-lingers); afterEach KILLs it and fails if it is still there;
 *   - mark:child-withdrew, mark:up-exit — every row but ack-no-seams.
 * Faults (CM_VERIFY_TEST_OBS_FAULT): handoff-ack=EIO (ack-fails*), handoff-signal=EEXIST with a 1 s deadline
 * (withdraws-first), handoff-group#2=EIO (the limit's look at the group: *-pgid-unknown*), group=EIO (every
 * `-group-unknown` row). CM_VERIFY_TEST_DRAIN_LOG records lock_drain_group's steps (A8). The servers: listen.js
 * (listens), idle.js (never listens: never-listens*), die.js (ends, unlistened, when the test says: ends-in-listen-wait*).
 *
 * Timing atoms are measured, never assumed: A3 from the ack directory's mtime to `up`'s mark at E1 (both from the
 * mark, perl's Time::HiRes); A4 from the child's end as the test saw it — an interval, from the last look that did
 * not see it ended to the first that saw it a zombie or gone (codex r3 P2-3) — to `up`'s end: a row whose child's end
 * was not seen, or surely came after `up`'s end, or (E2・E3) surely at or past the limit of the deadline handed to the
 * child (the marks' dl + 3), fails; late only past PROMPT_SEC from the interval's end; A5 from the
 * child's deadline (its argv) to `up`'s end (E4) or to the KILL's mark (E5・E6); A9 from the KILL's mark to the
 * way's mark (limitWait) and to `up`'s end (limitToEnd, node's clock against perl's: both the wall clock); A9′ per
 * stage from the KILL's mark to E5/E6-reaped and on to the way's mark (stageBound). The no-fraction-sleep row puts a
 * `sleep` that refuses `0.1` first on `up`'s PATH (in this test's dir).
 *
 * Known limits:
 *   - goKept compares the `go` directory's dev:ino; a directory removed and made again may get the same inode
 *     number back (ext4 reuses them), which this does not tell apart — the marks' go=present before `fail_up` and at
 *     up_on_exit's start are the other half of A6;
 *   - A8 is seen through CM_VERIFY_TEST_DRAIN_LOG (a drain of the group's number after the reap); where the KILL went
 *     (the group or the pid) is not observed beyond that;
 *   - dies-after-ack*: macOS's SIP hides a waiting /bin/bash's environment from `ps eww`. Whether it can be read is
 *     probed once outside the table (probeMachine) and handed to the oracle (setMachineFacts): both answers have an
 *     expectation, nothing is skipped;
 *   - W2's slow hand-off is 3.5 s against a 4 s deadline: a limit counted again ends ≥ 1 s past the window.
 *
 * Safety: every call runs with CM_UAT_SOCK_BASE and CM_RUN_LOCK_DIR inside this test's mkdtemp dir, with
 * HOME / CODEX_HOME there too; tmux always with `-S` on a socket in it. The real /tmp lock, the user's tmux
 * and port 3000 are never touched. Every process started here is killed in afterEach.
 *
 * Skipped where tmux or lsof is absent (as cleanup-owner-4683 and the UAT flow of run-lock-machine-lock-4288).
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
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS } from '@tests/helpers/real-shell-budget';
import { removeTempDir } from '@tests/helpers/temp-dir';
import {
  EXIT_NAMES,
  LATE_GO_ALIKE,
  LISTEN_ALIKE,
  ROW_VALUES,
  setMachineFacts,
  upAckOracle,
  type Ended,
  type LimitToEnd,
  type LimitWait,
  type StageBound,
  type MachineFacts,
  type Server,
  type Stage,
  type Timing,
  type UpAckOutcome,
} from './up-ack-wait-4859.oracle';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const RUN_SERVER = path.join(REPO_ROOT, 'scripts/uat/run-server.sh');
const RUN_LOCK_SH = path.join(REPO_ROOT, 'scripts/uat/run-lock.sh');

/**
 * The machine's fact for the oracle (r2), probed once outside the table: a waiting `/bin/bash` (as the held child,
 * before its exec) is started with a known CM_DB_PATH and `ps eww` is asked for its environment. Only PATH and the
 * known value are passed; the error says the exit and what was seen, nothing of the environment. Never skips.
 */
function probeMachine(): MachineFacts {
  const known = `/cm-probe-${process.pid}/uat.db`;
  const script = `/bin/bash -c 'while :; do sleep 0.05; done' & p=$!; sleep 0.3; ps eww -o command= -p "$p"; kill "$p" 2>/dev/null; wait "$p" 2>/dev/null; exit 0`;
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', CM_DB_PATH: known } as unknown as NodeJS.ProcessEnv;
  const out = spawnSync('bash', ['-c', script], { env, encoding: 'utf8', timeout: 10_000 });
  const sawBash = (out.stdout ?? '').includes('while :');
  if (out.status !== 0 || !sawBash) {
    throw new Error(`the probe of ps eww: exit ${out.status} signal ${out.signal ?? '-'}, its waiting bash seen: ${sawBash}`);
  }
  return { envReadable: out.stdout.includes(`CM_DB_PATH=${known}`) };
}
const FACTS: MachineFacts = probeMachine();
setMachineFacts(FACTS);

const has = (command: string): boolean =>
  spawnSync('sh', ['-c', `command -v ${command}`], { encoding: 'utf8' }).status === 0;
const HAS_TOOLS = has('tmux') && has('lsof');

/** The child's handover deadline in these rows (CM_VERIFY_TEST_HANDOFF_WAIT_SEC): short, so the limit comes soon. */
const WAIT_SEC = 4;
/**
 * How long after its deadline + 2 s a given-up `up` may still take to stop the child and end (A5・A9; claude-6 r2
 * P3-1: 3 s). The limit is `date +%s` > deadline + 2, so it is read at deadline + 3 at the earliest.
 */
const STOP_MARGIN_SEC = 3;
/** How long `up` holds its hand-off before `go` in the outlives-slow-handoff row (W2): less than WAIT_SEC. */
const SLOW_HANDOFF_MS = 3_500;
/**
 * A3・A4: `up` leaves its wait within this many seconds of `ack`, and ends within this many seconds of the child's end
 * (its clean-up included). A `up` that reads only the limit ends at the child's deadline + 3 at the earliest.
 */
const PROMPT_SEC = 3;
/** A9 (reinst-4858-r4): after the limit's KILL, ≤ 2 s for the child's end, and on E6 ≤ 2 s more for its group. */
const CHILD_END_WAIT_SEC = 2;
const GROUP_EMPTY_WAIT_SEC = 2;
/**
 * A9 per stage (reinst-4858-r5, codex r3 P2-1): each of the two waits after the KILL is held to 2 s of elapsed time;
 * `up`'s clock is `date +%s` (whole seconds), so a wait that starts just after a second's turn may read 2 s only
 * near 3 s of real time, and the last look may be followed by one more `sleep` — 1 s where `sleep` takes no fraction:
 * each stage ≤ 4 s (reinst-4858-r5b; r5's 3 left out that last sleep). The same 4 s per stage is the bound of
 * limitToEnd in the row with no fractional `sleep` (E6: 4 + 4 + PROMPT_SEC).
 */
const STAGE_BOUND_SEC = 4;
/** The real `sleep`, for the copy that refuses a fractional argument (the no-fraction-sleep row). */
const REAL_SLEEP = spawnSync('sh', ['-c', 'command -v sleep'], { encoding: 'utf8' }).stdout.trim() || '/bin/sleep';
/** How long the server pid is watched after `up` ended (S5: the exec is waited for, not read once). */
const WATCH_MS = 5_000;

const LISTEN_JS = `
const net = require('net');
const port = Number(process.env.CM_PORT || 0);
const server = net.createServer((s) => s.end());
server.listen(port, '127.0.0.1');
setInterval(() => {}, 1 << 30);
`;
const IDLE_JS = `setInterval(() => {}, 1 << 30);\n`;
/** Ends (unlistened) once <its dir>/die exists. */
const DIE_JS = `
const fs = require('fs');
const path = require('path');
const die = path.join(path.dirname(process.argv[1]), 'die');
setInterval(() => { if (fs.existsSync(die)) process.exit(0); }, 20);
`;

let root = '';
let runDir = '';
let lockDir = '';
let pauseDir = '';
let listenJs = '';
let idleJs = '';
let dieJs = '';
const ups: ChildProcess[] = [];
/** Every row's observed ways, for the `it` after the table. */
const observed: { row: string; exits: string }[] = [];

beforeEach(() => {
  // Short: a socket path under it must stay within macOS's 104 bytes.
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'u'));
  runDir = path.join(root, 'run');
  lockDir = path.join(root, 'lock');
  pauseDir = path.join(root, 'pause');
  listenJs = path.join(root, 'listen.js');
  idleJs = path.join(root, 'idle.js');
  dieJs = path.join(root, 'die.js');
  fs.writeFileSync(listenJs, LISTEN_JS);
  fs.writeFileSync(idleJs, IDLE_JS);
  fs.writeFileSync(dieJs, DIE_JS);
  fs.mkdirSync(path.join(root, 'codex'));
  fs.mkdirSync(path.join(root, 'home'));
  fs.mkdirSync(runDir);
  fs.mkdirSync(pauseDir);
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

const PAUSES = ['child-first-go', 'acked', 'up-ack-wait', 'handoff-linked'];

afterEach(() => {
  for (const up of ups.splice(0)) if (up.pid) killHard(up.pid, false);
  // fault:child-member-lingers: the member left in the child's group is always stopped here, and must be gone
  const memberFile = path.join(pauseDir, 'member.pid');
  if (pauseDir && fs.existsSync(memberFile)) {
    const member = Number(fs.readFileSync(memberFile, 'utf8').trim());
    killHard(member, false);
    const end = Date.now() + 5_000;
    while (alive(member) && Date.now() < end) spawnSync('sleep', ['0.05']);
    if (alive(member)) throw new Error(`the lingering member ${member} is still alive after KILL`);
  }
  if (root && fs.existsSync(root)) {
    // a paused child would wait for ever: let it go before its group is killed
    if (fs.existsSync(pauseDir)) {
      for (const stage of PAUSES) fs.writeFileSync(path.join(pauseDir, `${stage}.go`), '');
    }
    fs.writeFileSync(path.join(root, 'die'), '');
    const pid = Number(readState().server_pid);
    if (pid > 0 && alive(pid)) {
      killHard(pid, true);
      killHard(pid, false);
    }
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

/** CM_UAT_SOCK_BASE and CM_RUN_LOCK_DIR must be inside the sandbox: the defaults are the real /tmp. */
function assertSandboxed(env: NodeJS.ProcessEnv): void {
  for (const key of ['CM_UAT_SOCK_BASE', 'CM_RUN_LOCK_DIR'] as const) {
    const value = env[key];
    if (!value || (!value.startsWith(`${root}/`) && value !== root)) {
      throw new Error(`${key}=${value ?? '(unset)'} is not inside the sandbox ${root}`);
    }
  }
  if (!fs.realpathSync(root).startsWith(fs.realpathSync(os.tmpdir()))) {
    throw new Error(`the sandbox ${root} is not under ${os.tmpdir()}`);
  }
}

function baseEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.TMUX;
  delete env.TMUX_PANE;
  delete env.CM_RUN_LOCK_TOKEN;
  delete env.TMPDIR;
  for (const key of Object.keys(env)) if (key.startsWith('CM_VERIFY_TEST_')) delete env[key];
  Object.assign(env, {
    CM_RUN_LOCK_DIR: lockDir,
    CM_UAT_SOCK_BASE: root,
    CM_UAT_SERVER_ENTRY: listenJs,
    CODEX_HOME: path.join(root, 'codex'),
    HOME: path.join(root, 'home'),
    ...extra,
  });
  assertSandboxed(env);
  return env;
}

function readState(): Record<string, string> {
  const out: Record<string, string> = {};
  const file = path.join(runDir, 'uat-run.state');
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) out[line.slice(0, at)] = line.slice(at + 1);
  }
  return out;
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

async function waitFor(check: () => boolean, ms = 15_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await sleep(20);
  }
  return check();
}

interface UpRun {
  proc: ChildProcess;
  done: Promise<{ status: number; stderr: string; endedAtSec: number }>;
  exited: () => boolean;
  startedAtSec: number;
}

/** A real `run-server.sh up`, not waited for: the row steers its child while it runs. */
function startUp(port: number, waitListen: string, extra: Record<string, string>): UpRun {
  const env = baseEnv(extra);
  const startedAtSec = Date.now() / 1000;
  const proc = spawn('bash', [RUN_SERVER, 'up', '--port', String(port), '--run-dir', runDir, '--wait-listen', waitListen], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  ups.push(proc);
  let stderr = '';
  let exited = false;
  proc.stderr?.setEncoding('utf8');
  proc.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const done = new Promise<{ status: number; stderr: string; endedAtSec: number }>((resolve) => {
    const timer = setTimeout(() => killHard(proc.pid ?? 0, false), REAL_SHELL_SUBPROCESS_TIMEOUT_MS);
    proc.on('close', (code, signal) => {
      clearTimeout(timer);
      exited = true;
      resolve({ status: code ?? (signal ? -1 : -2), stderr: signal ? `${stderr}\n(up ended by ${signal})` : stderr, endedAtSec: Date.now() / 1000 });
    });
  });
  return { proc, done, exited: () => exited, startedAtSec };
}

/**
 * The server pid as `ps` shows it: its argv, and whether its environment holds a test seam (W6). Read only once
 * the pid runs the entry (node): `ps eww` prints the argv and then the environment, and node's argv is the entry.
 */
function processArgs(pid: number): string {
  return spawnSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
}
/** W6: the environment is judged only once a known value of it is seen; unreadable is an error, not "no seam". */
function hasSeamInEnv(pid: number): boolean {
  const raw = spawnSync('ps', ['eww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout;
  if (!raw.includes(`CM_DB_PATH=${runDir}/`)) {
    throw new Error(`ps eww cannot show the server's environment (no CM_DB_PATH=${runDir}/…)`);
  }
  return raw.includes('CM_VERIFY_TEST_');
}
/** ended: a zombie (the waiting `up` has not reaped it) or gone. */
function endedOrZombie(pid: number): boolean {
  if (!alive(pid)) return true;
  return spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim().startsWith('Z');
}
/** The `go` directory's identity (dev:ino), or '' when it is not there. */
function goId(): string {
  try {
    const st = fs.lstatSync(path.join(runDir, `handoff-${readState().run_id}.go`));
    return st.isDirectory() ? `${st.dev}:${st.ino}` : '';
  } catch {
    return '';
  }
}

/** S5: watched for WATCH_MS — exec as soon as it runs the entry, gone as soon as it ended. */
async function watchServer(pid: number, entry: string): Promise<Server> {
  const end = Date.now() + WATCH_MS;
  for (;;) {
    if (!alive(pid)) return 'gone';
    // the waiting bash carries the entry in its own argv (`cm-uat-child … -- node <entry>`): exec'd is the entry without it
    const args = processArgs(pid);
    if (args.includes(entry) && !args.includes('cm-uat-child')) return hasSeamInEnv(pid) ? 'exec-with-seams' : 'exec';
    if (Date.now() >= end) return 'waiting';
    await sleep(50);
  }
}

/** The child's deadline, as `up` handed it to the child (its argv: cm-uat-child <lib> <go> <ack> <deadline> …). */
function childDeadline(pid: number): number {
  const argv = processArgs(pid).split(/\s+/);
  const at = argv.indexOf('cm-uat-child');
  const deadline = at >= 0 ? Number(argv[at + 4]) : NaN;
  if (!Number.isInteger(deadline)) throw new Error(`no deadline in the child's argv: ${argv.join(' ')}`);
  return deadline;
}

function stageOf(stderr: string): Stage {
  if (stderr.includes('up: handoff-failed stage=ack')) return 'ack';
  if (stderr.includes('up: handoff-failed stage=abort')) return 'abort';
  return 'none';
}

function nextTaker(): 'taken' | 'refused' {
  const env = baseEnv({});
  const result = spawnSync('bash', ['-c', `. '${RUN_LOCK_SH}'; run_lock_acquire t $$ later && echo TAKEN`], {
    env,
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
  return result.stdout.includes('TAKEN') ? 'taken' : 'refused';
}

const reached = (stage: string): boolean => fs.existsSync(path.join(pauseDir, `${stage}.reached`));
const release = (stage: string): void => fs.writeFileSync(path.join(pauseDir, `${stage}.go`), '');

interface Mark {
  name: string;
  go: string;
  t: number;
  ack: number;
  dl: number;
}
/** `up`'s marks (mark:up-exit): `<name> go=<present|absent> t=<now> ack=<mtime|-> dl=<the child's deadline|->`. */
function marks(): Mark[] {
  const file = path.join(pauseDir, 'up-exits');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, ...rest] = line.split(' ');
      const kv = Object.fromEntries(rest.map((item) => item.split('=') as [string, string]));
      return { name: name ?? '', go: kv.go ?? '', t: Number(kv.t), ack: Number(kv.ack), dl: Number(kv.dl) };
    });
}
const markSeen = (name: string): boolean => marks().some((m) => m.name === name);

interface RowPlan {
  base: string;
  groupUnknown: boolean;
  waitListen: string;
  entry: string;
  handoff: string[];
  faults: string[];
  waitSec: number;
  noSeams: boolean;
  noFractionSleep: boolean;
}

/** The seams, the server and `--wait-listen` of a row (the oracle's ROW_VALUES). */
function planOf(row: string): RowPlan {
  const groupUnknown = row.endsWith('-group-unknown');
  const base = groupUnknown ? row.slice(0, -'-group-unknown'.length) : row;
  const plan: RowPlan = {
    base,
    groupUnknown,
    waitListen: '0',
    entry: listenJs,
    handoff: ['mark:child-withdrew', 'mark:up-exit'],
    faults: groupUnknown ? ['group=EIO'] : [],
    waitSec: WAIT_SEC,
    noSeams: false,
    noFractionSleep: false,
  };
  switch (base) {
    case 'ack-listen':
      plan.waitListen = '30';
      break;
    case 'ack-no-seams':
      plan.noSeams = true;
      break;
    case 'go-late-short':
    case 'go-late-long':
    case 'dies-before-ack':
    case 'outlives':
      plan.handoff.push('pause:child-first-go');
      break;
    case 'outlives-pgid-unknown':
      // the first handoff-group is run_lock_set_pid's (before `go`), the second the limit's
      plan.handoff.push('pause:child-first-go');
      plan.faults.push('handoff-group#2=EIO');
      break;
    case 'outlives-pgid-unknown-member-lingers':
    case 'outlives-pgid-unknown-member-lingers-no-fraction-sleep':
      plan.handoff.push('fault:child-member-lingers', 'pause:child-first-go');
      plan.faults.push('handoff-group#2=EIO');
      plan.noFractionSleep = base.endsWith('-no-fraction-sleep');
      break;
    case 'outlives-slow-handoff':
      plan.handoff.push('pause:child-first-go', 'pause:handoff-linked');
      break;
    case 'ends-after-ack':
    case 'acks-at-limit':
      plan.handoff.push('pause:child-first-go', 'pause:up-ack-wait');
      break;
    case 'ack-fails':
      plan.faults.push('handoff-ack=EIO');
      break;
    case 'withdraws-first':
      // table D's abort: up's own mkdir go reads EEXIST, the child's 1 s deadline passes and it makes go itself
      plan.faults.push('handoff-signal=EEXIST');
      plan.waitSec = 1;
      break;
    case 'ends-in-db-wait':
    case 'db-unreadable':
      plan.handoff.push('fault:up-db-unreadable');
      break;
    case 'ends-in-listen-wait':
      plan.entry = dieJs;
      plan.waitListen = '30';
      break;
    case 'never-listens':
      plan.entry = idleJs;
      plan.waitListen = '1';
      break;
    case 'dies-after-ack':
      plan.handoff.push('pause:acked');
      break;
    case 'dies-after-ack-listen':
      plan.handoff.push('pause:acked');
      plan.waitListen = '30';
      break;
    default:
      break;
  }
  return plan;
}

function envOf(plan: RowPlan): Record<string, string> {
  if (plan.noSeams) return {};
  const extra: Record<string, string> = {
    CM_VERIFY_TEST_HANDOFF_DIR: pauseDir,
    CM_VERIFY_TEST_HANDOFF_WAIT_SEC: String(plan.waitSec),
    CM_VERIFY_TEST_HANDOFF: plan.handoff.join(','),
    CM_VERIFY_TEST_DRAIN_LOG: path.join(root, 'drain.log'),
    CM_UAT_SERVER_ENTRY: plan.entry,
  };
  if (plan.faults.length > 0) extra.CM_VERIFY_TEST_OBS_FAULT = plan.faults.join(' ');
  if (plan.noFractionSleep) {
    // codex r3 P2-1: a machine whose `sleep` takes whole seconds only — a copy first on `up`'s PATH (in this test's
    // dir) fails on a fractional argument and hands an integer to the real one. No product file changes.
    const bin = path.join(root, 'nofrac');
    fs.mkdirSync(bin, { recursive: true });
    const shim = path.join(bin, 'sleep');
    fs.writeFileSync(shim, `#!/bin/sh\ncase "$*" in *.*) exit 1 ;; esac\nexec '${REAL_SLEEP}' "$@"\n`, { mode: 0o755 });
    extra.PATH = `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`;
  }
  return extra;
}

/** Waits for the paused child, and for its pid on the state. Throws when the child never reached the pause. */
async function pausedChild(up: UpRun, stage: string): Promise<number> {
  const ok = await waitFor(() => reached(stage) || up.exited());
  if (!ok || !reached(stage)) throw new Error(`the child never reached pause:${stage} (up exited: ${up.exited()})`);
  expect(await waitFor(() => Number(readState().server_pid) > 0)).toBe(true);
  return Number(readState().server_pid);
}

/** `go` is made by up (or up has ended): the child is past the group check, so a kill is "after go". */
async function afterGo(up: UpRun): Promise<void> {
  const runId = readState().run_id;
  await waitFor(() => up.exited() || fs.existsSync(path.join(runDir, `handoff-${runId}.go`)));
}

async function upAt(up: UpRun, what: () => boolean, label: string): Promise<void> {
  const ok = await waitFor(() => what() || up.exited());
  if (!ok || !what()) throw new Error(`up never reached ${label} (up exited: ${up.exited()})`);
}

/**
 * The child's end as an interval (codex r3 P2-3): `lastAlive` the last look that did not see it ended (or the watch's
 * start), `firstEnded` the first that saw it a zombie or gone. Comparisons take the side of the interval that cannot
 * make a false red under load.
 */
interface EndSeen {
  lastAlive: number;
  firstEnded: number;
}
async function watchEnd(pid: number, what: string, ms = 15_000): Promise<EndSeen> {
  let lastAlive = Date.now() / 1000;
  const until = Date.now() + ms;
  for (;;) {
    const at = Date.now() / 1000;
    if (endedOrZombie(pid)) return { lastAlive, firstEnded: at };
    lastAlive = at;
    if (Date.now() >= until) throw new Error(`${what} ${pid} was not seen to end`);
    await sleep(20);
  }
}
/** Kills the server pid's group and watches its end (a zombie or gone): the child's end. */
async function killSeen(pid: number): Promise<EndSeen> {
  const lastAlive = Date.now() / 1000;
  killHard(pid, true);
  killHard(pid, false);
  const seen = await watchEnd(pid, 'the child (after KILL)');
  return { lastAlive, firstEnded: seen.firstEnded };
}

async function upRow(row: TableRow): Promise<UpAckOutcome> {
  const name = row.row as string;
  const plan = planOf(name);
  const up = startUp(await freePort(), plan.waitListen, envOf(plan));
  let deadline = 0;
  let childEnd_: EndSeen | null = null;
  /** W5 (I3): the same `go` from the child's pause until `atMs`, read while `up` waits. */
  const inWait: { value: 'kept' | 'lost' | '' } = { value: '' };
  const keepsGo = async (atMs: number): Promise<void> => {
    await afterGo(up);
    const first = goId();
    await sleep(atMs - Date.now());
    const now = goId();
    inWait.value = first !== '' && first === now && !up.exited() ? 'kept' : 'lost';
  };

  switch (plan.base) {
    case 'go-late-short': {
      await pausedChild(up, 'child-first-go');
      await keepsGo(Date.now() + 300);
      release('child-first-go');
      break;
    }
    case 'go-late-long': {
      const pid = await pausedChild(up, 'child-first-go');
      deadline = childDeadline(pid);
      await keepsGo((deadline - 1) * 1000);
      release('child-first-go');
      break;
    }
    case 'dies-before-ack': {
      const pid = await pausedChild(up, 'child-first-go');
      await afterGo(up);
      childEnd_ = await killSeen(pid);
      break;
    }
    case 'ack-fails': {
      // it ends on its own right after `go` (its ack refused): its end is seen as a zombie of `up` or gone
      await upAt(up, () => Number(readState().server_pid) > 0, 'the record of its server pid');
      const pid = Number(readState().server_pid);
      childEnd_ = await watchEnd(pid, 'the child');
      break;
    }
    case 'outlives':
    case 'outlives-pgid-unknown':
    case 'outlives-pgid-unknown-member-lingers':
    case 'outlives-pgid-unknown-member-lingers-no-fraction-sleep': {
      const pid = await pausedChild(up, 'child-first-go');
      deadline = childDeadline(pid);
      // the limit is read at deadline + 3 at the earliest: at deadline + 2 `up` is still waiting with `go` kept
      if (plan.base === 'outlives') await keepsGo((deadline + 2) * 1000);
      break;
    }
    case 'outlives-slow-handoff': {
      await upAt(up, () => reached('handoff-linked'), 'pause:handoff-linked');
      await sleep(SLOW_HANDOFF_MS);
      release('handoff-linked');
      const pid = await pausedChild(up, 'child-first-go');
      deadline = childDeadline(pid);
      break;
    }
    case 'ends-after-ack':
    case 'acks-at-limit': {
      // W3 / codex P1-1: `up` read no ack and is held; what the child does meanwhile is settled before it goes on
      const pid = await pausedChild(up, 'child-first-go');
      deadline = childDeadline(pid);
      await upAt(up, () => reached('up-ack-wait'), 'pause:up-ack-wait');
      const ack = path.join(runDir, `handoff-${readState().run_id}.ack`);
      if (plan.base === 'ends-after-ack') {
        fs.mkdirSync(ack, { recursive: true });
        childEnd_ = await killSeen(pid);
      } else {
        release('child-first-go');
        const took = await waitFor(() => fs.existsSync(ack) && !processArgs(pid).includes('cm-uat-child'));
        if (!took) throw new Error(`the child ${pid} did not make ack and exec`);
        // past the limit for certain: `date +%s` > deadline + 2
        await sleep((deadline + 3) * 1000 + 200 - Date.now());
      }
      release('up-ack-wait');
      break;
    }
    case 'ends-in-db-wait': {
      // `up` passed E1 and reads CM_DB_PATH (it never reads it: the fault); the exec'd server is killed meanwhile
      await upAt(up, () => markSeen('E1'), 'E1');
      childEnd_ = await killSeen(Number(readState().server_pid));
      break;
    }
    case 'ends-in-listen-wait': {
      // `up` recorded CM_DB_PATH and waits for the listen; the server ends, unlistened
      await upAt(up, () => (readState().db_path ?? '') !== '', 'the listen wait (db_path recorded)');
      const pid = Number(readState().server_pid);
      fs.writeFileSync(path.join(root, 'die'), '');
      childEnd_ = await watchEnd(pid, 'the server');
      break;
    }
    case 'dies-after-ack': {
      // T4-7: the child is held right after its ack and never let go; it is killed once `up` has ended
      const pid = await pausedChild(up, 'acked');
      await up.done;
      killHard(pid, true);
      break;
    }
    case 'dies-after-ack-listen': {
      // held right after its ack, killed while `up` waits: for the listen (CM_DB_PATH read: Linux) or for CM_DB_PATH
      const pid = await pausedChild(up, 'acked');
      if (FACTS.envReadable) await upAt(up, () => (readState().db_path ?? '') !== '', 'the listen wait');
      else await upAt(up, () => markSeen('E1'), 'E1');
      childEnd_ = await killSeen(pid);
      break;
    }
    default:
      break;
  }

  const result = await up.done;
  const lockDirAfter = fs.existsSync(lockDir) ? 'present' : 'absent';
  const server = await watchServer(Number(readState().server_pid), plan.entry);
  const all = marks();
  // the limit's KILL (E5-kill, E6-kill) and the end of the wait for the child (E5-reaped, E6-reaped) are times, not ways
  const ways = all.filter((m) => m.name !== 'trap' && !m.name.endsWith('-kill') && !m.name.endsWith('-reaped'));
  const names = ways.map((m) => m.name);
  const exits = plan.noSeams ? 'n/a' : names.length > 0 ? names.join('>') : '-';
  const last = names[names.length - 1] ?? '';
  const through = (...list: string[]): boolean => names.some((n) => list.includes(n));

  // A3: from `ack`'s making to the wait's end (E1), both as `up` read them
  let ackToLeave: Timing = 'n/a';
  if (through('E1')) {
    const e1 = ways.find((m) => m.name === 'E1') as Mark;
    if (!Number.isFinite(e1.t) || !Number.isFinite(e1.ack)) throw new Error(`E1's mark has no times: ${JSON.stringify(e1)}`);
    ackToLeave = e1.t - e1.ack <= PROMPT_SEC ? 'prompt' : 'late';
  }
  // A4: from the child's end to `up`'s end; an end not seen, after `up`'s end, or past the limit fails the row
  let childEnd: Timing = 'n/a';
  if (['E2', 'E3', 'E7', 'E9'].includes(last)) {
    const seen = childEnd_ as EndSeen | null;
    if (!seen) throw new Error(`${name}: the child's end was not seen`);
    // surely after `up`'s end: it was still not seen ended after `up` had ended
    if (seen.lastAlive > result.endedAtSec + 0.05) throw new Error(`${name}: the child's end was seen after up's end`);
    if (['E2', 'E3'].includes(last)) {
      // codex r3 P2-3: against the deadline handed to the child (the marks' dl), whose limit is read at dl + 3 at the
      // earliest; surely at or past it only when it was still not seen ended there
      const dl = ways.find((m) => m.name === last)?.dl ?? NaN;
      if (!Number.isInteger(dl)) throw new Error(`${name}: no deadline on ${last}'s mark: ${JSON.stringify(all)}`);
      if (seen.lastAlive >= dl + 3) throw new Error(`${name}: the child's end came at or past the earliest limit`);
    }
    // late only when `up` ended more than PROMPT_SEC after the first look that saw the child ended
    childEnd = result.endedAtSec - seen.firstEnded <= PROMPT_SEC ? 'prompt' : 'late';
  }
  // A5: the limit's window — `up`'s end on E4, the KILL's mark on E5・E6
  let ended: Ended = 'n/a';
  let limitToEnd: LimitToEnd = 'n/a';
  let limitWait: LimitWait = 'n/a';
  let stageBound: StageBound = 'n/a';
  if (through('E4', 'E5', 'E6')) {
    if (!(deadline > 0)) throw new Error(`${name}: the child's deadline was not read`);
    let at = result.endedAtSec;
    if (through('E5', 'E6')) {
      const way = through('E5') ? 'E5' : 'E6';
      const kill = all.find((m) => m.name === `${way}-kill`);
      const mark = ways.find((m) => m.name === way) as Mark;
      if (!kill || !Number.isFinite(kill.t) || !Number.isFinite(mark.t)) {
        throw new Error(`${name}: no time of ${way}-kill or ${way}: ${JSON.stringify(all)}`);
      }
      at = kill.t;
      // A9: the bound of the way, from the KILL (whole seconds made real where `sleep` takes no fraction)
      const childWait = plan.noFractionSleep ? STAGE_BOUND_SEC : CHILD_END_WAIT_SEC;
      const groupWait = plan.noFractionSleep ? STAGE_BOUND_SEC : GROUP_EMPTY_WAIT_SEC;
      const bound = childWait + (way === 'E6' ? groupWait : 0) + PROMPT_SEC;
      limitToEnd = result.endedAtSec - kill.t <= bound ? 'bounded' : 'unbounded';
      limitWait = mark.t - kill.t >= GROUP_EMPTY_WAIT_SEC ? 'from-2s' : 'under-2s';
      // A9 per stage: KILL → the end of the wait for the child, and (E6) that → the way's mark
      const reaped = all.find((m) => m.name === `${way}-reaped`);
      if (!reaped || !Number.isFinite(reaped.t)) throw new Error(`${name}: no time of ${way}-reaped: ${JSON.stringify(all)}`);
      const stages = way === 'E6' ? [reaped.t - kill.t, mark.t - reaped.t] : [reaped.t - kill.t];
      stageBound = stages.every((d) => d <= STAGE_BOUND_SEC) ? 'within' : 'over';
    }
    if (at < deadline) ended = 'early';
    else if (at > deadline + 2 + STOP_MARGIN_SEC) ended = 'late';
    else ended = 'in-window';
  }
  // A6: go at every mark of E1〜E6, at up_on_exit's start after a failure of the wait, and while the child was held
  let goKept: UpAckOutcome['goKept'] = 'n/a';
  if (through('E1', 'E2', 'E3', 'E4', 'E5', 'E6')) {
    const atMarks = ways.filter((m) => EXIT_NAMES.slice(0, 6).includes(m.name)).every((m) => m.go === 'present');
    const trap = all.find((m) => m.name === 'trap');
    const atTrap = ['E2', 'E3', 'E5', 'E6'].includes(last) ? trap?.go === 'present' : true;
    goKept = atMarks && atTrap && inWait.value !== 'lost' ? 'kept' : 'lost';
  }
  // A8: a drain of the group's number after the reap
  let drained: UpAckOutcome['drained'] = 'n/a';
  if (through('E5', 'E6')) {
    const log = path.join(root, 'drain.log');
    drained = fs.existsSync(log) && fs.readFileSync(log, 'utf8').trim() !== '' ? 'drained' : 'none';
  }
  // A12: a `.reached` of a stage the row did not name
  const named = new Set(plan.handoff.map((item) => item.slice(item.indexOf(':') + 1)));
  const stray = fs
    .readdirSync(pauseDir)
    .filter((f) => f.endsWith('.reached'))
    .map((f) => f.slice(0, -'.reached'.length))
    .filter((stage) => !named.has(stage))
    .sort();

  const outcome: UpAckOutcome = {
    exits,
    exit: result.status,
    stage: stageOf(result.stderr),
    status: readState().status ?? '(none)',
    server,
    withdrew: reached('child-withdrew'),
    lockDir: lockDirAfter,
    next: nextTaker(),
    ackToLeave,
    childEnd,
    ended,
    limitToEnd,
    limitWait,
    stageBound,
    goKept,
    drained,
    strayReached: stray.length > 0 ? stray.join(',') : 'none',
  };
  observed.push({ row: name, exits });
  // the stderr goes with a row that differs (the failure message of assertRow shows the observation only)
  const expected = upAckOracle(row);
  if (JSON.stringify(outcome) !== JSON.stringify(expected)) {
    process.stderr.write(`[up-ack-wait-4859] ${name} (envReadable ${FACTS.envReadable}): up's stderr:\n${result.stderr}\nmarks: ${JSON.stringify(all)}\n`);
  }
  return outcome;
}

describe.skipIf(!HAS_TOOLS)('run-server.sh up says the server started only after the child\'s receipt (#4859)', () => {
  defineTableTest<UpAckOutcome>({
    name: 'run-server.sh up: every way out of the after-go part × the atoms (#4859 T4, reinst-4858-r3)',
    axes: {
      row: {
        values: ROW_VALUES,
        neutral: 'ack',
        alike: [
          { value: 'ack-listen', reason: LISTEN_ALIKE },
          { value: 'go-late-short', reason: LATE_GO_ALIKE },
          { value: 'go-late-long', reason: LATE_GO_ALIKE },
        ],
      },
    },
    oracle: upAckOracle,
    run: upRow,
  });

  // The ways counted at run time (same-kind row 18): each of the 11 was passed by a row, and each row's are the oracle's.
  it('every way out (E1〜E10, OK) was passed by a row, and every row passed the ways the oracle names', (ctx) => {
    if (observed.length < ROW_VALUES.length) {
      ctx.skip();
      return;
    }
    const passed = new Set(observed.flatMap((o) => (o.exits === '-' || o.exits === 'n/a' ? [] : o.exits.split('>'))));
    expect(EXIT_NAMES.filter((n) => !passed.has(n))).toEqual([]);
    expect(observed.filter((o) => o.exits !== upAckOracle({ row: o.row }).exits)).toEqual([]);
  });
});

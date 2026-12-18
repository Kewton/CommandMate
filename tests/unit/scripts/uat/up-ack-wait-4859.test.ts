/**
 * Issue #4859 (K16, recommendation A): `run-server.sh up` waits for the child's receipt (`ack`) before it
 * says the server started.
 *
 * Before the fix `up` made `go`, read CM_DB_PATH from the child's environment (the waiting bash already
 * has it), removed `go` and `ack` and ended with 0 without waiting. A child whose first look at `go` came
 * after that found no `go` and no parent, withdrew (75) and never exec'd the server: `up` said the run was
 * up and there was no server (Linux, the fast machine; workspace/orchestration/bug-rca/k16-…).
 *
 * One table (tests/helpers/table-test) held to up-ack-wait-4859.oracle.ts, which imports neither src/ nor
 * scripts/: the child's behaviour × `--wait-listen`. Every row is a real `run-server.sh up` with a small
 * node server. The child is steered by the seams of lock_child_wait (verify-run.sh, read through
 * scripts/lib/machine-lock.sh), all named in CM_VERIFY_TEST_HANDOFF:
 *   - pause:child-first-go — the child stops before its first look at `go` until the test writes
 *     <dir>/child-first-go.go (T4-3's late look, T4-5's kill before the look, T4-6's child that never answers);
 *   - pause:acked — right after it made `ack` (T4-7: never let go, the child dies before the exec);
 *   - mark:child-withdrew — every row but ack-no-seams: the child says it withdrew;
 * and of `up` itself (r1):
 *   - pause:up-ack-wait — run-server.sh's wait, right after it read no `ack` (W3, codex P1-1);
 *   - pause:handoff-linked — lock_gen_seam in `up`'s hand-off before `go` (W2: the limit is the deadline the
 *     child was given, not one counted again after a slow hand-off).
 * The ack-fails row is CM_VERIFY_TEST_OBS_FAULT=handoff-ack=EIO (ack-fails-group-unknown adds group=EIO: after
 * `go` down's procedure keeps what it cannot show stopped, W4), the withdraws-first row handoff-signal=EEXIST with
 * a 1 s deadline (table D's `abort`, run-lock-machine-lock-4288.test.ts). In the ends-after-ack row `up` is held
 * after it read no `ack`; meanwhile the test makes the child's `ack` and kills the child, and waits until it has
 * ended (a zombie of `up`, or gone) — then `up` goes on: `ack` is there and the child has ended, the shape of
 * "made ack, then the exec failed" that a wait not reading `ack` again would call stage=ack (W3). acks-at-limit:
 * held the same way, the child takes the handover and the limit passes before `up` goes on (codex P1-1).
 * ack-no-seams passes no CM_VERIFY_TEST_* at all: nothing waits on a seam (W6). The server's environment is judged
 * only once CM_DB_PATH is seen in it (`ps eww`); unreadable throws.
 *
 * I3 is seen while `up` waits (W5): the same `go` (dev:ino) is there from the child's pause until its late look
 * (T4-3) and until deadline + 2 s in outlives (`goKept`); the T4-3 child then exec'd the server and did not
 * withdraw (N3). The rows whose child ends (ack-fails, dies-before-ack) see `up` end promptly (`ended: prompt`),
 * not at the limit (the mutation rs-ended-false).
 *
 * Known limits: dies-after-ack × 0 (S2, the PM's approval) reads the held bash's CM_DB_PATH; macOS's SIP hides
 * /bin/bash's environment from `ps eww`. Whether it can be read is probed once outside the table (probeMachine)
 * and handed to the oracle (setMachineFacts): readable → 0 and `up`; unreadable → 1 and `failed-server-left`. W2's slow
 * hand-off is 3.5 s against a 4 s deadline: a limit counted again ends ≥ 1 s past the window.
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
import { afterEach, beforeEach, describe, expect } from 'vitest';

import { defineTableTest, type TableRow } from '../../../helpers/table-test';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS } from '@tests/helpers/real-shell-budget';
import { removeTempDir } from '@tests/helpers/temp-dir';
import {
  ACK_AT_LIMIT_ALIKE,
  CHILD_VALUES,
  NO_SEAMS_ALIKE,
  WAIT_LISTEN_VALUES,
  upAckOracle,
  type Ended,
  setMachineFacts,
  type MachineFacts,
  type Server,
  type Stage,
  type UpAckOutcome,
} from './up-ack-wait-4859.oracle';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const RUN_SERVER = path.join(REPO_ROOT, 'scripts/uat/run-server.sh');
const RUN_LOCK_SH = path.join(REPO_ROOT, 'scripts/uat/run-lock.sh');

/**
 * The machine's fact for the oracle (r2), probed once outside the table: a waiting `/bin/bash` (as the held child,
 * before its exec) is started with a known CM_DB_PATH and `ps eww` is asked for its environment. Never skips: both
 * answers have their expectation.
 */
function probeMachine(): MachineFacts {
  const known = `/cm-probe-${process.pid}/uat.db`;
  const script = `/bin/bash -c 'while :; do sleep 0.05; done' & p=$!; sleep 0.3; ps eww -o command= -p "$p"; kill "$p" 2>/dev/null; wait "$p" 2>/dev/null; exit 0`;
  const out = spawnSync('bash', ['-c', script], {
    env: { ...process.env, CM_DB_PATH: known },
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (out.status !== 0 || !out.stdout.includes('while :')) {
    throw new Error(`the probe of ps eww did not see its waiting bash: status ${out.status} ${out.stdout} ${out.stderr}`);
  }
  return { envReadable: out.stdout.includes(`CM_DB_PATH=${known}`) };
}
const FACTS: MachineFacts = probeMachine();
setMachineFacts(FACTS);

const has = (command: string): boolean =>
  spawnSync('sh', ['-c', `command -v ${command}`], { encoding: 'utf8' }).status === 0;
const HAS_TOOLS = has('tmux') && has('lsof');

/** The child's handover deadline in these rows (CM_VERIFY_TEST_HANDOFF_WAIT_SEC): short, so T4-6 ends soon. */
const WAIT_SEC = 4;
/**
 * How long after its deadline + 2 s a given-up `up` may still take to stop the child's group and end (r1: at most
 * 2 s). The limit is `date +%s` > deadline + 2, so it is read at deadline + 3 at the earliest: up has ~1 s to stop.
 */
const STOP_MARGIN_SEC = 2;
/** How long `up` holds its hand-off before `go` in the outlives-slow-handoff row (W2): less than WAIT_SEC. */
const SLOW_HANDOFF_MS = 3_500;
/**
 * A child that ends lets `up` end within this many seconds of the child's end, its clean-up included (the rows whose
 * child ends: `prompt`). A `up` that reads only the limit (the mutation rs-ended-false) ends at the child's deadline + 3
 * at the earliest: ≥ 5 s after a child that ends at once.
 */
const PROMPT_SEC = 3;
/** How long the server pid is watched after `up` ended (S5: the exec is waited for, not read once). */
const WATCH_MS = 5_000;

const LISTEN_JS = `
const net = require('net');
const port = Number(process.env.CM_PORT || 0);
const server = net.createServer((s) => s.end());
server.listen(port, '127.0.0.1');
setInterval(() => {}, 1 << 30);
`;

let root = '';
let runDir = '';
let lockDir = '';
let pauseDir = '';
let listenJs = '';
const ups: ChildProcess[] = [];

beforeEach(() => {
  // Short: a socket path under it must stay within macOS's 104 bytes.
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'u'));
  runDir = path.join(root, 'run');
  lockDir = path.join(root, 'lock');
  pauseDir = path.join(root, 'pause');
  listenJs = path.join(root, 'listen.js');
  fs.writeFileSync(listenJs, LISTEN_JS);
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

afterEach(() => {
  for (const up of ups.splice(0)) if (up.pid) killHard(up.pid, false);
  if (root && fs.existsSync(root)) {
    // a paused child would wait for ever: let it go before its group is killed
    if (fs.existsSync(pauseDir)) {
      for (const stage of ['child-first-go', 'acked', 'up-ack-wait', 'handoff-linked']) {
        fs.writeFileSync(path.join(pauseDir, `${stage}.go`), '');
      }
    }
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
    await sleep(50);
  }
  return check();
}

interface UpRun {
  proc: ChildProcess;
  done: Promise<{ status: number; stderr: string; endedAtSec: number }>;
  exited: () => boolean;
}

/** A real `run-server.sh up`, not waited for: the row steers its child while it runs. */
function startUp(port: number, waitListen: string, extra: Record<string, string>): UpRun {
  const env = baseEnv(extra);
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
  return { proc, done, exited: () => exited };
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
    throw new Error(`ps eww cannot show the server's environment (no CM_DB_PATH=${runDir}/…): ${raw.slice(0, 300)}`);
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
async function watchServer(pid: number): Promise<Server> {
  const end = Date.now() + WATCH_MS;
  for (;;) {
    if (!alive(pid)) return 'gone';
    // the waiting bash carries the entry in its own argv (`cm-uat-child … -- node <entry>`): exec'd is the entry without it
    const args = processArgs(pid);
    if (args.includes(listenJs) && !args.includes('cm-uat-child')) return hasSeamInEnv(pid) ? 'exec-with-seams' : 'exec';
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

/** The child as the row wants it, before `up` is started. */
function seamsOf(child: string): Record<string, string> {
  // W6: the row with no seam's variable at all (no dir, no stage, no fault, the default deadline)
  if (child === 'ack-no-seams') return {};
  const handoff = ['mark:child-withdrew'];
  const extra: Record<string, string> = {
    CM_VERIFY_TEST_HANDOFF_DIR: pauseDir,
    CM_VERIFY_TEST_HANDOFF_WAIT_SEC: String(WAIT_SEC),
  };
  switch (child) {
    case 'go-late-short':
    case 'go-late-long':
    case 'dies-before-ack':
    case 'outlives':
      handoff.push('pause:child-first-go');
      break;
    case 'ends-after-ack':
    case 'acks-at-limit':
      // `up` held after it read no ack (pause:up-ack-wait, run-server.sh's wait), the child before its first look
      handoff.push('pause:child-first-go', 'pause:up-ack-wait');
      break;
    case 'outlives-slow-handoff':
      // `up` held in its hand-off before `go` (lock_gen_seam handoff-linked, the hand-off's record)
      handoff.push('pause:child-first-go', 'pause:handoff-linked');
      break;
    case 'ack-fails-group-unknown':
      // every `group` observation (down's procedure's look at the dead server's group) unreadable
      extra.CM_VERIFY_TEST_OBS_FAULT = 'handoff-ack=EIO group=EIO';
      break;
    case 'dies-after-ack':
      handoff.push('pause:acked');
      break;
    case 'ack-fails':
      extra.CM_VERIFY_TEST_OBS_FAULT = 'handoff-ack=EIO';
      break;
    case 'withdraws-first':
      // table D's abort: up's own mkdir go reads EEXIST, the child's 1 s deadline passes and it makes go itself
      extra.CM_VERIFY_TEST_OBS_FAULT = 'handoff-signal=EEXIST';
      extra.CM_VERIFY_TEST_HANDOFF_WAIT_SEC = '1';
      break;
    default:
      break;
  }
  extra.CM_VERIFY_TEST_HANDOFF = handoff.join(',');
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

async function upRow(row: TableRow): Promise<UpAckOutcome> {
  const child = row.child as string;
  const waitListen = row.waitListen as string;
  const up = startUp(await freePort(), waitListen, seamsOf(child));
  let deadline = 0;
  let childEndSec = 0;
  let goKept: UpAckOutcome['goKept'] = 'n/a';
  /** W5 (I3): the same `go` is there from the child's pause until `at` — read while `up` waits. */
  const keepsGo = async (atMs: number): Promise<void> => {
    await afterGo(up);
    const first = goId();
    await sleep(atMs - Date.now());
    const now = goId();
    goKept = first !== '' && first === now && !up.exited() ? 'kept' : 'lost';
  };

  switch (child) {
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
      killHard(pid, true);
      childEndSec = Date.now() / 1000;
      break;
    }
    case 'outlives': {
      const pid = await pausedChild(up, 'child-first-go');
      deadline = childDeadline(pid);
      // the limit is read at deadline + 3 at the earliest: at deadline + 2 `up` is still waiting with `go` kept
      await keepsGo((deadline + 2) * 1000);
      break;
    }
    case 'outlives-slow-handoff': {
      const ok = await waitFor(() => reached('handoff-linked') || up.exited());
      if (!ok || !reached('handoff-linked')) throw new Error(`up never reached pause:handoff-linked (up exited: ${up.exited()})`);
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
      const ok = await waitFor(() => reached('up-ack-wait') || up.exited());
      if (!ok || !reached('up-ack-wait')) throw new Error(`up never reached pause:up-ack-wait (up exited: ${up.exited()})`);
      const ack = path.join(runDir, `handoff-${readState().run_id}.ack`);
      if (child === 'ends-after-ack') {
        fs.mkdirSync(ack, { recursive: true });
        killHard(pid, true);
        if (!(await waitFor(() => endedOrZombie(pid)))) throw new Error(`the child ${pid} did not end after KILL`);
      } else {
        release('child-first-go');
        const took = await waitFor(() => fs.existsSync(ack) && !processArgs(pid).includes('cm-uat-child'));
        if (!took) throw new Error(`the child ${pid} did not make ack and exec (args: ${processArgs(pid)})`);
        // past the limit for certain: `date +%s` > deadline + 2
        await sleep((deadline + 3) * 1000 + 200 - Date.now());
      }
      release('up-ack-wait');
      break;
    }
    case 'ack-fails': {
      // the child ends on its own right after `go` (its ack refused): its end is seen as a zombie of `up` or gone
      const ok = await waitFor(() => Number(readState().server_pid) > 0 || up.exited());
      const pid = Number(readState().server_pid);
      if (ok && pid > 0) await waitFor(() => endedOrZombie(pid));
      childEndSec = Date.now() / 1000;
      break;
    }
    case 'dies-after-ack': {
      // T4-7: the child is held right after its ack and never let go: it dies before the exec. With --wait-listen 0
      // it is killed once `up` has ended (the known limit), with 30 at once.
      const pid = await pausedChild(up, 'acked');
      if (waitListen === '0') await up.done;
      killHard(pid, true);
      break;
    }
    default:
      break;
  }

  const result = await up.done;
  const lockDirAfter = fs.existsSync(lockDir) ? 'present' : 'absent';
  const server = await watchServer(Number(readState().server_pid));
  let ended: Ended = 'n/a';
  if (child === 'outlives' || child === 'outlives-slow-handoff') {
    if (result.endedAtSec < deadline) ended = 'early';
    else if (result.endedAtSec > deadline + 2 + STOP_MARGIN_SEC) ended = 'late';
    else ended = 'in-window';
  } else if (child === 'dies-before-ack' || child === 'ack-fails') {
    // the rows whose child ends: `up` ends within PROMPT_SEC of the child's end (the kill, or its own end seen) —
    // long before the limit
    ended = result.endedAtSec - childEndSec <= PROMPT_SEC ? 'prompt' : 'late';
  }
  const outcome: UpAckOutcome = {
    exit: result.status,
    stage: stageOf(result.stderr),
    status: readState().status ?? '(none)',
    server,
    withdrew: reached('child-withdrew'),
    lockDir: lockDirAfter,
    next: nextTaker(),
    ended,
    goKept,
  };
  // the stderr goes with a row that differs (the failure message of assertRow shows the observation only)
  const expected = upAckOracle(row);
  if (JSON.stringify(outcome) !== JSON.stringify(expected)) {
    process.stderr.write(`[up-ack-wait-4859] ${child} × ${waitListen} (envReadable ${FACTS.envReadable}): up's stderr:\n${result.stderr}\n`);
  }
  return outcome;
}

describe.skipIf(!HAS_TOOLS)('run-server.sh up says the server started only after the child\'s receipt (#4859)', () => {
  defineTableTest<UpAckOutcome>({
    name: 'run-server.sh up: the child × --wait-listen → exit / stage / status / server / lock (#4859 T4)',
    axes: {
      child: {
        values: CHILD_VALUES,
        neutral: 'ack',
        alike: [
          { value: 'acks-at-limit', reason: ACK_AT_LIMIT_ALIKE },
          { value: 'ack-no-seams', reason: NO_SEAMS_ALIKE },
        ],
      },
      waitListen: { values: WAIT_LISTEN_VALUES, neutral: '0' },
    },
    oracle: upAckOracle,
    run: upRow,
  });
});

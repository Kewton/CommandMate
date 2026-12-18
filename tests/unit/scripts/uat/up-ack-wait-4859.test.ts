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
 *   - pause:acked — right after it made `ack` (T4-7);
 *   - mark:child-withdrew — every row: the child says it withdrew.
 * The ack-fails row is CM_VERIFY_TEST_OBS_FAULT=handoff-ack=EIO, the withdraws-first row
 * handoff-signal=EEXIST with a 1 s deadline (table D's `abort`, run-lock-machine-lock-4288.test.ts). In the
 * ends-after-ack row the test makes the child's `ack` itself (the child is paused before its look) and then
 * kills the child: `ack` is there and the child has ended when `up` looks — the shape of "made ack, then the
 * exec failed" that a wait reading the child's end before `ack` would call stage=ack (W3).
 *
 * I3 is seen in the T4-3 rows: the child exec'd the server and did not withdraw — it found `go` after its
 * late look (N3).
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
  CHILD_VALUES,
  LATE_GO_ALIKE,
  WAIT_LISTEN_VALUES,
  upAckOracle,
  type Ended,
  type Server,
  type Stage,
  type UpAckOutcome,
} from './up-ack-wait-4859.oracle';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const RUN_SERVER = path.join(REPO_ROOT, 'scripts/uat/run-server.sh');
const RUN_LOCK_SH = path.join(REPO_ROOT, 'scripts/uat/run-lock.sh');

const has = (command: string): boolean =>
  spawnSync('sh', ['-c', `command -v ${command}`], { encoding: 'utf8' }).status === 0;
const HAS_TOOLS = has('tmux') && has('lsof');

/** The child's handover deadline in these rows (CM_VERIFY_TEST_HANDOFF_WAIT_SEC): short, so T4-6 ends soon. */
const WAIT_SEC = 4;
/** How long after its deadline + 2 s a given-up `up` may still take to stop the child's group and end. */
const STOP_MARGIN_SEC = 6;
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
      for (const stage of ['child-first-go', 'acked']) fs.writeFileSync(path.join(pauseDir, `${stage}.go`), '');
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
function hasSeamInEnv(pid: number): boolean {
  return spawnSync('ps', ['eww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout.includes('CM_VERIFY_TEST_');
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
    case 'ends-after-ack':
      handoff.push('pause:child-first-go');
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

  switch (child) {
    case 'go-late-short': {
      await pausedChild(up, 'child-first-go');
      await sleep(300);
      release('child-first-go');
      break;
    }
    case 'go-late-long': {
      const pid = await pausedChild(up, 'child-first-go');
      deadline = childDeadline(pid);
      await sleep((deadline - 1) * 1000 - Date.now());
      release('child-first-go');
      break;
    }
    case 'dies-before-ack': {
      const pid = await pausedChild(up, 'child-first-go');
      await afterGo(up);
      killHard(pid, true);
      break;
    }
    case 'outlives': {
      const pid = await pausedChild(up, 'child-first-go');
      deadline = childDeadline(pid);
      break;
    }
    case 'ends-after-ack': {
      const pid = await pausedChild(up, 'child-first-go');
      await afterGo(up);
      fs.mkdirSync(path.join(runDir, `handoff-${readState().run_id}.ack`), { recursive: true });
      killHard(pid, true);
      break;
    }
    case 'dies-after-ack': {
      const pid = await pausedChild(up, 'acked');
      if (waitListen === '0') {
        // up ends without watching past ack. On macOS the waiting bash's environment cannot be read (SIP hides
        // /bin/bash's), so up's CM_DB_PATH read waits for the exec'd server: the pause is let go for it, and
        // the server is killed once up has ended — on both systems, a server that died after up said `up`.
        release('acked');
        await up.done;
      }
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
  if (child === 'outlives') {
    if (result.endedAtSec < deadline) ended = 'early';
    else if (result.endedAtSec > deadline + 2 + STOP_MARGIN_SEC) ended = 'late';
    else ended = 'in-window';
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
  };
  // the stderr goes with a row that differs (the failure message of assertRow shows the observation only)
  const expected = upAckOracle(row);
  if (JSON.stringify(outcome) !== JSON.stringify(expected)) {
    process.stderr.write(`[up-ack-wait-4859] ${child} × ${waitListen}: up's stderr:\n${result.stderr}\n`);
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
          { value: 'go-late-short', reason: LATE_GO_ALIKE },
          { value: 'go-late-long', reason: LATE_GO_ALIKE },
        ],
      },
      waitListen: { values: WAIT_LISTEN_VALUES, neutral: '0' },
    },
    oracle: upAckOracle,
    run: upRow,
  });
});

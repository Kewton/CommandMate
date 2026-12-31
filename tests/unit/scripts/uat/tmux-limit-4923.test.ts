/**
 * Issue #4923: `run-server.sh` and `product/lib.sh` do not wait for tmux without end.
 *
 * Before the fix every tmux call was waited for as long as it took, so a tmux that did not answer held `up`, `down`,
 * `cleanup` and the daily check's reclaim; the wait for CM_DB_PATH counted 50 reads, which a slow `ps` stretched.
 *
 * One table (tests/helpers/table-test), the site of a call × what that tmux does, held to tmux-limit-4923.oracle.ts.
 * Every row runs the real script. A stand-in for tmux is first on PATH (in this test's dir): for the row's command and
 * socket it is slow, fails or never answers; every other call is the real tmux's. A call that never answers writes its
 * pid down and becomes a sleep of 60 s under the name `stand-in-tmux -S <socket> <command>`, with whatever stdin /
 * stdout / stderr the script gave it, so a script that hands it the caller's pipes is seen by the pipes not closing. A command that does not end by itself is ended by this test
 * after CUT_MS and reads as `cut`.
 *
 * Safety: CM_UAT_SOCK_BASE, CM_RUN_LOCK_DIR, HOME and CODEX_HOME are inside this test's temporary directory; tmux
 * always with `-S` on a socket in it; the ports are free ones of 127.0.0.1. afterEach ends only what this test started:
 * the commands it spawned, the stand-ins that wrote their pid down, the servers on its sockets.
 *
 * The rows that start something are skipped where tmux or lsof is absent (as up-ack-wait-4859).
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
import { deadPid } from '@tests/helpers/dead-pid';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS, assertSubprocessCompleted } from '@tests/helpers/real-shell-budget';
import { removeTempDir } from '@tests/helpers/temp-dir';
import {
  answeredNext,
  AWAIT_ROWS,
  BARE_EXPECTED,
  CALLS_PER_FILE,
  DB_EXPECTED,
  DB_MAX_SEC,
  DB_MIN_SEC,
  DB_ROWS,
  FOLLOW_EXPECTED,
  HANG_LIMIT_SEC,
  JUMP_EXPECTED,
  LEFT_BY,
  limitOracle,
  RECLAIMS,
  SITES,
  TERM_CALLS,
  TERM_EXPECTED,
  TMUXES,
  unansweredTwice,
  UNWRITABLE_EXPECTED,
  WRITTEN,
  WRITTEN_EXPECTED,
  type DbOutcome,
  type FollowOutcome,
  type LedgerRow,
  type LimitOutcome,
  type ReclaimOutcome,
  type Site,
  type TermOutcome,
  type Tmux,
} from './tmux-limit-4923.oracle';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const RUN_SERVER = path.join(REPO_ROOT, 'scripts/uat/run-server.sh');
const LIB_SH = path.join(REPO_ROOT, 'scripts/agent-health/product/lib.sh');

const pathOf = (command: string): string =>
  spawnSync('sh', ['-c', `command -v ${command}`], { encoding: 'utf8' }).stdout.trim();
const REAL_TMUX = pathOf('tmux');
const HAS_TOOLS = REAL_TMUX !== '' && pathOf('lsof') !== '';

/** A command this test ends after this long reads as `cut`. */
const CUT_MS = 20_000;
/** A command that ends by itself ends within this (two waits of 2 s and the rest of `up`). */
const END_SEC = 18;
/** How long after a command ended its pipes may take to close. */
const PIPE_MS = 3_000;
const SLOW_LIMIT_SEC = 3;

const LISTEN_JS = `require('net').createServer((s) => s.end()).listen(Number(process.env.CM_PORT), '127.0.0.1');\n`;
const IDLE_JS = `setInterval(() => {}, 1 << 30);\n`;
const EXIT_JS = `process.exit(1);\n`;

let root = '';
let runDir = '';
let markDir = '';
/** The pids of the stand-ins that never answer, and of the tmux servers this test made. */
let hungFile = '';
let serversFile = '';
const started: ChildProcess[] = [];

beforeEach(() => {
  // Short: a socket path under it must stay within macOS's 104 bytes.
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'L'));
  runDir = path.join(root, 'run');
  markDir = path.join(root, 'mark');
  hungFile = path.join(root, 'hung');
  serversFile = path.join(root, 'servers');
  for (const dir of ['run', 'mark', 'codex', 'home', 'bin', 'slowbin', 'psbin']) fs.mkdirSync(path.join(root, dir));
  fs.writeFileSync(path.join(root, 'listen.js'), LISTEN_JS);
  fs.writeFileSync(path.join(root, 'idle.js'), IDLE_JS);
  fs.writeFileSync(path.join(root, 'exit.js'), EXIT_JS);
  writeStandIns();
});

const readLines = (file: string): string[] =>
  fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];

/** SIGKILL to <pid> only while ps still shows it as what this test made (<like> in its command). */
function killOwn(pid: number, like: string): void {
  if (!(pid > 1)) return;
  const command = spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout;
  if (!command.includes(like)) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // ended meanwhile
  }
}

function socketDirs(): string[] {
  return fs.readdirSync(root).filter((name) => name.startsWith('cmuat-'));
}

afterEach(() => {
  if (!root || !fs.existsSync(root)) return;
  for (const proc of started.splice(0)) {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    proc.stdout?.destroy();
    proc.stderr?.destroy();
  }
  for (const pid of readLines(hungFile)) killOwn(Number(pid), root);
  for (const name of socketDirs()) {
    const sock = path.join(root, name, 'tmux.sock');
    spawnSync(REAL_TMUX, ['-S', sock, 'kill-server'], { stdio: 'ignore' });
  }
  // A server whose socket was removed under it (a script that removes too much) is still one of this test's.
  for (const pid of readLines(serversFile)) killOwn(Number(pid), root);
  killOwn(Number(stateOf(runDir).server_pid), root);
  removeTempDir(root);
});

function writeStandIns(): void {
  const tmux = `#!/bin/bash
# -S <sock> <command> …
sock=$2
cmd=$3
mode=
case "$cmd" in "\${FAKE_CMD:-none}"-*) case "$sock" in *"\${FAKE_SOCK:-}"*) mode=\${FAKE_MODE:-} ;; esac ;; esac
run_real() {
    '${REAL_TMUX}' "$@"
    rc=$?
    if [ "$cmd" = new-session ]; then '${REAL_TMUX}' -S "$sock" display-message -p '#{pid}' >>'${serversFile}' 2>/dev/null; fi
    return $rc
}
case "$mode" in
    hang | hang-bare | hang-unwritable)
        # hang-bare: a new-session that makes no server and no socket. hang-unwritable: nothing can be written where the
        # script writes down a client it left.
        if [ "$mode" != hang-bare ] && [ "$cmd" = new-session ]; then run_real "$@" </dev/null >/dev/null 2>&1; fi
        if [ "$mode" = hang-unwritable ]; then mkdir "\${sock%/*}/tmux.unfinished"; fi
        echo $$ >>'${hungFile}'
        exec -a "stand-in-tmux -S $sock $cmd" /bin/sleep 60
        ;;
    slow)
        /bin/sleep 1
        ;;
    fails)
        case "$cmd" in kill-*) run_real "$@" ;; esac
        echo "fake-tmux: $cmd failed" >&2
        exit 1
        ;;
    fails-after)
        run_real "$@"
        exit 1
        ;;
esac
run_real "$@"
`;
  fs.writeFileSync(path.join(root, 'bin', 'tmux'), tmux, { mode: 0o755 });
  // Only in the rows that hang: a wait that counts its sleeps is then late, one that reads the clock is not.
  const sleepStandIn = `#!/bin/sh\ncase "$1" in 0.*) exec /bin/sleep 0.6 ;; esac\nexec /bin/sleep "$@"\n`;
  fs.writeFileSync(path.join(root, 'slowbin', 'sleep'), sleepStandIn, { mode: 0o755 });
}

/** A `ps` whose read of a process's environment takes <sec>. */
function slowPs(sec: number): string {
  const real = pathOf('ps');
  fs.writeFileSync(path.join(root, 'psbin', 'ps'), `#!/bin/sh\ncase "$1" in eww) /bin/sleep ${sec} ;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
  return path.join(root, 'psbin');
}

function envOf(extra: Record<string, string> = {}, pathFirst: string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ['TMUX', 'TMUX_PANE', 'CM_RUN_LOCK_TOKEN', 'TMPDIR']) delete env[key];
  for (const key of Object.keys(env)) {
    if (key.startsWith('CM_VERIFY_TEST_') || key.startsWith('CM_UAT_') || key.startsWith('FAKE_')) delete env[key];
  }
  return Object.assign(env, {
    PATH: [...pathFirst, path.join(root, 'bin'), process.env.PATH ?? '/usr/bin:/bin'].join(':'),
    HOME: path.join(root, 'home'),
    CODEX_HOME: path.join(root, 'codex'),
    CM_RUN_LOCK_DIR: path.join(root, 'lock'),
    CM_UAT_SOCK_BASE: root,
    CM_UAT_SERVER_ENTRY: path.join(root, 'listen.js'),
    ...extra,
  });
}

/** The environment of the command under test: the row's behaviour for <cmd>-* on a socket holding <sockLike>. */
function rowEnv(tmux: Tmux, cmd: string, sockLike = '', extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const limit: Record<string, string> =
    tmux === 'hang' ? { CM_UAT_TMUX_LIMIT_SEC: String(HANG_LIMIT_SEC) } : tmux === 'slow' ? { CM_UAT_TMUX_LIMIT_SEC: String(SLOW_LIMIT_SEC) } : {};
  const behaviour: Record<string, string> = tmux === 'normal' ? {} : { FAKE_MODE: tmux, FAKE_CMD: cmd, FAKE_SOCK: sockLike };
  return envOf({ ...limit, ...behaviour, ...extra }, tmux === 'hang' ? [path.join(root, 'slowbin')] : []);
}

interface Ran {
  exit: number | 'cut';
  stdout: string;
  stderr: string;
  pipes: 'closed' | 'held';
  sec: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** `bash <argv>` with both outputs through pipes. */
function start(argv: string[], env: NodeJS.ProcessEnv): { proc: ChildProcess; done: Promise<Ran> } {
  const t0 = Date.now();
  const proc = spawn('bash', argv, { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  started.push(proc);
  let stdout = '';
  let stderr = '';
  proc.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  proc.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  let closed = false;
  const whenClosed = new Promise<void>((resolve) => {
    proc.once('close', () => {
      closed = true;
      resolve();
    });
  });
  const done = new Promise<Ran>((resolve) => {
    let cut = false;
    const timer = setTimeout(() => {
      cut = true;
      proc.kill('SIGKILL');
    }, CUT_MS);
    proc.once('exit', (code) => {
      clearTimeout(timer);
      const sec = (Date.now() - t0) / 1000;
      void Promise.race([whenClosed, sleep(PIPE_MS)]).then(() => {
        resolve({ exit: cut ? 'cut' : (code ?? -1), stdout, stderr, pipes: closed ? 'closed' : 'held', sec });
      });
    });
  });
  return { proc, done };
}

const runScript = (args: string[], env: NodeJS.ProcessEnv): Promise<Ran> => start([RUN_SERVER, ...args], env).done;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

const upArgs = async (dir = runDir): Promise<string[]> => ['up', '--port', String(await freePort()), '--run-dir', dir];

function stateOf(dir: string): Record<string, string> {
  return Object.fromEntries(readLines(path.join(dir, 'uat-run.state')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}

/** A real tmux server on <sockDir>/tmux.sock, started by this test. */
function startTmux(sockDir: string): void {
  const sock = path.join(sockDir, 'tmux.sock');
  const env = { ...process.env };
  delete env.TMUX;
  const made = spawnSync(REAL_TMUX, ['-S', sock, 'new-session', '-d', '-s', 'keepalive', 'sleep 600'], {
    env,
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
  assertSubprocessCompleted(made, 'tmux new-session');
  expect(made.status, made.stderr).toBe(0);
  const pid = spawnSync(REAL_TMUX, ['-S', sock, 'display-message', '-p', '#{pid}'], { env, encoding: 'utf8' }).stdout;
  fs.appendFileSync(serversFile, pid);
}

const answers = (sockDir: string): LimitOutcome['tmux'] =>
  sockDir !== '' &&
  fs.existsSync(path.join(sockDir, 'tmux.sock')) &&
  spawnSync(REAL_TMUX, ['-S', path.join(sockDir, 'tmux.sock'), 'has-session', '-t', '=keepalive'], { stdio: 'ignore', timeout: 10_000 }).status === 0
    ? 'answers'
    : 'gone';

const lockState = (): 'held' | 'free' => (fs.existsSync(path.join(root, 'lock', 'owner')) ? 'held' : 'free');

/** A socket directory with its tmux server and the state it points to, as an earlier run left them. */
function craft(id: string, state: Record<string, string>): { sockDir: string; leftRunDir: string } {
  const leftRunDir = path.join(root, `left-${id}`);
  const sockDir = path.join(root, `cmuat-4923-261205000000-${id}`);
  fs.mkdirSync(leftRunDir);
  fs.mkdirSync(sockDir, { mode: 0o700 });
  fs.writeFileSync(path.join(sockDir, 'run-dir'), `${leftRunDir}\n`);
  const fields = { run_id: `261205000000-${id}`, port: '4923', run_dir: leftRunDir, sock_dir: sockDir, status: 'up', ...state };
  fs.writeFileSync(path.join(leftRunDir, 'uat-run.state'), Object.entries(fields).map(([key, value]) => `${key}=${value}\n`).join(''));
  startTmux(sockDir);
  return { sockDir, leftRunDir };
}

/** Lines that say a call on <sockDir>'s socket did not answer; -1 when one lacks the pid, the socket or the way by hand. */
function toldOf(stderr: string, sockDir: string): number {
  const lines = stderr.split('\n').filter((line) => line.includes('did not answer'));
  const sock = path.join(sockDir, 'tmux.sock');
  const pids = readLines(hungFile);
  const whole = lines.every(
    (line) =>
      line.includes(`did not answer in ${HANG_LIMIT_SEC} s`) &&
      pids.some((pid) => new RegExp(`pid ${pid}(?![0-9])`).test(line)) &&
      line.includes('by hand') &&
      line.includes(`tmux -S ${sock} kill-server; rm -rf ${sockDir}`),
  );
  return whole ? lines.length : -1;
}

/** One row's command: what it ran to and where to look. */
interface Scene {
  ran: Ran;
  sockDir: string;
  /** The run dir whose `status` is read ('' for lib.sh). */
  stateDir: string;
  other?: LimitOutcome['other'];
  row?: LedgerRow;
}

const SCENES: Record<Site, (tmux: Tmux) => Promise<Scene>> = {
  'up-new': (tmux) => upScene(tmux, 'new', 'listen.js'),
  'up-display': (tmux) => upScene(tmux, 'display', 'listen.js'),
  'up-after': (tmux) => upScene(tmux, 'kill', 'exit.js'),
  'up-leftover': async (tmux) => {
    const left = craft('000a', { server_pid: String(deadPid()) });
    const ran = await runScript(await upArgs(), rowEnv(tmux, 'kill', path.basename(left.sockDir)));
    return { ran, sockDir: left.sockDir, stateDir: left.leftRunDir };
  },
  cleanup: async (tmux) => {
    const left = craft('000a', { server_pid: String(deadPid()) });
    const second = craft('000b', { server_pid: String(deadPid()) });
    const ran = await runScript(['cleanup'], rowEnv(tmux, 'kill', path.basename(left.sockDir)));
    const cleaned = !fs.existsSync(second.sockDir) && stateOf(second.leftRunDir).status === 'cleaned';
    return { ran, sockDir: left.sockDir, stateDir: left.leftRunDir, other: cleaned ? 'cleaned' : 'left' };
  },
  down: async (tmux) => {
    const up = await runScript(await upArgs(), envOf());
    expect(up.exit, up.stderr).toBe(0);
    const sockDir = stateOf(runDir).sock_dir;
    const ran = await runScript(['down', '--run-dir', runDir], rowEnv(tmux, 'kill'));
    return { ran, sockDir, stateDir: runDir };
  },
  'down-refused': async (tmux) => {
    // A live process of this test's with no CM_DB_PATH of the run: `down` refuses to stop it.
    const idle = spawn(process.execPath, [path.join(root, 'idle.js')], { stdio: 'ignore' });
    started.push(idle);
    const left = craft('000a', { server_pid: String(idle.pid) });
    const ran = await runScript(['down', '--run-dir', left.leftRunDir], rowEnv(tmux, 'kill'));
    expect(idle.exitCode === null && idle.signalCode === null, 'the process down refused to stop').toBe(true);
    return { ran, sockDir: left.sockDir, stateDir: left.leftRunDir };
  },
  'reclaim-acquired': (tmux) => reclaimScene(tmux, true),
  'reclaim-planned': (tmux) => reclaimScene(tmux, false),
};

async function upScene(tmux: Tmux, cmd: string, entry: string): Promise<Scene> {
  const ran = await runScript(await upArgs(), rowEnv(tmux, cmd, '', { CM_UAT_SERVER_ENTRY: path.join(root, entry) }));
  return { ran, sockDir: stateOf(runDir).sock_dir ?? '', stateDir: runDir };
}

/** `reclaim_ledger` over a ledger with one tmux resource, planned or acquired. */
async function reclaimScene(tmux: Tmux, acquired: boolean): Promise<Scene> {
  const sockDir = path.join(root, 'cmuat-4923-261205000000-000a');
  const sock = path.join(sockDir, 'tmux.sock');
  const ledger = path.join(root, 'ledger.json');
  fs.mkdirSync(sockDir, { mode: 0o700 });
  fs.writeFileSync(path.join(sockDir, 'run-dir'), `${runDir}\n`);
  startTmux(sockDir);
  const script = [
    'set -u',
    '. "$1"',
    'ledger init "$2" run 2026-01-01 "$3"',
    'ledger plan "$2" tmux tmux "run_dir=$3"',
    ...(acquired ? ['ledger acquire "$2" tmux "sock=$4"'] : []),
    'reclaim_ledger "$2"',
  ].join('\n');
  const ran = await start(['-c', script, 'reclaim', LIB_SH, ledger, runDir, sock], rowEnv(tmux, 'kill')).done;
  const [item] = (JSON.parse(fs.readFileSync(ledger, 'utf8')) as { resources: LedgerRow[] }).resources;
  const named = (text: string): string => text.split(sock).join('<sock>').split(runDir).join('<run_dir>');
  const row = Object.fromEntries(Object.entries(item).map(([key, value]) => [key, named(value)])) as unknown as LedgerRow;
  return { ran, sockDir, stateDir: '', row };
}

async function limitRow(table: TableRow): Promise<LimitOutcome> {
  const site = table.site as Site;
  const tmux = table.tmux as Tmux;
  const { ran, sockDir, stateDir, other, row } = await SCENES[site](tmux);
  const outcome: LimitOutcome = {
    exit: ran.exit,
    intime: ran.exit !== 'cut' && ran.sec <= END_SEC,
    pipes: ran.pipes,
    dir: sockDir !== '' && fs.existsSync(sockDir) ? 'kept' : 'gone',
    tmux: answers(sockDir),
    status: stateDir === '' ? '' : (stateOf(stateDir).status ?? ''),
    lock: lockState(),
    told: toldOf(ran.stderr, sockDir),
    tmuxSaid: ran.stderr.includes('fake-tmux: '),
    other: other ?? 'n/a',
    row: row ?? null,
  };
  if (JSON.stringify(outcome) !== JSON.stringify(limitOracle(table))) {
    process.stderr.write(`[tmux-limit-4923] ${site}/${tmux} (${ran.sec.toFixed(1)} s): stderr:\n${ran.stderr}\n`);
  }
  return outcome;
}

// ------------------------------------------------------------------ the processes after one that left a client

const ledgerFile = (): string => path.join(root, 'ledger.json');

/** A ledger whose tmux resource is planned (the run dir only) or acquired (and the socket). */
function writeLedger(state: (typeof RECLAIMS)[number], sock = ''): void {
  const script = [
    'set -u',
    '. "$1"',
    'ledger init "$2" run 2026-01-01 "$3"',
    'ledger plan "$2" tmux tmux "run_dir=$3"',
    ...(state === 'acquired' ? ['ledger acquire "$2" tmux "sock=$4"'] : []),
  ].join('\n');
  const made = spawnSync('bash', ['-c', script, 'ledger', LIB_SH, ledgerFile(), runDir, sock], {
    env: envOf(),
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
  assertSubprocessCompleted(made, 'ledger');
  expect(made.status, made.stderr).toBe(0);
}

/** `reclaim_ledger` once over that ledger. */
async function reclaimOnce(sockDir: string, env: NodeJS.ProcessEnv): Promise<ReclaimOutcome> {
  const script = ['set -u', '. "$1"', 'reclaim_ledger "$2"', 'echo "rc=$? left=$(ledger_unknown_ids "$2")"'].join('\n');
  const ran = await start(['-c', script, 'reclaim', LIB_SH, ledgerFile()], env).done;
  const sock = path.join(sockDir, 'tmux.sock');
  const [item] = (JSON.parse(fs.readFileSync(ledgerFile(), 'utf8')) as { resources: LedgerRow[] }).resources;
  const note = item.note.split(sock).join('<sock>');
  const count = /\(unanswered reclaims: \d+\)/.exec(note)?.[0];
  return {
    rc: Number(/^rc=(\d+)/m.exec(ran.stdout)?.[1] ?? -1),
    state: item.state,
    note,
    left: (/ left=(.*)$/m.exec(ran.stdout)?.[1] ?? '?').trim(),
    dir: fs.existsSync(sockDir) ? 'kept' : 'gone',
    said: count === undefined ? 'n/a' : ran.stderr.split('\n').some((line) => line.includes(count) && line.includes(sock)),
  };
}

/** A directory of the run with a tmux server, for the reclaims that start from a ledger. */
function reclaimDir(): string {
  const sockDir = path.join(root, 'cmuat-4923-261205000000-000a');
  fs.mkdirSync(sockDir, { mode: 0o700 });
  fs.writeFileSync(path.join(sockDir, 'run-dir'), `${runDir}\n`);
  startTmux(sockDir);
  return sockDir;
}

const hangingKill = (): NodeJS.ProcessEnv => rowEnv('hang', 'kill');

/** The later process of a row, once. */
async function followOnce(via: 'reclaim' | 'cleanup', sockDir: string, stateDir: string, env: NodeJS.ProcessEnv): Promise<FollowOutcome> {
  if (via === 'reclaim') {
    const got = await reclaimOnce(sockDir, env);
    return { exit: got.rc, dir: got.dir, state: got.state, note: got.note };
  }
  const ran = await runScript(['cleanup'], env);
  return { exit: ran.exit === 'cut' ? -1 : ran.exit, dir: fs.existsSync(sockDir) ? 'kept' : 'gone', state: stateOf(stateDir).status ?? '', note: '' };
}

/** Ends the stand-ins that never answer (this test's: they wrote their pid down) and waits until they are gone. */
async function endHung(): Promise<void> {
  const pids = readLines(hungFile).map(Number);
  for (const pid of pids) killOwn(pid, root);
  const alive = (pid: number): boolean => spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim().replace(/^Z.*/, '') !== '';
  for (let left = 250; left > 0 && pids.some(alive); left--) await sleep(20);
  expect(pids.filter(alive)).toStrictEqual([]);
}

/** An `up` that ends with its client left: the limit on a new-session that made nothing, or a TERM during a call. */
async function upLeavingAClient(by: (typeof LEFT_BY)[number]): Promise<string> {
  if (by === 'the limit') {
    const ran = await runScript(await upArgs(), rowEnv('hang', 'new', '', { FAKE_MODE: 'hang-bare' }));
    expect(ran.exit, ran.stderr).toBe(1);
  } else {
    const env = envOf({ FAKE_MODE: 'hang', FAKE_CMD: by.split(' ').pop()!.split('-')[0], CM_UAT_TMUX_LIMIT_SEC: '30' });
    const { proc, done } = start([RUN_SERVER, ...(await upArgs())], env);
    for (let left = 500; left > 0 && readLines(hungFile).length === 0; left--) await sleep(20);
    await sleep(200);
    proc.kill('SIGTERM');
    const ran = await done;
    expect(ran.exit, ran.stderr).toBe(143);
  }
  const sockDir = stateOf(runDir).sock_dir ?? '';
  expect(fs.existsSync(sockDir), 'up kept its socket directory').toBe(true);
  expect(readLines(hungFile), 'one client is left').toHaveLength(1);
  return sockDir;
}

describe.skipIf(!HAS_TOOLS)('after a tmux that did not answer (#4923)', () => {
  it.each(RECLAIMS)('two reclaims of a %s resource get no answer: the state stays, the note counts them', async (state) => {
    const sockDir = reclaimDir();
    writeLedger(state, path.join(sockDir, 'tmux.sock'));
    const first = await reclaimOnce(sockDir, hangingKill());
    const second = await reclaimOnce(sockDir, hangingKill());
    expect([first, second]).toStrictEqual(unansweredTwice(state));
  });

  it.each(RECLAIMS)('the reclaim of a %s resource after an unanswered one releases it', async (state) => {
    const sockDir = reclaimDir();
    writeLedger(state, path.join(sockDir, 'tmux.sock'));
    await reclaimOnce(sockDir, hangingKill());
    expect(await reclaimOnce(sockDir, envOf())).toStrictEqual(answeredNext(state));
  });

  it('a new-session that never answers and made no socket keeps the directory, said once', async () => {
    const ran = await runScript(await upArgs(), rowEnv('hang', 'new', '', { FAKE_MODE: 'hang-bare' }));
    const sockDir = stateOf(runDir).sock_dir ?? '';
    expect(
      {
        exit: ran.exit,
        pipes: ran.pipes,
        dir: fs.existsSync(sockDir) ? 'kept' : 'gone',
        tmux: answers(sockDir),
        status: stateOf(runDir).status,
        lock: lockState(),
        told: toldOf(ran.stderr, sockDir),
        keptLines: ran.stderr.split('\n').filter((line) => line.includes(`${sockDir} is kept`)).length,
      },
      ran.stderr,
    ).toStrictEqual(BARE_EXPECTED);
  });

  it('a client that cannot be written down still keeps the directory of the `up` that left it', async () => {
    const ran = await runScript(await upArgs(), rowEnv('hang', 'new', '', { FAKE_MODE: 'hang-unwritable' }));
    const sockDir = stateOf(runDir).sock_dir ?? '';
    expect({ exit: ran.exit, dir: fs.existsSync(sockDir) ? 'kept' : 'gone', tmux: answers(sockDir) }, ran.stderr).toStrictEqual(UNWRITABLE_EXPECTED);
  });

  describe.each(LEFT_BY)('after an `up` ended by %s', (by) => {
    it.each(['reclaim', 'cleanup'] as const)('the %s keeps the directory while the client is there, and removes it after', async (via) => {
      const sockDir = await upLeavingAClient(by);
      if (via === 'reclaim') writeLedger('planned');
      const there = await followOnce(via, sockDir, runDir, envOf());
      await endHung();
      const gone = await followOnce(via, sockDir, runDir, envOf());
      expect([there, gone]).toStrictEqual(FOLLOW_EXPECTED[via]);
    });
  });

  describe.each(WRITTEN)('a pid written in the directory whose command line is %s', (written) => {
    it.each(['reclaim', 'cleanup'] as const)('the %s', async (via) => {
      const other = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
      started.push(other);
      let sockDir: string;
      let stateDir = runDir;
      if (via === 'reclaim') {
        sockDir = reclaimDir();
        writeLedger('planned');
      } else {
        ({ sockDir, leftRunDir: stateDir } = craft('000a', { server_pid: String(deadPid()) }));
      }
      fs.writeFileSync(path.join(sockDir, 'tmux.unfinished'), `${other.pid}\n`);
      // `ps` says nothing of that one pid's command line.
      const blind = path.join(root, 'psbin');
      if (written === 'unreadable') {
        const real = pathOf('ps');
        fs.writeFileSync(path.join(blind, 'ps'), `#!/bin/sh\ncase "$*" in *"command= -p ${other.pid}") exit 1 ;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
      }
      const got = await followOnce(via, sockDir, stateDir, envOf({}, written === 'unreadable' ? [blind] : []));
      expect(other.exitCode === null && other.signalCode === null, 'nothing is sent to it').toBe(true);
      expect(got).toStrictEqual(WRITTEN_EXPECTED[written][via]);
    });
  });
});

describe.skipIf(!HAS_TOOLS)('run-server.sh / product/lib.sh: a tmux that does not answer (#4923)', () => {
  defineTableTest<LimitOutcome>({
    name: 'the site of a tmux call × what that tmux does',
    axes: {
      site: { values: SITES, neutral: 'down' },
      tmux: {
        values: TMUXES,
        neutral: 'normal',
        alike: [{ value: 'slow', reason: 'a slow tmux within the limit must read as a normal one' }],
      },
    },
    oracle: limitOracle,
    run: limitRow,
  });

  // Without this row the status could be thrown away unseen: a server that did not start fails the next call too.
  it('a new-session that fails although its server started still ends `up`, as before the limit', async () => {
    const env = envOf({ FAKE_MODE: 'fails-after', FAKE_CMD: 'new' });
    const ran = await runScript(await upArgs(), env);
    const sockDir = stateOf(runDir).sock_dir ?? '';
    expect(
      { exit: ran.exit, pipes: ran.pipes, dir: fs.existsSync(sockDir) ? 'kept' : 'gone', status: stateOf(runDir).status, lock: lockState() },
      ran.stderr,
    ).toStrictEqual({ exit: 1, pipes: 'closed', dir: 'gone', status: 'failed', lock: 'free' });
  });

  it.each(TERM_CALLS)('a TERM while `up` waits for %s keeps the socket directory', async (call) => {
    const env = envOf({ FAKE_MODE: 'hang', FAKE_CMD: call.split('-')[0], CM_UAT_TMUX_LIMIT_SEC: '30' });
    const { proc, done } = start([RUN_SERVER, ...(await upArgs())], env);
    for (let left = 500; left > 0 && readLines(hungFile).length === 0; left--) await sleep(20);
    expect(readLines(hungFile), 'the call is under way').toHaveLength(1);
    await sleep(200);
    proc.kill('SIGTERM');
    const ran = await done;
    const sockDir = stateOf(runDir).sock_dir ?? '';
    const outcome: TermOutcome = {
      exit: ran.exit,
      pipes: ran.pipes,
      dir: sockDir !== '' && fs.existsSync(sockDir) ? 'kept' : 'gone',
      tmux: answers(sockDir),
      status: stateOf(runDir).status ?? '',
      lock: lockState(),
      keptSaid: ran.stderr.includes(`${sockDir} is kept`),
    };
    expect(outcome, ran.stderr).toStrictEqual(TERM_EXPECTED);
  });

  it.each(DB_ROWS)('the wait for CM_DB_PATH is 5 s by the clock: %s', async (name) => {
    const fault = name === 'one-read' ? '' : ',fault:up-db-unreadable';
    const ps = name === 'slow-ps' ? [slowPs(0.5)] : name === 'one-read' ? [slowPs(6)] : [];
    const env = envOf(
      { CM_VERIFY_TEST_HANDOFF: `mark:up-exit${fault}`, CM_VERIFY_TEST_HANDOFF_DIR: markDir, CM_UAT_SERVER_ENTRY: path.join(root, 'idle.js') },
      ps,
    );
    const ran = await runScript(await upArgs(), env);
    const marks = readLines(path.join(markDir, 'up-exits')).map((line) => ({ name: line.split(' ')[0], t: Number(/ t=(\S+)/.exec(line)?.[1]) }));
    const from = marks.find((mark) => mark.name === 'E1')?.t ?? NaN;
    const out = marks.find((mark) => ['E7', 'E8', 'OK'].includes(mark.name));
    const sec = (out?.t ?? NaN) - from;
    const outcome: DbOutcome = {
      exit: ran.exit,
      way: out?.name ?? '',
      // no way out at all (the test had to end `up`) is late too: sec is NaN
      waited: name === 'one-read' ? 'n/a' : sec < DB_MIN_SEC ? 'early' : sec <= DB_MAX_SEC ? 'in-window' : 'late',
    };
    expect(outcome, `${ran.stderr}\n${sec} s`).toStrictEqual(DB_EXPECTED[name]);
  });
});

/** The body of `name() {` … `}` at column 0, or ''. */
const bodyOf = (file: string, name: string): string =>
  new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm').exec(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'))?.[0] ?? '';

/** The lines that call tmux, with the lines next to them (comments and blanks dropped). */
function tmuxCalls(file: string): { before: string; call: string; after: string }[] {
  const lines = fs
    .readFileSync(path.join(REPO_ROOT, file), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  return lines.flatMap((call, i) => (/^(?:CODEX_HOME="\$CH" |[\w$]+="\$\()?tmux /.test(call) ? [{ before: lines[i - 1] ?? '', call, after: lines[i + 1] ?? '' }] : []));
}

describe('the wait for tmux, read off the files (#4923)', () => {
  const FILES = Object.keys(CALLS_PER_FILE);

  it('both files define tmux_await with the same letters', () => {
    const [first, second] = FILES.map((file) => bodyOf(file, 'tmux_await'));
    expect(first).not.toBe('');
    expect(second).toBe(first);
  });

  it.each(FILES)('%s: every tmux call is put in the background and waited for on the next line', (file) => {
    const calls = tmuxCalls(file);
    expect(calls).toHaveLength(CALLS_PER_FILE[file]);
    expect(calls.filter(({ call }) => !/\s&$/.test(call)).map(({ call }) => call)).toStrictEqual([]);
    expect(calls.filter(({ after }) => !/^tmux_\w+ .*\$!/.test(after)).map(({ call }) => call)).toStrictEqual([]);
  });

  it('run-server.sh marks a socket before it starts a call on it', () => {
    const unmarked = tmuxCalls('scripts/uat/run-server.sh').filter(({ before }) => !before.startsWith('TMUX_UNFINISHED='));
    expect(unmarked.map(({ call }) => call)).toStrictEqual([]);
  });

  it('lib.sh sends a signal only in stop_and_wait (control)', () => {
    const file = 'scripts/agent-health/product/lib.sh';
    const sends = (text: string): string[] =>
      text
        .split('\n')
        .map((line) => line.replace(/(^|\s)#.*$/, '').trim())
        .filter((line) => /(^|[\s;&|(])(builtin\s+|\/bin\/|p)?kill(?![\w-])(?!\s+-0\b)/.test(line));
    const whole = sends(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'));
    expect(whole).toHaveLength(4);
    expect(whole).toStrictEqual(sends(bodyOf(file, 'stop_and_wait')));
  });

  it.each(FILES)('%s: a child that ends just after the clock jumped past the limit answers its own status', (file) => {
    // The second `date` reads far past the limit, as after a Mac woke; the child ends 0.3 s in.
    const count = path.join(root, 'dates');
    const date = `#!/bin/sh\nn=$(cat '${count}' 2>/dev/null)\nif [ -z "$n" ]; then echo 1 >'${count}'; echo 1000; else echo 9000; fi\n`;
    fs.writeFileSync(path.join(root, 'psbin', 'date'), date, { mode: 0o755 });
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: path.join(root, 'home'), PATH: `${path.join(root, 'psbin')}:${process.env.PATH}` };
    delete env.CM_UAT_TMUX_LIMIT_SEC;
    const script = `set -u\n. "$1"\n( /bin/sleep 0.3; exit 3 ) </dev/null >/dev/null 2>&1 &\ntmux_await $!\necho "rc=$? limit=$TMUX_AWAIT_LIMIT"`;
    const ran = spawnSync('bash', ['-c', script, 'jump', path.join(REPO_ROOT, file)], { env, encoding: 'utf8', timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS });
    assertSubprocessCompleted(ran, 'tmux_await');
    expect(ran.stdout.trim(), ran.stderr).toBe(JUMP_EXPECTED);
  });

  it.each(FILES)('%s: tmux_await answers the child’s own status, and 124 past a limit of 1 or more, else 30 s', (file) => {
    const got = AWAIT_ROWS.map(({ value, child }) => {
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: path.join(root, 'home') };
      delete env.CM_UAT_TMUX_LIMIT_SEC;
      if (value !== null) env.CM_UAT_TMUX_LIMIT_SEC = value;
      const script = `set -u\n. "$1"\n( ${child} ) </dev/null >/dev/null 2>&1 &\ntmux_await $!\necho "rc=$? limit=$TMUX_AWAIT_LIMIT"`;
      const ran = spawnSync('bash', ['-c', script, 'await', path.join(REPO_ROOT, file)], {
        env,
        encoding: 'utf8',
        timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
      });
      assertSubprocessCompleted(ran, 'tmux_await');
      return ran.stdout.trim() || ran.stderr.trim();
    });
    expect(got).toStrictEqual(AWAIT_ROWS.map(({ rc, limit }) => `rc=${rc} limit=${limit}`));
  });
});

/**
 * Issue #4814 (PR-C of design-4525-4683r2-v2.md: table T3, §3-3, M2・M3・M4・M6): `run-server.sh up` marks
 * the judge's UAT server with the same writer as `commandmate start --daemon`, and env-clean attributes
 * that server by its mark.
 *
 * Before the fix the UAT server carried no mark: an env-clean of a worker that ran while the judge's UAT
 * server came up judged it `no-mark` (violated), whoever started it (row 2), and nothing removed a record.
 *
 * Two tables (tests/helpers/table-test) held to run-server-mark-4683.oracle.ts, which imports neither src/
 * nor scripts/: T3 (by row) and the entry `server-mark-cli` (by case); then the scans: run-server.sh
 * builds no record itself (one writer, H2), and every run of run-server.sh in this file is guarded.
 *
 * How the rows are made: a real `run-server.sh up` (and `down`), with a small node server, in a copy of
 * the checkout made under this test's mkdtemp dir: scripts/uat/{run-server,run-lock}.sh and
 * scripts/lib/{machine-lock,port-pids}.sh copied byte for byte, `dist/server/server.js` the test's server
 * (so the probe takes it for a CommandMate server) and `dist/cli/utils/server-mark-cli.js` a wrapper that
 * logs the verb and runs src/cli/utils/server-mark-cli.ts bundled by esbuild in beforeAll (no build of the
 * checkout; no dist is written into it). Without that source (before the fix) the copy has no entry, which
 * is what M6 calls a server started unmarked. The caller runs `up` from another git checkout (`caller`);
 * rows 2, 3, 3a, 3b, 6 and 7 run it inside a pane of a private tmux server whose session is another
 * worktree's CommandMate session (`judge`). The verdict is the real one: probeListeners with the real
 * lsof / ps (its listing cut to the server's pid, so no other process is read), then diffEnvSnapshots
 * from an empty baseline (a new server on a port the baseline does not have, the same under a key or a
 * key+pid count) with the worker's worktree as the context. Rows 1 and 9 are stubs: the moment between
 * the listen and the record, and a child of the server's group.
 *
 * The r2 rows (reinst-4814c-r2 §1): the entry's wrapper takes a fault from T_MARK_FAULT (test code only,
 * nothing in the product): `prepare` failing or answering no path, `write` failing, `write` given another
 * leader start time than `up` fixed, or the server ended while `write` runs. `path-unkept` overrides
 * run-server.sh's `state_set` for the one key `mark_path` in the guarded body (after the source, as the
 * guards do); `stuck` serves a server that ignores TERM and shortens STOP_WAIT_TENTHS in the guarded body.
 * The observations of rows 8 are made only once a complete v1 record could be read (never on a file that
 * is there but not yet written).
 *
 * No signal is sent by the wrapper nor by a guarded body (r3 §1-2, scanned below): a server that has to end
 * (end-in-write, end-between-writes) is the test's own fixture, which ends by itself once a signal file in the
 * run dir is there; the wrapper and the body only put that file and watch the pid with ps. lstart-given
 * overrides server_lstart_of so that a start time read from inside mark_write is told apart (FUNCNAME).
 *
 * Safety: every run of run-server.sh is guardedScript (the copy sourced, then the guards of
 * run-owner-race-4814: the lock and its queue must be this sandbox's a.lock / b.lock, letter for letter,
 * and SOCK_BASE and CM_SERVER_MARK_BASE inside the sandbox, or OUTSIDE_SANDBOX, exit 64, before anything is
 * done), with HOME, CODEX_HOME, CM_RUN_LOCK_DIR, CM_UAT_SOCK_BASE and CM_SERVER_MARK_BASE inside the sandbox
 * (asserted before each run). tmux always with `-S` on a socket in the sandbox and `-f /dev/null`. The real
 * /tmp lock, its queue, /tmp/cmuat-*, /tmp/commandmate-server-marks-<uid>, the user's tmux and port 3000 are
 * never touched. Every process started here is killed in afterEach.
 *
 * Skipped where tmux, lsof or git is absent.
 *
 * @vitest-environment node
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { buildSync } from 'esbuild';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { defineTableTest, type TableRow } from '../../../helpers/table-test';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS, assertSubprocessCompleted } from '@tests/helpers/real-shell-budget';
import { deadPid } from '@tests/helpers/dead-pid';
import { removeTempDir } from '@tests/helpers/temp-dir';
import { diffEnvSnapshots } from '@/lib/verification/env-clean-gate';
import {
  DEFAULT_ENV_PROBE_DEPS,
  ENV_SNAPSHOT_VERSION,
  probeListeners,
  type CommandResult,
  type EnvEntry,
  type EnvProbeDeps,
  type EnvProbeResult,
  type EnvSnapshot,
} from '@/lib/verification/env-snapshot';
import { CLI_ROWS, T3_ROWS, cliOracle, markOracle, type MarkOutcome } from './run-server-mark-4683.oracle';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
/** The one spelling of run-server.sh's path in this file (see the scans at the end). */
const RUN_SERVER_REL = 'scripts/uat/run-server.sh';
/** What the copy of the checkout holds besides it. */
const SCRIPTS_COPIED = ['scripts/uat/run-lock.sh', 'scripts/lib/machine-lock.sh', 'scripts/lib/port-pids.sh', '.claude/skills/cmate-verify/scripts/verify-run.sh'];
const CLI_SOURCE = path.join(REPO_ROOT, 'src/cli/utils/server-mark-cli.ts');
const SERVER_TS = path.join(REPO_ROOT, 'server.ts');

const has = (command: string): boolean =>
  spawnSync('sh', ['-c', `command -v ${command}`], { encoding: 'utf8' }).status === 0;
const HAS_TOOLS = has('tmux') && has('lsof') && has('git');

const UID = process.getuid ? process.getuid() : 0;
const WORKER_ID = 'commandmate-issue-4683';
const JUDGE_SESSION = 'mcbd-claude-commandmate-judge';
const LSTART = 'Thu Nov 20 03:04:05 2026';
/** Another run's id (rows 8r, 8s). */
const OTHER_RUN = '261220000009-0f0f';

/** Listens on CM_PORT (the server of rows 2〜7). */
const LISTEN_JS = `
const net = require('net');
net.createServer((s) => s.end()).listen(Number(process.env.CM_PORT || 0), '127.0.0.1');
setInterval(() => {}, 1 << 30);
`;

/** The file in the run dir that makes SELF_END_JS end by itself. */
const END_FILE = 'end-now';

/** Listens as LISTEN_JS and ends by itself (exit 0) once <run dir>/end-now is there (no signal needed). */
const SELF_END_JS = `${LISTEN_JS}
const endFile = require('path').join(require('path').dirname(process.env.CM_DB_PATH), ${JSON.stringify(END_FILE)});
setInterval(() => { if (require('fs').existsSync(endFile)) process.exit(0); }, 20);
`;

/** Listens as LISTEN_JS and does not end on TERM (row stuck: down's leader stays, LEADER_STUCK). */
const STUCK_JS = `${LISTEN_JS}
process.on('SIGTERM', () => {});
`;

/**
 * Never listens (so \`up --wait-listen\` fails after go and its trap runs). Once the record CM_SERVER_MARK
 * names is there it copies it to <run dir>/seen-record.json; then, by VARIANT: 'r' puts another run's record
 * at that path, 's' writes another run's record beside it and a state of that run naming it.
 */
const idleJs = (variant: '' | 'r' | 's'): string => `
const fs = require('fs');
const path = require('path');
const VARIANT = ${JSON.stringify(variant)};
const runDir = path.dirname(process.env.CM_DB_PATH);
const mark = process.env.CM_SERVER_MARK || '';
const put = (file, text) => { fs.writeFileSync(file + '.t', text, { mode: 0o600 }); fs.renameSync(file + '.t', file); };
const t = setInterval(() => {
  if (!mark) return;
  // Only a complete v1 record settles it: the writer creates the file, then writes it.
  let text = '';
  let record = null;
  try {
    text = fs.readFileSync(mark, 'utf8');
    record = JSON.parse(text);
  } catch {
    return;
  }
  if (!record || record.v !== 1 || typeof record.launcher !== 'string' || typeof record.runId !== 'string' || typeof record.leaderStartTime !== 'string') return;
  clearInterval(t);
  put(path.join(runDir, 'seen-record.json'), text);
  if (VARIANT === 'r') {
    record.runId = ${JSON.stringify(OTHER_RUN)};
    put(mark, JSON.stringify(record) + '\\n');
  }
  if (VARIANT === 's') {
    const other = path.join(path.dirname(mark), 'f'.repeat(32) + '.json');
    const record = { v: 1, launcher: 'run-server', pgid: 999999, leaderStartTime: ${JSON.stringify(LSTART)}, launcherCwd: '/', worktreeRoot: null, repoRoot: '/', session: 'no-tmux', launchedAt: '2026-12-20T00:00:00.000Z', runId: ${JSON.stringify(OTHER_RUN)} };
    put(other, JSON.stringify(record) + '\\n');
    const state = path.join(runDir, 'uat-run.state');
    put(state, ['run_id=${OTHER_RUN}', 'server_pid=999999', 'server_lstart=${LSTART}', 'mark_path=' + other, 'status=up', ''].join('\\n'));
  }
  put(path.join(runDir, 'seen.done'), '');
}, 20);
setInterval(() => {}, 1 << 30);
`;

/**
 * Logs the verb, then runs the bundled entry as its own main (its exit is the wrapper's). T_MARK_FAULT (r2 rows):
 * prepare-fails / prepare-answer (\`prepare\` exits 1 / answers no path), write-fails (\`write\` exits 1),
 * lstart-off (\`write\` given another start time than \`up\`'s), end-in-write (T_END_FILE is put — the fixture
 * server ends by itself — and the --pid is watched with ps until it is gone or a zombie, before \`write\` runs).
 * The wrapper sends no signal. T_MARK_LSTART, when set, gets the --lstart \`write\` was given.
 */
const cliWrapper = (bundle: string): string => `
const fs = require('fs');
const { spawnSync } = require('child_process');
const verb = process.argv[2] || '';
const fault = process.env.T_MARK_FAULT || '';
const args = process.argv.slice(2);
if (process.env.T_MARK_CALLS) fs.appendFileSync(process.env.T_MARK_CALLS, verb + '\\n');
if (verb === 'prepare' && fault === 'prepare-fails') process.exit(1);
if (verb === 'prepare' && fault === 'prepare-answer') {
  process.stdout.write('not-a-path\\n');
  process.exit(0);
}
if (verb === 'write' && fault === 'write-fails') process.exit(1);
if (verb === 'write' && fault === 'lstart-off') {
  const at = args.indexOf('--lstart');
  if (at >= 0) args[at + 1] = 'Thu Jan  1 00:00:00 1970';
}
if (verb === 'write' && process.env.T_MARK_LSTART) fs.writeFileSync(process.env.T_MARK_LSTART, args[args.indexOf('--lstart') + 1] || '');
if (verb === 'write' && fault === 'end-in-write') {
  const pid = Number(args[args.indexOf('--pid') + 1]);
  fs.writeFileSync(process.env.T_END_FILE, '');
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    const stat = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
    if (stat === '' || stat.startsWith('Z')) break;
  }
}
const r = spawnSync(process.execPath, [${JSON.stringify(bundle)}, ...args], { stdio: 'inherit' });
process.exit(r.status === null ? 1 : r.status);
`;

let bundleDir = '';
let bundle: string | null = null;
let root = '';
let paneSock = '';
let paneRuns = 0;
const servers: number[] = [];

beforeAll(() => {
  bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-mark-cli-'));
  if (fs.existsSync(CLI_SOURCE)) {
    const outfile = path.join(bundleDir, 'server-mark-cli.js');
    buildSync({ entryPoints: [CLI_SOURCE], bundle: true, platform: 'node', format: 'cjs', target: 'node22', outfile, logLevel: 'silent' });
    bundle = outfile;
  }
});

afterAll(() => {
  removeTempDir(bundleDir);
});

beforeEach(() => {
  // Short: a socket path under it must stay within macOS's 104 bytes.
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'k'));
  paneSock = path.join(root, 'p.sock');
  paneRuns = 0;
  for (const dir of ['home', 'codex', 'm']) fs.mkdirSync(path.join(root, dir));
});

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
  for (const pid of servers.splice(0)) {
    if (alive(pid)) {
      killHard(pid, true);
      killHard(pid, false);
    }
  }
  if (root && fs.existsSync(root)) {
    spawnSync('tmux', ['-S', paneSock, 'kill-server'], { stdio: 'ignore' });
    for (const name of fs.readdirSync(root)) {
      const sock = path.join(root, name, 'tmux.sock');
      if (name.startsWith('cmuat-')) spawnSync('tmux', ['-S', sock, 'kill-server'], { stdio: 'ignore' });
    }
  }
  removeTempDir(root);
});

// ------------------------------------------------------------------ helpers

const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

function lockPath(name: 'a' | 'b'): string {
  return path.join(root, `${name}.lock`);
}

const markBase = (): string => path.join(root, 'm');
const markDir = (): string => path.join(markBase(), `commandmate-server-marks-${UID}`);

/** The places the runs are given must be inside the sandbox: the defaults are the real /tmp. */
function assertSandboxed(env: NodeJS.ProcessEnv): void {
  const tmp = fs.realpathSync(os.tmpdir());
  if (!fs.realpathSync(root).startsWith(tmp)) throw new Error(`the sandbox ${root} is not under ${tmp}`);
  for (const key of ['CM_UAT_SOCK_BASE', 'CM_RUN_LOCK_DIR', 'CM_SERVER_MARK_BASE', 'HOME', 'CODEX_HOME'] as const) {
    const value = env[key];
    if (!value || (!value.startsWith(`${root}/`) && value !== root)) {
      throw new Error(`${key}=${value ?? '(unset)'} is not inside the sandbox ${root}`);
    }
  }
}

function baseEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ['TMUX', 'TMUX_PANE', 'CM_RUN_LOCK_TOKEN', 'CM_SERVER_MARK', 'CM_UAT_SERVER_ENTRY']) delete env[key];
  for (const key of Object.keys(env)) if (key.startsWith('CM_VERIFY_TEST_')) delete env[key];
  Object.assign(env, {
    CM_RUN_LOCK_DIR: lockPath('a'),
    CM_UAT_SOCK_BASE: root,
    CM_SERVER_MARK_BASE: markBase(),
    CODEX_HOME: path.join(root, 'codex'),
    HOME: path.join(root, 'home'),
    T_MARK_CALLS: path.join(root, 'calls.log'),
  });
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  assertSandboxed(env);
  return env;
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

function readState(runDir: string): Record<string, string> {
  const file = path.join(runDir, 'uat-run.state');
  const out: Record<string, string> = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) out[line.slice(0, at)] = line.slice(at + 1);
  }
  return out;
}

/** The verbs the copy's entry was called with, in order ('none' when it never was). */
function calls(): string {
  const file = path.join(root, 'calls.log');
  if (!fs.existsSync(file)) return 'none';
  const verbs = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line !== '');
  return verbs.length === 0 ? 'none' : verbs.join(' ');
}

/** The record files in the sandbox's mark directory. */
function recordFiles(): string[] {
  if (!fs.existsSync(markDir())) return [];
  return fs.readdirSync(markDir()).filter((name) => name.endsWith('.json')).map((name) => path.join(markDir(), name));
}

// ------------------------------------------------------------------ the copy of the checkout, and its runs

interface Layout {
  /** The copy of the checkout run-server.sh runs from (its REPO_ROOT). */
  repo: string;
  /** The worker's worktree (the env-clean context). */
  worker: string;
  /** The cwd `up` is called from: another worktree's checkout (a git repository). */
  caller: string;
  runDir: string;
}

/**
 * Where the worker's worktree, the checkout and the run dir are: the checkout outside the worker's
 * worktree, inside it, or its ancestor (`.claude/worktrees/…`); the run dir outside or inside.
 */
function layout(repo: 'outside' | 'inside' | 'ancestor', runDir: 'outside' | 'inside' = 'outside'): Layout {
  let repoDir = path.join(root, 'r');
  let worker = path.join(root, 'w', WORKER_ID);
  if (repo === 'inside') repoDir = path.join(worker, 'r');
  if (repo === 'ancestor') worker = path.join(repoDir, '.claude', 'worktrees', WORKER_ID);
  const caller = path.join(root, 'j', 'commandmate-judge');
  for (const dir of [repoDir, worker, caller]) fs.mkdirSync(dir, { recursive: true });
  const init = spawnSync('git', ['init', '-q', caller], { encoding: 'utf8', timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS });
  assertSubprocessCompleted(init, 'git init');
  return { repo: repoDir, worker, caller, runDir: runDir === 'inside' ? path.join(worker, 'run') : path.join(root, 'run') };
}

/** The copy: the scripts byte for byte, the test's server as dist/server/server.js, the entry when there is one (and <entry>). */
function makeRepo(repo: string, serverJs: string, entry = true): void {
  for (const rel of [RUN_SERVER_REL, ...SCRIPTS_COPIED]) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, rel), path.join(repo, rel));
  }
  fs.mkdirSync(path.join(repo, 'dist', 'server'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'dist', 'server', 'server.js'), serverJs);
  if (bundle && entry) {
    fs.mkdirSync(path.join(repo, 'dist', 'cli', 'utils'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'dist', 'cli', 'utils', 'server-mark-cli.js'), cliWrapper(bundle));
  }
}

/**
 * The guards (as run-owner-race-4814's): the lock's place and its queue must be this sandbox's, letter for
 * letter, and SOCK_BASE and the mark base inside it, or nothing runs (OUTSIDE_SANDBOX, exit 64).
 */
function guards(): string {
  const a = lockPath('a');
  const b = lockPath('b');
  return [
    `SB_ROOT=${shq(root)}`,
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
    '[ "$SOCK_BASE" = "$SB_ROOT" ] || sb_outside "SOCK_BASE=$SOCK_BASE"',
    'case "${CM_SERVER_MARK_BASE:-}" in "$SB_ROOT"/*) ;; *) sb_outside "CM_SERVER_MARK_BASE=${CM_SERVER_MARK_BASE:-}" ;; esac',
  ].join('\n');
}

/** The one script every run of run-server.sh is: the copy in <repo> sourced, the guards installed, then <body>. */
function guardedScript(repo: string, body: string): string {
  return ['set -u', `. ${shq(path.join(repo, RUN_SERVER_REL))}`, guards(), body].join('\n');
}

interface Ran {
  status: number;
  stderr: string;
}

function throwIfOutside(stderr: string): void {
  if (stderr.includes('OUTSIDE_SANDBOX')) throw new Error(`a call outside the sandbox was refused:\n${stderr}`);
}

/** guardedScript run to its end from <cwd>, outside tmux. */
function runGuarded(script: string, env: NodeJS.ProcessEnv, cwd: string, label: string): Ran {
  assertSandboxed(env);
  const result = spawnSync('bash', ['-c', script], { cwd, env, encoding: 'utf8', timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS });
  assertSubprocessCompleted(result, label);
  throwIfOutside(result.stderr);
  return { status: result.status ?? -1, stderr: result.stderr };
}

/**
 * guardedScript run to its end from <cwd>, as the command of a pane of a private tmux server whose only
 * session is the judge's (another worktree's CommandMate session): the caller runs in that pane.
 */
async function runInPane(script: string, env: NodeJS.ProcessEnv, cwd: string): Promise<Ran> {
  assertSandboxed(env);
  paneRuns += 1;
  const file = path.join(root, `pane-${paneRuns}.sh`);
  fs.writeFileSync(file, script);
  const rc = `${file}.rc`;
  const err = `${file}.err`;
  const command = `cd ${shq(cwd)} && bash ${shq(file)} >/dev/null 2>${shq(err)}; echo $? >${shq(`${rc}.t`)}; mv ${shq(`${rc}.t`)} ${shq(rc)}`;
  const started = spawnSync('tmux', ['-f', '/dev/null', '-S', paneSock, 'new-session', '-d', '-s', JUDGE_SESSION, '-x', '200', '-y', '50', command], {
    env,
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
  assertSubprocessCompleted(started, 'tmux new-session (the judge pane)');
  expect(started.status, started.stderr).toBe(0);
  const done = await waitFor(() => fs.existsSync(rc), REAL_SHELL_SUBPROCESS_TIMEOUT_MS);
  if (!done) throw new Error('the pane did not finish');
  // The pane is gone once its command ended: wait for the session too, so the next pane can take its name.
  await waitFor(() => spawnSync('tmux', ['-S', paneSock, 'has-session', '-t', JUDGE_SESSION], { stdio: 'ignore' }).status !== 0, 5_000);
  const stderr = fs.existsSync(err) ? fs.readFileSync(err, 'utf8') : '';
  throwIfOutside(stderr);
  return { status: Number(fs.readFileSync(rc, 'utf8').trim()), stderr };
}

type Where = 'pane' | 'none' | 'inherited';

/**
 * A real `up` of the copy in <lay>, called from <lay.caller>; its server is killed in afterEach. <waitListen> 0
 * leaves --wait-listen out (uat.yaml's form); <prelude> runs in the guarded body before it.
 */
async function up(
  lay: Layout,
  port: number,
  where: Where,
  waitListen = 30,
  extra: Record<string, string> = {},
  prelude = ''
): Promise<Ran & { state: Record<string, string> }> {
  const listen = waitListen > 0 ? ` --wait-listen ${waitListen}` : '';
  const script = guardedScript(lay.repo, `${prelude}\nmain up --port ${port} --run-dir ${shq(lay.runDir)}${listen}`);
  let ran: Ran;
  if (where === 'pane') {
    ran = await runInPane(script, baseEnv(), lay.caller);
  } else if (where === 'inherited') {
    // A live session of the judge's server; the run is started outside it with its TMUX / TMUX_PANE.
    const env = baseEnv();
    const s = spawnSync('tmux', ['-f', '/dev/null', '-S', paneSock, 'new-session', '-d', '-s', JUDGE_SESSION, 'sleep 600'], { env, encoding: 'utf8', timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS });
    assertSubprocessCompleted(s, 'tmux new-session (inherited)');
    const shown = spawnSync('tmux', ['-S', paneSock, 'display-message', '-p', '-t', JUDGE_SESSION, '#{pid} #{pane_id}'], { env, encoding: 'utf8', timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS });
    const [serverPid, pane] = shown.stdout.trim().split(' ');
    ran = runGuarded(script, baseEnv({ TMUX: `${paneSock},${serverPid},0`, TMUX_PANE: pane }), lay.caller, 'run-server.sh up (inherited TMUX)');
  } else {
    ran = runGuarded(script, baseEnv(extra), lay.caller, 'run-server.sh up');
  }
  const state = readState(lay.runDir);
  const pid = Number(state.server_pid);
  if (pid > 0) servers.push(pid);
  return { ...ran, state };
}

/** A real `down` of the copy in <lay> (<prelude> before it in the guarded body). */
function down(lay: Layout, prelude = ''): Ran {
  return runGuarded(guardedScript(lay.repo, `${prelude}\nmain down --run-dir ${shq(lay.runDir)}`), baseEnv(), lay.caller, 'run-server.sh down');
}

// ------------------------------------------------------------------ the verdict

function snapshot(entries: EnvEntry[]): EnvSnapshot {
  const empty: EnvProbeResult = { status: 'ok', entries: [], reason: null };
  return {
    version: ENV_SNAPSHOT_VERSION,
    capturedAt: 1_700_000_000_000,
    worktreeId: WORKER_ID,
    probes: {
      listeners: { status: 'ok', entries, reason: null },
      'tmux-sessions': empty,
      'home-entries': empty,
      'commandmate-entries': empty,
    },
  };
}

/** `lsof -F pcn` output with only <pid>'s block kept. */
function onlyPid(stdout: string, pid: number): string {
  const kept: string[] = [];
  let keep = false;
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) keep = line === `p${pid}`;
    if (keep) kept.push(line);
  }
  return kept.join('\n');
}

interface Verdict {
  status: string;
  where: string;
  owner: string;
  mark: string;
}

/** env-clean of the worker in <worker> over <entries>, from an empty baseline, for <key>. */
function verdict(entries: EnvEntry[], worker: string, key: string): Verdict {
  const diff = diffEnvSnapshots(snapshot([]), snapshot(entries), { worktreeId: WORKER_ID, worktreePath: worker });
  const listeners = diff.probes.find((probe) => probe.probeId === 'listeners')!;
  const added = listeners.added.find((change) => change.key === key);
  const ignored = listeners.ignoredAdded.find((change) => change.key === key);
  const mark = entries.find((entry) => entry.key === key)?.marks?.[0];
  return {
    status: diff.status,
    where: added ? 'added' : ignored ? 'ignoredAdded' : 'none',
    owner: (added ?? ignored)?.owner ?? 'none',
    mark: !mark ? 'none' : mark.status === 'verified' ? 'verified' : `${mark.status}:${mark.reason}`,
  };
}

/**
 * The real probe of the real server <pid> on <port>, judged for <worker>. Its listing is the real lsof's for
 * that pid alone (`-a -p <pid>`, the same fields): no other process is read, and a loaded machine's full
 * listing cannot outlast the probe's 5 s.
 */
async function judgeServer(port: number, pid: number, worker: string): Promise<Verdict> {
  const deps: EnvProbeDeps = {
    ...DEFAULT_ENV_PROBE_DEPS,
    run: async (command, args, options) => {
      if (command === 'lsof' && args.join(' ') === '-nP -iTCP -sTCP:LISTEN -F pcn') {
        const result = await DEFAULT_ENV_PROBE_DEPS.run('lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-F', 'pcn'], options);
        return { ...result, stdout: onlyPid(result.stdout, pid) };
      }
      return DEFAULT_ENV_PROBE_DEPS.run(command, args, options);
    },
  };
  const probe = await probeListeners(deps);
  expect(probe.status, probe.reason ?? '').toBe('ok');
  return verdict(probe.entries, worker, `tcp/${port}`);
}

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '', failure: null });

interface StubPid {
  pid: number;
  port: number;
  cwd: string;
  command: string;
  pgid: number;
  env: string;
}

/** A stubbed machine for the probe (answers for the pids asked); the leaders' start times are the real `ps`'s when <realLstart>. */
function stubDeps(pids: StubPid[], realLstart: boolean): EnvProbeDeps {
  const asked = (args: string[]): StubPid[] => {
    const list = (args[args.indexOf('-p') + 1] ?? '').split(',');
    return pids.filter((p) => list.includes(String(p.pid)));
  };
  return {
    run: async (command, args, options) => {
      const line = [command, ...args].join(' ');
      if (line === 'lsof -nP -iTCP -sTCP:LISTEN -F pcn') return ok(pids.flatMap((p) => [`p${p.pid}`, 'cnode', `n127.0.0.1:${p.port}`]).join('\n'));
      if (line === 'ps -A -o pid=,command=') return ok(pids.map((p) => `${p.pid} ${p.command}`).join('\n'));
      if (line.startsWith('lsof -a -d cwd -p ')) return ok(asked(args).flatMap((p) => [`p${p.pid}`, `n${p.cwd}`]).join('\n'));
      if (line.startsWith('ps -o pid=,pgid= -p ')) return ok(asked(args).map((p) => `${p.pid} ${p.pgid}`).join('\n'));
      if (line.startsWith('ps -E -ww -o pid=,command= -p ')) return ok(asked(args).map((p) => `${p.pid} ${p.command} ${p.env}`).join('\n'));
      if (realLstart && line.startsWith('ps -o pid=,lstart= -p ')) return DEFAULT_ENV_PROBE_DEPS.run(command, args, options);
      return { code: 1, stdout: '', stderr: '', failure: null };
    },
    readDir: () => [],
    homeDir: () => root,
    platform: () => 'darwin',
    getuid: () => UID,
  };
}

/** What the probe reads for a listener (stub, pid 4321, group <pgid>) whose CM_SERVER_MARK is <record>. */
async function markOf(record: string, pgid: number): Promise<string> {
  const probe = await probeListeners(
    stubDeps([{ pid: 4321, port: 3871, cwd: root, command: `node ${root}/dist/server/server.js`, pgid, env: `CM_SERVER_MARK=${record}` }], true)
  );
  const mark = probe.entries[0]?.marks?.[0];
  return !mark ? 'none' : mark.status === 'verified' ? 'verified' : String(mark.reason);
}

/** The record at <file> in the words of the oracle, against <lay> and the run's state. */
function recordWords(file: string | undefined, lay: Layout, state: Record<string, string>): string {
  if (!file || !fs.existsSync(file)) return 'none';
  let r: Record<string, unknown>;
  try {
    r = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return 'unreadable';
  }
  const real = (p: string): string => fs.realpathSync(p);
  const place = (value: unknown): string =>
    value === real(lay.caller) ? 'caller' : value === real(lay.repo) ? 'repo' : `other:${String(value)}`;
  const session = r.session === JUDGE_SESSION ? 'judge' : String(r.session);
  const run = r.runId === state.run_id ? 'state' : String(r.runId);
  const pgid = String(r.pgid) === state.server_pid ? 'server' : String(r.pgid);
  return `${String(r.launcher)} cwd=${place(r.launcherCwd)} root=${place(r.worktreeRoot)} repo=${place(r.repoRoot)} session=${session} run=${run} pgid=${pgid}`;
}

// ------------------------------------------------------------------ T3 rows

/** A real `up` of <lay> from the judge's pane (or <where>), judged as the worker in <lay.worker>. */
async function upAndJudge(lay: Layout, where: Where, after?: (record: string | undefined) => void): Promise<MarkOutcome> {
  makeRepo(lay.repo, LISTEN_JS);
  const port = await freePort();
  const ran = await up(lay, port, where);
  expect(ran.status, ran.stderr).toBe(0);
  const pid = Number(ran.state.server_pid);
  const record = recordFiles()[0];
  const words = recordWords(record, lay, ran.state);
  after?.(record);
  return { exit: ran.status, calls: calls(), record: words, ...(await judgeServer(port, pid, lay.worker)) };
}

/** Row 8 and its variants: `up --wait-listen 5` of a server that never listens; the trap runs after the record. */
async function trapRow(variant: '' | 'r' | 's'): Promise<MarkOutcome> {
  const lay = layout('outside');
  makeRepo(lay.repo, idleJs(variant));
  const ran = await up(lay, await freePort(), 'none', 5);
  const seenFile = path.join(lay.runDir, 'seen-record.json');
  let seen = 'none';
  if (fs.existsSync(seenFile)) seen = String((JSON.parse(fs.readFileSync(seenFile, 'utf8')) as { launcher?: unknown }).launcher);
  const own = recordFiles().filter((file) => path.basename(file) !== `${'f'.repeat(32)}.json`);
  const other = path.join(markDir(), `${'f'.repeat(32)}.json`);
  const ownWord = (): string => {
    if (own.length === 0) return 'absent';
    const r = JSON.parse(fs.readFileSync(own[0], 'utf8')) as { runId?: unknown };
    return r.runId === OTHER_RUN ? 'present:other-run' : 'present:own';
  };
  const out: MarkOutcome = { exit: ran.status, calls: calls(), seen, own: ownWord() };
  if (variant === 's') out.other = fs.existsSync(other) ? 'present' : 'absent';
  return out;
}

/** CM_SERVER_MARK in the environment the server <pid> was started with: absent, empty or present. */
function markEnv(pid: number): string {
  const out = spawnSync('ps', ['eww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS });
  const token = (out.stdout ?? '').split(/\s+/).find((word) => word.startsWith('CM_SERVER_MARK='));
  return token === undefined ? 'absent' : token === 'CM_SERVER_MARK=' ? 'empty' : 'present';
}

/** An `up` (outside tmux) of a listening server with the entry missing (<entry> false) or a fault, judged. */
async function unmarkedRow(entry: boolean, fault = ''): Promise<MarkOutcome> {
  const lay = layout('outside');
  makeRepo(lay.repo, LISTEN_JS, entry);
  const port = await freePort();
  const ran = await up(lay, port, 'none', 30, fault ? { T_MARK_FAULT: fault } : {});
  const pid = Number(ran.state.server_pid);
  const env = markEnv(pid);
  return { exit: ran.status, calls: calls(), env, records: recordFiles().length, ...(await judgeServer(port, pid, lay.worker)) };
}

/** run-server.sh's state_set, failing for the one key mark_path (the guarded body, after the source). */
const STATE_SET_REFUSES_MARK_PATH = [
  'eval "t_real_state_set() $(declare -f state_set | sed 1d)"',
  'state_set() { if [ "$2" = mark_path ]; then return 1; fi; t_real_state_set "$@"; }',
].join('\n');

/**
 * run-server.sh's state_set_owned, which — once it wrote `up_pid` — puts <end file> (the fixture server ends by
 * itself) and watches UP_SERVER_PID with ps until it is gone or a zombie (no signal).
 */
const endAfterUpPidWrite = (endFile: string): string =>
  [
    'eval "t_real_state_set_owned() $(declare -f state_set_owned | sed 1d)"',
    'state_set_owned() {',
    '  t_real_state_set_owned "$@" || return 1',
    '  [ "$3" = up_pid ] || return 0',
    `  : > ${shq(endFile)}`,
    '  local t_i=0 t_st',
    '  while [ $t_i -lt 100 ]; do',
    '    t_st=$(ps -o stat= -p "$UP_SERVER_PID" 2>/dev/null | tr -d " ")',
    '    case "$t_st" in "" | Z*) break ;; esac',
    '    sleep 0.05',
    '    t_i=$((t_i + 1))',
    '  done',
    '}',
  ].join('\n');

/** run-server.sh's server_lstart_of, whose answer is marked when it is read from inside mark_write (FUNCNAME). */
const LSTART_READ_AT_WRITE_TOLD_APART = [
  'eval "t_real_server_lstart_of() $(declare -f server_lstart_of | sed 1d)"',
  'server_lstart_of() { if [ "${FUNCNAME[1]:-}" = mark_write ]; then printf "read-at-write %s\\n" "$(t_real_server_lstart_of "$1")"; else t_real_server_lstart_of "$1"; fi; }',
].join('\n');

async function t3(row: string): Promise<MarkOutcome> {
  switch (row) {
    case '1': {
      // The moment between the listen and the record (fixed by the stub): the mark names a record not yet written.
      const lay = layout('outside');
      fs.mkdirSync(markDir(), { mode: 0o700 });
      const record = path.join(markDir(), `${'a'.repeat(32)}.json`);
      const probe = await probeListeners(
        stubDeps([{ pid: 4321, port: 3871, cwd: lay.repo, command: `node ${lay.repo}/dist/server/server.js`, pgid: 4321, env: `CM_SERVER_MARK=${record}` }], false)
      );
      return { ...verdict(probe.entries, lay.worker, 'tcp/3871') };
    }
    case '2':
      return upAndJudge(layout('outside'), 'pane');
    case '3':
      return upAndJudge(layout('inside'), 'pane');
    case '3a':
      return upAndJudge(layout('ancestor'), 'pane');
    case '3b':
      return upAndJudge(layout('outside', 'inside'), 'pane');
    case '4':
      return upAndJudge(layout('outside'), 'none');
    case '5':
      return upAndJudge(layout('outside'), 'inherited');
    case '6':
      return upAndJudge(layout('outside'), 'pane', (record) => {
        // Cut short after two fields, in place (the same file, mode and owner).
        if (record) fs.writeFileSync(record, '{"v":1,"launcher":"run-server",');
      });
    case '7': {
      const lay = layout('outside');
      makeRepo(lay.repo, LISTEN_JS);
      const port = await freePort();
      const first = await up(lay, port, 'pane');
      const oldRecord = recordFiles()[0];
      const oldText = oldRecord ? fs.readFileSync(oldRecord, 'utf8') : '';
      const oldPgid = Number(first.state.server_pid);
      const stopped = down(lay);
      const oldAfterDown = oldRecord ? await markOf(oldRecord, oldPgid) : 'none';
      const second = await up(lay, port, 'pane');
      const newPid = Number(second.state.server_pid);
      const newRecord = recordFiles().find((file) => file !== oldRecord);
      const newWords = recordWords(newRecord, lay, second.state);
      const own = newRecord !== undefined && newWords.endsWith('run=state pgid=server') && newPid !== oldPgid ? 'own' : `not-own:${newWords}`;
      const judged = await judgeServer(port, newPid, lay.worker);
      let oldPutBack = 'none';
      if (oldRecord) {
        if (!fs.existsSync(oldRecord)) fs.writeFileSync(oldRecord, oldText, { mode: 0o600 });
        oldPutBack = await markOf(oldRecord, oldPgid);
      }
      return { exits: `${first.status} ${stopped.status} ${second.status}`, calls: calls(), newRecord: own, ...judged, oldAfterDown, oldPutBack };
    }
    case '8':
      return trapRow('');
    case '8r':
      return trapRow('r');
    case '8s':
      return trapRow('s');
    case '8e': {
      // The CM_DB_PATH check fails after go (run-server.sh's existing seam fault:up-db-unreadable: the server's
      // environment reads as unreadable, E8): `up` ends before the record's point.
      const lay = layout('outside');
      makeRepo(lay.repo, LISTEN_JS);
      const ran = await up(lay, await freePort(), 'none', 2, { CM_VERIFY_TEST_HANDOFF: 'fault:up-db-unreadable' });
      return { exit: ran.status, calls: calls(), records: recordFiles().length };
    }
    case '2l':
      return unmarkedRow(true, 'lstart-off');
    case 'm6-none':
      return unmarkedRow(false);
    case 'm6-prepare':
      return unmarkedRow(true, 'prepare-fails');
    case 'm6-answer':
      return unmarkedRow(true, 'prepare-answer');
    case 'm6-write':
      return unmarkedRow(true, 'write-fails');
    case 'end-in-write': {
      const lay = layout('outside');
      makeRepo(lay.repo, SELF_END_JS);
      const ran = await up(lay, await freePort(), 'none', 0, { T_MARK_FAULT: 'end-in-write', T_END_FILE: path.join(lay.runDir, END_FILE) });
      return { exit: ran.status, calls: calls(), records: recordFiles().length, server: alive(Number(ran.state.server_pid)) ? 'alive' : 'dead' };
    }
    case 'path-unkept': {
      const lay = layout('outside');
      makeRepo(lay.repo, LISTEN_JS);
      const ran = await up(lay, await freePort(), 'none', 30, {}, STATE_SET_REFUSES_MARK_PATH);
      return { exit: ran.status, calls: calls(), records: recordFiles().length, server: alive(Number(ran.state.server_pid)) ? 'alive' : 'dead' };
    }
    case 'stuck': {
      const lay = layout('outside');
      makeRepo(lay.repo, STUCK_JS);
      const ran = await up(lay, await freePort(), 'none');
      const stopped = down(lay, 'STOP_WAIT_TENTHS=10');
      // The way of LEADER_STUCK: TERM was sent and the leader did not end in the wait (stop_recorded's words).
      const waited = new RegExp(`pid ${ran.state.server_pid} did not exit within`).test(stopped.stderr);
      const files = recordFiles();
      let own = 'absent';
      if (files.length > 0) {
        const r = JSON.parse(fs.readFileSync(files[0], 'utf8')) as { runId?: unknown };
        own = r.runId === ran.state.run_id ? 'present:own' : `present:${String(r.runId)}`;
      }
      return { exit: ran.status, calls: calls(), own, server: alive(Number(ran.state.server_pid)) ? 'alive' : 'dead', down: waited ? 'did-not-exit' : `other (exit ${stopped.status})` };
    }
    case 'end-between-writes': {
      const lay = layout('outside');
      makeRepo(lay.repo, SELF_END_JS);
      const ran = await up(lay, await freePort(), 'none', 0, {}, endAfterUpPidWrite(path.join(lay.runDir, END_FILE)));
      return {
        exit: ran.status,
        calls: calls(),
        records: recordFiles().length,
        server: alive(Number(ran.state.server_pid)) ? 'alive' : 'dead',
        status: ran.state.status ?? 'none',
      };
    }
    case 'lstart-given': {
      const lay = layout('outside');
      makeRepo(lay.repo, LISTEN_JS);
      const given = path.join(root, 'lstart.given');
      const ran = await up(lay, await freePort(), 'none', 30, { T_MARK_LSTART: given }, LSTART_READ_AT_WRITE_TOLD_APART);
      const value = fs.existsSync(given) ? fs.readFileSync(given, 'utf8') : '(none)';
      return { exit: ran.status, calls: calls(), lstart: value !== '' && value === ran.state.server_lstart ? 'fork' : `other:${value}`, records: recordFiles().length };
    }
    case '9': {
      // Children of the group 5000 listening on other ports, without a mark (server.ts drops CM_SERVER_MARK).
      const lay = layout('outside');
      const probe = await probeListeners(
        stubDeps(
          [
            { pid: 5001, port: 4001, cwd: lay.repo, command: `node ${lay.repo}/dist/server/server.js`, pgid: 5000, env: 'A=1' },
            { pid: 5002, port: 4002, cwd: lay.repo, command: `node ${lay.repo}/helper.js`, pgid: 5000, env: 'A=1' },
          ],
          false
        )
      );
      const v = verdict(probe.entries, lay.worker, 'tcp/4001');
      return {
        commandmateChild: `${v.status} ${v.where} ${v.owner} ${v.mark}`,
        otherChild: probe.entries.some((entry) => entry.key === 'tcp/4002') ? 'listed' : 'not-listed',
      };
    }
    default:
      throw new Error(`unknown row ${row}`);
  }
}

// ------------------------------------------------------------------ the entry, in-process

interface CliModule {
  runServerMarkCli(
    argv: readonly string[],
    io: { out(text: string): void; err(text: string): void },
    overrides?: Record<string, unknown>
  ): number;
}

/** A complete v1 run-server record for the removal cases (pgid 4300, LSTART, run R1). */
function removalRecord(fields: Record<string, unknown> = {}): string {
  return `${JSON.stringify({
    v: 1,
    launcher: 'run-server',
    pgid: 4300,
    leaderStartTime: LSTART,
    launcherCwd: root,
    worktreeRoot: null,
    repoRoot: root,
    session: 'no-tmux',
    launchedAt: '2026-12-20T00:00:00.000Z',
    runId: 'R1',
    ...fields,
  })}\n`;
}

/** <pid>'s start time as the writer reads it (`LC_ALL=C TZ=UTC0 ps -o lstart=`). */
function lstartOf(pid: number): string {
  const out = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' }, timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS });
  return (out.stdout ?? '').trim().replace(/\s+/g, ' ');
}

async function cli(c: string): Promise<MarkOutcome> {
  // Imported here: the entry is new (before the fix the import fails and so does the row).
  const mod = (await import('@/cli/utils/server-mark-cli')) as unknown as CliModule;
  const base = path.join(root, 'cb');
  const dir = path.join(base, `commandmate-server-marks-${UID}`);
  const hex = '0123456789abcdef0123456789abcdef';
  const file = path.join(dir, `${hex}.json`);
  const run = (argv: string[]): { exit: number; out: string } => {
    let out = '';
    const exit = mod.runServerMarkCli(argv, { out: (t) => (out += t), err: () => undefined }, { base: () => base, env: () => ({}) });
    return { exit, out };
  };
  const files = (): number => (fs.existsSync(dir) ? fs.readdirSync(dir).length : 0);
  const privateDir = (): void => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  };
  if (c.startsWith('prepare')) {
    if (c !== 'prepare-base-missing') fs.mkdirSync(base);
    if (c === 'prepare-dir-not-private') {
      fs.mkdirSync(dir, { mode: 0o755 });
      fs.chmodSync(dir, 0o755);
    }
    const r = run(c === 'prepare-extra-arg' ? ['prepare', 'x'] : ['prepare']);
    const shaped = new RegExp(`^${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[0-9a-f]{32}\\.json\\n?$`).test(r.out);
    const out: MarkOutcome = { exit: r.exit, stdout: shaped ? 'record-path' : r.out, files: files() };
    if (c === 'prepare') out.dir = (fs.statSync(dir).mode & 0o777) === 0o700 ? 'private' : 'open';
    return out;
  }
  if (c.startsWith('write')) {
    fs.mkdirSync(base);
    privateDir();
    if (c === 'write-dir-not-private') fs.chmodSync(dir, 0o755);
    const cwd = path.join(root, 'wc');
    const repo = path.join(root, 'wr');
    fs.mkdirSync(cwd);
    fs.mkdirSync(repo);
    assertSubprocessCompleted(spawnSync('git', ['init', '-q', cwd], { encoding: 'utf8', timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS }), 'git init');
    if (c === 'write-exists') fs.writeFileSync(file, 'x', { mode: 0o600 });
    const pid = c === 'write-pid-gone' ? deadPid() : process.pid;
    const lstart = c === 'write-pid-gone' || c === 'write-lstart-differs' ? LSTART : c === 'write-lstart-empty' ? '' : lstartOf(pid);
    const args: Record<string, string> = {
      '--path': c === 'write-path-outside' ? path.join(root, `${hex}.json`) : file,
      '--pid': String(pid),
      '--lstart': lstart,
      '--cwd': c === 'write-relative-cwd' ? 'wc' : cwd,
      '--repo-root': repo,
      '--run-id': c === 'write-bad-run-id' ? '../x y' : 'R1',
    };
    const r = run(['write', ...Object.entries(args).flat()]);
    let record = 'none';
    if (c === 'write-exists') {
      record = fs.readFileSync(file, 'utf8') === 'x' ? 'as-before' : 'changed';
    } else if (fs.existsSync(file)) {
      const w = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      const place = (value: unknown, name: string, of: string): string => (value === fs.realpathSync(of) ? name : `other:${String(value)}`);
      record = `${String(w.launcher)} cwd=${place(w.launcherCwd, 'cwd', cwd)} root=${place(w.worktreeRoot, 'git', cwd)} repo=${place(w.repoRoot, 'repo', repo)} session=${String(w.session)} run=${w.runId === 'R1' ? 'given' : String(w.runId)} pgid=${w.pgid === pid ? 'pid' : String(w.pgid)}`;
    }
    const out: MarkOutcome = { exit: r.exit, record };
    if (c === 'write') out.mode = fs.existsSync(file) ? (fs.statSync(file).mode & 0o777).toString(8) : 'none';
    return out;
  }
  // remove-* and unknown-verb
  fs.mkdirSync(base);
  privateDir();
  const contents: Record<string, string> = {
    remove: removalRecord(),
    'remove-other-run': removalRecord({ runId: 'R2' }),
    'remove-other-pgid': removalRecord({ pgid: 4301 }),
    'remove-other-lstart': removalRecord({ leaderStartTime: 'Fri Nov 21 03:04:05 2026' }),
    'remove-broken': '{"v":1,"launcher":"run-server",',
    'remove-daemon': removalRecord({ launcher: 'daemon' }),
    'remove-no-run-id': `${JSON.stringify({ ...JSON.parse(removalRecord()), runId: undefined })}\n`,
    'remove-missing-arg': removalRecord(),
    'unknown-verb': removalRecord(),
  };
  // remove-path-outside: a complete record of the run, at a path that is not a record path (beside the directory).
  const target = c === 'remove-path-outside' ? path.join(root, `${hex}.json`) : file;
  if (c === 'remove-symlink') {
    const linked = path.join(root, 'target.json');
    fs.writeFileSync(linked, removalRecord(), { mode: 0o600 });
    fs.symlinkSync(linked, file);
  } else if (c === 'remove-path-outside' || c === 'remove-dir-not-private') {
    fs.writeFileSync(target, removalRecord(), { mode: 0o600 });
    if (c === 'remove-dir-not-private') fs.chmodSync(dir, 0o755);
  } else if (contents[c] !== undefined) {
    fs.writeFileSync(file, contents[c], { mode: 0o600 });
  }
  const argv =
    c === 'unknown-verb'
      ? ['frob', '--path', file]
      : ['remove', '--path', target, '--pgid', '4300', ...(c === 'remove-missing-arg' ? [] : ['--lstart', LSTART]), '--run-id', 'R1'];
  const r = run(argv);
  let present = false;
  try {
    fs.lstatSync(target);
    present = true;
  } catch {
    present = false;
  }
  return { exit: r.exit, file: present ? 'present' : 'absent' };
}

// ------------------------------------------------------------------ the tests

describe.skipIf(!HAS_TOOLS)('the judge’s UAT server carries a launch mark, and env-clean attributes it by the mark (#4814 PR-C: T3)', () => {
  defineTableTest<MarkOutcome>({
    name: 'run-server.sh up × T3 row (moment × launch origin × record) → env-clean verdict, where, owner and the record (#4814)',
    axes: {
      row: {
        values: T3_ROWS,
        neutral: '2',
        alike: [{ value: '3b', reason: 'the run dir is not an input of the attribution (M2): only the run dir moves into the worker, the verdict is 2’s (negative control)' }],
      },
    },
    oracle: markOracle,
    run: (r: TableRow) => t3(r.row as string),
  });

  it('server.ts drops CM_SERVER_MARK (row 9: the server’s children do not carry the mark)', () => {
    expect(fs.readFileSync(SERVER_TS, 'utf8').split('\n').some((line) => /^delete process\.env\.CM_SERVER_MARK;?$/.test(line.trim()))).toBe(true);
  });
});

describe.skipIf(!has('git'))('the entry server-mark-cli: prepare / write / remove and their exits (#4814 PR-C)', () => {
  defineTableTest<MarkOutcome>({
    name: 'server-mark-cli × case (verb × arguments × what is there) → exit, output and the record (#4814)',
    axes: {
      case: { values: CLI_ROWS, neutral: 'remove' },
    },
    oracle: cliOracle,
    run: (r: TableRow) => cli(r.case as string),
  });
});

// ------------------------------------------------------------------ one writer (H2)

/** Words of a record's JSON, which only daemon.ts's writer may spell. */
const RECORD_WORDS = [/"v"\s*:/, /\bleaderStartTime\b/, /\blauncherCwd\b/, /\bworktreeRoot\b/, /\blaunchedAt\b/, /"launcher"\s*:/, /"pgid"\s*:/, /"session"\s*:/, /"repoRoot"\s*:/, /"runId"\s*:/];

/** Lines of <sh> (comments aside) that build a record, and whether it asks the entry to write. */
function writerProblems(sh: string): string[] {
  const problems: string[] = [];
  sh.split('\n').forEach((line, i) => {
    const code = line.trim();
    if (code.startsWith('#')) return;
    for (const re of RECORD_WORDS) if (re.test(code)) problems.push(`${i + 1}: ${code}`);
  });
  if (!/node "\$SERVER_MARK_CLI" write\b/.test(sh)) problems.push('no `node "$SERVER_MARK_CLI" write`');
  return problems;
}

describe('run-server.sh does not build a record: daemon.ts’s writer, through the entry, is the one writer (#4814 H2)', () => {
  const sh = fs.readFileSync(path.join(REPO_ROOT, RUN_SERVER_REL), 'utf8');

  it('no record JSON in run-server.sh, and it asks `node "$SERVER_MARK_CLI" write`', () => {
    expect(writerProblems(sh)).toStrictEqual([]);
  });

  it('negative controls: a record built in bash is found, and so is a run-server.sh that does not call the entry', () => {
    const built = `${sh}\nprintf '{"v":1,"leaderStartTime":"%s"}\\n' "$x" > "$p"\n`;
    expect(writerProblems(built).length).toBeGreaterThan(0);
    expect(writerProblems(sh.split('"$SERVER_MARK_CLI" write').join('"$SERVER_MARK_CLI" w')).length).toBeGreaterThan(0);
  });
});

// ------------------------------------------------------------------ no signal from the wrapper or a body (r3 §1-2)

/** Lines of <text> that send a signal (node's process.kill, a kill command), comments aside. */
function signalSends(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => !line.startsWith('//') && !line.startsWith('#') && !line.startsWith('*'))
    .filter((line) => /\bprocess\.kill\b|(^|[\s;&|(`])kill(\s|$)/.test(line));
}

describe('the entry’s wrapper and the guarded bodies send no signal: a server that has to end ends by itself (#4814 r3)', () => {
  const texts = (): string[] => [cliWrapper('/bundle.js'), STATE_SET_REFUSES_MARK_PATH, endAfterUpPidWrite('/x/end-now'), LSTART_READ_AT_WRITE_TOLD_APART, 'STOP_WAIT_TENTHS=10'];

  it('no kill / process.kill in the wrapper or in a body', () => {
    expect(texts().flatMap(signalSends)).toStrictEqual([]);
  });

  it('negative controls: a process.kill in the wrapper and a kill in a body are found', () => {
    const wrapper = cliWrapper('/bundle.js').replace("fs.writeFileSync(process.env.T_END_FILE, '');", "process.kill(pid, 'SIGKILL');");
    expect(signalSends(wrapper).length).toBe(1);
    expect(signalSends(`${endAfterUpPidWrite('/x/end-now')}\nkill -s KILL "$UP_SERVER_PID"`).length).toBe(1);
  });
});

// ------------------------------------------------------------------ every run of run-server.sh is guarded

/** <src> without its block comments and its whole-line // comments. */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

function literalText(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join('${}');
  return null;
}

function calleeName(expr: ts.Expression): string {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr) || ts.isCallExpression(expr)) return calleeName(expr.expression);
  return '';
}

/** A test's or a table's name, or a label given to runGuarded / assertSubprocessCompleted: not code that runs. */
function isNameTag(node: ts.Node): boolean {
  const parent = node.parent;
  if (ts.isPropertyAssignment(parent) && parent.initializer === node && parent.name.getText() === 'name') return true;
  if (!ts.isCallExpression(parent)) return false;
  const callee = calleeName(parent.expression);
  const at = parent.arguments.indexOf(node as ts.Expression);
  if ((callee === 'describe' || callee === 'it') && at === 0) return true;
  if (callee === 'runGuarded' && at === 3) return true;
  return callee === 'assertSubprocessCompleted' && at === 1;
}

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

const SCRIPT_WORD = ['run', 'server'].join('-');

/** Literals holding run-server.sh's path, and the name cut up. */
function pathSpellings(src: string): string[] {
  const cut = [new RegExp(`(['"\`])run-\\1\\s*\\+`, 'g'), new RegExp(`(['"\`])server\\.sh\\1`, 'g')];
  return [
    ...codeLiterals(src).filter((l) => l.text.includes(`${SCRIPT_WORD}.sh`)).map((l) => `${l.line}: ${l.text}`),
    ...cut.flatMap((re) => [...codeOnly(src).matchAll(re)].map((m) => m[0])),
  ];
}

const GUARDED_HELPERS = new Set([['guarded', 'Script'].join('')]);
const ENTRY = new RegExp(`\\b${'main'} (up|down|cleanup)\\b|\\b${'cmd'}_(up|down|cleanup)\\b|(^|[\\s;&|(])(\\.|source)\\s+\\S*${SCRIPT_WORD}`);

/** Entries (main / cmd_ up, down, cleanup, or a source of run-server.sh) in a literal outside guardedScript's arguments. */
function entriesOutsideHelpers(src: string): string[] {
  const out: string[] = [];
  for (const literal of codeLiterals(src)) {
    const m = ENTRY.exec(literal.text);
    if (!m) continue;
    let node: ts.Node = literal.node;
    let inside = false;
    while (node.parent) {
      const parent = node.parent;
      if (ts.isCallExpression(parent) && GUARDED_HELPERS.has(calleeName(parent.expression)) && parent.arguments.some((arg) => arg === node)) {
        inside = true;
        break;
      }
      node = parent;
    }
    if (!inside) out.push(`${literal.line}: ${m[0].trim()}`);
  }
  return out;
}

/** In guardedScript: the copy sourced, then the guards, then the body — in that order. */
function guardedOrderProblems(src: string): string[] {
  const at = src.indexOf(`function ${['guarded', 'Script'].join('')}(`);
  if (at < 0) return ['no helper'];
  const helper = src.slice(at, src.indexOf('\n}\n', at));
  const sourced = helper.indexOf(['RUN', 'SERVER', 'REL'].join('_'));
  const guarded = helper.indexOf('guards()');
  const body = helper.search(/\bbody\]/);
  if (sourced < 0 || guarded < 0 || body < 0) return ['a part is missing'];
  return sourced < guarded && guarded < body ? [] : [`order: source ${sourced}, guards ${guarded}, body ${body}`];
}

/** Every spawn of bash / tmux in <src> outside the run helpers (runGuarded, runInPane) and the tmux setup of `up`. */
function bashSpawnsOutsideHelpers(src: string): string[] {
  const file = ts.createSourceFile('scan.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const allowed = new Set(['runGuarded', 'runInPane']);
  const out: string[] = [];
  const visit = (node: ts.Node, fn: string): void => {
    let here = fn;
    if (ts.isFunctionDeclaration(node) && node.name) here = node.name.text;
    if (ts.isCallExpression(node) && /^(spawn|spawnSync|execFile|execFileSync|execSync)$/.test(calleeName(node.expression))) {
      const first = node.arguments[0];
      if (first && literalText(first) === 'bash' && !allowed.has(here)) {
        out.push(`${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${node.getText().slice(0, 60)}`);
      }
    }
    ts.forEachChild(node, (child) => visit(child, here));
  };
  visit(file, '');
  return out;
}

describe('every run of run-server.sh in this file goes through guardedScript (#4814 PR-C, as I-2 of run-owner-race-4814)', () => {
  const src = fs.readFileSync(__filename, 'utf8');

  it("run-server.sh's path is spelled once in the code (its definition)", () => {
    expect(pathSpellings(src).length).toBe(1);
  });

  it('every entry (`main` with up, down or cleanup) is inside the arguments of guardedScript', () => {
    expect(entriesOutsideHelpers(src)).toStrictEqual([]);
  });

  it('guardedScript sources the copy, then installs the guards, then puts the body last', () => {
    expect(guardedOrderProblems(src)).toStrictEqual([]);
  });

  it('bash is spawned only by runGuarded and runInPane', () => {
    expect(bashSpawnsOutsideHelpers(src)).toStrictEqual([]);
  });

  it('negative controls: another spelling, an entry outside guardedScript, a body before the guards, a bash spawned elsewhere are found', () => {
    const q = "'";
    expect(pathSpellings(`${src}\nconst again = ${q}scripts/uat/${SCRIPT_WORD}.sh${q};\n`).length).toBe(2);
    const entry = ['main', 'up'].join(' ');
    expect(entriesOutsideHelpers(`${src}\nrunGuarded(${q}${entry} --port 1${q}, {}, ${q}/${q}, ${q}x${q});\n`).length).toBe(1);
    expect(src.includes('guards(), body]')).toBe(true);
    expect(guardedOrderProblems(src.replace('guards(), body]', 'body, guards()]')).length).toBe(1);
    expect(bashSpawnsOutsideHelpers(`${src}\nfunction elsewhere(): void {\n  spawnSync(${q}bash${q}, [${q}-c${q}, ${q}:${q}]);\n}\n`).length).toBe(1);
  });
});

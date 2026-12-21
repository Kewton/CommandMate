/**
 * Issue #4908 (stage 1): every act of `scripts/uat/run-server.sh` — a signal, the launch mark's entry, a write of the
 * state, a success being fixed — and what was looked at just before it, held as a list. The product is not changed.
 *
 * "It acts on a value it judged earlier" came back four times in #4814: the look and the act are two statements, and
 * a fix that added a look here left another there, or let a command in between. The tests of that time asked "does it
 * stop when the value differs", never "what stands between". This one asks that, for every act.
 *
 * One table (tests/helpers/table-test), a row an act (44), held to run-server-value-at-use-4908.oracle.ts, which is
 * written by hand. Each row is read twice (run-server-value-at-use-4908.scan.ts):
 *   - from the script's text: what the act is, the nearest look, what is between, the statement just before;
 *   - from a run (`seen`): a DEBUG trap (`set -o functrace`) records every command of a real run of the script, and
 *     the look is judged by the pid / the file it was really given and by how it ended. The order the trap records
 *     was the same on macOS's bash 3.2 and on Linux's bash 5.2, twice each (measured on `up` and `down`).
 * A look counts only when its refusal does not come to the act, when it compares a value fixed before (not the thing
 * read again), and when nothing it goes by is given a value after it; the statements that give those values and the
 * calls of the functions that act are held as lists too. What was found missing in the review of 08c529d2a has a
 * control each (`#4908 r1`), and the looks are broken by machine for every act.
 *
 * Beside the lists, which know only what they look for, the whole file is held by prints (PIECES): any letter of
 * run-server.sh changed is red. It is that ONE file: what it loads or calls (verify-run.sh, run-lock.sh, machine-lock.sh,
 * port-pids.sh, server-mark-cli.js), and functions or a BASH_ENV of the environment, are outside. When stage 2 changes
 * the script and writes new prints, the prints say nothing about that change: the lists do.
 *
 * A `weak` or a `none` in the oracle is a baseline, not a mark of safety: see its head.
 *
 * The scenes: `up` and `down` whole (one after the other on one run dir); `up` whole with the state made unwritable
 * at the fork, and past its limit (CM_VERIFY_TEST_HANDOFF=pause:child-first-go, a 1 s deadline; the pid alone with
 * handoff-group#2=EIO); `cleanup` whole; `down` on a state written by the test; `up_on_exit` and `up_handoff_fail`
 * called with the memory of a run set by hand (as run-owner-race-4814 does). No seam was added to the product.
 *
 * Safety:
 *   - each scene has a mkdtemp dir of its own and runs a COPY of the script in it (the controls change the copy). HOME,
 *     CODEX_HOME, TMPDIR, CM_UAT_SOCK_BASE, CM_RUN_LOCK_DIR and the launch mark's entry (a stub that writes down its
 *     arguments) are in that dir;
 *   - every run goes through guardedScript: the script sourced, then the guards, then the body. The guards let the
 *     lock's functions through only for this sandbox's lock and queue, letter for letter (else OUTSIDE_SANDBOX and
 *     exit 64 before anything is done), as run-owner-race-4814's;
 *   - `kill` is wrapped: a signal goes only to a process this scene started (a child of its shell, one it wrote down
 *     with its start time — the one it still has —, or a member of the group such a one leads); any other is not sent,
 *     is written down and fails the test. No body and no copy may go round the wrapper (`builtin kill`, a path). The test's own clean-up signals only what is written down there and still has that start time;
 *   - wherever the test is cut (the 60 s limit, a SIGKILL, vitest gone) what it started ends by itself: a scene's shell
 *     and the child it forks have an alarm (LIFE_SEC, kept through exec), the test's server its own timer;
 *   - a process is told by its number and its start time, and ps gives that in whole seconds: a number used again within
 *     the same second, and one that changes hands in the moment between the look and the signal, are not told apart
 *     (nor are they by the script's own looks);
 *   - `tmux` is a stub (no tmux server is started) and the port is not opened: the test's server writes a file and
 *     find_listen_pids_by_port reads it;
 *   - the last describe holds, by a scan of this file, that nothing here starts the script without the guards.
 *
 * @vitest-environment node
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { defineTableTest } from '../../../helpers/table-test';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS } from '@tests/helpers/real-shell-budget';
import { deadPid } from '@tests/helpers/dead-pid';
import { removeTempDir } from '@tests/helpers/temp-dir';
import {
  CALLS,
  COUNTS,
  FILES,
  FLAGS,
  GIVEN,
  OLD_FORM,
  OPAQUE,
  OUTSIDE,
  PIECES,
  POINTS,
  STATIC_ROWS,
  UNGRADED,
  valueAtUseOracle,
  type OraclePoint,
} from './run-server-value-at-use-4908.oracle';
import { CAPS, TRACED, TraceReadError, callInside, gradeTrace, hasIdentity, piecesOf, readTrace, scanScript, type Fixed, type Point, type Scan, type Seen, type TraceRecord } from './run-server-value-at-use-4908.scan';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const RUN_SERVER = path.join(REPO_ROOT, 'scripts/uat/run-server.sh');
/** What the script loads, copied beside its copy. */
const LOADED = ['scripts/uat/run-lock.sh', 'scripts/lib/machine-lock.sh', 'scripts/lib/port-pids.sh', '.claude/skills/cmate-verify/scripts/verify-run.sh'];
const SOURCE = fs.readFileSync(RUN_SERVER, 'utf8');
const SCAN = scanScript(SOURCE);

const RUN_ID = '261222000000-0a1d';
/** How long anything a scene starts lives at most (V13): its shell, the child it forks and the test's server. */
const LIFE_SEC = 120;
/** `perl` sets the alarm and becomes the command: SIGALRM ends that process, whoever is left to look after it. */
const WITH_LIFE = ['-e', 'alarm shift; exec @ARGV or die'];
const nameOf = (point: Point): string => `${point.kind} ${point.fn}#${point.nth}`;

// ------------------------------------------------------------------ the sandbox

interface Box {
  root: string;
  lifeSec: number;
  runDir: string;
  state: string;
  own: string;
  refused: string;
  trace: string;
  markArgs: string;
}

/** The start time as run-server.sh reads it (server_lstart_of), or '' when the pid is not there. */
function lstartOf(pid: number): string {
  const out = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' }, encoding: 'utf8' });
  return out.stdout.trim().replace(/\s+/g, ' ');
}

const SERVER_JS = `
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const root = __dirname;
const own = (pid) => {
  const env = { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC0' };
  const lstart = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { env, encoding: 'utf8' }).stdout.trim().replace(/\\s+/g, ' ');
  fs.appendFileSync(path.join(root, 'own'), pid + ' ' + lstart + '\\n');
};
own(process.pid);
if (fs.existsSync(path.join(root, 'with-member'))) own(spawn('sleep', ['60'], { stdio: 'ignore' }).pid);
fs.writeFileSync(path.join(root, 'listening'), process.pid + '\\n');
setTimeout(() => process.exit(0), 1000 * Number(fs.readFileSync(path.join(root, 'life'), 'utf8')));
`;

const MARK_JS = `
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '../../../..');
const args = process.argv.slice(2);
const record = path.join(root, 'mark.json');
fs.appendFileSync(path.join(root, 'mark-args'), JSON.stringify(args) + '\\n');
if (args[0] === 'prepare') console.log(record);
if (args[0] === 'write') fs.writeFileSync(record, '{}');
if (args[0] === 'remove') fs.rmSync(record);
`;

function makeBox(script: string, lifeSec = LIFE_SEC): Box {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v'));
  const put = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  for (const file of LOADED) put(`repo/${file}`, fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'));
  put('repo/scripts/uat/run-server.sh', script);
  put('repo/dist/cli/utils/server-mark-cli.js', MARK_JS);
  put('server.js', SERVER_JS);
  put('life', String(lifeSec));
  put('own', '');
  put('refused', '');
  for (const dir of ['home', 'codex', 'tmp', 'pause', 'run']) fs.mkdirSync(path.join(root, dir));
  const at = (name: string): string => path.join(root, name);
  return { root, lifeSec, runDir: at('run'), state: at('run/uat-run.state'), own: at('own'), refused: at('refused'), trace: at('trace'), markArgs: at('mark-args') };
}

/**
 * Lets a child that still waits at the seam go (its shell is gone: it withdraws by itself), signals what this box
 * started and is still that process (its start time), then removes the box.
 */
function clearBox(box: Box): void {
  const own = fs.readFileSync(box.own, 'utf8').split('\n');
  own.push(`${stateValue(box, 'server_pid')} ${stateValue(box, 'server_lstart')}`);
  fs.writeFileSync(path.join(box.root, 'pause/child-first-go.go'), '');
  for (const line of new Set(own)) {
    const at = line.indexOf(' ');
    if (at > 0) killOwn(Number(line.slice(0, at)), line.slice(at + 1));
  }
  // A child cut off before its pid was written down: it is seen by the box's path in its arguments, and waited for.
  const waits = (): boolean => fs.existsSync(path.join(box.root, 'pause/child-first-go.reached')) && spawnSync('ps', ['-A', '-ww', '-o', 'command='], { encoding: 'utf8' }).stdout.split('\n').some((line) => line.includes(' cm-uat-child ') && line.includes(`${path.basename(box.root)}/`));
  for (let left = 50; left > 0 && waits(); left--) spawnSync('sleep', ['0.1']);
  removeTempDir(box.root);
}

/** SIGKILL to <pid> only while its start time is <lstart>, the one written down when it was started. */
function killOwn(pid: number, lstart: string): void {
  if (!(pid > 1) || lstart === '' || lstartOf(pid) !== lstart) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // ended meanwhile
  }
}

const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

function guards(box: Box): string {
  return [
    `SB_ROOT=${shq(box.root)}`,
    "SB_NL=$'\\n'",
    'SB_LOCK="$SB_ROOT/a.lock"',
    'SB_QUEUE="$SB_ROOT/a.queue"',
    'sb_outside() { echo "OUTSIDE_SANDBOX:$*" | tee -a "$SB_ROOT/refused" >&2; exit 64; }',
    'for sb_v in "$HOME" "$CODEX_HOME" "$TMPDIR" "$SERVER_MARK_CLI" "$SERVER_ENTRY"; do case "$sb_v" in "$SB_ROOT"/*) ;; *) sb_outside "$sb_v" ;; esac; done',
    '[ "$SOCK_BASE" = "$SB_ROOT" ] || sb_outside "SOCK_BASE=$SOCK_BASE"',
    'sb_lock() { [ "$1" = "$SB_LOCK" ] || sb_outside "lock=$1"; }',
    'sb_pair() { sb_lock "$1"; [ "$2" = "$SB_QUEUE" ] || sb_outside "queue=$2"; }',
    'for sb_f in run_lock_dir lock_acquire_path lock_release_held lock_release_as_head; do eval "sb_real_$sb_f() $(declare -f "$sb_f" | sed 1d)"; done',
    'run_lock_dir() { local d; d=$(sb_real_run_lock_dir); sb_lock "$d"; printf "%s\\n" "$d"; }',
    'lock_acquire_path() { sb_pair "$1" "$2"; sb_real_lock_acquire_path "$@"; }',
    'lock_release_held() { sb_lock "$1"; sb_real_lock_release_held "$@"; }',
    'lock_release_as_head() { sb_pair "$1" "$2"; sb_real_lock_release_as_head "$@"; }',
    // No tmux server, no port.
    'tmux() { case "$*" in *display-message*) echo 1 ;; esac; return 0; }',
    'find_listen_pids_by_port() { cat "$SB_ROOT/listening" 2>/dev/null; return 0; }',
    // What `up` forks (`env -i … &`, a shell of its own) lives LIFE_SEC at most, through its execs.
    `env() { [ "$BASH_SUBSHELL" -gt 0 ] || sb_outside "env $*"; exec perl ${WITH_LIFE.map(shq).join(' ')} ${box.lifeSec} env "$@"; }`,
    // A signal goes only to this scene's own processes: a number written down with the start time it still has, or a
    // child of this shell nobody wrote down yet.
    'sb_lstart() { LC_ALL=C TZ=UTC0 ps -o lstart= -p "$1" 2>/dev/null | tr -s " " | sed "s/^ //; s/ $//"; }',
    'sb_note() { printf "%s %s\\n" "$1" "$(sb_lstart "$1")" >>"$SB_ROOT/own"; }',
    'sb_own() {',
    '  local now',
    '  [ -n "$1" ] || return 1',
    '  now=$(sb_lstart "$1"); [ -n "$now" ] || return 1',
    '  if grep -q "^$1 " "$SB_ROOT/own"; then grep -qxF "$1 $now" "$SB_ROOT/own"; return; fi',
    '  [ "$(ps -o ppid= -p "$1" 2>/dev/null | tr -d " ")" = "$$" ] || return 1',
    '  sb_note "$1"',
    '}',
    'kill() {',
    '  local t=""',
    '  case "$1 ${2:-}" in "-0 "* | "-s 0" | -l*) builtin kill "$@"; return ;; esac',
    '  for t in "$@"; do :; done',
    '  t=${t#-}',
    '  if sb_own "$t" || sb_own "$(ps -o pgid= -p "$t" 2>/dev/null | tr -d " ")"; then builtin kill "$@"; return; fi',
    '  echo "signal not sent: $*" >>"$SB_ROOT/refused"',
    '  return 1',
    '}',
    // A child of this shell for the scenes that call one function; `leader`: of a group of its own.
    'sb_child() { [ "$1" != leader ] || set -m; CM_DB_PATH="$SB_ROOT/run/uat.db" node "$SB_ROOT/server.js" </dev/null >/dev/null 2>&1 & SB_CHILD=$!; set +m; sb_note "$SB_CHILD"; while [ ! -s "$SB_ROOT/listening" ]; do sleep 0.05; done; }',
  ].join('\n');
}

/**
 * The DEBUG trap: a record a command, as readTrace reads it. In one statement, before anything else can change them:
 * PIPESTATUS (`$?` is 0 after an `if` whose condition was false, PIPESTATUS is not), LINENO, FUNCNAME, `$*`, the
 * variables the looks compare and the command.
 *
 * The shells of a pipeline, and a child and its parent, write at the same time. bash writes a line in one piece only up
 * to 1024 bytes (measured: rows of 1100 came apart), and its own newline ends a piece: so newlines are made blanks, in every part, and
 * each part is cut at its CAPS, 1000 bytes in all, with the length it had written beside it. The shell counts bytes, not
 * characters: boxEnv sets LC_ALL=C. The wrapper `env` below (all the environment as its arguments) is not recorded.
 */
const RECORD_TRAP = [
  `trap 'SB_P="\${PIPESTATUS[0]:-0}" SB_L="$LINENO" SB_F="\${FUNCNAME[*]:-main}" SB_F="\${SB_F//$SB_NL/ }" SB_A="\${*//$SB_NL/ }"`,
  `SB_V="${TRACED.map((name) => `\${${name}-}`).join('|')}" SB_V="\${SB_V//$SB_NL/ }" SB_C="\${BASH_COMMAND//$SB_NL/ }";`,
  '[ "${FUNCNAME[0]:-main}" = env ] ||',
  `printf "\\035%s\\037%s\\037%s\\037%s\\037%s\\037%s\\037%s\\037%s\\036\\n" "$SB_P" "$BASH_SUBSHELL" "$SB_L" "\${#SB_F} \${#SB_A} \${#SB_V} \${#SB_C}"`,
  `"\${SB_F:0:${CAPS.stack}}" "\${SB_A:0:${CAPS.args}}" "\${SB_V:0:${CAPS.values}}" "\${SB_C:0:${CAPS.command}}" >>"$SB_ROOT/trace"' DEBUG`,
].join(' ');

/** What signals without the wrapper of `kill`, or takes it away. */
const ROUND_THE_WRAPPER = /\b(?:builtin|command|env|exec|xargs)\s+(?:-\S+\s+)*kill\b|\/kill\b|\bunset\s+-f\b/;

/** The one script every run is: the copy sourced, the guards, the recording, then <body>. */
function guardedScript(box: Box, body: string): string {
  return ['set -u', `. ${shq(`${box.root}/repo/scripts/uat/run-server.sh`)}`, guards(box), `sb_body() {\n${body}\n}`, 'set -o functrace', RECORD_TRAP, 'sb_body'].join('\n');
}

function boxEnv(box: Box, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (/^(CM_|TMUX|BASH_ENV$|ENV$|MACHINE_LOCK_|LOCK_|HANDOFF_)/.test(key)) delete env[key];
  return {
    ...env,
    CM_RUN_LOCK_DIR: path.join(box.root, 'a.lock'),
    CM_UAT_SOCK_BASE: box.root,
    CM_UAT_SERVER_ENTRY: path.join(box.root, 'server.js'),
    CODEX_HOME: path.join(box.root, 'codex'),
    HOME: path.join(box.root, 'home'),
    TMPDIR: path.join(box.root, 'tmp'),
    ...extra,
    LC_ALL: 'C',
  };
}

interface Ran {
  status: number;
  stderr: string;
  records: TraceRecord[];
}

/** The records of <box>'s run of <body>; the functions they name must be those of the copies and of the one script. */
function recordsOf(box: Box, body: string, known: ReadonlySet<string>): TraceRecord[] {
  try {
    return readTrace(fs.readFileSync(box.trace), known);
  } catch (error) {
    if (error instanceof TraceReadError) error.message += `\nin the run of: ${body.slice(0, 300)}`;
    throw error;
  }
}

/** The functions <texts> define (the guards keep some of the script's under another name). */
function knownIn(texts: string[]): Set<string> {
  const named = texts.flatMap((text) => [...text.matchAll(/([A-Za-z_]\w*)\(\)/g)].map((m) => m[1]));
  return new Set(['main', ...named, ...named.map((name) => `sb_real_${name}`)]);
}

/** guardedScript(<body>) run to its end (or until <cut> holds: its shell alone is then SIGKILLed); a refusal of the guards fails here. */
async function runGuarded(box: Box, body: string, extra: Record<string, string> = {}, cut?: () => boolean): Promise<Ran> {
  const copies = ['scripts/uat/run-server.sh', ...LOADED].map((file) => fs.readFileSync(path.join(box.root, 'repo', file), 'utf8').replace(/^\s*#.*$/gm, ''));
  for (const text of [body, ...copies]) if (ROUND_THE_WRAPPER.test(text)) throw new Error(`goes round the wrapper of kill: ${ROUND_THE_WRAPPER.exec(text)?.[0]}`);
  const script = guardedScript(box, body);
  fs.writeFileSync(box.trace, '');
  const child = spawn('perl', [...WITH_LIFE, String(LIFE_SEC), 'bash', '-c', script], { cwd: box.root, env: boxEnv(box, extra), stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  const status = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`a scene did not end within ${REAL_SHELL_SUBPROCESS_TIMEOUT_MS} ms:\n${body}\n${stderr}`));
    }, REAL_SHELL_SUBPROCESS_TIMEOUT_MS);
    const watch = setInterval(() => {
      if (cut?.()) child.kill('SIGKILL');
    }, 20);
    child.once('error', reject);
    child.once('exit', (code) => {
      clearTimeout(timer);
      clearInterval(watch);
      resolve(code ?? -1);
    });
  });
  const refused = fs.readFileSync(box.refused, 'utf8');
  if (refused !== '') throw new Error(`the guards refused: ${refused}\n${stderr}`);
  return { status, stderr, records: recordsOf(box, body, knownIn([script, ...copies])) };
}

// ------------------------------------------------------------------ the scenes

function stateText(box: Box, fields: Record<string, string>): string {
  const base = { run_id: RUN_ID, port: '1', run_dir: box.runDir, sock_dir: path.join(box.root, `cmuat-1-${RUN_ID}`), status: 'up' };
  return Object.entries({ ...base, ...fields }).map(([k, v]) => `${k}=${v}\n`).join('');
}

function stateValue(box: Box, key: string): string {
  if (!fs.existsSync(box.state)) return '';
  return [...fs.readFileSync(box.state, 'utf8').matchAll(new RegExp(`^${key}=(.*)$`, 'gm'))].pop()?.[1] ?? '';
}

/** The memory `up` has of its run, for a function called alone; its server is <pid> (bash). */
function memory(box: Box, pid: string, phase: string, lstart = `$(server_lstart_of "${pid}")`): string {
  return [
    `UP_TOKEN=${RUN_ID}; UP_STATE=${shq(box.state)}; UP_PHASE=${phase}; UP_PORT=1; PORT=1`,
    `UP_SERVER_PID="${pid}"; UP_LOCK_TOKEN="${RUN_ID}-g${pid}"; UP_SERVER_LSTART="${lstart}"`,
    `UP_RUN_DIR=${shq(box.runDir)}; RUN_DIR=$UP_RUN_DIR; UP_SOCK_DIR="$SB_ROOT/cmuat-1-${RUN_ID}"; UP_GO="$SB_ROOT/run/x.go"; UP_ACK="$SB_ROOT/run/x.ack"`,
  ].join('\n');
}

/** The release cannot read the lock's owner: it answers unknown. */
const RELEASE_UNKNOWN = { CM_VERIFY_TEST_OBS_FAULT: 'release-owner=EIO' };
const UP = (box: Box): string => `main up --port 1 --run-dir ${shq(box.runDir)}`;
const LATE_CHILD = (box: Box): Record<string, string> => ({
  CM_VERIFY_TEST_HANDOFF: 'pause:child-first-go',
  CM_VERIFY_TEST_HANDOFF_DIR: path.join(box.root, 'pause'),
  CM_VERIFY_TEST_HANDOFF_WAIT_SEC: '1',
});

interface Observed {
  box: Fixed & { scene: string; markArgs: string[][]; lstart: string };
  scan: Scan;
  records: TraceRecord[];
}

/** A scene run on a box: one or more runs, each under its name. */
type Scene = (box: Box) => Promise<Record<string, Ran>>;

async function handoffFails(box: Box, stage: string, child: 'leader' | 'member'): Promise<Ran> {
  return runGuarded(box, `sb_child ${child}\n${memory(box, '$SB_CHILD', 'before-go')}\nHANDOFF_SETTLE_SEC=0\nup_handoff_fail ${stage}`);
}

async function upWhole(box: Box, extra: Record<string, string> = {}): Promise<Ran> {
  const ran = await runGuarded(box, `${UP(box)} --wait-listen 20 --own-home`, extra);
  expect(ran.status, ran.stderr).toBe(0);
  return ran;
}

/** stop_recorded alone on a child of this shell: the cheap way to the look and the send of the controls. */
const stopAlone: Scene = async (box) => {
  const copy = `$(printf 'run_id=%s\\nserver_pid=%s\\nserver_lstart=%s\\nlock_token=x\\nport=1\\nrun_dir=%s\\n' ${RUN_ID} "$SB_CHILD" "$(server_lstart_of "$SB_CHILD")" "$SB_ROOT/run")`;
  fs.writeFileSync(box.state, stateText(box, {}));
  return { stop: await runGuarded(box, `sb_child leader\nDOWN_STATE_FILE=${shq(box.state)}\nDOWN_REAP_PID=$SB_CHILD\nsb_copy="${copy}"\nstop_recorded "$sb_copy" new`) };
};

const SCENES: Record<string, Scene> = {
  'up, down': async (box) => {
    fs.writeFileSync(path.join(box.root, 'with-member'), '');
    const up = await upWhole(box);
    return { up, down: await runGuarded(box, `main down --run-dir ${shq(box.runDir)}`) };
  },
  'down-release-unknown': async (box) => {
    const dead = String(deadPid());
    fs.writeFileSync(box.state, stateText(box, { server_pid: dead, lock_token: `${RUN_ID}-g${dead}`, server_lstart: 'x', isolation: 'own-home' }));
    fs.writeFileSync(path.join(box.runDir, 'codex-shared.sha256'), `CODEX_HOME  ${box.root}/codex\n0000  hooks.json\n`);
    return { 'down-release-unknown': await runGuarded(box, `main down --run-dir ${shq(box.runDir)}`, RELEASE_UNKNOWN) };
  },
  cleanup: async (box) => {
    const left = path.join(box.root, `cmuat-1-${RUN_ID}`);
    fs.mkdirSync(left);
    fs.writeFileSync(path.join(left, 'run-dir'), `${box.runDir}\n`);
    fs.writeFileSync(box.state, stateText(box, { server_pid: String(deadPid()) }));
    return { cleanup: await runGuarded(box, 'main cleanup') };
  },
  'trap-release-unknown': async (box) => {
    fs.writeFileSync(box.state, stateText(box, {}));
    return { 'trap-release-unknown': await runGuarded(box, `${memory(box, String(deadPid()), 'after-go', 'x')}\nup_on_exit`, RELEASE_UNKNOWN) };
  },
  'trap-not-the-server': async (box) => {
    fs.writeFileSync(box.state, stateText(box, {}));
    return { 'trap-not-the-server': await runGuarded(box, `sb_child leader\n${memory(box, '$SB_CHILD', 'after-go', 'Thu Jan 1 00:00:00 1970')}\nup_on_exit`) };
  },
  'trap-before-go': async (box) => {
    fs.writeFileSync(box.state, stateText(box, {}));
    const body = `sb_child member\n${memory(box, '$SB_CHILD', 'before-go')}\nrun_lock_acquire uat $$ "$UP_TOKEN" "$RUN_DIR" || exit 9\nup_on_exit`;
    return { 'trap-before-go': await runGuarded(box, body, RELEASE_UNKNOWN) };
  },
  'down-old-form': async (box) => {
    const fields = 'printf "server_pid=%s\\n" "$SB_CHILD" >>"$SB_ROOT/run/uat-run.state"';
    fs.writeFileSync(box.state, stateText(box, {}));
    const ran = await runGuarded(box, `sb_child leader\n${fields}\nmain down --run-dir ${shq(box.runDir)}`);
    expect(ran.status, ran.stderr).toBe(0);
    return { 'down-old-form': ran };
  },
  'handoff-stuck': async (box) => ({ 'handoff-stuck': await handoffFails(box, 'abort', 'member') }),
  'handoff-token': async (box) => ({ 'handoff-token': await handoffFails(box, 'token', 'member') }),
  'handoff-verify': async (box) => ({ 'handoff-verify': await handoffFails(box, 'verify', 'leader') }),
  'handoff-verify-no-group': async (box) => ({ 'handoff-verify-no-group': await handoffFails(box, 'verify', 'member') }),
  'up-state-unwritable': async (box) => ({
    // mark_prepare is the last step before the fork: a directory where state_set's temporary file goes.
    'up-state-unwritable': await runGuarded(box, `mark_prepare() { UP_MARK_PATH=""; mkdir "$UP_STATE.tmp.$$"; }\n${UP(box)}`),
  }),
  'up-limit-group': async (box) => ({ 'up-limit-group': await runGuarded(box, UP(box), LATE_CHILD(box)) }),
  'up-limit-pid': async (box) => ({
    'up-limit-pid': await runGuarded(box, UP(box), { ...LATE_CHILD(box), CM_VERIFY_TEST_OBS_FAULT: 'handoff-group#2=EIO' }),
  }),
};

/** The start times written down by the box's own processes and by the wrapper of kill. */
function startTimes(box: Box): Record<string, string> {
  return Object.fromEntries([...fs.readFileSync(box.own, 'utf8').matchAll(/^(\d+) (.+)$/gm)].map((m) => [m[1], m[2]]));
}

/** <scene> on a copy of <script>: what each of its runs recorded. */
async function play(scene: Scene, script: string): Promise<Record<string, Observed>> {
  const box = makeBox(script);
  try {
    const runs = await scene(box);
    const markArgs = fs.existsSync(box.markArgs) ? fs.readFileSync(box.markArgs, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]) : [];
    const facts = { markArgs, serverPid: stateValue(box, 'server_pid'), lstart: stateValue(box, 'server_lstart'), runId: stateValue(box, 'run_id'), lstarts: startTimes(box) };
    const scan = script === SOURCE ? SCAN : scanScript(script);
    return Object.fromEntries(Object.entries(runs).map(([name, ran]) => [name, { box: { scene: name, ...facts }, scan, records: ran.records }]));
  } finally {
    clearBox(box);
  }
}

const AT_ONCE = 5;
let played: Promise<Record<string, Observed>> | null = null;

/** Every scene on the script as it is, once for the file. */
function playAll(): Promise<Record<string, Observed>> {
  played ??= (async () => {
    const queue = Object.values(SCENES);
    const out: Record<string, Observed> = {};
    const worker = async (): Promise<void> => {
      for (let scene = queue.shift(); scene; scene = queue.shift()) Object.assign(out, await play(scene, SOURCE));
    };
    await Promise.all(Array.from({ length: AT_ONCE }, worker));
    return out;
  })();
  return played;
}

/** Where <point> ran in a scene's record: the same function, the same line, the same letters. */
function placesOf(observed: Observed, point: Point): number[] {
  return observed.records.flatMap((r, i) => (r.fn === point.fn && r.line === point.line && r.command === point.text ? [i] : []));
}

/** The launch mark's entry was given this run's identity (its arguments as the stub got them). */
function markGrade(observed: Observed, verb: string): Seen {
  const args = observed.box.markArgs.find((a) => a[0] === verb) ?? [];
  const value = (flag: string): string => args[args.indexOf(flag) + 1] ?? '';
  const { serverPid, lstart, runId } = observed.box;
  const given = hasIdentity(args) && value(args.includes('--pid') ? '--pid' : '--pgid') === serverPid && value('--lstart') === lstart && value('--run-id') === runId;
  return { grade: given && serverPid !== '' && lstart !== '' ? 'argument' : 'none', between: [] };
}

/** What the record of <observed> says of <point>; every time it ran must say the same. */
function seenIn(observed: Observed | undefined, point: Point): Seen | string {
  if (!observed) return 'no such scene';
  const places = placesOf(observed, point);
  const cut = observed.records.find((r) => r.fn === point.fn && r.line === point.line && r.cut.has('command') && point.text.startsWith(r.command.slice(0, -1)));
  if (cut) return `its record was cut: ${cut.command}`;
  if (places.length === 0) return `not reached in ${observed.box.scene}`;
  const all = places.map((at) => (point.kind === 'mark' ? markGrade(observed, point.text.split(' ')[2]) : gradeTrace(observed.records, at, point.kind, observed.box)));
  return all.every((one) => JSON.stringify(one) === JSON.stringify(all[0])) ? all[0] : `not the same each time: ${JSON.stringify(all)}`;
}

// ------------------------------------------------------------------ the table

defineTableTest({
  name: 'the acts of run-server.sh and the look just before each (#4908)',
  axes: { point: { values: Object.keys(POINTS), neutral: 'signal signal_member#1', label: String } },
  oracle: valueAtUseOracle,
  run: async (row) => {
    const expected = POINTS[row.point as string];
    const point = SCAN.points.find((p) => nameOf(p) === row.point);
    if (!point) throw new Error(`run-server.sh has no act ${String(row.point)}`);
    const { text, grade, look, between, before } = point;
    const seen = expected.scene.startsWith('static: ') ? expected.scene : seenIn((await playAll())[expected.scene], point);
    return { text, grade, look, between, before, scene: expected.scene, seen } as ReturnType<typeof valueAtUseOracle>;
  },
});

/**
 * The scan's acts beside the oracle's: of a function that has as many as it should, one by one; else those with the
 * same letters are put together (the longest row of them), so that one more in the middle is one line, said first.
 */
function paired(scan: Scan, points: Record<string, OraclePoint>): { odd: string[]; pairs: [Point, string][] } {
  const odd: string[] = [];
  const pairs: [Point, string][] = [];
  const groupOf = (name: string): string => name.slice(0, name.indexOf('#'));
  for (const group of new Set([...Object.keys(points), ...scan.points.map(nameOf)].map(groupOf))) {
    const want = Object.keys(points).filter((name) => groupOf(name) === group);
    const have = scan.points.filter((p) => groupOf(nameOf(p)) === group);
    if (want.length === have.length) {
      have.forEach((point, i) => pairs.push([point, want[i]]));
      continue;
    }
    const row = (i: number, j: number): [Point, string][] => {
      if (i === have.length || j === want.length) return [];
      if (have[i].text === points[want[j]].text) return [[have[i], want[j]], ...row(i + 1, j + 1)];
      const [a, b] = [row(i + 1, j), row(i, j + 1)];
      return a.length >= b.length ? a : b;
    };
    const same = row(0, 0);
    odd.push(...have.filter((p) => !same.some(([one]) => one === p)).map((p) => `added: ${group}: ${p.text}`));
    odd.push(...want.filter((name) => !same.some(([, one]) => one === name)).map((name) => `gone: ${name}: ${points[name].text}`));
    pairs.push(...same);
  }
  return { odd, pairs };
}

/** Every difference between a scan and the oracle (<points>: another reading of it, for a control); the acts added or gone first. */
function differences(scan: Scan, points: Record<string, OraclePoint> = POINTS): string[] {
  const { odd: out, pairs } = paired(scan, points);
  for (const [point, name] of pairs) {
    const expected = points[name];
    for (const key of ['text', 'grade', 'look', 'before'] as const) if (point[key] !== expected[key]) out.push(`${name} ${key}: ${point[key]}`);
    if (JSON.stringify(point.between) !== JSON.stringify(expected.between)) out.push(`${name} between: ${point.between.join('; ')}`);
  }
  const lists: [string, readonly string[], readonly string[], boolean][] = [
    ['ungraded', scan.ungraded, UNGRADED, false],
    ['opaque', scan.opaque, OPAQUE, false],
    ['files', scan.files, FILES, false],
    ['given', scan.given, GIVEN, true],
    ['calls', scan.calls, CALLS, true],
    ['flags', scan.flags, FLAGS, true],
    ['outside', scan.outside, OUTSIDE, false],
  ];
  for (const [name, found, expected, inOrder] of lists) {
    const left = [...expected];
    const said = out.length;
    for (const item of found) {
      const at = left.indexOf(item);
      if (at < 0) out.push(`${name}, not listed: ${item}`);
      else left.splice(at, 1);
    }
    out.push(...left.map((item) => `${name}, gone: ${item}`));
    const moved = inOrder && out.length === said ? found.find((item, i) => item !== expected[i]) : undefined;
    if (moved !== undefined) out.push(`${name}, moved: ${moved}`);
  }
  return out;
}

/** The differences after <script> was changed; a script the reader cannot read is a difference. */
function differencesOf(script: string): string[] {
  try {
    return differences(scanScript(script));
  } catch (error) {
    return [`cannot be read: ${(error as Error).message}`];
  }
}

describe('the list is whole (#4908)', () => {
  it('the acts, the ungraded acts, the commands it cannot see through, the other file writes, the values given, the calls, the flags and the names called are the oracle’s', () => {
    expect(differences(SCAN)).toStrictEqual([]);
  });

  it('44 acts: 10 signals, 3 of the launch mark, 29 writes of the state, 2 successes; the static rows are as many as said', () => {
    const counts: Record<string, number> = {};
    for (const point of SCAN.points) counts[point.kind] = (counts[point.kind] ?? 0) + 1;
    expect(counts).toStrictEqual(COUNTS);
    expect(Object.values(POINTS).filter((p) => p.scene.startsWith('static: ')).length).toBe(STATIC_ROWS);
  });

  it('beside the 44: what an act reads on the older form of the state (no start time), by a run', async () => {
    const all = await playAll();
    const point = (name: string): Point | undefined => SCAN.points.find((p) => nameOf(p) === name);
    const seen = Object.entries(OLD_FORM).map(([name, { scene }]) => {
      const act = point(name);
      return [name, act && seenIn(all[scene], act)];
    });
    expect(seen).toStrictEqual(Object.entries(OLD_FORM).map(([name, { grade, between }]) => [name, { grade, between }]));
  });

  it('the reader knows every command the runs recorded, by function and line (it skipped none)', async () => {
    const functions = new Set([...SCAN.lines].map((l) => l.slice(0, l.lastIndexOf(':'))));
    const unknown = new Set<string>();
    let checked = 0;
    for (const [scene, observed] of Object.entries(await playAll())) {
      // Replaced by the scene (mark_prepare) or by the guards: not the script's lines.
      const replaced = scene === 'up-state-unwritable' ? 'mark_prepare' : '';
      for (const r of observed.records) {
        // The trap also fires as a function is entered (its call, or the `exit` that ran the EXIT trap): not a new command.
        const entered = r.command.split(' ')[0] === r.fn || /^(exit|sb_body)\b/.test(r.command);
        if (!functions.has(r.fn) || r.fn === replaced || entered || /^(for|case) /.test(r.command)) continue;
        checked++;
        if (!SCAN.lines.has(`${r.fn}:${r.line}`)) unknown.add(`${r.fn}:${r.line}: ${r.command}`);
      }
    }
    expect([...unknown]).toStrictEqual([]);
    expect(checked).toBeGreaterThan(1000);
  });
});

// ------------------------------------------------------------------ the controls, on copies

/** <from> (once in the script) made <to>. */
function changed(from: string, to: string): string {
  expect(SOURCE.split(from).length - 1, `once in the script: ${from}`).toBe(1);
  return SOURCE.replace(from, () => to);
}

const SEND = '    kill "$pid" 2>/dev/null || true\n';
const LOOK_AGAIN = 'if [ -n "$lstart" ] && [ "$(server_lstart_of "$pid")" != "$lstart" ]; then\n        LEADER_STATE';
const LAST_WRITES = [
  '    state_set_owned "$UP_STATE" "$run_id" up_pid "" || fail_up "state-owned-by-another-run"\n',
  '    state_set_owned "$UP_STATE" "$run_id" status up || fail_up "state-owned-by-another-run"\n',
];

/** What a run on <script> says of the act <name>. */
async function seenOn(script: string, scene: Scene, run: string, name: string): Promise<Seen | string> {
  const observed = (await play(scene, script))[run];
  const point = observed.scan.points.find((p) => nameOf(p) === name);
  return point ? seenIn(observed, point) : 'gone';
}

describe('controls that must be red (#4908)', () => {
  it('1: a signal added; 2: a write of the state added', () => {
    expect(differencesOf(changed(SEND, `${SEND}    kill -s KILL "$pid" 2>/dev/null\n`))).toContain('added: signal stop_recorded: kill -s KILL "$pid" 2>/dev/null');
    expect(differencesOf(changed(SEND, `${SEND}    state_set "$DOWN_STATE_FILE" status stopped\n`)).join('\n')).toContain('added: state stop_recorded: state_set "$DOWN_STATE_FILE" status stopped');
  });

  it('3 and 5, by a run: a describe_pid between the look and the send, another pid looked at; the script as it is reads same', async () => {
    const name = 'signal stop_recorded#1';
    const between = changed(SEND, `    describe_pid "$pid" >/dev/null\n${SEND}`);
    const another = changed(LOOK_AGAIN, LOOK_AGAIN.replace('"$(server_lstart_of "$pid")" != "$lstart"', '"$(server_lstart_of "$$")" != "$(server_lstart_of "$$")"'));
    const [asIs, moved, other] = await Promise.all([SOURCE, between, another].map((script) => seenOn(script, stopAlone, 'stop', name)));
    expect(asIs).toStrictEqual({ grade: 'same', between: [] });
    expect(moved).toStrictEqual({ grade: 'same', between: ['describe_pid "$pid" >/dev/null'] });
    expect(other).toStrictEqual({ grade: 'none', between: [] });
    expect(differencesOf(between)).toContain(`${name} between: describe_pid "$pid" >/dev/null`);
    expect(differencesOf(another)).toContain(`${name} grade: none`);
  });

  it('4, by a run: the last writes of the state moved after the last look at the server (E11)', async () => {
    const script = changed(LAST_WRITES.join(''), '').replace('    UP_DONE=1\n', () => `${LAST_WRITES.join('')}    UP_DONE=1\n`);
    const seen = await seenOn(script, async (box) => ({ up: await upWhole(box) }), 'up', 'success cmd_up#1');
    expect(seen).toStrictEqual({ grade: 'same', between: ['state_set_owned "$UP_STATE" "$run_id" up_pid ""', 'state_set_owned "$UP_STATE" "$run_id" status up'] });
    expect(differencesOf(script).some((d) => d.startsWith('success cmd_up#1 between: '))).toBe(true);
  });

  /** The script with the letters <from> on the act's line made <to>. */
  const onLineOf = (point: Point, from: string, to: string): string => {
    const lines = SOURCE.split('\n');
    expect(lines[point.line - 1], nameOf(point)).toContain(from);
    lines[point.line - 1] = lines[point.line - 1].replace(from, () => to);
    return lines.join('\n');
  };
  const headOf = (point: Point): string => (point.kind === 'success' ? point.text : point.text.split(' ')[0]);
  /** The act made a command that does nothing. */
  const nothing = (point: Point): string => (point.kind === 'success' ? ':' : `: ${headOf(point)}`);

  it('6: one line put just before each of the 44 acts', () => {
    const alive = SCAN.points.filter((p) => differencesOf(onLineOf(p, headOf(p), `describe_pid 1 >/dev/null; ${headOf(p)}`)).length === 0);
    expect(alive.map(nameOf)).toStrictEqual([]);
  });

  it('each of the 44 acts taken out, and each of the 44 grades read otherwise: none survives', () => {
    const out = SCAN.points.filter((p) => differencesOf(onLineOf(p, headOf(p), nothing(p))).length === 0);
    expect(out.map(nameOf)).toStrictEqual([]);
    const grades: OraclePoint['grade'][] = ['same', 'weak', 'argument', 'none'];
    const survived = Object.keys(POINTS).flatMap((name) =>
      grades.filter((g) => g !== POINTS[name].grade && differences(SCAN, { ...POINTS, [name]: { ...POINTS[name], grade: g } }).length === 0).map((g) => `${name}: ${g}`),
    );
    expect(survived).toStrictEqual([]);
    expect(SCAN.points.length).toBe(44);
  });

  it('the ways round the scan: a signal, a write or a success spelled another way', () => {
    const ways = [
      'k=kill; $k "$pid"',
      'k=kill; "$k" "$pid"',
      'command kill "$pid"',
      'builtin kill "$pid"',
      '/bin/kill "$pid"',
      'env kill "$pid"',
      'echo "$pid" | xargs kill',
      '\\kill "$pid"',
      '"kill" "$pid"',
      "k'il'l \"$pid\"",
      'ki\\\nll "$pid"',
      'kill \\\n        -s KILL "$pid"',
      'kill -"$sig" "$pid"',
      'if :; then kill "$pid"; fi',
      ': "$(kill "$pid")"',
      'eval "kill $pid"',
      "eval 'kill 1'",
      "bash -c 'kill 1'",
      "trap 'kill 1' EXIT",
      'pkill -f server.js',
      'alias k=kill',
      'perl -e "kill 9, $pid"',
      'lock_drain_group "$pid" 0',
      'stop_it() { kill "$1"; }',
      'cat <<EOT\n$(kill 1)\nEOT',
      'printf "status=stopped\\n" >>"$DOWN_STATE_FILE"',
      'sed -i "" -e "s/up/stopped/" "$DOWN_STATE_FILE"',
      'cp x "$DOWN_STATE_FILE"',
      'node "$SERVER_MARK_CLI" remove --path x',
      'DOWN_STATUS="stopped"',
      'DOWN_STATUS=$x',
      'export UP_DONE=1',
      'printf -v UP_DONE 1',
      'rm -fr "$run_dir"',
      'tmux kill-session',
      'kill `echo 1`',
    ];
    const missed = ways.filter((way) => differencesOf(changed('    LEADER_STATE=unrecorded\n', `    LEADER_STATE=unrecorded\n    ${way}\n`)).length === 0);
    expect(missed).toStrictEqual([]);
  });
});

// ------------------------------------------------------------------ V10–V13: the controls of the review (r1)

const RETURN_1 = '        return 1\n';
const KILLED_CHILD = 'kill -s KILL "$UP_SERVER_PID"';
const SHOWN_CHILD = '"$(server_lstart_of "$UP_SERVER_PID")"';
const ITS_GROUP = '"$(lock_obs_pgid handoff-group "$UP_SERVER_PID")"';

/**
 * Every look the oracle grades `same` or `weak`, by the letters of the script: from <start> to the act <act>. <refusal>:
 * what makes its refusal stop before the act, and the same without it; <itself>: what it compares made the thing
 * compared; <target>: a variable the act or the look goes by, or a statement that gives the positional ones anew.
 */
interface LookText {
  acts: (name: string) => boolean;
  start: string;
  act: string;
  refusal: [string, string];
  itself: [string, string];
  target: string;
}
const LOOKS: LookText[] = [
  {
    acts: (name) => name === 'signal signal_member#1',
    start: 'member_in_group "$1" "$3" || return 1',
    act: 'kill -s "$2" "$3"',
    refusal: [' || return 1', ' || :'],
    itself: ['"$1" "$3" ||', '"$(ps -o pgid= -p "$3" | tr -d " ")" "$3" ||'],
    target: 'set -- "$1" "$2" 1',
  },
  {
    acts: (name) => name === 'signal stop_recorded#1',
    start: 'if [ -n "$lstart" ] && [ "$(server_lstart_of "$pid")" != "$lstart" ]; then\n        LEADER_STATE',
    act: 'kill "$pid"',
    refusal: [RETURN_1, ''],
    itself: ['!= "$lstart"', '!= "$(server_lstart_of "$pid")"'],
    target: 'pid',
  },
  {
    acts: (name) => name === 'signal up_on_exit#1',
    start: '{ [ -z "$UP_SERVER_LSTART" ] || [',
    act: KILLED_CHILD,
    refusal: ['            UP_CHILD_REAPED=1\n        fi\n        if', '        fi\n        if'],
    itself: ['!= "$UP_SERVER_LSTART" ]; }', `!= ${SHOWN_CHILD} ]; }`],
    target: 'UP_SERVER_PID',
  },
  {
    acts: (name) => name === 'signal up_handoff_fail#3',
    start: 'if [ "$(lock_obs_kill0 pid "$UP_SERVER_PID")" = alive ] &&',
    act: 'kill -s KILL -- "-$UP_SERVER_PID"',
    refusal: ['= "$UP_SERVER_PID" ]; then', '= "$UP_SERVER_PID" ] || :; then'],
    itself: ['= "$UP_SERVER_PID" ]; then', `= ${ITS_GROUP} ]; then`],
    target: 'UP_SERVER_PID',
  },
  {
    acts: (name) => name === 'signal cmd_up#2',
    start: `if [ ${ITS_GROUP} = "$UP_SERVER_PID" ]; then\n                limit_exit`,
    act: 'kill -s KILL -- "-$UP_SERVER_PID"',
    refusal: ['= "$UP_SERVER_PID" ]; then', '= "$UP_SERVER_PID" ] || :; then'],
    itself: ['= "$UP_SERVER_PID" ]; then', `= ${ITS_GROUP} ]; then`],
    target: 'UP_SERVER_PID',
  },
  {
    // The 14 calls of state_set_owned are as good as the look in it.
    acts: (name) => name === 'state state_set_owned#1' || (POINTS[name]?.text ?? '').startsWith('state_set_owned '),
    start: 'if [ -z "$2" ] || [ ! -f "$1" ]',
    act: 'state_set "$1" "$3" "$4"',
    refusal: [RETURN_1, ''],
    itself: ['!= "$2" ]', '!= "$(state_get "$1" run_id)" ]'],
    target: 'set -- x "$2" "$3" "$4"',
  },
  {
    acts: (name) => name === 'state cleanup_leftovers#1',
    start: 'if [ -f "$state" ] && [ "$(state_get "$state" run_id)" = "$run_id" ]; then',
    act: 'state_set "$state" status cleaned',
    refusal: ['= "$run_id" ]; then', '= "$run_id" ] || :; then'],
    itself: ['= "$run_id"', '= "$(state_get "$state" run_id)"'],
    target: 'state',
  },
  {
    acts: (name) => name === 'success down_release#1',
    start: 'case "$RUN_LOCK_RESULT" in\n        released | missing)\n            DOWN_STATUS=stopped',
    act: 'DOWN_STATUS=stopped',
    refusal: ['released | missing)', 'released | missing | deferred)'],
    itself: ['case "$RUN_LOCK_RESULT"', 'case "released"'],
    target: 'RUN_LOCK_RESULT',
  },
  {
    acts: (name) => name === 'success cmd_up#1',
    start: `if up_server_ended || [ ${SHOWN_CHILD} != "$UP_SERVER_LSTART" ]; then`,
    act: 'UP_DONE=1',
    refusal: ['        exit 1\n', ''],
    itself: ['!= "$UP_SERVER_LSTART" ]', `!= ${SHOWN_CHILD} ]`],
    target: 'UP_SERVER_PID',
  },
];

/** The ways a value is given to the variable <name>. */
const GIVEN_TO = (name: string): string[] => [
  `${name}=$(echo 1)`,
  `local ${name}=1`,
  `declare ${name}=1`,
  `typeset ${name}=1`,
  `readonly ${name}=1`,
  `export ${name}=1`,
  `read -r ${name} <"$HOME/x"`,
  `printf -v ${name} 1`,
  `unset ${name}`,
  `: "$((${name}=1))"`,
  `: "\${${name}:=1}"`,
  `for ${name} in 1; do :; done`,
  `if [ -L "$HOME" ]; then ${name}=1; fi`,
  `case "$HOME" in x) ${name}=1 ;; esac`,
  `while [ -L "$HOME" ]; do ${name}=1; done`,
];

/** The copies of the script the look <look> is broken in, by name. */
function broken(look: LookText): Record<string, string> {
  const from = SOURCE.indexOf(look.start);
  const to = SOURCE.indexOf(look.act, from) + look.act.length;
  const block = SOURCE.slice(from, to);
  expect(SOURCE.split(look.start).length - 1, look.start).toBe(1);
  const made = (a: string, b: string): string => {
    expect(block.split(a).length - 1, `once from the look to the act: ${a}`).toBe(1);
    return SOURCE.slice(0, from) + block.replace(a, () => b) + SOURCE.slice(to);
  };
  const before = (line: string): string => SOURCE.slice(0, to - look.act.length) + `${line}\n${look.act}` + SOURCE.slice(to);
  const values = /^\w+$/.test(look.target) ? GIVEN_TO(look.target) : [look.target, 'shift', `if [ -L "$HOME" ]; then ${look.target}; fi`];
  return {
    'its refusal goes on': made(...look.refusal),
    'compared with itself': made(...look.itself),
    'a sleep in an if': before('if [ -L "$HOME" ]; then sleep 5; fi'),
    'a sleep in a for': before('for one in 1; do sleep 5; done'),
    'a sleep in a while': before('while [ -L "$HOME" ]; do sleep 5; done'),
    'a sleep in a case': before('case "$HOME" in x) sleep 5 ;; esac'),
    ...Object.fromEntries(values.map((line) => [line, before(line)])),
  };
}

const LAST_LOOK_E11 = `    if up_server_ended || [ ${SHOWN_CHILD} != "$UP_SERVER_LSTART" ]; then\n`;
const TRAP_LOOK = '        if [ -n "$UP_SERVER_PID" ] && [ "$UP_CHILD_REAPED" != 1 ] &&\n';
const TRAP_WRITE = '            [ -z "$UP_STATE" ] || state_set_owned "$UP_STATE" "$UP_TOKEN" status "$expect" || true\n';
const OWNED_LOOK = '    if [ -z "$2" ] || [ ! -f "$1" ]';
/** What a look compares, read again just before it (claude-6 P2-1): the look then always holds. */
const READ_AGAIN: { act: string; script: () => string; scene: string }[] = [
  { act: 'signal stop_recorded#1', script: () => changed(`    ${LOOK_AGAIN}`, `    lstart=$(server_lstart_of "$pid")\n    ${LOOK_AGAIN}`), scene: 'stop' },
  { act: 'success cmd_up#1', script: () => changed(LAST_LOOK_E11, `    UP_SERVER_LSTART=$(server_lstart_of "$UP_SERVER_PID")\n${LAST_LOOK_E11}`), scene: 'up' },
  { act: 'signal up_on_exit#1', script: () => changed(TRAP_LOOK, `        UP_SERVER_LSTART=$(server_lstart_of "$UP_SERVER_PID")\n${TRAP_LOOK}`), scene: 'trap-before-go' },
  { act: 'state up_on_exit#1', script: () => changed(TRAP_WRITE, `            UP_TOKEN=$(state_get "$UP_STATE" run_id)\n${TRAP_WRITE}`), scene: 'trap-release-unknown' },
  { act: 'state up_on_exit#1', script: () => changed(OWNED_LOOK, `    set -- "$1" "$(state_get "$1" run_id)" "$3" "$4"\n${OWNED_LOOK}`), scene: 'trap-release-unknown' },
];

describe('a look that does not stop, or not the look it was, must be red (#4908 r1)', () => {
  const says = (script: string, start: string): string[] => differencesOf(script).filter((d) => d.startsWith(start));

  it('a: the refusal of the second look of stop_recorded goes on to the TERM', () => {
    const script = changed('not stopping it"\n        return 1\n    fi\n    kill "$pid"', 'not stopping it"\n    fi\n    kill "$pid"');
    expect(says(script, 'signal stop_recorded#1 grade: none')).toHaveLength(1);
  });
  it('b: the refusal of the trap’s look no longer sets UP_CHILD_REAPED', () => {
    const script = changed('once this shell is gone"\n            UP_CHILD_REAPED=1\n', 'once this shell is gone"\n');
    expect(says(script, 'signal up_on_exit#1 grade: none')).toHaveLength(1);
  });
  it('b2: the flag is set but the act is no longer behind it, or it is put back', () => {
    const gate = '        fi\n        if [ -n "$UP_SERVER_PID" ] && [ "$UP_CHILD_REAPED" != 1 ]; then\n';
    for (const to of ['        fi\n        if [ -n "$UP_SERVER_PID" ]; then\n', gate.replace('fi\n', 'fi\n        UP_CHILD_REAPED=0\n')]) {
      expect(says(changed(gate, to), 'signal up_on_exit#1 grade: none')).toHaveLength(1);
    }
  });
  it('c: state_set_owned writes after its refusal', () => {
    const script = changed('is not written there"\n        return 1\n', 'is not written there"\n');
    expect(says(script, 'state ').filter((d) => d.endsWith(' grade: none'))).toHaveLength(15);
  });
  it('d: E11 says why and goes on to UP_DONE=1', () => {
    expect(says(changed('        up_exit_mark E11\n        exit 1\n', '        up_exit_mark E11\n'), 'success cmd_up#1 grade: none')).toHaveLength(1);
  });
  it('e: the trap’s look compares the start time read again, by the text and by a run', async () => {
    const script = changed('!= "$UP_SERVER_LSTART" ]; }', `!= ${SHOWN_CHILD} ]; }`);
    expect(says(script, 'signal up_on_exit#1 grade: none')).toHaveLength(1);
    expect(await seenOn(script, SCENES['trap-before-go'], 'trap-before-go', 'signal up_on_exit#1')).toStrictEqual({ grade: 'none', between: [] });
  });
  it('f: an if between the trap’s look and its signal gives another pid and sleeps', () => {
    const at = '        if [ -n "$UP_SERVER_PID" ] && [ "$UP_CHILD_REAPED" != 1 ]; then\n';
    const script = changed(at, `        if [ -L "$UP_STATE" ]; then UP_SERVER_PID=$(state_get "$UP_STATE" server_pid); sleep 5; fi\n${at}`);
    expect(says(script, 'signal up_on_exit#1 grade: none')).toHaveLength(1);
    const slept = changed(at, `        if [ -L "$UP_STATE" ]; then sleep 5; fi\n${at}`);
    expect(says(slept, 'signal up_on_exit#1 between: ')).toStrictEqual(['signal up_on_exit#1 between: if [ -L "$UP_STATE" ]; then sleep 5; fi']);
  });
  it('g: cleanup_leftovers no longer keeps what owners_judge kept; or it goes on after it said so', () => {
    expect(differencesOf(changed('                [ "$OJ_GONE" -eq 1 ] || why=$OJ_WHY\n', '')).length).toBeGreaterThan(0);
    expect(differencesOf(changed('rm -rf $dir"\n            continue\n', 'rm -rf $dir"\n')).length).toBeGreaterThan(0);
  });
  it('h: a flag that lets things be removed, set elsewhere', () => {
    const start = '    LEADER_STATE=unrecorded\n';
    for (const flag of ['DOWN_SERVER_STOPPED=1', 'OJ_GONE=1']) expect(differencesOf(changed(start, `    ${flag}\n${start}`)), flag).toContain(`ungraded, not listed: stop_recorded: ${flag}`);
  });

  it('what a look compares, read again before it: the five of the review, by the text and by a run', async () => {
    const scenes: Record<string, Scene> = { ...SCENES, stop: stopAlone, up: async (box) => ({ up: await upWhole(box) }) };
    const seen = await Promise.all(READ_AGAIN.map(({ act, script, scene }) => seenOn(script(), scenes[scene], scene, act)));
    expect(READ_AGAIN.map(({ script }) => differencesOf(script()).length > 0)).toStrictEqual([true, true, true, true, true]);
    expect(seen).toStrictEqual(READ_AGAIN.map(() => ({ grade: 'none', between: [] })));
  });

  it('made by machine for the look of each act: no refusal, compared with itself, a compound between, another target: none survives', () => {
    const looked = Object.keys(POINTS).filter((name) => POINTS[name].grade === 'same' || POINTS[name].grade === 'weak');
    expect(looked.filter((name) => LOOKS.filter((look) => look.acts(name)).length !== 1)).toStrictEqual([]);
    const survived: string[] = [];
    let made = 0;
    for (const look of LOOKS) {
      const names = looked.filter(look.acts);
      for (const [how, script] of Object.entries(broken(look))) {
        const found = differencesOf(script);
        made += names.length;
        for (const name of names) if (!found.some((d) => d.startsWith(`${name} `) && !d.startsWith(`${name} before: `))) survived.push(`${name}: ${how}`);
      }
    }
    expect(survived).toStrictEqual([]);
    expect(made).toBeGreaterThan(200);
  });

  it('a call of a function that acts, added; the release after the removal', () => {
    const calls = [
      'remove_socket_dir "$run_dir"',
      'remove_socket_dir_tmux_only "$run_dir"',
      'run_lock_release x',
      'run_lock_release_as_head x',
      'run_lock_set_pid a 1 1 x',
      'mark_remove_recorded "$copy"',
      'signal_member "$pid" TERM 1',
      'drain_members "$pid" 1',
    ];
    const start = '    LEADER_STATE=unrecorded\n';
    expect(calls.filter((call) => differencesOf(changed(start, `${start}    ${call}\n`)).length === 0)).toStrictEqual([]);
    const gone = '    if [ "$go" -eq 1 ]; then\n        down_release "$copy"\n';
    expect(differencesOf(changed(gone, `    if [ "$go" -eq 1 ]; then\n        remove_socket_dir "$sock_dir"\n        down_release "$copy"\n`)).length).toBeGreaterThan(0);
  });

  it('spellings: sed -ni, a success by for, an act put in the background, a look an until ends with', () => {
    const start = '    LEADER_STATE=unrecorded\n';
    const ways = ['sed -ni "s/a/b/p" "$DOWN_STATE_FILE"', 'for UP_DONE in 1; do :; done', ': "${UP_DONE:=1}"'];
    expect(ways.filter((way) => differencesOf(changed(start, `${start}    ${way}\n`)).length === 0)).toStrictEqual([]);
    expect(differencesOf(changed(SEND, '    kill "$pid" 2>/dev/null &\n')).length).toBeGreaterThan(0);
    const until = changed('    if [ -n "$lstart" ] && [ "$(server_lstart_of "$pid")" != "$lstart" ]; then\n        LEADER_STATE="alive-unverified"\n        log "pid $pid no longer started at the recorded \'$lstart\': not stopping it"\n        return 1\n    fi\n', '    until [ "$(server_lstart_of "$pid")" != "$lstart" ]; do :; done\n');
    expect(says(until, 'signal stop_recorded#1 grade: none')).toHaveLength(1);
  });

  it('a refusal that only looks like leaving: in a subshell, in the background, in a pipe, behind a test; a fail_up that returns', () => {
    const [start, end] = ['not stopping it"\n        ', '\n    fi\n    kill "$pid"'];
    for (const way of ['( return 1 )', 'return 1 &', 'return 1 | cat', '[ -z "$pid" ] && return 1', 'if [ -z "$pid" ]; then return 1; fi', 'continue']) {
      expect(says(changed(`${start}return 1${end}`, `${start}${way}${end}`), 'signal stop_recorded#1 grade: none'), way).toHaveLength(1);
    }
    expect(differencesOf(changed('    log "up: $1"\n    exit 1\n', '    log "up: $1"\n'))).toContain('opaque, not listed: fail_up: it does not end in exit');
  });

  it('an act added in the middle is said first, once, and its neighbours are not all said to differ', () => {
    const after = '    state_set "$UP_STATE" run_dir "$RUN_DIR"\n';
    const found = differencesOf(changed(after, `${after}    state_set "$UP_STATE" x y\n`));
    expect(found[0]).toBe('added: state cmd_up: state_set "$UP_STATE" x y');
    expect(found.length).toBeLessThan(4);
  });
});

type Held = readonly (readonly [string, string])[];
const heldOf = (script: string): Held => piecesOf(script).map(({ name, text }) => [name, createHash('sha256').update(text).digest('hex').slice(0, 16)]);

/** What is not the same in the pieces of <script> as in the oracle's, and what to do; '' when nothing is. */
function wholeFile(script: string): string {
  const got = heldOf(script);
  if (JSON.stringify(got) === JSON.stringify(PIECES)) return '';
  const left = PIECES.map(([name, print]) => `${name} ${print}`);
  const said: string[] = [];
  for (const [name, print] of got) {
    const at = left.indexOf(`${name} ${print}`);
    if (at < 0) said.push(`changed or new: ${name} (its print is now '${print}')`);
    else left.splice(at, 1);
  }
  for (const one of left) if (!got.some(([name]) => one.startsWith(`${name} `))) said.push(`gone: ${one}`);
  if (said.length === 0) said.push(`moved, or one of two gone: ${left.join(', ') || got.filter(([name], i) => name !== PIECES[i]?.[0]).map(([name]) => name).join(', ')}`);
  return [
    ...said.map((line) => `run-server.sh, ${line}`),
    'Read the grades of the acts again (級を見直す): are the lists of the oracle still as strong? Then write the new print into PIECES by hand,',
    'and `table-change: <the row and why>` into the body of the commit.',
  ].join('\n');
}

/** The records of a trace of the script as it is. */
const readRecords = (text: string): TraceRecord[] => readTrace(text, new Set(['log', 'sb_body', 'main']));

describe('the record of a run is whole, or it is said that it is not (#4908 r2, V14)', () => {
  /** The records as they were written, each with its end. */
  const written = (box: Box): string[] => fs.readFileSync(box.trace, 'latin1').match(/[^\n]*\n|[^\n]+$/g) ?? [];

  it('`up` with a PATH of 8000 bytes and more: no record is over 1000 bytes', async () => {
    const box = makeBox(SOURCE);
    try {
      const long = [process.env.PATH, `/${'x'.repeat(4000)}`, `/${'あ'.repeat(1400)}`].join(':');
      const [ran] = await Promise.allSettled([upWhole(box, { PATH: long })]);
      const lengths = written(box).map((record) => record.length);
      expect(lengths.length).toBeGreaterThan(300);
      expect(lengths.filter((bytes) => bytes > 1000)).toStrictEqual([]);
      expect(ran.status).toBe('fulfilled');
    } finally {
      clearBox(box);
    }
  });

  it('what was cut is said to be, by bytes; no act of the 44 and no look was, and reading by one that was is refused', async () => {
    expect(Object.values(POINTS).filter(({ text }) => Buffer.byteLength(text) >= CAPS.command)).toStrictEqual([]);
    const cut = Object.values(await playAll()).flatMap(({ records }) => records.filter((r) => r.cut.has('command')));
    // The fork's `env -i …` line, and nothing else.
    expect([...new Set(cut.map((r) => `${r.fn}: ${r.command.slice(0, 14)}`))]).toStrictEqual(['cmd_up: env -i HOME="$']);

    const box = makeBox(SOURCE);
    try {
      const { records } = await runGuarded(box, `log "${'あ'.repeat(400)}"\nlog "$(printf 'x%.0s' {1..${CAPS.args}})"`);
      expect(Math.max(...written(box).map((record) => record.length))).toBeLessThan(1001);
      const inLog = records.filter((r) => r.fn === 'log' && r.stack.startsWith('log sb_body'));
      expect([...new Set(inLog.map((r) => [...r.cut].join()))].sort()).toStrictEqual(['', 'args', 'args,command']);
      expect(records.filter((r) => r.command.startsWith('log ') && r.cut.has('command'))).not.toHaveLength(0);
    } finally {
      clearBox(box);
    }

    const record = (command: string, cutAt: ('args' | 'values' | 'command')[] = [], fn = 'f', args = 'a'): TraceRecord => ({
      status: 0, stack: fn === 'f' ? 'f' : `${fn} f`, subshell: 0, fn, line: 1, args, values: { lstart: 's' }, cut: new Set(cutAt), command, // prettier-ignore
    });
    const look = '[ "$(server_lstart_of "$pid")" = "$lstart" ]';
    const run = (one: TraceRecord, reads: ('args' | 'values' | 'command')[] = []): string => {
      const records = [one, record('ps', reads, 'server_lstart_of', '7'), record('kill "$pid"'), record('x', [], 'kill', '7')];
      try {
        return gradeTrace(records, 2, 'signal', { serverPid: '7', runId: 'r', lstarts: { 7: 's' } }).grade;
      } catch (error) {
        return (error as Error).message;
      }
    };
    expect(run(record(look))).toBe('same');
    for (const said of [run(record(look, ['command'])), run(record(look, ['values'])), run(record(look), ['args'])]) expect(said).toContain('was cut');
  });

  it('a record that is not whole, however it came to be so, is refused by name', async () => {
    const box = makeBox(SOURCE);
    try {
      await runGuarded(box, 'log one\nlog two');
      const [first, second] = written(box).slice(-2);
      const said = (text: string): string => {
        try {
          return `read as ${readRecords(text).length} records`;
        } catch (error) {
          return (error as Error).message;
        }
      };
      expect(said(first + second)).toBe('read as 2 records');
      expect(first).toContain('log sb_body');
      const last = first.lastIndexOf('\x1f');
      const mixed = 'the record is mixed up';
      const rows: [string, string, string][] = [
        ['one field more', mixed, `${first.slice(0, last)}\x1fx${first.slice(last)}${second}`],
        ['one field less', mixed, first.slice(0, last) + first.slice(first.indexOf('\x1e')) + second],
        ['no status', mixed, first.replace(/^(\x1d?)\d+/, '$1') + second],
        ['a function nobody knows', mixed, first.replace('log sb_body', 'lug sb_body') + second],
        ['a newline in it', mixed, first.replace(' sb_body', '\nsb_body') + second],
        ['an empty line', mixed, `\n${first}${second}`],
        ['no end', 'the record is cut off', second + first.slice(0, first.indexOf('\x1e'))],
        ['too long', 'the record is too long', `${first.slice(0, last)}\x1f${'x'.repeat(1200)}${first.slice(last + 1)}${second}`],
      ];
      // Another record written into it, and it broken off, at every byte (the first field, the middle, the end).
      for (let at = 1; at < first.length; at++) {
        rows.push([`another inside it at ${at}`, mixed, first.slice(0, at) + second + first.slice(at)]);
        rows.push([`broken off at ${at}`, 'the record is cut off', second + first.slice(0, at)]);
      }
      const wrong = rows.map(([name, by, text]) => [name, by, said(text)]).filter(([, by, got]) => !got.startsWith(by));
      expect(wrong).toStrictEqual([]);
    } finally {
      clearBox(box);
    }
  });
});

describe('run-server.sh is held whole (#4908 r2, V15)', () => {
  /** <function that changed> and the script with the letters <from> (once in it) made <to>. */
  const changes: [string, string, string][] = [
    // Seven that were green together, and OJ_NONE (claude-8's closing look).
    ['down_stop', '        if [ "$LEADER_STUCK" -ne 1 ]; then\n            DOWN_STATUS=stop-refused\n            return 1\n', '        if [ "$LEADER_STUCK" -ne 1 ]; then\n            DOWN_STATUS=stop-refused\n'],
    ['owners_judge', '            OJ_WHY="$key $pid is $kout"\n            return 0\n', '            OJ_WHY="$key $pid is $kout"\n'],
    ['stop_recorded', "it cannot be shown to be that run's, not stopping it\"\n        return 1\n", "it cannot be shown to be that run's, not stopping it\"\n"],
    ['cleanup_leftovers', '        if [ -n "$why" ]; then\n', '        why=""\n        if [ -n "$why" ]; then\n'],
    ['cmd_down', '        expect=$DOWN_STATUS\n', '        expect=$DOWN_STATUS\n        go=1\n'],
    ['drain_members', '        for p in $alive; do signal_member "$g" TERM', '        for p in $alive; do g=$(ps -o pgid= -p "$p" | tr -d " "); signal_member "$g" TERM'],
    ['up_on_exit', '    sock_dir=$UP_SOCK_DIR\n', '    sock_dir=$(state_get "$UP_STATE" sock_dir)\n'],
    ['owners_judge', '    OJ_NONE=0\n    server_pid=', '    OJ_NONE=1\n    server_pid='],
    // The leaving that does not leave.
    ['stop_recorded', '        return 1\n    fi\n    kill "$pid"', '        return 1\n    fi &\n    kill "$pid"'],
    ['cmd_up', "before up's end; see $RUN_DIR/server.log\"\n        up_exit_mark E11\n        exit 1\n", "before up's end; see $RUN_DIR/server.log\"\n        up_exit_mark E11\n        ( exit 1 )\n"],
    ['fail_up', '    log "up: $1"\n    exit 1\n', '    log "up: $1"\n    [ -z "$1" ] || return 0\n    exit 1\n'],
    ['fail_up', '# up_handoff_fail <stage>', 'fail_up() {\n    return 0\n}\n\n# up_handoff_fail <stage>'],
    ['exit', '# up_handoff_fail <stage>', 'exit() {\n    return 0\n}\n\n# up_handoff_fail <stage>'],
    // The small functions the looks and the memory are made of.
    ['up_memory_copy', "    printf 'run_id=%s\\nserver_pid=%s", "    cat \"$UP_STATE\"; return\n    printf 'run_id=%s\\nserver_pid=%s"],
    ['member_in_group', '    kill -0 "$2" 2>/dev/null || return 1\n', '    return 0\n'],
  ];

  it('every letter of the file, cut in its order into the functions and what is between them, is what the oracle holds', () => {
    expect(piecesOf(SOURCE).map(({ text }) => text).join('')).toBe(SOURCE);
    expect(heldOf(SOURCE), wholeFile(SOURCE)).toStrictEqual(PIECES);
  });

  it('each change is red, and the function is named with what to do', () => {
    const wrong = changes.flatMap(([name, from, to]) => {
      const said = wholeFile(changed(from, to));
      return said.includes(` ${name} `) && said.includes('table-change:') ? [] : [`${name}: ${to}: ${said || 'green'}`];
    });
    expect(wrong).toStrictEqual([]);
  });

  it('made by machine: each line taken out, a comment changed, each function put after its neighbour, each assignment outside the functions moved: none survives', () => {
    const lines = SOURCE.split('\n');
    const copies: Record<string, string> = {};
    lines.slice(0, -1).forEach((_, i) => (copies[`line ${i + 1} taken out`] = lines.filter((__, j) => j !== i).join('\n')));
    lines.forEach((line, i) => {
      if (/^\s*#/.test(line)) copies[`comment ${i + 1}`] = lines.map((l, j) => (j === i ? `${l} ` : l)).join('\n');
    });
    const starts = lines.flatMap((line, i) => (/^\w+\(\) \{/.test(line) ? [i] : []));
    const ends = starts.map((from) => lines.indexOf('}', from));
    expect(starts.length).toBe(40);
    starts.slice(1).forEach((from, i) => {
      const [a, aEnd, bEnd] = [starts[i], ends[i], ends[i + 1]];
      const parts = [lines.slice(0, a), lines.slice(from, bEnd + 1), lines.slice(aEnd + 1, from), lines.slice(a, aEnd + 1), lines.slice(bEnd + 1)];
      copies[`functions at ${a + 1} and ${from + 1} changed places`] = parts.flat().join('\n');
    });
    const outside = lines.flatMap((line, i) => (/^\w+=/.test(line) ? [i] : []));
    expect(outside.length).toBeGreaterThan(20);
    for (const i of outside) {
      const to = ends.find((end) => end > i) ?? starts[0] - 1;
      copies[`assignment ${i + 1} moved`] = [...lines.slice(0, to + 1).filter((_, j) => j !== i), lines[i], ...lines.slice(to + 1).filter((_, j) => j + to + 1 !== i)].join('\n');
    }
    expect(Object.keys(copies).filter((name) => copies[name] === SOURCE)).toStrictEqual([]);
    expect(Object.keys(copies).filter((name) => wholeFile(copies[name]) === '')).toStrictEqual([]);
  });
});

describe('what the scenes start ends, and only that is signalled (#4908 r1, V8 / V13)', () => {
  const until = async (held: () => boolean, ms: number): Promise<boolean> => {
    for (const end = Date.now() + ms; Date.now() < end; ) {
      if (held()) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return held();
  };

  it('a child, or a member of a group, written down with another start time is not signalled', async () => {
    const box = makeBox(SOURCE);
    const wrong = 'printf "%s Thu Jan 1 00:00:00 1970\\n" "$one" >>"$SB_ROOT/own"';
    try {
      await expect(runGuarded(box, `sleep 5 & one=$!\n${wrong}\nkill -s TERM "$one"`)).rejects.toThrow('signal not sent');
      fs.writeFileSync(box.refused, '');
      const group = `set -m; bash -c 'sleep 5 & echo $! >"$0"; wait' "$SB_ROOT/member" & one=$!; set +m\n${wrong}\nwhile [ ! -s "$SB_ROOT/member" ]; do sleep 0.05; done`;
      await expect(runGuarded(box, `${group}\nkill -s TERM "$(cat "$SB_ROOT/member")"`)).rejects.toThrow('signal not sent');
    } finally {
      clearBox(box);
    }
  });

  it('a scene cut short: the waiting child ends when the box is cleared, and by its own lifetime when it is not', async () => {
    const boxes = [makeBox(SOURCE), makeBox(SOURCE, 2)];
    const ids: [number, string][] = [];
    try {
      for (const box of boxes) {
        const held = (): boolean => fs.existsSync(path.join(box.root, 'pause/child-first-go.reached')) && stateValue(box, 'server_lstart') !== '';
        await runGuarded(box, UP(box), { ...LATE_CHILD(box), CM_VERIFY_TEST_HANDOFF_WAIT_SEC: '60' }, held);
        ids.push([Number(stateValue(box, 'server_pid')), stateValue(box, 'server_lstart')]);
      }
      clearBox(boxes[0]);
      const gone = await Promise.all(ids.map(([pid, lstart]) => until(() => lstartOf(pid) !== lstart, 10_000)));
      expect(gone).toStrictEqual([true, true]);
    } finally {
      for (const [pid, lstart] of ids) killOwn(pid, lstart);
      for (const box of boxes) if (fs.existsSync(box.root)) clearBox(box);
    }
  });

  it('the test’s server ends by its own lifetime when nobody clears its box', async () => {
    const box = makeBox(SOURCE, 2);
    try {
      await runGuarded(box, 'sb_child leader');
      const [pid, lstart] = /^(\d+) (.*)$/m.exec(fs.readFileSync(box.own, 'utf8'))?.slice(1) ?? [];
      expect(lstart).not.toBe('');
      expect(await until(() => lstartOf(Number(pid)) !== lstart, 10_000)).toBe(true);
    } finally {
      clearBox(box);
    }
  });

  it('a body, or a copy of the script, that goes round the wrapper of kill is not run', async () => {
    for (const way of ['builtin kill -0 $$', 'command kill -0 $$', '/bin/kill -0 $$', 'env kill -0 $$', 'unset -f kill']) {
      for (const [script, body] of [[SOURCE, way], [`${SOURCE}\nnever() { ${way}; }\n`, ':']]) {
        const box = makeBox(script);
        try {
          await expect(runGuarded(box, body), way).rejects.toThrow('goes round the wrapper');
        } finally {
          clearBox(box);
        }
      }
    }
  });
});

describe('controls that must change nothing (#4908)', () => {
  it('another variable in the environment of the forked server; the letters of a log in a look’s refusal; a new function of builtins; =~', () => {
    const start = '    LEADER_STATE=unrecorded\n';
    const same = [
      changed('NODE_ENV=production CM_PORT=', 'NODE_ENV=production CM_NEW=1 CM_PORT='),
      changed('no longer started at the recorded', 'did not start at the recorded'),
      changed('state_get() {\n', 'say_it() {\n    local text=$1\n    printf "%s\\n" "$text"\n}\n\nstate_get() {\n'),
      changed(start, `${start}    if [[ "$port" =~ ^[0-9]+$ ]]; then :; fi\n`),
    ];
    for (const script of same) expect(differencesOf(script)).toStrictEqual([]);
  });

  it('a comment, the letters of a log, a quoted heredoc, kill -0 and blank lines', () => {
    const quiet = [
      '    # kill -s KILL "$pid"; state_set "$state" status stopped\n',
      '    log "to stop it: kill -s KILL $pid; UP_DONE=1; rm -rf $run_dir"\n',
      "    cat <<'EOT'\nkill -s KILL $(kill 1)\nstate_set x status stopped\nEOT\n",
      '    kill -0 "$pid" 2>/dev/null\n',
      '    kill -s 0 "$pid"\n',
      '\n\n',
    ];
    const start = '    LEADER_STATE=unrecorded\n';
    for (const text of quiet) expect(differencesOf(changed(start, `${start}${text}`)), text).toStrictEqual([]);
  });

  it('a comment and a blank line between a look and its act, for each of the acts that begin a line', () => {
    const lines = SOURCE.split('\n');
    const starting = SCAN.points.filter((p) => /^(kill|state_set|node|UP_DONE|DOWN_STATUS)/.test(lines[p.line - 1].trim()));
    expect(starting.length).toBeGreaterThan(25);
    for (const point of starting) {
      const copy = [...lines];
      copy.splice(point.line - 1, 0, '    # kill "$pid"', '');
      expect(differencesOf(copy.join('\n')), nameOf(point)).toStrictEqual([]);
    }
  });
});

// ------------------------------------------------------------------ no entry without the guards

/**
 * What in <src> (this file's text) starts a process, signals one or names the script outside the functions that may:
 * bash only in runGuarded (whose script is guardedScript's), ps only in lstartOf and clearBox, process.kill only in killOwn.
 */
function unguarded(src: string): string[] {
  const file = ts.createSourceFile('scan.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const script = ['run-server', 'sh'].join('.');
  const may: Record<string, string[]> = {
    spawn: ['runGuarded'],
    spawnSync: ['lstartOf', 'clearBox'],
    'process.kill': ['killOwn'],
    'child.kill': ['runGuarded'],
    guardedScript: ['runGuarded'],
    [script]: ['RUN_SERVER', 'makeBox', 'guardedScript', 'runGuarded'],
  };
  const out: string[] = [];
  const visit = (node: ts.Node, owner: string): void => {
    let name = owner;
    if (ts.isFunctionDeclaration(node) && node.name) name = node.name.text;
    if (ts.isVariableDeclaration(node) && ts.isSourceFile(node.parent.parent.parent)) name = node.name.getText();
    let what = '';
    if (ts.isCallExpression(node)) what = node.expression.getText();
    if (/^(child_process\.|cp\.)?(exec|execSync|execFile|execFileSync|fork)$/.test(what)) out.push(`${name}: ${what}`);
    if (/\.kill$/.test(what) && !may[what]) out.push(`${name}: ${what}`);
    // A path of the script: a literal that ends with its name (the words of a test's name or an error do not).
    if ((ts.isStringLiteralLike(node) && node.text.endsWith(`/${script}`)) || (ts.isTemplateTail(node) && node.text.endsWith(`/${script}`))) what = script;
    if (may[what] && !may[what].includes(name)) out.push(`${name}: ${what}`);
    ts.forEachChild(node, (child) => visit(child, name));
  };
  visit(file, '(top)');
  // In the one script: the copy sourced, then the guards, then the recording and the body.
  const helper = src.slice(src.indexOf('function guardedScript('), src.indexOf('function boxEnv('));
  const order = [script, 'guards(box)', 'RECORD_TRAP', "'sb_body']"].map((word) => helper.indexOf(word));
  if (order.some((at, i) => at < 0 || (i > 0 && at < order[i - 1]))) out.push(`guardedScript: order ${order.join(',')}`);
  return out;
}

describe('every run of the script in this file goes through the guards (#4908)', () => {
  const src = fs.readFileSync(__filename, 'utf8');

  it('no entry without them: 0', () => {
    expect(unguarded(src)).toStrictEqual([]);
  });

  it('controls: a run by path, bash started elsewhere, a signal sent elsewhere, the body before the guards are found', () => {
    const file = ['run-server', 'sh'].join('.');
    expect(unguarded(`${src}\nfunction x(): void { spawnSync('bash', ['scripts/uat/${file}', 'up']); }\n`).length).toBe(2);
    expect(unguarded(`${src}\nit('x', () => { spawn('bash', []); process.kill(1); });\n`).length).toBe(2);
    expect(unguarded(`${src}\nexecFileSync('bash');\n`).length).toBe(1);
    expect(unguarded(src.replace('guards(box), `sb_body', '`sb_body').replace("RECORD_TRAP, 'sb_body'", "RECORD_TRAP, 'sb_body', guards(box)")).length).toBe(1);
  });

  it('the guards refuse another lock and a process that is not theirs: nothing is done', async () => {
    const box = makeBox(SOURCE);
    try {
      await expect(runGuarded(box, 'run_lock_dir', { CM_RUN_LOCK_DIR: path.join(box.root, 'other.lock') })).rejects.toThrow('OUTSIDE_SANDBOX');
      fs.writeFileSync(box.refused, '');
      // The wrapper is asked about this test's own process, which the scene did not start: signal 0 aside, not sent.
      await expect(runGuarded(box, `kill -s CONT ${process.pid}`)).rejects.toThrow('signal not sent');
    } finally {
      clearBox(box);
    }
  });

  it('callInside reads only what ran inside the command', () => {
    const record = (stack: string, args: string): TraceRecord => ({ status: 0, stack, subshell: 0, fn: stack.split(' ')[0], line: 1, args, values: {}, cut: new Set(), command: 'x' });
    const records = [record('f main', ''), record('g f main', 'a b'), record('f main', ''), record('h f main', 'c')];
    expect([callInside(records, 0, 'g'), callInside(records, 0, 'h')]).toStrictEqual([['a', 'b'], null]);
  });
});

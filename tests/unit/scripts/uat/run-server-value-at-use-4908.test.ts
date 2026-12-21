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
 *     with its start time, or a member of such a one's group); any other is not sent, is written down and fails the
 *     test. The test's own clean-up signals only what is written down there and still has that start time;
 *   - `tmux` is a stub (no tmux server is started) and the port is not opened: the test's server writes a file and
 *     find_listen_pids_by_port reads it;
 *   - the last describe holds, by a scan of this file, that nothing here starts the script without the guards.
 *
 * @vitest-environment node
 */
import { spawn, spawnSync } from 'node:child_process';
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
  COUNTS,
  FILES,
  OPAQUE,
  OUTSIDE,
  POINTS,
  STATIC_ROWS,
  UNGRADED,
  valueAtUseOracle,
  type OraclePoint,
} from './run-server-value-at-use-4908.oracle';
import { callInside, gradeTrace, hasIdentity, readTrace, scanScript, type Point, type Scan, type Seen, type TraceRecord } from './run-server-value-at-use-4908.scan';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const RUN_SERVER = path.join(REPO_ROOT, 'scripts/uat/run-server.sh');
/** What the script loads, copied beside its copy. */
const LOADED = ['scripts/uat/run-lock.sh', 'scripts/lib/machine-lock.sh', 'scripts/lib/port-pids.sh', '.claude/skills/cmate-verify/scripts/verify-run.sh'];
const SOURCE = fs.readFileSync(RUN_SERVER, 'utf8');
const SCAN = scanScript(SOURCE);

const RUN_ID = '261222000000-0a1d';
const nameOf = (point: Point): string => `${point.kind} ${point.fn}#${point.nth}`;

// ------------------------------------------------------------------ the sandbox

interface Box {
  root: string;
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
setInterval(() => {}, 1 << 30);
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

function makeBox(script: string): Box {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v'));
  const put = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  for (const file of LOADED) put(`repo/${file}`, fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'));
  put('repo/scripts/uat/run-server.sh', script);
  put('repo/dist/cli/utils/server-mark-cli.js', MARK_JS);
  put('server.js', SERVER_JS);
  put('own', '');
  put('refused', '');
  for (const dir of ['home', 'codex', 'tmp', 'pause', 'run']) fs.mkdirSync(path.join(root, dir));
  const at = (name: string): string => path.join(root, name);
  return { root, runDir: at('run'), state: at('run/uat-run.state'), own: at('own'), refused: at('refused'), trace: at('trace'), markArgs: at('mark-args') };
}

/** Signals what this box started and is still that process (its start time), then removes the box. */
function clearBox(box: Box): void {
  for (const line of new Set(fs.readFileSync(box.own, 'utf8').split('\n'))) {
    const at = line.indexOf(' ');
    if (at > 0) killOwn(Number(line.slice(0, at)), line.slice(at + 1));
  }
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
    // A signal goes only to this scene's own processes.
    'sb_note() { printf "%s %s\\n" "$1" "$(server_lstart_of "$1")" >>"$SB_ROOT/own"; }',
    'sb_own() { [ -n "$1" ] || return 1; if grep -q "^$1 " "$SB_ROOT/own"; then return 0; fi; [ "$(ps -o ppid= -p "$1" 2>/dev/null | tr -d " ")" = "$$" ] || return 1; sb_note "$1"; }',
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

/** The DEBUG trap: PIPESTATUS (`$?` is 0 after an `if` whose condition was false, PIPESTATUS is not), FUNCNAME, BASH_SUBSHELL, LINENO, `$*` and the command, ended by a record separator. */
const RECORD_TRAP =
  'trap \'printf "%s\\037%s\\037%s\\037%s\\037%s\\037%s\\036\\n" "${PIPESTATUS[0]:-0}" "${FUNCNAME[*]:-main}" "$BASH_SUBSHELL" "$LINENO" "$*" "$BASH_COMMAND" >>"$SB_ROOT/trace"\' DEBUG';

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
  };
}

interface Ran {
  status: number;
  stderr: string;
  records: TraceRecord[];
}

/** guardedScript(<body>) run to its end; a refusal of the guards fails here. */
async function runGuarded(box: Box, body: string, extra: Record<string, string> = {}): Promise<Ran> {
  fs.writeFileSync(box.trace, '');
  const child = spawn('bash', ['-c', guardedScript(box, body)], { cwd: box.root, env: boxEnv(box, extra), stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  const status = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`a scene did not end within ${REAL_SHELL_SUBPROCESS_TIMEOUT_MS} ms:\n${body}\n${stderr}`));
    }, REAL_SHELL_SUBPROCESS_TIMEOUT_MS);
    child.once('error', reject);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code ?? -1);
    });
  });
  const refused = fs.readFileSync(box.refused, 'utf8');
  if (refused !== '') throw new Error(`the guards refused: ${refused}\n${stderr}`);
  return { status, stderr, records: readTrace(fs.readFileSync(box.trace, 'utf8')) };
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
  box: { scene: string; markArgs: string[][]; serverPid: string; lstart: string; runId: string };
  scan: Scan;
  records: TraceRecord[];
}

/** A scene run on a box: one or more runs, each under its name. */
type Scene = (box: Box) => Promise<Record<string, Ran>>;

async function handoffFails(box: Box, stage: string, child: 'leader' | 'member'): Promise<Ran> {
  return runGuarded(box, `sb_child ${child}\n${memory(box, '$SB_CHILD', 'before-go')}\nHANDOFF_SETTLE_SEC=0\nup_handoff_fail ${stage}`);
}

async function upWhole(box: Box): Promise<Ran> {
  const ran = await runGuarded(box, `${UP(box)} --wait-listen 20 --own-home`);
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

/** <scene> on a copy of <script>: what each of its runs recorded. */
async function play(scene: Scene, script: string): Promise<Record<string, Observed>> {
  const box = makeBox(script);
  try {
    const runs = await scene(box);
    const markArgs = fs.existsSync(box.markArgs) ? fs.readFileSync(box.markArgs, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]) : [];
    const facts = { markArgs, serverPid: stateValue(box, 'server_pid'), lstart: stateValue(box, 'server_lstart'), runId: stateValue(box, 'run_id') };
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
  if (places.length === 0) return `not reached in ${observed.box.scene}`;
  const all = places.map((at) => (point.kind === 'mark' ? markGrade(observed, point.text.split(' ')[2]) : gradeTrace(observed.records, at, point.kind, observed.box.serverPid)));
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
    const { text, grade, between, before } = point;
    const seen = expected.scene.startsWith('static: ') ? expected.scene : seenIn((await playAll())[expected.scene], point);
    return { text, grade, between, before, scene: expected.scene, seen } as ReturnType<typeof valueAtUseOracle>;
  },
});

/** Every difference between a scan and the oracle (<points>: another reading of it, for a control). */
function differences(scan: Scan, points: Record<string, OraclePoint> = POINTS): string[] {
  const out: string[] = [];
  const names = scan.points.map(nameOf);
  for (const name of Object.keys(points)) if (!names.includes(name)) out.push(`gone: ${name}`);
  for (const point of scan.points) {
    const expected = points[nameOf(point)];
    if (!expected) {
      out.push(`not listed: ${nameOf(point)}: ${point.text}`);
      continue;
    }
    for (const key of ['text', 'grade', 'before'] as const) if (point[key] !== expected[key]) out.push(`${nameOf(point)} ${key}: ${point[key]}`);
    if (JSON.stringify(point.between) !== JSON.stringify(expected.between)) out.push(`${nameOf(point)} between: ${point.between.join('; ')}`);
  }
  const lists = [
    ['ungraded', scan.ungraded, UNGRADED],
    ['opaque', scan.opaque, OPAQUE],
    ['files', scan.files, FILES],
    ['outside', scan.outside, OUTSIDE],
  ] as const;
  for (const [name, found, expected] of lists) {
    const left = [...expected];
    for (const item of found) {
      const at = left.indexOf(item);
      if (at < 0) out.push(`${name}, not listed: ${item}`);
      else left.splice(at, 1);
    }
    out.push(...left.map((item) => `${name}, gone: ${item}`));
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
  it('the acts, the ungraded acts, the commands it cannot see through, the other file writes and the names called are the oracle’s', () => {
    expect(differences(SCAN)).toStrictEqual([]);
  });

  it('44 acts: 10 signals, 3 of the launch mark, 29 writes of the state, 2 successes; the static rows are as many as said', () => {
    const counts: Record<string, number> = {};
    for (const point of SCAN.points) counts[point.kind] = (counts[point.kind] ?? 0) + 1;
    expect(counts).toStrictEqual(COUNTS);
    expect(Object.values(POINTS).filter((p) => p.scene.startsWith('static: ')).length).toBe(STATIC_ROWS);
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
    expect(differencesOf(changed(SEND, `${SEND}    kill -s KILL "$pid" 2>/dev/null\n`))).toContain('not listed: signal stop_recorded#2: kill -s KILL "$pid" 2>/dev/null');
    expect(differencesOf(changed(SEND, `${SEND}    state_set "$DOWN_STATE_FILE" status stopped\n`)).join('\n')).toContain('not listed: state stop_recorded#2');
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

describe('controls that must change nothing (#4908)', () => {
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
 * bash only in runGuarded (whose script is guardedScript's), ps only in lstartOf, process.kill only in killOwn.
 */
function unguarded(src: string): string[] {
  const file = ts.createSourceFile('scan.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const script = ['run-server', 'sh'].join('.');
  const may: Record<string, string[]> = {
    spawn: ['runGuarded'],
    spawnSync: ['lstartOf'],
    'process.kill': ['killOwn'],
    'child.kill': ['runGuarded'],
    guardedScript: ['runGuarded'],
    [script]: ['RUN_SERVER', 'makeBox', 'guardedScript'],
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
    const record = (stack: string, args: string): TraceRecord => ({ status: 0, stack, subshell: 0, fn: stack.split(' ')[0], line: 1, args, command: 'x' });
    const records = [record('f main', ''), record('g f main', 'a b'), record('f main', ''), record('h f main', 'c')];
    expect([callInside(records, 0, 'g'), callInside(records, 0, 'h')]).toStrictEqual([['a', 'b'], null]);
  });
});

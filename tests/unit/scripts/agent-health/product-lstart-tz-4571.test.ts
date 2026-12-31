/**
 * Issue #4571 (the time-zone part): the start time in the product check's ledger does not depend on the time zone,
 * and the deadline guard leaves alone what it can show to be neither the supervisor nor another process.
 *
 * Before the fix `proc_lstart` printed `ps -o lstart` in the caller's time zone, and deadline-guard.sh read every
 * record that did not match — another time zone, an empty record, a failed read — as "the supervisor is gone": it
 * reclaimed a live supervisor's resources and published its result.
 *
 * Three tables (tests/helpers/table-test), held to product-lstart-tz-4571.oracle.ts: A (the guard and the
 * supervisor of a ledger), B (reclaim_server, reclaim_runner), C (supervisor.lock: nothing changes). Then the
 * reader and proc_matches themselves (I1, I11), two ledgers on one day (A9), the lock of a held supervisor, the real
 * supervisor under one zone and the guard under another, and mutants of the fix, each red on a named row.
 *
 * How the rows are made: the shell files run from a copy of this repository's (tree()), so a mutant goes through
 * the same functions. Only the copy's `tsx` is a stub: it records what product_finalize was called with. A new
 * record is what the copy's own proc_lstart prints under the writer's TZ; an old one is the string from before the
 * fix, read by the test. A reused pid is a live process recorded with pid 1's start time. `ps` on PATH is a wrapper
 * that counts, fails, or outlives the reads of the start time of the row's pid; everything else goes to the real ps.
 * A pid nobody can judge (A5c) is made from outside too: BASH_ENV gives the guard's bash a `kill` function that
 * refuses `kill -0` of that one pid from a point on (HIDE), and the ps wrapper says nothing about it from there.
 *
 * Safety: HOME (the lock's generation chain), the run directory, the locks and the sockets are all in one mkdtemp
 * directory; every recorded pid is a process started here, and only those are signalled. They are started by a
 * nursery(): a parent that waits for nobody, so a stopped one stays a zombie — its pid is not given to another
 * process before the row ends, and proc_running never sees it vanish between its `kill -0` and its `ps`.
 *
 * Rows run a few at a time (ahead()): the file must stay under a minute.
 *
 * @vitest-environment node
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { deadPid } from '@tests/helpers/dead-pid';
import { descendantsMark, followChild, treeMark, waitForProgress } from '@tests/helpers/progress-wait';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS } from '@tests/helpers/real-shell-budget';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';
import { defineTableTest, type TableHandle, type TableRow } from '../../../helpers/table-test';
import {
  ZONES,
  endedOracle,
  guardOracle,
  lockOracle,
  reclaimOracle,
  type GuardOutcome,
  type LockOutcome,
  type ReclaimOutcome,
} from './product-lstart-tz-4571.oracle';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const DATE = '2026-10-06';
const PRODUCT = 'scripts/agent-health/product';
const LIB = `${PRODUCT}/lib.sh`;
const GUARD = `${PRODUCT}/deadline-guard.sh`;
/** Everything lib.sh and deadline-guard.sh load. */
const TREE_FILES = [
  LIB,
  GUARD,
  `${PRODUCT}/ledger.py`,
  'scripts/uat/run-lock.sh',
  'scripts/lib/port-pids.sh',
  'scripts/lib/machine-lock.sh',
  '.claude/skills/cmate-verify/scripts/verify-run.sh',
];
const REAL_PS = spawnSync('/bin/sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).stdout.trim();

const TSX_STUB = `#!/bin/sh
while [ $# -gt 1 ]; do
  case "$1" in --run-id) run=$2 ;; --by) by=$2 ;; esac
  shift
done
printf '%s' "$by" >"$CM_PRODUCT_PUBLISH_DIR/$run"
`;

const PS_WRAPPER = `#!/bin/sh
for pid in $FAKE_PS_PID; do
  case " $* " in *" -p $pid "*) ;; *) continue ;; esac
  if [ -e "\${HIDE:-/dev/null/none}" ]; then exit 1; fi
  case " $* " in *" lstart= "*) ;; *) continue ;; esac
  echo read >>"$FAKE_PS_LOG"
  mode=$FAKE_PS_MODE
  case " $FAKE_PS_PARTIAL " in *" $pid "*) mode=partial ;; esac
  case "$mode" in
    fails) exit 1 ;;
    blank) echo '   '; exit 0 ;;
    partial) '${REAL_PS}' "$@"; exit 1 ;;
    hides) : >"$HIDE"; exit 1 ;;
    ends)
      kill -KILL "$pid"
      looks=0
      while :; do
        case "$('${REAL_PS}' -o stat= -p "$pid")" in '' | Z*) break ;; esac
        # #4958: bounded, since bash() takes a new child for progress. No HIDE, and one more line of reads: the row is red.
        looks=$((looks + 1))
        if [ "$looks" -ge 200 ]; then echo "ps: KILL did not end pid $pid in $looks looks" >>"$FAKE_PS_LOG"; exit 1; fi
        sleep 0.05
      done
      [ -z "\${HIDE:-}" ] || : >"$HIDE"
      exit 1
      ;;
  esac
done
exec '${REAL_PS}' "$@"
`;

/** `kill -0` of the row's pid answers HIDE_ERROR once HIDE exists; with HIDE_ON_TERM a TERM makes it. */
const KILL_WRAPPER = `kill() {
  case "$1 $2" in
    "-0 $FAKE_PS_PID")
      if [ -e "$HIDE" ]; then echo "kill: ($2) - $HIDE_ERROR" >&2; return 1; fi ;;
    "-TERM $FAKE_PS_PID")
      if [ -n "\${HIDE_ON_TERM:-}" ]; then
        : >"$HIDE"
        # One that does not obey, and cannot be seen any more.
        if [ "$HIDE_ERROR" = 'Operation not permitted' ]; then return 0; fi
      fi ;;
  esac
  builtin kill "$@"
}
`;

let root = '';
let product = '';
let seq = 0;
const open = new Set<() => Promise<void>>();
const inFlight = new Set<Promise<unknown>>();
/** The children of bash() that have not closed. */
const shells = new Set<ChildProcess>();

beforeAll(() => {
  // Physical: the guard resolves its base, and the paths are compared as text.
  root = fs.realpathSync(makeTempDir('lstart-tz-4571-'));
  for (const dir of ['bin', 'home', 'sock']) fs.mkdirSync(path.join(root, dir));
  fs.writeFileSync(path.join(root, 'bin/ps'), PS_WRAPPER, { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'kill.sh'), KILL_WRAPPER);
  // The interpreter itself: a version manager's shim costs more than ledger.py, ten times a row.
  const python = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(root, 'bin/python3'), `#!/bin/sh\nexec '${python}' "$@"\n`, { mode: 0o755 });
  product = tree('product');
});

afterAll(async () => {
  // #4958: one that never stops moving has no limit of its own. The pipes too: a grandchild may keep them open.
  for (const child of shells) {
    child.kill('SIGKILL');
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
  await Promise.allSettled([...inFlight]);
  await Promise.all([...open].map((close) => close()));
  removeTempDir(root);
});

/** A copy of the shell files, with one text replaced (a mutant). */
function tree(name: string, change?: Pick<Mutant, 'file' | 'from' | 'to'>): string {
  const dir = path.join(root, `tree-${name}`);
  for (const file of TREE_FILES) {
    const to = path.join(dir, file);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    let text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    if (change?.file === file) {
      expect(text.split(change.from).length - 1, `${name}: the text to change is in ${file} once`).toBe(1);
      text = text.replace(change.from, () => change.to);
    }
    fs.writeFileSync(to, text);
  }
  fs.mkdirSync(path.join(dir, 'node_modules/.bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules/.bin/tsx'), TSX_STUB, { mode: 0o755 });
  return dir;
}

interface Nursery {
  pids: number[];
  /** Stops one; it stays a zombie. */
  end: (pid: number) => Promise<void>;
  close: () => Promise<void>;
}

/** Runs each command in the background (its own process group) under a parent that becomes a `sleep`. */
async function nursery(commands: string[], extra: Record<string, string> = {}): Promise<Nursery> {
  const script = [
    'set -m',
    ...commands.map((command) => `${command} </dev/null >/dev/null 2>&1 & echo $!`),
    'echo ready',
    'exec sleep 300',
  ].join('\n');
  const parent = spawn('bash', ['-c', script], { cwd: REPO_ROOT, env: envOf(extra), stdio: ['ignore', 'pipe', 'ignore'] });
  const pids = await new Promise<number[]>((resolve, reject) => {
    let out = '';
    parent.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (out.endsWith('ready\n')) resolve(out.split('\n').slice(0, -2).map(Number));
    });
    parent.once('close', () => reject(new Error(`the nursery ended: ${out}`)));
  });
  const kill = (pid: number): void => {
    // Unreaped until the parent ends, so the pid is still this process's.
    process.kill(pid, 'SIGKILL');
  };
  const end = async (pid: number): Promise<void> => {
    kill(pid);
    await until(() => !running(pid), `pid ${pid} to become a zombie`);
  };
  const close = async (): Promise<void> => {
    open.delete(close);
    pids.forEach(kill);
    const closed = new Promise((resolve) => parent.once('exit', resolve));
    parent.kill('SIGKILL');
    await closed;
  };
  open.add(close);
  return { pids, end, close };
}

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + REAL_SHELL_SUBPROCESS_TIMEOUT_MS;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function running(pid: number): boolean {
  const stat = spawnSync(REAL_PS, ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
  return stat !== '' && !stat.startsWith('Z');
}

interface Ran {
  status: number | null;
  stdout: string;
  stderr: string;
}

function envOf(extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: `${path.join(root, 'bin')}:${process.env.PATH ?? ''}`,
    HOME: path.join(root, 'home'),
    TMPDIR: root,
    CM_PRODUCT_DATE: DATE,
    CM_UAT_SOCK_BASE: path.join(root, 'sock'),
    CM_RUN_LOCK_DIR: path.join(root, 'run.lock'),
    CM_PRODUCT_STOP_WAIT_TENTHS: '100',
    FAKE_PS_PID: '',
    FAKE_PS_LOG: '/dev/null',
    ...extra,
  } as unknown as NodeJS.ProcessEnv;
}

/**
 * Waited for by its progress (#4958): its output and the pids below it. Not runWithProgress, which kills the child when
 * the test that started it ends: ahead() starts the runs of later rows too.
 */
async function bash(args: string[], extra: Record<string, string>): Promise<Ran> {
  const child = spawn('bash', args, { cwd: REPO_ROOT, env: envOf(extra), stdio: ['ignore', 'pipe', 'pipe'] });
  const run = followChild(`bash ${args[0]}`, child);
  shells.add(child);
  const started = performance.now();
  let stdout = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  let failed: Error | undefined;
  let status: number | null | undefined;
  child.once('error', (error) => (failed = error));
  const close = new Promise<void>((resolve) =>
    child.once('close', (code) => {
      shells.delete(child);
      status = code;
      resolve();
    })
  );
  try {
    await waitForProgress({
      what: `bash ${args[0]} to finish`,
      reached: () => failed !== undefined || status !== undefined,
      // pgrep blocks every other run while it walks: not for a run that ends within a few seconds. A run that stops at
      // once therefore moves once more, and is red some 5 s later than the others.
      marks: () => ({ stdout, stderr: run.stderr(), children: performance.now() - started < 5_000 ? '' : descendantsMark(run) }),
      // A look a second; the end of the run wakes it at once.
      sleep: () => Promise.race([new Promise<void>((resolve) => setTimeout(resolve, 1_000)), close]),
    });
  } catch (error) {
    child.kill('SIGKILL');
    // A grandchild may keep the pipes open.
    child.stdout.destroy();
    child.stderr.destroy();
    throw new Error(`${(error as Error).message}\nall of the stderr of bash ${args[0]}:\n${run.stderr()}`);
  }
  if (failed) throw failed;
  return { status: status ?? null, stdout, stderr: run.stderr() };
}

/** What the tree's own writer records for each pid, each under its time zone. */
async function newRecords(dir: string, of: Array<{ zone: string; pid: number }>): Promise<string[]> {
  const script =
    '. "$0"; while [ $# -gt 0 ]; do ( export TZ="$1"; printf "%s\\n" "$(proc_lstart "$2")" ); shift 2; done';
  const ran = await bash(['-c', script, path.join(dir, LIB), ...of.flatMap(({ zone, pid }) => [zone, String(pid)])], {});
  const lines = ran.stdout.split('\n').slice(0, -1);
  if (lines.length !== of.length || lines.includes('')) throw new Error(`no start times: ${ran.stdout}${ran.stderr}`);
  return lines;
}

/** The string of before the fix: `LC_ALL=C ps -o lstart=` in the writer's time zone. */
function legacyRecord(zone: string, pid: number): string {
  return spawnSync(REAL_PS, ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', TZ: zone },
  }).stdout.trim();
}

/** At most `size` of the jobs at once. */
function limiter(size: number): <T>(job: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (job) => {
    if (active >= size) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await job();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/** A row's answer; asking for one starts the next few as well (with `-t`, only those few run besides). */
function ahead<O>(rows: () => TableRow[], size: number, job: (row: TableRow) => Promise<O>): (row: TableRow) => Promise<O> {
  const limit = limiter(size);
  const answers = new Map<TableRow, Promise<O>>();
  const ask = (row: TableRow): Promise<O> => {
    let answer = answers.get(row);
    if (!answer) {
      answer = limit(() => job(row));
      answers.set(row, answer);
      inFlight.add(answer);
      // The row that asks sees the failure; one started ahead must not be an unhandled rejection.
      answer.catch(() => undefined);
    }
    return answer;
  };
  return (row) => {
    const all = rows();
    const at = all.indexOf(row);
    for (const next of all.slice(at, at + 2 * size)) void ask(next);
    return ask(row);
  };
}

// ------------------------------------------------------------------ table A

interface Run {
  id: string;
  supervisorPid: number;
  supervisorLstart: string;
  runner: { pid: number; lstart: string };
}

interface Bench {
  base: string;
  publish: string;
}

function bench(runs: Run[]): Bench {
  const base = path.join(root, `b${++seq}`);
  const publish = path.join(base, 'publish');
  fs.mkdirSync(path.join(base, 'ledger'), { recursive: true });
  fs.mkdirSync(publish);
  for (const run of runs) {
    const runDir = path.join(base, 'runs', run.id);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'run.state'), `date=${DATE}\nrun_id=${run.id}\nsha=abcdef1234567\nstarted_at=${nowSec()}\nstages=\n`);
    fs.writeFileSync(
      path.join(base, 'ledger', `${run.id}.json`),
      JSON.stringify({
        runId: run.id,
        date: DATE,
        runDir,
        status: 'open',
        supervisorPid: String(run.supervisorPid),
        supervisorLstart: run.supervisorLstart,
        reclaimedRuns: [],
        unknownElsewhere: [],
        resources: [
          {
            id: 'runner',
            kind: 'runner',
            state: 'acquired',
            pid: String(run.runner.pid),
            pgid: String(run.runner.pid),
            lstart: run.runner.lstart,
          },
        ],
      })
    );
  }
  return { base, publish };
}

const nowSec = (): number => Math.floor(Date.now() / 1000);

function guard(dir: string, at: Bench, zone: string, when: string, extra: Record<string, string> = {}): Promise<Ran> {
  return bash([path.join(dir, GUARD)], {
    TZ: zone,
    CM_PRODUCT_RUN_DIR: at.base,
    CM_PRODUCT_PUBLISH_DIR: at.publish,
    CM_PRODUCT_FINAL_AT: `@${nowSec() + (when === 'before' ? 3600 : -1)}`,
    ...extra,
  });
}

function files(at: Bench, id: string): string {
  return JSON.stringify([
    fs.readFileSync(path.join(at.base, 'ledger', `${id}.json`), 'utf8'),
    fs.readFileSync(path.join(at.base, 'runs', id, 'run.state'), 'utf8'),
    fs.readdirSync(at.publish).filter((name) => name === id),
  ]);
}

function saidOf(stderr: string, id: string, pid: number): GuardOutcome['says'] {
  const stopping = stderr.includes(`run ${id}: its supervisor (pid ${pid}) is alive past the deadline`);
  const held = new RegExp(`run ${id}: held \\(([a-z-]+)\\): .*pid ${pid}\\b.*ps -o `).exec(stderr);
  if (held) {
    if (stderr.includes(`nothing to reclaim for ${DATE}`)) return 'held, then "nothing to reclaim"' as 'nothing';
    // The line must not say that nothing was stopped after a TERM was sent.
    const stopped = !held[0].includes('nothing stopped');
    if (stopped !== stopping) throw new Error(`the held line does not say what was done: ${stderr}`);
    return `${stopping ? 'stopping, ' : ''}held:${held[1]}` as GuardOutcome['says'];
  }
  if (/ held /.test(stderr)) throw new Error(`a held line without its run id, reason, pid or what to look at: ${stderr}`);
  if (stopping) return 'stopping';
  if (stderr.includes(`run ${id}: its supervisor (pid ${pid}) is alive and within its deadline`)) return 'within-deadline';
  if (new RegExp(`run ${id}: .*pid ${pid} is another process`).test(stderr)) return 'another-process';
  return 'nothing';
}

/** Marked records that hold no start time (A10). */
const BROKEN: Record<string, string> = {
  'mark-only': 'UTC0 ',
  garbage: 'UTC0 xyz',
  'cut-short': 'UTC0 Mon Dec 21 10:30',
};

/** `given` stands in for the row's record. */
async function observeGuard(dir: string, row: TableRow, given?: string): Promise<GuardOutcome> {
  const [writer, reader, target] = [row.writer as string, row.reader as string, row.target as string];
  const own = await nursery(['sleep 300', 'sleep 300']);
  const [child, runner] = own.pids;
  try {
    // Pid 1 is only read, for a start time that is not this process's.
    const recorded = target === 'reused' ? 1 : child;
    // The runner matches in every row; its own record is table B's.
    const runnerLstart = legacyRecord(reader, runner);
    const fresh = row.record === 'new' && given === undefined ? (await newRecords(dir, [{ zone: writer, pid: recorded }]))[0] : '';
    const lstart =
      given ??
      BROKEN[row.record as string] ??
      (row.record === 'new' ? fresh : row.record === 'legacy' ? legacyRecord(writer, recorded) : '');
    if (target === 'zombie') await own.end(child);
    const pid = target === 'gone' ? deadPid() : child;

    const id = 'run-a';
    const at = bench([{ id, supervisorPid: pid, supervisorLstart: lstart, runner: { pid: runner, lstart: runnerLstart } }]);
    const log = path.join(at.base, 'reads');
    fs.writeFileSync(log, '');
    const before = files(at, id);
    const ran = await guard(dir, at, reader, row.when as string, {
      FAKE_PS_PID: String(pid),
      FAKE_PS_MODE: row.ps as string,
      FAKE_PS_LOG: log,
      ...((row.hide as ((base: string) => Record<string, string>) | undefined)?.(at.base) ?? {}),
    });
    const ledger = JSON.parse(fs.readFileSync(path.join(at.base, 'ledger', `${id}.json`), 'utf8'));
    const published = path.join(at.publish, id);
    const runnerAlive = running(runner);
    return {
      exit: ran.status ?? -1,
      supervisor: running(pid) ? 'alive' : 'dead',
      ledger: ledger.status,
      runner: ledger.resources[0].state,
      runnerProcess: runnerAlive ? 'alive' : 'dead',
      published: fs.existsSync(published) ? (fs.readFileSync(published, 'utf8') as 'deadline-guard') : 'no',
      says: saidOf(ran.stderr, id, pid),
      untouched: runnerAlive && files(at, id) === before,
      reads: fs.readFileSync(log, 'utf8').split('\n').length - 1,
    };
  } finally {
    await own.close();
  }
}

const noTime = (row: TableRow): boolean => row.record !== 'new' && row.record !== 'legacy';

const tableA: TableHandle = defineTableTest<GuardOutcome>({
  name: 'Issue #4571 table A: the deadline guard and the supervisor of a ledger',
  axes: {
    record: { values: ['new', 'legacy', 'empty', 'mark-only', 'garbage', 'cut-short'], neutral: 'new' },
    writer: { values: ZONES, neutral: 'UTC0' },
    reader: { values: ZONES, neutral: 'UTC0' },
    target: { values: ['supervisor', 'gone', 'zombie', 'reused'], neutral: 'supervisor' },
    ps: { values: ['reads', 'fails', 'partial', 'ends'], neutral: 'reads' },
    when: { values: ['before', 'after'], neutral: 'after' },
  },
  exclude: [
    { when: (r) => noTime(r) && r.writer !== 'UTC0', reason: 'an empty or broken record has no time zone of its writer' },
    { when: (r) => noTime(r) && r.target === 'reused', reason: 'an empty or broken record says nothing a reused pid could differ from (A4, A10)' },
    { when: (r) => noTime(r) && r.ps !== 'reads', reason: 'an empty or broken record is not compared, so nothing is read' },
    { when: (r) => String(r.record) in BROKEN && r.reader !== 'UTC0', reason: 'a broken record is not compared, so the reader\'s time zone has no part (A10)' },
    { when: (r) => r.ps === 'partial' && r.record === 'new', reason: 'proc_lstart itself is held to a time printed by a ps that fails (I1)' },
    { when: (r) => r.target !== 'supervisor' && r.ps !== 'reads', reason: 'gone and zombie are not read; a failed read of a reused pid is A5' },
    { when: (r) => r.target !== 'supervisor' && r.when === 'before', reason: 'the deadline is asked only of a supervisor; held before it is in A3, A4 and A5' },
    { when: (r) => r.ps === 'ends' && r.writer !== r.reader, reason: 'nothing is compared once the read failed (A5 runs every pair)' },
  ],
  oracle: guardOracle,
  run: (row) => askA(row),
});
const askA = ahead(() => tableA.rows, 12, (row) => observeGuard(product, row));

/** A row of A5c as one of table A: UTC records, and the pid's answers changed at the point. */
function endedRow(row: TableRow): TableRow {
  const { point, answer, when } = row as { point: string; answer: string; when: string };
  const hidden = answer !== 'zombie';
  return {
    record: 'new',
    writer: 'UTC0',
    reader: 'UTC0',
    when,
    // What has ended is a zombie of the nursery; `no such process` is what the guard is told about it.
    target: point === 'start' && answer !== 'refused' ? 'zombie' : 'supervisor',
    ps: point === 'read' ? (answer === 'refused' ? 'hides' : 'ends') : 'reads',
    hide: (base: string): Record<string, string> => {
      if (!hidden) return {};
      const flag = path.join(base, 'hidden');
      if (point === 'start') fs.writeFileSync(flag, '');
      return {
        BASH_ENV: path.join(root, 'kill.sh'),
        HIDE: flag,
        HIDE_ERROR: answer === 'refused' ? 'Operation not permitted' : 'No such process',
        ...(point === 'stop' ? { HIDE_ON_TERM: '1' } : {}),
      };
    },
  };
}

const tableEnded: TableHandle = defineTableTest<GuardOutcome>({
  name: 'Issue #4571 table A, A5c: a pid that cannot be shown to run or to have ended',
  axes: {
    point: { values: ['start', 'read', 'stop'], neutral: 'read' },
    answer: {
      values: ['refused', 'no such process', 'zombie'],
      neutral: 'no such process',
      alike: [{ value: 'zombie', reason: 'the two ways a pid is shown to have ended; both are controls' }],
    },
    when: {
      values: ['before', 'after'],
      neutral: 'after',
      alike: [{ value: 'before', reason: 'held, and gone, whatever the deadline' }],
    },
  },
  exclude: [{ when: (r) => r.point === 'stop' && r.when === 'before', reason: 'nothing is stopped before the deadline' }],
  oracle: endedOracle,
  run: (row) => askEnded(row),
});
const askEnded = ahead(() => tableEnded.rows, 10, (row) => observeGuard(product, endedRow(row)));

it.each(['UTC0 Tue Dec  1 10:30:13 2026', 'UTC0 Tue Dec 15 10:30:13 2026', 'UTC0 Thu Dec 31 10:30:13 2026'])(
  'Issue #4571 A10 control: "%s" is a start time, and shows another process (A7)',
  async (record) => {
    const at = { record: 'new', writer: 'UTC0', reader: 'UTC0', target: 'reused', ps: 'reads', when: 'after' };
    expect(await observeGuard(product, at, record)).toEqual(guardOracle(at));
  }
);

it('Issue #4571 A10: a record of the day 32 is held', async () => {
  const at = { record: 'garbage', writer: 'UTC0', reader: 'UTC0', target: 'supervisor', ps: 'reads', when: 'after' };
  expect(await observeGuard(product, at, 'UTC0 Thu Dec 32 10:30:13 2026')).toEqual(guardOracle(at));
});

// ------------------------------------------------------------------ table B

const cellOf = (row: TableRow): string => [row.kind, row.record, row.target, row.ps].join('-');
const pairOf = (row: TableRow): string => `${row.writer} ${row.reader}`;

/** One ledger per pair of time zones, holding every resource of the pair; one reclaim_ledger over it. */
async function reclaimPair(cells: TableRow[], dir = product): Promise<Map<string, ReclaimOutcome>> {
  const { writer, reader } = cells[0] as { writer: string; reader: string };
  const base = path.join(root, `b${++seq}`);
  fs.mkdirSync(base);
  const gone = deadPid();
  const dbOf = (row: TableRow): string => path.join(base, `${cellOf(row)}.db`);
  const alive = cells.filter((row) => row.target !== 'gone');
  // node: macOS hides the environment of its own binaries (`sleep`) from ps.
  const own = await nursery(
    alive.map((row) =>
      row.kind === 'server' ? `CM_DB_PATH='${dbOf(row)}' '${process.execPath}' -e 'setInterval(() => {}, 1 << 30)'` : 'sleep 300'
    )
  );
  try {
    const made = cells.map((row) => ({ row, db: dbOf(row), pid: row.target === 'gone' ? gone : own.pids[alive.indexOf(row)] }));
    const servers = made.filter(({ row }) => row.kind === 'server' && row.target !== 'gone');
    await until(() => {
      const seen = spawnSync(REAL_PS, ['eww', '-o', 'command=', '-p', servers.map(({ pid }) => pid).join(',')], { encoding: 'utf8' }).stdout;
      return servers.every(({ db }) => seen.includes(`CM_DB_PATH=${db}`));
    }, 'the servers to show their environment');
    const recordedPid = (cell: (typeof made)[number]): number => 
      cell.row.target === 'recorded' || cell.row.target === 'zombie' ? cell.pid : 1;
    const fresh = await newRecords(dir, made.map((cell) => ({ zone: writer, pid: recordedPid(cell) })));
    const legacy = made.map((cell) => legacyRecord(writer, recordedPid(cell)));
    for (const { pid } of made.filter(({ row }) => row.target === 'zombie')) await own.end(pid);
    const file = path.join(base, 'ledger.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        runId: 'run-b',
        resources: made.map((cell, i) => ({
          id: cellOf(cell.row),
          kind: cell.row.kind,
          state: 'acquired',
          pid: String(cell.pid),
          pgid: String(cell.pid),
          db: cell.db,
          lstart: cell.row.record === 'new' ? fresh[i] : cell.row.record === 'legacy' ? legacy[i] : '',
        })),
      })
    );
    const ran = await bash(['-c', '. "$0"; reclaim_ledger "$1"', path.join(dir, LIB), file], {
      TZ: reader,
      FAKE_PS_PID: made.filter(({ row }) => row.ps !== 'reads').map(({ pid }) => pid).join(' '),
      FAKE_PS_MODE: 'fails',
      FAKE_PS_PARTIAL: made.filter(({ row }) => row.ps === 'partial').map(({ pid }) => pid).join(' '),
    });
    const ledger = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      resources: Array<{ id: string; state: ReclaimOutcome['state']; note?: string }>;
    };
    return new Map(
      made.map((cell, i) => {
        const { id, state, note = ran.stderr } = ledger.resources[i];
        return [
          id,
          {
            state,
            note: note.replace(/^pid \d+ /, '') as ReclaimOutcome['note'],
            process: running(cell.pid) ? 'alive' : 'dead',
          },
        ];
      })
    );
  } finally {
    await own.close();
  }
}

const tableB: TableHandle = defineTableTest<ReclaimOutcome>({
  name: 'Issue #4571 table B: reclaim_server and reclaim_runner',
  axes: {
    writer: { values: ZONES, neutral: 'UTC0' },
    reader: { values: ZONES, neutral: 'UTC0' },
    kind: {
      values: ['server', 'runner'],
      neutral: 'server',
      alike: [{ value: 'runner', reason: 'both kinds judge the start time by the same proc_matches' }],
    },
    record: { values: ['new', 'legacy', 'empty'], neutral: 'new' },
    target: { values: ['recorded', 'reused', 'gone', 'zombie'], neutral: 'recorded' },
    ps: {
      values: ['reads', 'fails', 'partial'],
      neutral: 'reads',
      alike: [{ value: 'fails', reason: 'an empty record matches nothing, a failed read included' }],
    },
  },
  exclude: [
    {
      when: (r) => r.ps === 'partial' && !(r.record === 'legacy' && r.target === 'recorded' && r.writer === 'UTC0' && r.reader === 'UTC0'),
      reason: 'the row is an old record that the printed time would match; the guard runs every pair (A5)',
    },
    { when: (r) => r.ps === 'fails' && !(r.record === 'empty' && r.target === 'recorded'), reason: 'the row is an empty record against an empty read' },
    { when: (r) => r.record === 'empty' && r.writer !== 'UTC0', reason: 'an empty record has no time zone of its writer' },
    { when: (r) => r.record === 'empty' && r.target === 'reused', reason: 'an empty record says nothing a reused pid could differ from' },
  ],
  oracle: reclaimOracle,
  run: async (row) => {
    const cells = tableB.rows.filter((other) => pairOf(other) === pairOf(row));
    return (await askPair(cells[0])).get(cellOf(row))!;
  },
});
const askPair = ahead(
  () => tableB.rows.filter((row, i, all) => all.findIndex((other) => pairOf(other) === pairOf(row)) === i),
  3,
  (first) => reclaimPair(tableB.rows.filter((row) => pairOf(row) === pairOf(first)))
);

// ------------------------------------------------------------------ table C

/**
 * machine_lock_pid_identity reads the clock around its `ps` calls and answers unknown:etime:ECLOCK when they are a
 * second apart (whole seconds where date has no %N): pinned inside that one function, as in
 * supervisor-lock-machine-lock-4288.test.ts.
 */
const PIN_CLOCK = `eval "orig_$(declare -f lock_now_ms)"
eval "orig_$(declare -f machine_lock_pid_identity)"
machine_lock_pid_identity() { local t rc; t=$(orig_lock_now_ms); lock_now_ms() { echo "$t"; }; orig_machine_lock_pid_identity "$@"; rc=$?; lock_now_ms() { orig_lock_now_ms; }; return $rc; }
`;

async function observeLock(row: TableRow): Promise<LockOutcome> {
  const [writer, reader] = [row.writer as string, row.reader as string];
  const base = path.join(root, `b${++seq}`);
  fs.mkdirSync(base);
  const own = await nursery(
    [`bash -c '. "$0"; PRODUCT_BASE=$1; product_lock_acquire supervisor && : >"$1/held"; while :; do sleep 0.5; done' '${path.join(product, LIB)}' '${base}'`, 'sleep 300'],
    { TZ: writer }
  );
  const [holder, reused] = own.pids;
  try {
    await until(() => fs.existsSync(path.join(base, 'held')), 'the holder to take the lock');
    const owner = path.join(base, 'supervisor.lock/owner');
    const text = fs.readFileSync(owner, 'utf8');
    const line = /^lstart=(.*)$/m.exec(text)?.[1];

    // The record under test, on its own lock path.
    const copy = path.join(root, `b${++seq}`);
    fs.mkdirSync(path.join(copy, 'supervisor.lock'), { recursive: true });
    let record = text;
    if (row.target === 'reused') {
      record = record
        .replace(/^pid=.*$/m, `pid=${reused}`)
        .replace(/^lstart=.*$/m, `lstart=${legacyRecord(writer, 1)}`)
        .replace(/^started_at=.*$/m, `started_at=${new Date(Date.now() - 3_600_000).toISOString().slice(0, 19)}Z`);
    }
    if (row.startedAt === 'no') record = record.replace(/^started_at=.*\n/m, '');
    fs.writeFileSync(path.join(copy, 'supervisor.lock/owner'), record);

    const field = (key: string): string => new RegExp(`^${key}=(.*)$`, 'm').exec(record)?.[1] ?? '';
    const script = `. "$0"; PRODUCT_BASE=$1
${PIN_CLOCK}machine_lock_pid_identity "$2" "$3" "$(machine_lock_epoch_ms "$4")"
product_lock_recover_only; echo "$PRODUCT_LOCK_RESULT"`;
    const ran = await bash(
      ['-c', script, path.join(product, LIB), copy, field('pid'), field('lstart'), field('started_at')],
      { TZ: reader }
    );
    const [identity, lock] = ran.stdout.trim().split('\n');
    expect(fs.existsSync(path.join(copy, 'supervisor.lock/owner')), ran.stderr).toBe(lock === 'kept');
    return {
      identity: identity as LockOutcome['identity'],
      lock: lock as LockOutcome['lock'],
      written: (line === legacyRecord(writer, holder) ? 'local' : line) as 'local',
    };
  } finally {
    await own.close();
  }
}

const tableC: TableHandle = defineTableTest<LockOutcome>({
  name: 'Issue #4571 table C: the record of supervisor.lock stays as it was',
  axes: {
    startedAt: { values: ['yes', 'no'], neutral: 'yes' },
    writer: { values: ZONES, neutral: 'UTC0' },
    reader: { values: ZONES, neutral: 'UTC0' },
    target: { values: ['holder', 'reused'], neutral: 'holder' },
  },
  oracle: lockOracle,
  run: (row) => askC(row),
});
const askC = ahead(() => tableC.rows, 12, observeLock);

// ------------------------------------------------------------------ the reader itself

describe('Issue #4571: proc_lstart', () => {
  const read = async (zone: string, mode: string, body = 'proc_lstart "$1"'): Promise<string> => {
    const own = await nursery(['sleep 300']);
    const [pid] = own.pids;
    try {
      const ran = await bash(['-c', `. "$0"; ${body}`, path.join(product, LIB), String(pid)], {
        TZ: zone,
        FAKE_PS_PID: String(pid),
        FAKE_PS_MODE: mode,
      });
      return ran.stdout.replace(legacyRecord('UTC0', pid), '<utc>');
    } finally {
      await own.close();
    }
  };

  it.each(ZONES)('prints the UTC time behind the mark under TZ=%s', async (zone) => {
    expect(await read(zone, 'reads')).toBe('UTC0 <utc>\n');
  });

  it.each(['fails', 'blank', 'partial'])('prints nothing, not the mark alone, when ps %s (I1)', async (mode) => {
    expect(await read('Asia/Tokyo', mode)).toBe('');
  });

  it('keeps UTC0 to the one ps: the shell and its date stay in their own time zone (I11)', async () => {
    expect(await read('Asia/Tokyo', 'reads', 'proc_lstart "$1" >/dev/null; echo "$TZ $(date +%z)"')).toBe('Asia/Tokyo +0900\n');
  });
});

/** `UTC0 Mon Dec 21 10:30:13 2026` with some of its parts replaced. */
function recordOf(parts: { weekday?: string; month?: string; day?: string; time?: string; year?: string }): string {
  const { weekday = 'Mon', month = 'Dec', day = '21', time = '10:30:13', year = '2026' } = parts;
  return `UTC0 ${weekday} ${month} ${day} ${time} ${year}`;
}

/**
 * What ps can print behind the mark, and what it cannot: the two sides of every field's edge. Whether the date is on
 * the calendar is not asked, so a record that changed into another time of the right form is read as another
 * process's (the known limit).
 */
const START_TIMES: Record<string, string> = Object.fromEntries([
  ...[' 1', ' 9', '10', '29', '30', '31'].map((day) => [`day "${day}"`, recordOf({ day })]),
  ...['00', '19', '20', '23'].map((hour) => [`hour ${hour}`, recordOf({ time: `${hour}:30:13` })]),
  ...['00', '59'].map((minute) => [`minute ${minute}`, recordOf({ time: `10:${minute}:13` })]),
  ...['00', '59', '60'].map((second) => [`second ${second}`, recordOf({ time: `10:30:${second}` })]),
  ...['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((weekday) => [`weekday ${weekday}`, recordOf({ weekday })]),
  ...['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].map((month) => [`month ${month}`, recordOf({ month })]),
  ['known limit: Feb 30', recordOf({ month: 'Feb', day: '30' })],
  ['known limit: a weekday that is not the date\'s', recordOf({ weekday: 'Tue' })],
]);
const NO_START_TIMES: Record<string, string> = Object.fromEntries([
  ...[' 0', '00', '01', '32', '39', '1', '0 '].map((day) => [`day "${day}"`, recordOf({ day })]),
  ...['24', '29', '9', ' 9'].map((hour) => [`hour "${hour}"`, recordOf({ time: `${hour}:30:13` })]),
  ...['60', '99', '5'].map((minute) => [`minute ${minute}`, recordOf({ time: `10:${minute}:13` })]),
  ...['61', '69', '5'].map((second) => [`second ${second}`, recordOf({ time: `10:30:${second}` })]),
  ...['Xxx', 'mon', '月'].map((weekday) => [`weekday ${weekday}`, recordOf({ weekday })]),
  ...['Yyy', 'dec', '12月'].map((month) => [`month ${month}`, recordOf({ month })]),
  ...['202', '20260', 'abcd', '２０２６'].map((year) => [`year ${year}`, recordOf({ year })]),
  ['two spaces after the weekday', 'UTC0 Mon  Dec 21 10:30:13 2026'],
  ['two spaces before a day of two digits', 'UTC0 Mon Dec  21 10:30:13 2026'],
  ['two spaces before the time', 'UTC0 Mon Dec 21  10:30:13 2026'],
  ['two spaces before the year', 'UTC0 Mon Dec 21 10:30:13  2026'],
  ['no space after the weekday', 'UTC0 MonDec 21 10:30:13 2026'],
  ['no space before the time', 'UTC0 Mon Dec 2110:30:13 2026'],
  ['no space before the year', 'UTC0 Mon Dec 21 10:30:132026'],
  ['a letter for the colon after the hour', 'UTC0 Mon Dec 21 10x30:13 2026'],
  ['a letter for the colon after the minute', 'UTC0 Mon Dec 21 10:30x13 2026'],
  ['a letter for the space before the year', 'UTC0 Mon Dec 21 10:30:13x2026'],
  ['a tab for a space', 'UTC0 Mon Dec 21\t10:30:13 2026'],
  ['something in front', 'UTC0 xMon Dec 21 10:30:13 2026'],
  ['a space in front', 'UTC0  Mon Dec 21 10:30:13 2026'],
  ['something behind', `${recordOf({})}x`],
  ['a space behind', `${recordOf({})} `],
  ['the mark alone', 'UTC0 '],
  ['no mark', 'Mon Dec 21 10:30:13 2026'],
]);

/** proc_lstart_shaped over every text, in one bash; the texts it takes for a start time. */
async function shaped(dir: string, texts: string[]): Promise<string[]> {
  const script = '. "$0"; for at; do if proc_lstart_shaped "$at"; then printf "%s\\n" "$at"; fi; done; echo end';
  // Where the locale exists (macOS), a range of digits takes full-width ones too in bash 3.2.
  const ran = await bash(['-c', script, path.join(dir, LIB), ...texts], { LC_ALL: 'ja_JP.UTF-8' });
  const lines = ran.stdout.split('\n');
  expect(lines.slice(-2), ran.stderr).toEqual(['end', '']);
  return lines.slice(0, -2);
}

describe('Issue #4571 A10: proc_lstart_shaped', () => {
  let answers: Promise<string[]> | undefined;
  const taken = (): Promise<string[]> => (answers ??= shaped(product, [...Object.values(START_TIMES), ...Object.values(NO_START_TIMES)]));

  it.each(Object.entries(START_TIMES))('takes %s', async (_what, text) => {
    expect(await taken()).toContain(text);
  });
  it.each(Object.entries(NO_START_TIMES))('refuses %s', async (_what, text) => {
    expect(await taken()).not.toContain(text);
  });
});

/** proc_matches with two arguments, as reclaim_server and reclaim_runner call it: its exit code. */
async function matches(dir: string, which: 'alive' | 'zombie' | 'empty record, failed read'): Promise<string> {
  const own = await nursery(['sleep 300']);
  const [pid] = own.pids;
  try {
    const [record] = await newRecords(dir, [{ zone: 'UTC0', pid }]);
    if (which === 'zombie') await own.end(pid);
    const failed = which === 'empty record, failed read';
    const ran = await bash(
      ['-c', '. "$0"; proc_matches "$1" "$2"; echo "$?"', path.join(dir, LIB), String(pid), failed ? '' : record],
      { TZ: 'UTC0', FAKE_PS_PID: String(pid), FAKE_PS_MODE: failed ? 'fails' : 'reads' }
    );
    return ran.stdout.trim();
  } finally {
    await own.close();
  }
}

describe('Issue #4571: proc_matches', () => {
  it.each([
    ['alive', '0'],
    ['zombie', '1'],
    ['empty record, failed read', '1'],
  ] as const)('%s: %s', async (which, code) => {
    expect(await matches(product, which)).toBe(code);
  });
});

// ------------------------------------------------------------------ the lock of a held supervisor

describe('Issue #4571: the guard leaves the lock of a held, live supervisor as it is', () => {
  it.each([
    ['A3', 'held:legacy-record', 'reads'],
    ['A4', 'held:empty-record', 'reads'],
    ['A5', 'held:unreadable', 'fails'],
  ])('%s: %s', async (name, says, ps) => {
    const base = path.join(root, `b${seq + 1}`);
    const own = await nursery(
      ['sleep 300', `bash -c 'while [ ! -e "$1/go" ]; do sleep 0.05; done; . "$0"; PRODUCT_BASE=$1; product_lock_acquire supervisor && : >"$1/held"; while :; do sleep 0.5; done' '${path.join(product, LIB)}' '${base}'`],
      { TZ: 'Asia/Tokyo' }
    );
    const [runner, holder] = own.pids;
    try {
      const at = bench([
        {
          id: 'run-a',
          supervisorPid: holder,
          supervisorLstart: name === 'A4' ? '' : legacyRecord('Asia/Tokyo', holder),
          runner: { pid: runner, lstart: legacyRecord('UTC0', runner) },
        },
      ]);
      expect(at.base).toBe(base);
      fs.writeFileSync(path.join(base, 'go'), '');
      await until(() => fs.existsSync(path.join(base, 'held')), 'the holder to take the lock');
      const owner = (): string => fs.readFileSync(path.join(base, 'supervisor.lock/owner'), 'utf8');
      const before = owner();
      expect(before).toContain(`pid=${holder}\n`);
      const ran = await guard(product, at, 'UTC0', 'after', { FAKE_PS_PID: String(holder), FAKE_PS_MODE: ps });
      expect({ exit: ran.status, says: saidOf(ran.stderr, 'run-a', holder), alive: running(holder) }).toEqual({ exit: 1, says, alive: true });
      expect(owner()).toBe(before);
    } finally {
      await own.close();
    }
  });
});

// ------------------------------------------------------------------ two ledgers on one day

describe('Issue #4571 A9: a held ledger and the next one of the day', () => {
  /** run-1 is held (an empty record); run-2's supervisor is gone, or alive and matching. */
  async function twoLedgers(second: 'gone' | 'alive', when: string) {
    const own = await nursery(['sleep 300', 'sleep 300', 'sleep 300', 'sleep 300']);
    const [held, next, runner1, runner2] = own.pids;
    try {
      const [nextLstart, lstart1, lstart2] = await newRecords(
        product,
        [next, runner1, runner2].map((pid) => ({ zone: 'UTC0', pid }))
      );
      if (second === 'gone') await own.end(next);
      const at = bench([
        { id: 'run-1', supervisorPid: held, supervisorLstart: '', runner: { pid: runner1, lstart: lstart1 } },
        { id: 'run-2', supervisorPid: next, supervisorLstart: nextLstart, runner: { pid: runner2, lstart: lstart2 } },
      ]);
      const before = [files(at, 'run-1'), files(at, 'run-2')];
      const ran = await guard(product, at, 'UTC0', when);
      return {
        exit: ran.status,
        says: saidOf(ran.stderr, 'run-1', held),
        first: files(at, 'run-1') === before[0] && running(held) && running(runner1),
        second: files(at, 'run-2') === before[1] && running(runner2),
        published: fs.readdirSync(at.publish),
      };
    } finally {
      await own.close();
    }
  }

  it.each(['before', 'after'])('%s the deadline: the next ledger is reclaimed, the exit stays 1', async (when) => {
    expect(await twoLedgers('gone', when)).toEqual({
      exit: 1,
      says: 'held:empty-record',
      first: true,
      second: false,
      published: ['run-2'],
    });
  });

  it('a supervisor within its deadline after a held ledger does not turn the exit into 75', async () => {
    expect(await twoLedgers('alive', 'before')).toEqual({
      exit: 1,
      says: 'held:empty-record',
      first: true,
      second: true,
      published: [],
    });
  });
});

it.each([
  ['run-1', 'run-2'],
  ['run-2', 'run-1'],
])('Issue #4571 A9: %s held and %s reclaimed: the result of the day is the reclaimed run only (the real finalize)', async (heldId, goneId) => {
  const own = await nursery(['sleep 300', 'sleep 300', 'sleep 300', 'sleep 300']);
  const [held, ended, runner1, runner2] = own.pids;
  try {
    const [endedLstart, lstart1, lstart2] = await newRecords(REPO_ROOT, [ended, runner1, runner2].map((pid) => ({ zone: 'UTC0', pid })));
    await own.end(ended);
    const at = bench([
      { id: heldId, supervisorPid: held, supervisorLstart: '', runner: { pid: runner1, lstart: lstart1 } },
      { id: goneId, supervisorPid: ended, supervisorLstart: endedLstart, runner: { pid: runner2, lstart: lstart2 } },
    ]);
    const ran = await guard(REPO_ROOT, at, 'UTC0', 'after');
    expect(ran.status).toBe(1);
    expect(fs.readdirSync(at.publish)).toEqual([`product-${DATE}.json`]);
    const text = fs.readFileSync(path.join(at.publish, `product-${DATE}.json`), 'utf8');
    expect(JSON.parse(text)).toMatchObject({ runId: goneId, reclaim: { by: 'deadline-guard' } });
    expect(text).not.toContain(heldId);
  } finally {
    await own.close();
  }
});

// ------------------------------------------------------------------ the real files, end to end

it('Issue #4571: a real supervisor under Asia/Tokyo and the guard under UTC0 agree (nothing copied, nothing stubbed)', async () => {
  const at = { base: path.join(root, 'real'), publish: path.join(root, 'real-publish') };
  fs.mkdirSync(at.publish);
  const own = await nursery([`bash '${path.join(REPO_ROOT, PRODUCT, 'supervisor.sh')}'`], {
    TZ: 'Asia/Tokyo',
    CM_PRODUCT_RUN_DIR: at.base,
    CM_PRODUCT_PUBLISH_DIR: at.publish,
    CM_PRODUCT_SHA: 'abcdef1234567',
    CM_PRODUCT_TEST_PAUSE_AT: 'reclaim',
    CM_PRODUCT_LATE_START: `@${nowSec() - 60}`,
    CM_PRODUCT_STOP_AT: `@${nowSec() + 3600}`,
  });
  const [supervisor] = own.pids;
  try {
    // #4958: by its progress, since it takes its lock and writes its ledger before the checkpoint.
    await waitForProgress({
      what: 'the supervisor to reach its checkpoint',
      reached: () => fs.existsSync(path.join(at.base, 'paused-reclaim')),
      marks: () => ({ run: treeMark(at.base), home: treeMark(path.join(root, 'home')) }),
      peer: {
        label: 'supervisor.sh',
        pid: supervisor,
        // Its parent reaps nothing, so a dead one stays a zombie: an empty answer of ps is no proof of that.
        ended: () => (spawnSync(REAL_PS, ['-o', 'stat=', '-p', String(supervisor)], { encoding: 'utf8' }).stdout?.trim().startsWith('Z') ? 'a zombie' : null),
        stderr: () => '(not kept: the nursery sends it to /dev/null)',
      },
    });
    const early = await guard(REPO_ROOT, at, 'UTC0', 'before');
    expect(early.status, early.stderr).toBe(75);
    expect(running(supervisor)).toBe(true);
    expect(fs.readdirSync(at.publish)).toEqual([]);

    const late = await guard(REPO_ROOT, at, 'UTC0', 'after');
    expect(late.status, late.stderr).toBe(0);
    expect(running(supervisor)).toBe(false);
    const result = JSON.parse(fs.readFileSync(path.join(at.publish, `product-${DATE}.json`), 'utf8'));
    expect(result.reclaim.by).toBe('deadline-guard');
  } finally {
    await own.close();
  }
});

// ------------------------------------------------------------------ mutants

interface Mutant {
  name: string;
  file: string;
  from: string;
  to: string;
  /** the rows it turns red */
  red: string;
  /** the row, as its own test observes and expects it */
  observe: (dir: string) => Promise<unknown>;
  expected: unknown;
  /** what the mutant does instead */
  instead: unknown;
}

const rowA = (over: TableRow): TableRow => ({
  record: 'new',
  writer: 'Asia/Tokyo',
  reader: 'UTC0',
  target: 'supervisor',
  ps: 'reads',
  when: 'after',
  ...over,
});
const onA = (over: TableRow, instead: Partial<Record<keyof GuardOutcome, unknown>>) => ({
  observe: (dir: string): Promise<unknown> => {
    expect(tableA.rows).toContainEqual(rowA(over));
    return observeGuard(dir, rowA(over));
  },
  expected: guardOracle(rowA(over)),
  instead: expect.objectContaining(instead),
});
const onEnded = (point: string, instead: Partial<Record<keyof GuardOutcome, unknown>>) => {
  const row = { point, answer: 'refused', when: 'after' };
  return {
    observe: (dir: string): Promise<unknown> => {
      expect(tableEnded.rows).toContainEqual(row);
      return observeGuard(dir, endedRow(row));
    },
    expected: endedOracle(row),
    instead: expect.objectContaining(instead),
  };
};
/** A live supervisor whose resources were reclaimed and whose result was published: the defect. */
const TAKEN = { supervisor: 'alive', ledger: 'closed', runnerProcess: 'dead', published: 'deadline-guard' };

/** A part of proc_lstart_shaped loosened (or cut); `row` is the text it then answers wrongly. */
const shapeMutant = (name: string, from: string, to: string, row: string): Mutant => {
  const expected = row in START_TIMES ? 'taken' : 'refused';
  const text = START_TIMES[row] ?? NO_START_TIMES[row];
  return {
    name,
    file: LIB,
    from,
    to,
    red: `A10, ${row}`,
    observe: async (dir) => ((await shaped(dir, [text])).length === 1 ? 'taken' : 'refused'),
    expected,
    instead: expected === 'taken' ? 'refused' : 'taken',
  };
};

const MUTANTS: Mutant[] = [
  shapeMutant('any weekday (S1)', 'Sat\\ *)', 'Sat\\ * | ???\\ *)', 'weekday Xxx'),
  shapeMutant('any month (S2)', 'Dec\\ *)', 'Dec\\ * | ???\\ *)', 'month Yyy'),
  shapeMutant('no day of the thirties (S3)', ' | 3[01]\\ *)', ')', 'day "31"'),
  shapeMutant('days to 39', '3[01]\\ *)', '3$d\\ *)', 'day "32"'),
  shapeMutant('the day 0', '\\ [123456789]\\ *', '\\ $d\\ *', 'day " 0"'),
  shapeMutant('a day padded with 0', '[12]$d\\ *', '[012]$d\\ *', 'day "01"'),
  shapeMutant('hours to 29', '2[0123]:*)', '2$d:*)', 'hour "24"'),
  shapeMutant('minutes to 99', '[012345]$d:*)', '$d$d:*)', 'minute 60'),
  shapeMutant('seconds to 69', '60\\ *)', '6$d\\ *)', 'second 61'),
  shapeMutant('any year (S4)', '$d$d$d$d)', '*)', 'year 202'),
  shapeMutant('anything behind the year', '$d$d$d$d)', '$d$d$d$d*)', 'year 20260'),
  {
    name: 'proc_matches reading an old record without the exit of ps',
    file: LIB,
    from: '[ "$(proc_lstart_legacy "$1")" = "$2" ]',
    to: '[ "$(proc_lstart_local "$1")" = "$2" ]',
    red: 'table B, legacy, partial',
    observe: async (dir) => [...(await reclaimPair(tableB.rows.filter((row) => row.ps === 'partial'), dir)).values()].map(({ state }) => state),
    expected: ['unknown', 'unknown'],
    instead: ['released', 'released'],
  },
  { name: 'the ledger time read without TZ=UTC0', file: LIB, from: 'LC_ALL=C TZ=UTC0 ps', to: 'LC_ALL=C ps', red: 'A1', ...onA({}, TAKEN) },
  { name: 'held turned into a reclaim', file: GUARD, from: 'continue # held', to: ': # held', red: 'A3', ...onA({ record: 'legacy' }, TAKEN) },
  {
    name: 'an old record that differs read as another process',
    file: GUARD,
    from: 'sup_is=legacy-record',
    to: 'sup_is=other',
    red: 'A3',
    ...onA({ record: 'legacy' }, TAKEN),
  },
  {
    name: 'no second look after a failed read',
    file: GUARD,
    from: 'proc_running "$sup_pid" || sup_is=$(sup_not_running)',
    to: ':',
    red: 'A5b',
    ...onA({ writer: 'UTC0', ps: 'ends' }, { exit: 1, supervisor: 'dead', ledger: 'open', published: 'no', says: 'held:unreadable' }),
  },
  {
    name: 'the exit of ps not looked at in the local reading',
    file: LIB,
    from: 'out=$(LC_ALL=C ps -o lstart= -p "$1" 2>/dev/null) || return 0',
    to: 'out=$(LC_ALL=C ps -o lstart= -p "$1" 2>/dev/null)',
    red: 'A5 (legacy, partial)',
    ...onA({ record: 'legacy', writer: 'UTC0', ps: 'partial' }, { exit: 0, supervisor: 'dead', ledger: 'closed', says: 'stopping' }),
  },
  {
    name: 'held not counted as handled (G11)',
    file: GUARD,
    from: 'handled=1 # held',
    to: ': # held, not handled',
    red: 'A3',
    ...onA({ record: 'legacy' }, { exit: 1, says: 'held, then "nothing to reclaim"' }),
  },
  {
    name: 'a pid that cannot be judged read as gone at the first look',
    file: GUARD,
    from: 'sup_is=$(sup_not_running) # first look',
    to: 'sup_is=gone # first look',
    red: 'A5c (start)',
    ...onEnded('start', TAKEN),
  },
  {
    name: 'a pid that cannot be judged read as gone after a failed read',
    file: GUARD,
    from: 'proc_running "$sup_pid" || sup_is=$(sup_not_running)',
    to: 'proc_running "$sup_pid" || sup_is=gone',
    red: 'A5c (read)',
    ...onEnded('read', TAKEN),
  },
  {
    name: 'a pid that cannot be judged read as stopped',
    file: GUARD,
    from: 'if ! run_lock_child_ended "$sup_pid"; then',
    to: 'if false; then',
    red: 'A5c (stop)',
    ...onEnded('stop', TAKEN),
  },
  ...['garbage', 'mark-only'].map((record) => ({
    name: `the form of a marked record not looked at (${record}; L5)`,
    file: GUARD,
    from: 'elif proc_lstart_marked "$sup_lstart" && ! proc_lstart_shaped "$sup_lstart"; then',
    to: 'elif false; then',
    red: `A10 (${record})`,
    ...onA({ record, writer: 'UTC0' }, TAKEN),
  })),
  {
    name: 'proc_matches without its guard for an empty record (L8)',
    file: LIB,
    from: '[ -n "$2" ] || return 1',
    to: ':',
    red: 'proc_matches, empty record, failed read',
    observe: (dir) => matches(dir, 'empty record, failed read'),
    expected: '1',
    instead: '0',
  },
  {
    name: 'proc_matches without its look at the pid (L10)',
    file: LIB,
    from: 'elif ! proc_running "$1"; then',
    to: 'elif false; then',
    red: 'proc_matches, zombie',
    observe: (dir) => matches(dir, 'zombie'),
    expected: '1',
    instead: '0',
  },
];
const seenOf = ahead(
  () => MUTANTS as unknown as TableRow[],
  8,
  (row) => {
    const mutant = row as unknown as Mutant;
    return mutant.observe(tree(`mutant-${MUTANTS.indexOf(mutant)}`, mutant));
  }
);

describe('Issue #4571: each part of the fix is held by a named row', () => {
  it.each(MUTANTS)('$name: $red is red', async (mutant) => {
    const seen = await seenOf(mutant as unknown as TableRow);
    expect(seen).not.toEqual(mutant.expected);
    expect(seen).toEqual(mutant.instead);
  });
});

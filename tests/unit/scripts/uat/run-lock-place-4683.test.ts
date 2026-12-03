/**
 * Issue #4683 — the run lock's place and the UAT cleanup's "leftover".
 *
 * 11-30 00:31 one judge's `scripts/uat/run-server.sh up` stopped another
 * judge's live isolated server as "a leftover of an earlier run". Two ways of
 * deciding a place met (k7 §9-1): the lock was `${TMPDIR:-/tmp}` (bash) /
 * `os.tmpdir()` (TS), the sockets `/tmp`; a caller under `env -i` and one with
 * TMPDIR took two locks, both got in, and `cleanup_leftovers` stopped every
 * `cmuat-*` it found on the premise "I hold the lock, so none is a live run's".
 *
 * The tables (brief-4683-prA §2, review-4683-prA-claude5; expectations in run-lock-place-4683.oracle):
 *   P  I1  the lock's default place, bash and TS, whatever TMPDIR is
 *   C  I2  B's `up` (acquire → cleanup) against A's leftover: place × holder × token
 *   F  I2  the state's form (new / pre-#4683 / old) × what A's lock shows (every exit of leftover_holder)
 *   X  I2  B's cleanup, or a `down` from another lock place, right after each of A's writes, its down and its
 *          failure trap (the crossing of the writers), A alive / dead
 *   M  I3  the place before #4683 (TMPDIR's), directly and through the acquisition, bash and TS
 *
 * Nothing starts a server or a tmux: run-server.sh is sourced for its
 * functions (`main` does not run), the "servers" are node processes that lead a
 * process group of their own with CM_DB_PATH under the run dir (daemonized, so
 * launchd reaps them as it reaps a real server whose `up` ended), and every
 * lock, socket dir and run dir is under a mkdtemp sandbox (CM_RUN_LOCK_DIR /
 * CM_UAT_SOCK_BASE / TMPDIR). I5: /tmp/commandmate-run.lock is never made,
 * read or removed here — its presence and mtime are compared before and after.
 *
 * Where the 11-30 split is stood in: the two places are two sandbox locks
 * given by CM_RUN_LOCK_DIR (A's under <sandbox>/ta, B's under <sandbox>/tb),
 * because a B without CM_RUN_LOCK_DIR would take the real default place once
 * I1 is in. "no-tmpdir" (two `env -i` callers) shares one sandbox place.
 *
 * @vitest-environment node
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { acquireRunLock, checkOldRunLockPlace, oldRunLockDir, runLockDir } from '@/lib/agent-health/run-lock';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS, assertSubprocessCompleted } from '@tests/helpers/real-shell-budget';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import { removeTempDir } from '@tests/helpers/temp-dir';
import {
  CLEANUP_ACTS,
  CROSS_STEPS,
  RECORD_LABEL,
  RECORD_SINCE,
  UP_WRITES,
  expectedCleanup,
  expectedCross,
  expectedForm,
  expectedMigration,
  expectedPlace,
  formClass,
  stepShape,
  writtenThrough,
  type CleanupRow,
  type CrossRow,
  type CrossStep,
  type FormRow,
  type LeftoverObservation,
  type LockSymbol,
  type MigrationObservation,
  type MigrationRow,
  type PlaceObservation,
  type PlaceRow,
  type UpWrite,
} from './run-lock-place-4683.oracle';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const RUN_SERVER = path.join(REPO_ROOT, 'scripts/uat/run-server.sh');
const RUN_LOCK_SH = path.join(REPO_ROOT, 'scripts/uat/run-lock.sh');
const RUN_LOCK_TS = path.join(REPO_ROOT, 'src/lib/agent-health/run-lock.ts');
const REAL_LOCK = '/tmp/commandmate-run.lock';

/** I5: what the real default place looks like before this file runs (lstat only, never opened). */
function realLockStat(): string {
  try {
    const st = fs.lstatSync(REAL_LOCK);
    return `present mtime=${st.mtimeMs} ino=${st.ino}`;
  } catch (error) {
    return `absent (${(error as NodeJS.ErrnoException).code})`;
  }
}
const REAL_LOCK_BEFORE = realLockStat();

// ------------------------------------------------------------------ the sandbox of a row

const started: number[] = [];
const roots: string[] = [];

function sandbox(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-4683-')));
  roots.push(root);
  return root;
}

function cleanSandboxes(): void {
  while (started.length > 0) {
    const pid = started.pop()!;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  while (roots.length > 0) {
    const root = roots.pop()!;
    // an owner (or a directory) made unreadable by a row
    spawnSync('chmod', ['-R', 'u+rwX', root]);
    removeTempDir(root);
  }
}

afterEach(cleanSandboxes);

const DAEMON_JS = `
const { spawn } = require('child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], {
  detached: true, stdio: 'ignore', env: JSON.parse(process.argv[1]),
});
child.unref();
process.stdout.write(String(child.pid));
`;

/**
 * A `server`: a node process that leads a group of its own, with CM_DB_PATH when given (node, not
 * /bin/sleep: macOS `ps eww` does not show a platform binary's environment, and stop_recorded reads it).
 * Started through a parent that exits at once, so it is launchd's child and is reaped when it ends.
 */
function sleeper(dbPath?: string): number {
  const env = { NODE_ENV: 'test', PATH: process.env.PATH ?? '/usr/bin:/bin', ...(dbPath ? { CM_DB_PATH: dbPath } : {}) };
  const result = spawnSync(process.execPath, ['-e', DAEMON_JS, JSON.stringify(env)], { encoding: 'utf8', timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS });
  const pid = Number(result.stdout.trim());
  expect(Number.isInteger(pid) && pid > 0, `sleeper: ${result.stderr}`).toBe(true);
  started.push(pid);
  return pid;
}

/** A pid that has ended (and was reaped). */
function deadPid(): number {
  return spawnSync(process.execPath, ['-e', '']).pid!;
}

function isGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
  const stat = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
  return stat === '' || stat.startsWith('Z');
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

interface OwnerSpec {
  pid: number;
  token: string;
  pgid?: number;
  runDir?: string;
}

function writeOwner(lockDir: string, owner: OwnerSpec): void {
  fs.mkdirSync(lockDir, { recursive: true });
  const lines = [`pid=${owner.pid}`, `token=${owner.token}`, `started_at=${RECORD_SINCE}`, `label=${RECORD_LABEL}`];
  if (owner.runDir) lines.push(`run_dir=${owner.runDir}`);
  if (owner.pgid !== undefined) lines.push(`pgid=${owner.pgid}`);
  fs.writeFileSync(path.join(lockDir, 'owner'), `${lines.join('\n')}\n`);
}

function readState(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) out[line.slice(0, at)] = line.slice(at + 1);
  }
  return out;
}

function bash(script: string, env: Record<string, string | undefined>) {
  const clean: NodeJS.ProcessEnv = { NODE_ENV: 'test' };
  for (const [key, value] of Object.entries(env)) if (value !== undefined) clean[key] = value;
  const result = spawnSync('bash', ['-c', script], {
    cwd: REPO_ROOT,
    env: clean,
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
  assertSubprocessCompleted(result, 'bash');
  return result;
}

// ------------------------------------------------------------------ A's run as it stands after a step

const T0 = '261203000000-a001';

interface AWorld {
  root: string;
  lockA: string;
  runA: string;
  sockA: string;
  state: string;
  serverPid: number | null;
  sockMade: boolean;
  /** pid → placeholder for the lines. */
  pids: Map<number, string>;
}

interface BuildA {
  root: string;
  lockA: string;
  port: number;
  step: CrossStep;
  /** pid of A's `up` shell (owner before the handover). */
  ashell: number;
  /** pid of A's server (written as server_pid from that step on). */
  server: number;
  /** The owner of A's lock instead of the step's (null: no owner file). */
  owner?: OwnerSpec | null;
  /** Which keys the state keeps (the form of table F). */
  keep?: (key: string) => boolean;
}

function buildA(spec: BuildA): AWorld {
  const runA = path.join(spec.root, 'runA');
  const sockBase = path.join(spec.root, 'sock');
  const sockA = path.join(sockBase, `cmuat-${spec.port}-${T0}`);
  const state = path.join(runA, 'uat-run.state');
  const shape = stepShape(spec.step);
  fs.mkdirSync(runA, { recursive: true });
  fs.mkdirSync(sockBase, { recursive: true });
  fs.mkdirSync(path.dirname(spec.lockA), { recursive: true });
  const has = (write: UpWrite) => writtenThrough(spec.step, write);
  const t1 = `${T0}-g${spec.server}`;
  const values: Record<string, string> = {
    run_id: T0,
    lock_dir: spec.lockA,
    port: String(spec.port),
    run_dir: runA,
    sock_dir: sockA,
    isolation: '1',
    created: sockA,
    tmux_pid: '1',
    server_pid: String(spec.server),
    lock_token: t1,
    db_path: path.join(runA, 'uat.db'),
  };
  const lines: string[] = [];
  let status = '';
  for (const write of UP_WRITES) {
    if (!has(write)) break;
    if (write.startsWith('state:status=')) status = write.slice('state:status='.length);
    else if (write.startsWith('state:')) {
      const key = write.slice('state:'.length);
      if (!spec.keep || spec.keep(key)) lines.push(`${key}=${values[key]}`);
    }
  }
  status = shape.status ?? status;
  if (status) lines.push(`status=${status}`);
  if (lines.length > 0) fs.writeFileSync(state, `${lines.join('\n')}\n`);
  const sockMade = has('mkdir:sock_dir') && !shape.sockRemoved;
  if (sockMade) fs.mkdirSync(sockA, { mode: 0o700 });
  if (sockMade && has('file:run-dir')) fs.writeFileSync(path.join(sockA, 'run-dir'), `${runA}\n`);
  // The lock: T0 by A's shell from the acquisition, T1 by the server from the handover, gone once released.
  if (spec.owner !== undefined) {
    if (spec.owner !== null) writeOwner(spec.lockA, spec.owner);
  } else if (shape.lockReleased) {
    // released: the <lock> directory is removed
  } else if (has('owner:T1')) {
    writeOwner(spec.lockA, { pid: spec.server, pgid: spec.server, token: t1, runDir: runA });
  } else {
    writeOwner(spec.lockA, { pid: spec.ashell, token: T0, runDir: runA });
  }
  return {
    root: spec.root,
    lockA: spec.lockA,
    runA,
    sockA,
    state,
    serverPid: has('state:server_pid') ? spec.server : null,
    sockMade,
    pids: new Map(),
  };
}

/**
 * The actor, from the functions of run-server.sh (sourced; main does not run):
 *   cleanup — B's `up` as far as it goes before it starts anything: run_lock_acquire, cleanup_leftovers
 *   down    — `down --run-dir <A>` (cmd_down, in a subshell since it exits)
 * The owner token of A's lock is printed before the actor and after it (B: before its own release).
 */
const ACTOR_SCRIPT = `
tok() {
  if [ ! -e "$1/owner" ]; then echo none
  elif [ ! -r "$1/owner" ]; then echo unreadable
  else t=$(sed -n 's/^token=//p' "$1/owner" | head -n 1); echo "\${t:-no-token}"; fi
}
. "$RUN_SERVER"
echo "LOCKA_BEFORE:$(tok "$LOCK_A")"
if [ "$ACTOR" = down ]; then
  ( RUN_DIR=$A_RUN; cmd_down )
  echo "RC:$?"
  echo "LOCKA_AFTER:$(tok "$LOCK_A")"
  exit 0
fi
if ! run_lock_acquire uat $$ b-run "$B_RUN"; then
  echo "REFUSED:$RUN_LOCK_ERROR" >&2
  echo "LOCKA_AFTER:$(tok "$LOCK_A")"
  exit 0
fi
cleanup_leftovers
echo "RC:$?"
echo "LOCKA_AFTER:$(tok "$LOCK_A")"
run_lock_release b-run >/dev/null 2>&1
exit 0
`;

function placeholders(text: string, world: AWorld): string {
  let out = text
    .split(world.sockA).join('<SOCK_A>')
    .split(world.lockA).join('<LOCK_A>')
    .split(path.dirname(world.lockA)).join('<LOCK_A_DIR>')
    .split(world.runA).join('<RUN_A>');
  out = out.replace(/\bpid (\d+)/g, (whole, pid: string) => {
    const name = world.pids.get(Number(pid));
    return name ? `pid ${name}` : whole;
  });
  return out;
}

function lockSymbol(raw: string): LockSymbol {
  if (raw === T0) return 'T0';
  if (/^261203000000-a001-g\d+$/.test(raw)) return 'T1';
  if (raw === 'c-run') return 'C';
  if (raw === 'b-run') return 'B';
  if (raw === 'none' || raw === 'unreadable' || raw === 'no-token') return raw;
  return `?${raw}` as LockSymbol;
}

function runActor(world: AWorld, actor: 'cleanup' | 'down', env: Record<string, string | undefined>): LeftoverObservation {
  const result = bash(ACTOR_SCRIPT, {
    PATH: process.env.PATH,
    HOME: path.join(world.root, 'home'),
    RUN_SERVER,
    ACTOR: actor,
    A_RUN: world.runA,
    LOCK_A: world.lockA,
    B_RUN: path.join(world.root, 'runB'),
    CM_UAT_SOCK_BASE: path.join(world.root, 'sock'),
    ...env,
  });
  const said: string[] = [];
  for (const raw of result.stderr.split('\n')) {
    const line = placeholders(raw.replace(/^run-server: /, ''), world);
    if (line.startsWith('REFUSED:')) said.push(line.slice('REFUSED:'.length));
    else if (line.includes('<SOCK_A>') || line.startsWith('up (pid ')) said.push(line);
  }
  const pick = (key: string) => result.stdout.split('\n').find((line) => line.startsWith(`${key}:`))?.slice(key.length + 1);
  const rc = pick('RC');
  const refused = result.stderr.includes('REFUSED:');
  return {
    b: actor === 'down' ? 'down' : refused ? 'refused' : 'acquired',
    said,
    status: readState(world.state).status ?? '',
    sockDir: fs.existsSync(world.sockA) ? 'kept' : world.sockMade ? 'removed' : 'absent',
    server: world.serverPid === null ? 'none' : isGone(world.serverPid) ? 'gone' : 'alive',
    rc: rc === undefined ? null : Number(rc),
    lockBefore: lockSymbol(pick('LOCKA_BEFORE') ?? '?'),
    lockAfter: lockSymbol(pick('LOCKA_AFTER') ?? '?'),
  };
}

const asRow = <R>(row: TableRow): R => row as unknown as R;

// ------------------------------------------------------------------ table P: the place (I1)

defineTableTest<PlaceObservation>({
  name: '#4683 table P (I1): the lock\'s default place is /tmp/commandmate-run.lock in bash and TS, whatever TMPDIR is',
  axes: {
    tmpdir: {
      values: ['unset', '/var/folders/x/T', '/var/folders/x/T//'],
      neutral: 'unset',
    },
    configured: { values: ['unset', '/x/configured.lock'], neutral: 'unset' },
  },
  oracle: expectedPlace,
  run: (row) => {
    const r = asRow<PlaceRow>(row);
    const env: Record<string, string> = {};
    if (r.tmpdir !== 'unset') env.TMPDIR = r.tmpdir;
    if (r.configured !== 'unset') env.CM_RUN_LOCK_DIR = r.configured;
    const result = bash(
      `. "$RUN_LOCK_SH"; printf 'DIR:%s\\n' "$(run_lock_dir)"; printf 'OLD:%s\\n' "$(run_lock_old_place 2>/dev/null)"`,
      { PATH: process.env.PATH, HOME: '/nonexistent-4683', RUN_LOCK_SH, ...env }
    );
    const pick = (key: string) => result.stdout.split('\n').find((line) => line.startsWith(`${key}:`))?.slice(key.length + 1) ?? '';
    return { bash: pick('DIR'), ts: runLockDir(env), bashOld: pick('OLD'), tsOld: oldRunLockDir(env) ?? '' };
  },
});

// ------------------------------------------------------------------ table C: B's up against A's leftover (I2)

defineTableTest<LeftoverObservation>({
  name: '#4683 table C (I2): B\'s up stops A\'s leftover only when A no longer holds the lock it recorded',
  axes: {
    place: {
      values: ['same-tmpdir', 'no-tmpdir', 'split'],
      neutral: 'same-tmpdir',
      alike: [{ value: 'no-tmpdir', reason: 'two env -i callers share one place, as two callers with one TMPDIR do' }],
    },
    holder: { values: ['alive', 'dead'], neutral: 'alive' },
    token: { values: ['recorded', 'other'], neutral: 'recorded' },
  },
  oracle: expectedCleanup,
  run: async (row) => {
    const r = asRow<CleanupRow>(row);
    const root = sandbox();
    const port = await freePort();
    const lockA = path.join(root, r.place === 'no-tmpdir' ? 'default' : 'ta', 'commandmate-run.lock');
    const lockB = r.place === 'split' ? path.join(root, 'tb', 'commandmate-run.lock') : lockA;
    fs.mkdirSync(path.dirname(lockB), { recursive: true });
    const runA = path.join(root, 'runA');
    let server: number;
    let owner: OwnerSpec;
    if (r.holder === 'alive') {
      server = sleeper(path.join(runA, 'uat.db'));
      owner = r.token === 'recorded' ? { pid: server, pgid: server, token: `${T0}-g${server}`, runDir: runA } : { pid: sleeper(), token: 'c-run', runDir: runA };
    } else {
      server = deadPid();
      owner = r.token === 'recorded' ? { pid: server, pgid: server, token: `${T0}-g${server}`, runDir: runA } : { pid: deadPid(), token: 'c-run', runDir: runA };
    }
    const world = buildA({ root, lockA, port, step: 'state:status=up', ashell: deadPid(), server, owner });
    world.pids.set(owner.pid, '<OWNER>');
    const tmpdir = r.place === 'same-tmpdir' ? path.join(root, 'ta') : r.place === 'split' ? path.join(root, 'tb') : undefined;
    return runActor(world, 'cleanup', { TMPDIR: tmpdir, CM_RUN_LOCK_DIR: lockB });
  },
});

// ------------------------------------------------------------------ table F: the state's form × what A's lock shows (I2)

defineTableTest<LeftoverObservation>({
  name: '#4683 table F (I2): the form of the state decides how its lock is read; what cannot be told is not stopped',
  axes: {
    form: { values: ['new', 'pre-4683', 'old'], neutral: 'new' },
    lock: {
      values: ['held-recorded', 'unreadable', 'aside-live', 'aside-dead', 'aside-unreadable', 'list-unknown', 'corrupt', 'holder-unknown'],
      neutral: 'held-recorded',
    },
  },
  oracle: expectedForm,
  run: async (row) => {
    const r = asRow<FormRow>(row);
    const root = sandbox();
    const port = await freePort();
    const lockA = path.join(root, 'ta', 'commandmate-run.lock');
    // B holds its own lock elsewhere, as `up` does (the production shape, review P2-1)
    const lockB = path.join(root, 'tb', 'commandmate-run.lock');
    fs.mkdirSync(path.dirname(lockB), { recursive: true });
    const runA = path.join(root, 'runA');
    const server = r.lock === 'aside-dead' ? deadPid() : sleeper(path.join(runA, 'uat.db'));
    const t1 = `${T0}-g${server}`;
    const aside = `${lockA}.gone-rec-1`;
    // the old form (before #4288): the lock under the run id, held by the server's pid, no group
    const record: OwnerSpec = r.form === 'old' ? { pid: server, token: T0, runDir: runA } : { pid: server, pgid: server, token: t1, runDir: runA };
    let owner: OwnerSpec | null = record;
    if (r.lock.startsWith('aside-') || r.lock === 'list-unknown') owner = null;
    if (r.lock === 'holder-unknown') owner = { pid: 1, token: t1, runDir: runA };
    const keep = (key: string) => !(key === 'lock_dir' && r.form !== 'new') && !(key === 'lock_token' && r.form === 'old');
    const world = buildA({ root, lockA, port, step: 'state:status=up', ashell: deadPid(), server, owner, keep });
    world.pids.set(server, '<SERVER>');
    if (r.lock.startsWith('aside-')) writeOwner(aside, record);
    if (r.lock === 'unreadable') fs.chmodSync(path.join(lockA, 'owner'), 0o000);
    if (r.lock === 'aside-unreadable') fs.chmodSync(path.join(aside, 'owner'), 0o000);
    if (r.lock === 'corrupt') fs.writeFileSync(path.join(lockA, 'owner'), 'garbage\n');
    // listable no more, still passable: <LOCK_A>/owner reads ENOENT, the listing beside it EACCES
    if (r.lock === 'list-unknown') fs.chmodSync(path.dirname(lockA), 0o311);
    return runActor(world, 'cleanup', { CM_RUN_LOCK_DIR: lockB });
  },
});

// ------------------------------------------------------------------ table X: the crossing of the writers (I2, P2-4)

defineTableTest<LeftoverObservation>({
  name: '#4683 table X (I2): between any two of A\'s writes, B\'s cleanup and a down from elsewhere leave a live A alone',
  axes: {
    actor: { values: ['cleanup', 'down-elsewhere'], neutral: 'cleanup' },
    step: { values: [...CROSS_STEPS], neutral: 'state:status=up' },
    a: { values: ['alive', 'dead'], neutral: 'alive' },
  },
  oracle: expectedCross,
  run: async (row) => {
    const r = asRow<CrossRow>(row);
    const shape = stepShape(r.step);
    const root = sandbox();
    const port = await freePort();
    const lockA = path.join(root, 'ta', 'commandmate-run.lock');
    const lockB = path.join(root, 'tb', 'commandmate-run.lock');
    fs.mkdirSync(path.dirname(lockB), { recursive: true });
    const runA = path.join(root, 'runA');
    const ashell = r.a === 'alive' ? sleeper() : deadPid();
    const serverRuns = r.a === 'alive' && !shape.serverStopped && writtenThrough(r.step, 'state:server_pid');
    const server = serverRuns ? sleeper(path.join(runA, 'uat.db')) : deadPid();
    const world = buildA({ root, lockA, port, step: r.step, ashell, server });
    world.pids.set(server, '<SERVER>');
    world.pids.set(ashell, '<ASHELL>');
    return runActor(world, r.actor === 'cleanup' ? 'cleanup' : 'down', { CM_RUN_LOCK_DIR: lockB });
  },
});

// ------------------------------------------------------------------ table M: the place before #4683 (I3)

function oldTokenSymbol(placeOwner: string): MigrationObservation['placeAfter'] {
  try {
    const token = /^token=(.*)$/m.exec(fs.readFileSync(placeOwner, 'utf8'))?.[1];
    return token === 'old-run' ? 'O' : token === 'new-run' ? 'N' : (`?${token}` as MigrationObservation['placeAfter']);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EACCES' ? 'unreadable' : (`?${(error as NodeJS.ErrnoException).code}` as MigrationObservation['placeAfter']);
  }
}

defineTableTest<MigrationObservation>({
  name: '#4683 table M (I3): a live or unreadable holder at the place before #4683 refuses the acquisition, and is left as it is',
  axes: {
    side: { values: ['bash', 'ts'], neutral: 'bash' },
    old: { values: ['none', 'alive', 'dead', 'unreadable'], neutral: 'none' },
  },
  oracle: expectedMigration,
  run: (row) => {
    const r = asRow<MigrationRow>(row);
    const root = sandbox();
    const runA = path.join(root, 'runA');
    const holder = r.old === 'alive' ? process.pid : deadPid();
    // the old place, as a run of an older version left it (in one sandbox for the direct check, in another for the acquisition)
    const makeOld = (tmp: string): string => {
      fs.mkdirSync(tmp);
      const old = path.join(tmp, 'commandmate-run.lock');
      if (r.old !== 'none') writeOwner(old, { pid: holder, token: 'old-run', runDir: runA });
      if (r.old === 'unreadable') fs.chmodSync(path.join(old, 'owner'), 0o000);
      return old;
    };
    const old = makeOld(path.join(root, 'old-tmp'));
    const ownerFile = path.join(old, 'owner');
    const before = r.old === 'none' ? '' : JSON.stringify([fs.readdirSync(old), fs.statSync(ownerFile).mtimeMs, fs.statSync(ownerFile).mode]);

    let refused: boolean;
    let said: string;
    if (r.side === 'bash') {
      const result = bash(
        `. "$RUN_LOCK_SH"; if run_lock_old_place_held "$OLD" 2>/dev/null; then printf 'HELD:%s\\n' "$RUN_LOCK_ERROR"; else echo FREE; fi`,
        { PATH: process.env.PATH, HOME: path.join(root, 'home'), TMPDIR: path.dirname(old), RUN_LOCK_SH, OLD: old }
      );
      const line = result.stdout.split('\n').find((l) => l.startsWith('HELD:') || l === 'FREE') ?? '';
      refused = line.startsWith('HELD:');
      said = refused ? line.slice('HELD:'.length) : '';
    } else {
      const answer = checkOldRunLockPlace(old);
      refused = answer.held;
      said = answer.held ? answer.error : '';
    }
    said = said.split(old).join('<OLD>').split(runA).join('<RUN_A>').replace(new RegExp(`\\bpid ${holder}\\b`), 'pid <HOLDER>');
    let oldDir: string;
    if (r.old === 'none') oldDir = fs.existsSync(old) ? 'made' : 'absent';
    else {
      const after = fs.existsSync(ownerFile) ? JSON.stringify([fs.readdirSync(old), fs.statSync(ownerFile).mtimeMs, fs.statSync(ownerFile).mode]) : 'removed';
      oldDir = after === before ? 'untouched' : `changed: ${after}`;
    }

    // P2-3: through the acquisition, TMPDIR at the copy (no CM_RUN_LOCK_DIR). Before I1 that is the new place too.
    const tmp2 = path.join(root, 'acq-tmp');
    const place = makeOld(tmp2);
    let acquire: MigrationObservation['acquire'];
    let acquisitions = 0;
    let placeAfter: MigrationObservation['placeAfter'];
    if (r.side === 'bash') {
      const result = bash(
        `. "$RUN_LOCK_SH"; if run_lock_acquire uat $$ new-run; then echo GOT; echo "HELD:$(sed -n 's/^token=//p' "$PLACE/owner")"; run_lock_release new-run >/dev/null 2>&1; else echo REFUSED; fi`,
        { PATH: process.env.PATH, HOME: path.join(root, 'home'), TMPDIR: tmp2, RUN_LOCK_SH, PLACE: place }
      );
      const lines = result.stdout.split('\n');
      acquisitions = lines.filter((l) => l === 'GOT').length;
      acquire = acquisitions > 0 ? 'acquired' : 'refused';
      const held = lines.find((l) => l.startsWith('HELD:'))?.slice('HELD:'.length);
      placeAfter = held === undefined ? oldTokenSymbol(path.join(place, 'owner')) : held === 'new-run' ? 'N' : (`?${held}` as MigrationObservation['placeAfter']);
    } else {
      const saved = process.env.TMPDIR;
      process.env.TMPDIR = tmp2;
      try {
        expect(runLockDir({ TMPDIR: tmp2 })).toBe(place);
        const got = acquireRunLock({ label: 'uat', env: { TMPDIR: tmp2 }, token: 'new-run' });
        acquire = got.ok ? 'acquired' : 'refused';
        acquisitions = got.ok ? 1 : 0;
        placeAfter = oldTokenSymbol(path.join(place, 'owner'));
        if (got.ok) got.release();
      } finally {
        if (saved === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = saved;
      }
    }
    return { refused, said, oldDir: oldDir as MigrationObservation['oldDir'], acquire, acquisitions, placeAfter };
  },
});

// ------------------------------------------------------------------ what the tables count, read from the code

function body(file: string, opener: RegExp): string[] {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const start = lines.findIndex((line) => opener.test(line));
  expect(start, `${opener} in ${file}`).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((line, i) => i > start && /^}/.test(line));
  return lines.slice(start + 1, end);
}

const code = (lines: string[]): string[] => lines.filter((line) => !/^\s*(#|\/\/|\*|\/\*)/.test(line));

describe('#4683: what the tables count is what the code has', () => {
  it('cleanup_leftovers stops / removes / marks a leftover in exactly one place each (the acts table C counts)', () => {
    const lines = code(body(RUN_SERVER, /^cleanup_leftovers\(\) \{/));
    for (const [act, count] of Object.entries(CLEANUP_ACTS)) {
      expect(lines.filter((line) => line.includes(act)).length, act).toBe(count);
    }
  });

  it('leftover_holder answers exactly the classes table F expects (every LEFTOVER_CLASS= in it and its helpers)', () => {
    const src = fs.readFileSync(RUN_SERVER, 'utf8');
    const names = [...src.matchAll(/^(leftover_\w+)\(\) \{/gm)].map((m) => m[1]);
    expect(names).toContain('leftover_holder');
    const assigned = new Set<string>();
    for (const name of names) {
      for (const line of code(body(RUN_SERVER, new RegExp(`^${name}\\(\\) \\{`)))) {
        for (const m of line.matchAll(/LEFTOVER_CLASS=([a-z]+)/g)) assigned.add(m[1]);
      }
    }
    const expected = new Set<string>();
    for (const form of ['new', 'pre-4683', 'old']) {
      for (const lock of ['held-recorded', 'unreadable', 'aside-live', 'aside-dead', 'aside-unreadable', 'list-unknown', 'corrupt', 'holder-unknown']) {
        expected.add(formClass({ form, lock }));
      }
    }
    expect([...assigned].sort()).toEqual([...expected].sort());
  });

  it('cmd_up writes in the order table X crosses (lock_dir before the socket dir is made)', () => {
    const lines = code(body(RUN_SERVER, /^cmd_up\(\) \{/));
    const from = lines.findIndex((line) => line.includes('run_lock_acquire uat'));
    expect(from).toBeGreaterThanOrEqual(0);
    const writes: string[] = [];
    for (const line of lines.slice(from)) {
      for (const m of line.matchAll(/state_set "\$UP_STATE" (\w+)(?: (\S+))?/g)) {
        writes.push(m[1] === 'status' ? `state:status=${m[2]}` : `state:${m[1]}`);
      }
      if (/^\s*mkdir -m 700 "\$sock_dir"/.test(line)) writes.push('mkdir:sock_dir');
      if (/>"\$sock_dir\/run-dir"/.test(line)) writes.push('file:run-dir');
      if (/^\s*run_lock_set_pid /.test(line)) writes.push('owner:T1');
    }
    expect(writes).toEqual([...UP_WRITES]);
  });

  it('down stops the server before it releases the lock, and up_on_exit releases before it removes the socket dir and says failed (the orders of table X\'s down and trap steps)', () => {
    const down = code(body(RUN_SERVER, /^down_procedure\(\) \{/));
    const stop = down.findIndex((line) => line.includes('stop_recorded'));
    const release = down.findIndex((line) => line.includes('run_lock_release_as_head'));
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(release).toBeGreaterThan(stop);
    const trap = code(body(RUN_SERVER, /^up_on_exit\(\) \{/));
    const at = (needle: string) => trap.findIndex((line) => line.includes(needle));
    expect(at('lock_stop_gate')).toBeGreaterThanOrEqual(0);
    expect(at('run_lock_release "$UP_TOKEN"')).toBeGreaterThan(at('lock_stop_gate'));
    expect(at('down_procedure "$UP_STATE" t1')).toBeGreaterThanOrEqual(0);
    const removal = trap.findIndex((line) => /^\s*remove_socket_dir "\$sock_dir"/.test(line));
    expect(removal).toBeGreaterThan(at('run_lock_release "$UP_TOKEN"'));
    expect(removal).toBeGreaterThan(at('down_procedure "$UP_STATE" t1'));
    expect(at('state_set "$UP_STATE" status "$st"')).toBeGreaterThan(removal);
  });

  it('I1: the place is decided once — TMPDIR / os.tmpdir() only in the place before #4683, and the sockets stay at /tmp', () => {
    const sh = fs.readFileSync(RUN_LOCK_SH, 'utf8');
    expect(code(body(RUN_LOCK_SH, /^run_lock_dir\(\) \{/)).join('\n')).not.toContain('TMPDIR');
    const shUses = code(sh.split('\n')).filter((line) => line.includes('TMPDIR'));
    const shOld = code(body(RUN_LOCK_SH, /^run_lock_old_place\(\) \{/)).filter((line) => line.includes('TMPDIR'));
    expect(shUses).toEqual(shOld);

    const ts = fs.readFileSync(RUN_LOCK_TS, 'utf8');
    const tsDir = ts.slice(ts.indexOf('export function runLockDir('), ts.indexOf('\n}\n', ts.indexOf('export function runLockDir(')));
    expect(tsDir).not.toMatch(/tmpdir|TMPDIR/);
    const tsUses = code(ts.split('\n')).filter((line) => /os\.tmpdir\(\)|\bTMPDIR\b/.test(line));
    const oldStart = ts.indexOf('export function oldRunLockDir(');
    expect(oldStart).toBeGreaterThanOrEqual(0);
    const tsOldBody = ts.slice(oldStart, ts.indexOf('\n}\n', oldStart));
    for (const line of tsUses) expect(tsOldBody, line).toContain(line.trim());

    const server = code(fs.readFileSync(RUN_SERVER, 'utf8').split('\n'));
    expect(server.filter((line) => line.includes('${CM_UAT_SOCK_BASE:-/tmp}'))).toHaveLength(1);
  });

  it('I5: /tmp/commandmate-run.lock is as it was before this file ran', () => {
    expect(realLockStat()).toBe(REAL_LOCK_BEFORE);
  });
});

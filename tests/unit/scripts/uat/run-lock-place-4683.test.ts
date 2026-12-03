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
 * The tables (brief-4683-prA §2 and brief-4683-prA-v2 §3; expectations in run-lock-place-4683.oracle, from
 * one judge per actor over J1〜J4):
 *   P  I1     the lock's default place, bash and TS, whatever TMPDIR is
 *   C  I2     B's `up` (acquire → cleanup) against A's leftover: place × holder × token
 *   F  J1・J2・J4  the state's form (the mark / the mark without lock_dir / 4288〜4683 / before #4288) × what
 *             A's lock shows (every exit of leftover_holder)
 *   X  J1〜J3  the writer's version × A's step (its cmd_up's writes, this version's down and failure trap) ×
 *             where A stands while B reads (A's next step(s) just before / after B's owner read: N1) × A
 *             alive / gone × the actor (B's cleanup, `down` from A's place, `down` from elsewhere)
 *   M  I3     the place before #4683 (TMPDIR's), directly and through the acquisition, bash and TS
 * The older writers' steps are read from their cmd_up (run-lock-place-4683.cmd-up.fixture.txt, pinned).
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
  ALL_STEPS,
  CLEANUP_ACTS,
  CROSS_DROPPED,
  LEFTOVER_LINE,
  LOCK_SEEN,
  READS,
  RECORD_LABEL,
  RECORD_SINCE,
  STATE_FORM,
  STATE_FORMS,
  VERSIONS,
  VERSION_SHA,
  WRITES,
  expectedCleanup,
  expectedCross,
  expectedForm,
  expectedMigration,
  expectedPlace,
  formClass,
  formKeys,
  snapshot,
  stepAfterRead,
  type CleanupRow,
  type CrossRow,
  type FormRow,
  type LeftoverObservation,
  type LockSymbol,
  type MigrationObservation,
  type MigrationRow,
  type PlaceObservation,
  type PlaceRow,
  type Snapshot,
  type Version,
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
  /** The socket dir existed when the actor started. */
  sockMade: boolean;
  /** pid → placeholder for the lines. */
  pids: Map<number, string>;
}

interface APids {
  /** A's `up` shell (the owner before the handover). */
  ashell: number;
  /** A's server (written as server_pid). */
  server: number;
}

interface AFiles {
  state: string | null;
  owner: OwnerSpec | null;
  sock: boolean;
  runDir: boolean;
}

/** The files of A at a snapshot (keys: which state fields; the form table drops some). */
function aFiles(snap: Snapshot, paths: { lockA: string; runA: string; sockA: string; port: number }, pids: APids, keys = snap.keys): AFiles {
  const t1 = `${T0}-g${pids.server}`;
  const values: Record<string, string> = {
    state_form: STATE_FORM,
    run_id: T0,
    lock_dir: paths.lockA,
    port: String(paths.port),
    run_dir: paths.runA,
    sock_dir: paths.sockA,
    isolation: '1',
    created: paths.sockA,
    tmux_pid: '1',
    server_pid: String(pids.server),
    lock_token: t1,
    db_path: path.join(paths.runA, 'uat.db'),
  };
  const lines = keys.map((key) => `${key}=${values[key]}`);
  if (snap.status) lines.push(`status=${snap.status}`);
  let owner: OwnerSpec | null = null;
  if (snap.owner === 'T0') owner = { pid: pids.ashell, token: T0, runDir: paths.runA };
  if (snap.owner === 'T1') owner = { pid: pids.server, pgid: pids.server, token: t1, runDir: paths.runA };
  if (snap.owner === 'T0@server') owner = { pid: pids.server, token: T0, runDir: paths.runA };
  return { state: lines.length > 0 ? `${lines.join('\n')}\n` : null, owner, sock: snap.sock, runDir: snap.runDir };
}

function ownerText(owner: OwnerSpec): string {
  const lines = [`pid=${owner.pid}`, `token=${owner.token}`, `started_at=${RECORD_SINCE}`, `label=${RECORD_LABEL}`];
  if (owner.runDir) lines.push(`run_dir=${owner.runDir}`);
  if (owner.pgid !== undefined) lines.push(`pgid=${owner.pgid}`);
  return `${lines.join('\n')}\n`;
}

interface BuildA {
  root: string;
  lockA: string;
  port: number;
  snap: Snapshot;
  pids: APids;
  /** The owner of A's lock instead of the snapshot's (null: no owner file). */
  owner?: OwnerSpec | null;
  /** The state's fields instead of the snapshot's (the forms of table F). */
  keys?: string[];
}

function buildA(spec: BuildA): AWorld {
  const runA = path.join(spec.root, 'runA');
  const sockBase = path.join(spec.root, 'sock');
  const sockA = path.join(sockBase, `cmuat-${spec.port}-${T0}`);
  const state = path.join(runA, 'uat-run.state');
  fs.mkdirSync(runA, { recursive: true });
  fs.mkdirSync(sockBase, { recursive: true });
  fs.mkdirSync(path.dirname(spec.lockA), { recursive: true });
  const files = aFiles(spec.snap, { lockA: spec.lockA, runA, sockA, port: spec.port }, spec.pids, spec.keys);
  if (files.state !== null) fs.writeFileSync(state, files.state);
  if (files.sock) fs.mkdirSync(sockA, { mode: 0o700 });
  if (files.sock && files.runDir) fs.writeFileSync(path.join(sockA, 'run-dir'), `${runA}\n`);
  const owner = spec.owner !== undefined ? spec.owner : files.owner;
  if (owner !== null) writeOwner(spec.lockA, owner);
  return { root: spec.root, lockA: spec.lockA, runA, sockA, state, sockMade: files.sock, pids: new Map() };
}

/** A's next step(s), laid out for the actor's script to copy in at the read (state, owner, socket dir; a kill). */
function shadowOf(world: AWorld, from: Snapshot, to: Snapshot, pids: APids, port: number, serverAlive: boolean): Record<string, string> {
  const dir = path.join(world.root, 'a-next');
  fs.mkdirSync(dir);
  const files = aFiles(to, { lockA: world.lockA, runA: world.runA, sockA: world.sockA, port }, pids);
  if (files.state !== null) fs.writeFileSync(path.join(dir, 'state'), files.state);
  if (files.owner !== null) fs.writeFileSync(path.join(dir, 'owner'), ownerText(files.owner));
  if (files.sock) fs.writeFileSync(path.join(dir, 'sock'), '');
  if (files.runDir) fs.writeFileSync(path.join(dir, 'run-dir'), '');
  const kill = to.serverStopped && !from.serverStopped && serverAlive ? String(pids.server) : '';
  return { A_NEXT: dir, A_KILL: kill };
}

/**
 * The actor, from the functions of run-server.sh (sourced; main does not run):
 *   cleanup — B's `up` as far as it goes before it starts anything: run_lock_acquire, cleanup_leftovers
 *   down    — `down --run-dir <A>` (cmd_down, in a subshell since it exits)
 * With A_NEXT, the first read of A's lock's owner (point cleanup-owner / down-owner) is wrapped: A's next
 * step(s) are copied in just before it (A_WHEN=before) or just after it (after). Nothing is added to the
 * product: the test wraps the sourced function. The owner token of A's lock is printed before and after.
 */
const ACTOR_SCRIPT = `
tok() {
  if [ ! -e "$1/owner" ]; then echo none
  elif [ ! -r "$1/owner" ]; then echo unreadable
  else t=$(sed -n 's/^token=//p' "$1/owner" | head -n 1); echo "\${t:-no-token}"; fi
}
a_step() {
  : >"$A_NEXT/.fired"
  if [ -f "$A_NEXT/state" ]; then cp "$A_NEXT/state" "$A_STATE.next" && mv -f "$A_STATE.next" "$A_STATE"; else rm -f "$A_STATE"; fi
  if [ -f "$A_NEXT/owner" ]; then mkdir -p "$LOCK_A" && cp "$A_NEXT/owner" "$LOCK_A/owner.next" && mv -f "$LOCK_A/owner.next" "$LOCK_A/owner"; else rm -rf "$LOCK_A"; fi
  if [ -e "$A_NEXT/sock" ]; then
    mkdir -p -m 700 "$SOCK_A"
    if [ -e "$A_NEXT/run-dir" ]; then printf '%s\\n' "$A_RUN" >"$SOCK_A/run-dir"; fi
  else rm -rf "$SOCK_A"; fi
  if [ -n "$A_KILL" ]; then kill -KILL "$A_KILL" 2>/dev/null; fi
  return 0
}
. "$RUN_SERVER"
if [ -n "\${A_NEXT:-}" ]; then
  eval "a_orig_lock_obs_owner() $(declare -f lock_obs_owner | tail -n +2)"
  lock_obs_owner() {
    local a_fire="" a_rc
    case "$1" in cleanup-owner | down-owner) [ -e "$A_NEXT/.fired" ] || a_fire=1 ;; esac
    if [ -n "$a_fire" ] && [ "$A_WHEN" = before ]; then a_step; fi
    a_orig_lock_obs_owner "$@"
    a_rc=$?
    if [ -n "$a_fire" ] && [ "$A_WHEN" = after ]; then a_step; fi
    return $a_rc
  }
fi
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
    A_STATE: world.state,
    LOCK_A: world.lockA,
    SOCK_A: world.sockA,
    B_RUN: path.join(world.root, 'runB'),
    CM_UAT_SOCK_BASE: path.join(world.root, 'sock'),
    ...env,
  });
  const said: string[] = [];
  for (const raw of result.stderr.split('\n')) {
    const line = placeholders(raw.replace(/^run-server: /, ''), world);
    if (line.startsWith('REFUSED:')) said.push(line.slice('REFUSED:'.length));
    else if (line.includes('<SOCK_A>') || line.startsWith('up (pid ') || line.startsWith('the lock ')) said.push(line);
  }
  const pick = (key: string) => result.stdout.split('\n').find((line) => line.startsWith(`${key}:`))?.slice(key.length + 1);
  const rc = pick('RC');
  const refused = result.stderr.includes('REFUSED:');
  const after = readState(world.state);
  const serverPid = after.server_pid ? Number(after.server_pid) : null;
  return {
    b: actor === 'down' ? 'down' : refused ? 'refused' : 'acquired',
    said,
    status: after.status ?? '',
    sockDir: fs.existsSync(world.sockA) ? 'kept' : world.sockMade || fs.existsSync(path.join(world.root, 'a-next', 'sock')) ? 'removed' : 'absent',
    server: serverPid === null ? 'none' : isGone(serverPid) ? 'gone' : 'alive',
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
    const world = buildA({ root, lockA, port, snap: snapshot('this', 'state:status=up'), pids: { ashell: deadPid(), server }, owner });
    world.pids.set(owner.pid, '<OWNER>');
    const tmpdir = r.place === 'same-tmpdir' ? path.join(root, 'ta') : r.place === 'split' ? path.join(root, 'tb') : undefined;
    return runActor(world, 'cleanup', { TMPDIR: tmpdir, CM_RUN_LOCK_DIR: lockB });
  },
});

// ------------------------------------------------------------------ table F: the state's form × what A's lock shows (J1・J2・J4)

defineTableTest<LeftoverObservation>({
  name: '#4683 table F (J1・J2・J4): the mark decides how the state\'s lock is read; what cannot be told is not stopped',
  axes: {
    form: { values: [...STATE_FORMS], neutral: 'this' },
    lock: { values: [...LOCK_SEEN], neutral: 'held-recorded' },
  },
  oracle: expectedForm,
  run: async (row) => {
    const r = asRow<FormRow>(row);
    const root = sandbox();
    const port = await freePort();
    const lockA = path.join(root, 'ta', 'commandmate-run.lock');
    // B holds its own lock elsewhere, as `up` does (the production shape)
    const lockB = path.join(root, 'tb', 'commandmate-run.lock');
    fs.mkdirSync(path.dirname(lockB), { recursive: true });
    const runA = path.join(root, 'runA');
    const server = r.lock === 'aside-dead' ? deadPid() : sleeper(path.join(runA, 'uat.db'));
    const t1 = `${T0}-g${server}`;
    const aside = `${lockA}.gone-rec-1`;
    // before #4288 the server held the lock under the run id, with no group
    const record: OwnerSpec = r.form === 'pre-4288' ? { pid: server, token: T0, runDir: runA } : { pid: server, pgid: server, token: t1, runDir: runA };
    let owner: OwnerSpec | null = record;
    if (r.lock.startsWith('aside-') || r.lock === 'list-unknown') owner = null;
    if (r.lock === 'holder-unknown') owner = { pid: 1, token: record.token, runDir: runA };
    const world = buildA({
      root,
      lockA,
      port,
      snap: snapshot(r.form === 'this-no-lock_dir' ? 'this' : r.form, 'state:status=up'),
      pids: { ashell: deadPid(), server },
      owner,
      keys: formKeys(r.form),
    });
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

// ------------------------------------------------------------------ table X: the writers × the readers (J1〜J3)

defineTableTest<LeftoverObservation>({
  name: '#4683 table X (J1〜J3): whichever version wrote A and wherever A stands while B reads, a live A is stopped only as J1 allows',
  axes: {
    version: { values: [...VERSIONS], neutral: 'this' },
    step: {
      values: [...ALL_STEPS],
      neutral: 'state:status=up',
      alike: [
        {
          value: 'owner:T0@server',
          reason: 'before #4288 the handover leaves the server under the run id as at status=up: the reader judges the two alike (the old form, stopped as before)',
        },
      ],
    },
    read: { values: [...READS], neutral: 'still' },
    life: { values: ['alive', 'gone'], neutral: 'alive' },
    actor: { values: ['cleanup', 'down', 'down-elsewhere'], neutral: 'cleanup' },
  },
  exclude: CROSS_DROPPED.map((d) => ({ reason: d.reason, when: (row: TableRow) => d.when(asRow<CrossRow>(row)) })),
  oracle: expectedCross,
  run: async (row) => {
    const r = asRow<CrossRow>(row);
    const now = snapshot(r.version, r.step);
    const to = snapshot(r.version, stepAfterRead(r.version, r.step, r.read) ?? r.step);
    const root = sandbox();
    const port = await freePort();
    const lockA = path.join(root, 'ta', 'commandmate-run.lock');
    const lockB = path.join(root, 'tb', 'commandmate-run.lock');
    fs.mkdirSync(path.dirname(lockB), { recursive: true });
    const runA = path.join(root, 'runA');
    const alive = r.life === 'alive';
    const ashell = alive ? sleeper() : deadPid();
    // A's server runs from before server_pid is written (cmd_up starts it, then records it) until A stops it
    const serverRuns = alive && !now.serverStopped && (now.keys.includes('server_pid') || to.keys.includes('server_pid'));
    const pids = { ashell, server: serverRuns ? sleeper(path.join(runA, 'uat.db')) : deadPid() };
    const world = buildA({ root, lockA, port, snap: now, pids });
    world.pids.set(pids.server, '<SERVER>');
    world.pids.set(ashell, '<ASHELL>');
    const env: Record<string, string> = { CM_RUN_LOCK_DIR: r.actor === 'down' ? lockA : lockB };
    if (r.read !== 'still') {
      Object.assign(env, shadowOf(world, now, to, pids, port, serverRuns), { A_WHEN: r.read === 'after-owner' ? 'after' : 'before' });
    }
    const obs = runActor(world, r.actor === 'cleanup' ? 'cleanup' : 'down', env);
    // G-a: while A of this version holds its lock alive (its up shell under T0, its server under T1) when B
    // reads it, B's cleanup leaves A's socket dir and server alone, whatever step A stands at. (A that has
    // released its lock, or whose holder its own down / trap has stopped, is what J1 (iii) lets go.)
    const atRead = r.read === 'after-owner' ? now : to;
    const holdsAlive = alive && (atRead.owner === 'T0' || (atRead.owner === 'T1' && !atRead.serverStopped));
    if (r.actor === 'cleanup' && r.version === 'this' && holdsAlive) {
      expect(obs.said, 'G-a: a live A of this version is not a leftover').not.toContain(LEFTOVER_LINE);
      expect(obs.status, 'G-a').not.toBe('cleaned');
    }
    return obs;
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
  return bodyOf(fs.readFileSync(file, 'utf8').split('\n'), opener, file);
}

function bodyOf(lines: string[], opener: RegExp, where: string): string[] {
  const start = lines.findIndex((line) => opener.test(line));
  expect(start, `${opener} in ${where}`).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((line, i) => i > start && /^}/.test(line));
  return lines.slice(start + 1, end);
}

const code = (lines: string[]): string[] => lines.filter((line) => !/^\s*(#|\/\/|\*|\/\*)/.test(line));

/** The steps a cmd_up makes from the acquisition on: its state writes, the socket dir, run-dir, the owner's handover. */
function writesOf(cmdUp: string[]): string[] {
  const lines = code(cmdUp);
  const from = lines.findIndex((line) => line.includes('run_lock_acquire uat'));
  expect(from).toBeGreaterThanOrEqual(0);
  const writes: string[] = [];
  for (const line of lines.slice(from)) {
    if (/^\s*state_header "\$UP_STATE"/.test(line)) writes.push('state:header');
    for (const m of line.matchAll(/state_set "\$UP_STATE" (\w+)(?: (\S+))?/g)) {
      writes.push(m[1] === 'status' ? `state:status=${m[2]}` : `state:${m[1]}`);
    }
    if (/^\s*mkdir -m 700 "\$sock_dir"/.test(line)) writes.push('mkdir:sock_dir');
    if (/>"\$sock_dir\/run-dir"/.test(line)) writes.push('file:run-dir');
    const handover = /^\s*run_lock_set_pid (.*?)(?:\|\||$)/.exec(line);
    if (handover) writes.push(handover[1].trim().split(/\s+/).length >= 3 ? 'owner:T1' : 'owner:T0@server');
  }
  return writes;
}

const FIXTURE = path.join(__dirname, 'run-lock-place-4683.cmd-up.fixture.txt');

function fixtureCmdUp(version: Exclude<Version, 'this'>): string[] {
  const lines = fs.readFileSync(FIXTURE, 'utf8').split('\n');
  const head = lines.findIndex((line) => line === `=== ${version} ${VERSION_SHA[version]}`);
  expect(head, `${version} at ${VERSION_SHA[version]} in the fixture`).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((line, i) => i > head && line.startsWith('=== '));
  return lines.slice(head + 1, end < 0 ? undefined : end);
}

describe('#4683: what the tables count is what the code has', () => {
  it('cleanup_leftovers stops / removes / marks a leftover in exactly one place each (the acts table C counts)', () => {
    const lines = code(body(RUN_SERVER, /^cleanup_leftovers\(\) \{/));
    for (const [act, count] of Object.entries(CLEANUP_ACTS)) {
      expect(lines.filter((line) => line.includes(act)).length, act).toBe(count);
    }
  });

  it('leftover_holder answers exactly the classes the judge gives table F (every LEFTOVER_CLASS= in it and its helpers)', () => {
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
    for (const form of STATE_FORMS) for (const lock of LOCK_SEEN) expected.add(formClass({ form, lock }));
    expect([...assigned].sort()).toEqual([...expected].sort());
  });

  it('this version\'s cmd_up makes the steps table X crosses, in that order (the header in one write)', () => {
    expect(writesOf(body(RUN_SERVER, /^cmd_up\(\) \{/))).toEqual([...WRITES.this]);
  });

  for (const version of ['4288-4683', 'pre-4288'] as const) {
    it(`the ${version} writer's steps are its cmd_up's (the fixture's copy at ${VERSION_SHA[version].slice(0, 9)})`, () => {
      expect(writesOf(bodyOf(fixtureCmdUp(version), /^cmd_up\(\) \{/, FIXTURE))).toEqual([...WRITES[version]]);
    });

    it(`the fixture's cmd_up of ${version} is the one at ${VERSION_SHA[version].slice(0, 9)} (when this clone has the object)`, (ctx) => {
      const shown = spawnSync('git', ['show', `${VERSION_SHA[version]}:scripts/uat/run-server.sh`], { cwd: REPO_ROOT, encoding: 'utf8' });
      if (shown.status !== 0) {
        ctx.skip(`${VERSION_SHA[version]} is not in this clone (a shallow checkout): the fixture is read as pinned`);
        return;
      }
      const lines = shown.stdout.split('\n');
      const start = lines.findIndex((line) => /^cmd_up\(\) \{/.test(line));
      const end = lines.findIndex((line, i) => i > start && /^}/.test(line));
      expect(fixtureCmdUp(version).filter((line) => line !== '')).toEqual(lines.slice(start, end + 1).filter((line) => line !== ''));
    });
  }

  it('G-b: cmd_up writes the state once (the header, tmp → mv with state_form) before it makes the socket dir', () => {
    const lines = code(body(RUN_SERVER, /^cmd_up\(\) \{/));
    const from = lines.findIndex((line) => line.includes('run_lock_acquire uat'));
    const mkdir = lines.findIndex((line) => /^\s*mkdir -m 700 "\$sock_dir"/.test(line));
    expect(from).toBeGreaterThanOrEqual(0);
    expect(mkdir).toBeGreaterThan(from);
    const writes = lines.slice(from, mkdir).filter((line) => /state_set "\$UP_STATE"|state_header "\$UP_STATE"|rm -f "\$UP_STATE"/.test(line));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatch(/^\s*state_header "\$UP_STATE"/);
    const header = code(body(RUN_SERVER, /^state_header\(\) \{/)).join('\n');
    expect(header).toContain('state_form');
    expect(header).toMatch(/\bmv -f\b/);
  });

  it('G-c: the readers read the owner before the state\'s tokens (leftover_holder, down_classify, down_procedure)', () => {
    const tokenRead = /state_get "\$state" (run_id|lock_token)\b/;
    for (const [name, ownerRead] of [
      ['leftover_holder', /lock_obs_owner cleanup-owner/],
      ['down_classify', /lock_obs_owner down-owner/],
      ['down_procedure', /down_classify "\$state"/],
    ] as const) {
      const lines = code(body(RUN_SERVER, new RegExp(`^${name}\\(\\) \\{`)));
      const owner = lines.findIndex((line) => ownerRead.test(line));
      const tokens = lines.findIndex((line) => tokenRead.test(line));
      expect(owner, `${name}: the owner read`).toBeGreaterThanOrEqual(0);
      expect(tokens, `${name}: the tokens read`).toBeGreaterThanOrEqual(0);
      expect(owner, `${name}: owner (line ${owner}) before the tokens (line ${tokens})`).toBeLessThan(tokens);
    }
  });

  it('every row table X drops is dropped for a reason that drops something', () => {
    const counts = new Map<string, number>(CROSS_DROPPED.map((d) => [d.reason, 0]));
    for (const version of VERSIONS)
      for (const step of ALL_STEPS)
        for (const read of READS)
          for (const life of ['alive', 'gone'] as const)
            for (const actor of ['cleanup', 'down', 'down-elsewhere'] as const) {
              const drop = CROSS_DROPPED.find((d) => d.when({ version, step, read, life, actor }));
              if (drop) counts.set(drop.reason, counts.get(drop.reason)! + 1);
            }
    for (const [reason, count] of counts) expect(count, reason).toBeGreaterThan(0);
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

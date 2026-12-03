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
 * The tables (brief-4683-prA §2; expectations in run-lock-place-4683.oracle):
 *   P  I1  the lock's default place, bash and TS, whatever TMPDIR is
 *   C  I2  B's `up` (acquire → cleanup) against A's leftover: place × holder × token
 *   F  I2  the state's form (new / pre-#4683 / old) × the observation (held / unreadable)
 *   X  I2  B's cleanup right after each of A's writes (the crossing of the writers), A alive / dead
 *   M  I3  the place before #4683 (TMPDIR's) seen by the acquisition, bash and TS
 *
 * Nothing starts a server or a tmux: run-server.sh is sourced for its
 * functions (`main` does not run), the "servers" are sleepers that lead a
 * process group of their own with CM_DB_PATH under the run dir, and every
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
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import * as runLock from '@/lib/agent-health/run-lock';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS, assertSubprocessCompleted } from '@tests/helpers/real-shell-budget';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import { removeTempDir } from '@tests/helpers/temp-dir';
import {
  CLEANUP_ACTS,
  CROSS_STEPS,
  DOWN_STEPS,
  RECORD_LABEL,
  RECORD_SINCE,
  UP_WRITES,
  expectedCleanup,
  expectedCross,
  expectedForm,
  expectedMigration,
  expectedPlace,
  writtenThrough,
  type CleanupRow,
  type CrossRow,
  type CrossStep,
  type FormRow,
  type LeftoverObservation,
  type MigrationObservation,
  type MigrationRow,
  type PlaceObservation,
  type PlaceRow,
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

const children: ChildProcess[] = [];
const roots: string[] = [];

function sandbox(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-4683-')));
  roots.push(root);
  return root;
}

function cleanSandboxes(): void {
  while (children.length > 0) {
    const child = children.pop()!;
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(child.pid!, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
  while (roots.length > 0) {
    const root = roots.pop()!;
    // an owner made unreadable by a row
    spawnSync('chmod', ['-R', 'u+rwX', root]);
    removeTempDir(root);
  }
}

afterEach(cleanSandboxes);

/** A process that leads a group of its own (a `server`), with CM_DB_PATH when given. */
function sleeper(dbPath?: string): number {
  // node, not /bin/sleep: macOS `ps eww` does not show a platform binary's environment (stop_recorded reads it)
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], {
    detached: true,
    stdio: 'ignore',
    env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '/usr/bin:/bin', ...(dbPath ? { CM_DB_PATH: dbPath } : {}) },
  });
  children.push(child);
  return child.pid!;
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
  port: number;
  serverPid: number | null;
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
  /** The owner of A's lock once it was handed over; default the T1 record of the server. */
  owner?: OwnerSpec | null;
  /** Which keys the state keeps (the form of table F). */
  keep?: (key: string) => boolean;
}

function buildA(spec: BuildA): AWorld {
  const runA = path.join(spec.root, 'runA');
  const sockBase = path.join(spec.root, 'sock');
  const sockA = path.join(sockBase, `cmuat-${spec.port}-${T0}`);
  const state = path.join(runA, 'uat-run.state');
  fs.mkdirSync(runA, { recursive: true });
  fs.mkdirSync(sockBase, { recursive: true });
  fs.mkdirSync(path.dirname(spec.lockA), { recursive: true });
  const has = (write: CrossStep) => writtenThrough(spec.step, write);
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
  if (status) lines.push(`status=${status}`);
  if (lines.length > 0) fs.writeFileSync(state, `${lines.join('\n')}\n`);
  if (has('mkdir:sock_dir')) fs.mkdirSync(sockA, { mode: 0o700 });
  if (has('file:run-dir')) fs.writeFileSync(path.join(sockA, 'run-dir'), `${runA}\n`);
  // The lock: T0 by A's shell from the acquisition, T1 by the server from the handover, gone after down's release.
  if (has('down:lock-released')) {
    // released: the <lock> directory is removed
  } else if (spec.owner !== undefined) {
    if (spec.owner !== null) writeOwner(spec.lockA, spec.owner);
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
    port: spec.port,
    serverPid: has('state:server_pid') ? spec.server : null,
    pids: new Map(),
  };
}

/** B: optionally takes the lock (as `up` does, label uat), then runs cleanup_leftovers; prints what it got. */
const B_SCRIPT = `
. "$RUN_SERVER"
if [ -n "\${B_ACQUIRE:-}" ]; then
  if ! run_lock_acquire uat $$ b-run "$B_RUN"; then
    echo "REFUSED:$RUN_LOCK_ERROR" >&2
    exit 0
  fi
fi
cleanup_leftovers
rc=$?
echo "RC:$rc"
[ -z "\${B_ACQUIRE:-}" ] || run_lock_release b-run >/dev/null 2>&1
exit 0
`;

function placeholders(text: string, world: AWorld): string {
  let out = text
    .split(world.sockA).join('<SOCK_A>')
    .split(world.lockA).join('<LOCK_A>')
    .split(world.runA).join('<RUN_A>');
  out = out.replace(/\bpid (\d+)/g, (whole, pid: string) => {
    const name = world.pids.get(Number(pid));
    return name ? `pid ${name}` : whole;
  });
  return out;
}

function runB(world: AWorld, env: Record<string, string | undefined>, acquire: boolean): LeftoverObservation {
  const result = bash(B_SCRIPT, {
    PATH: process.env.PATH,
    HOME: path.join(world.root, 'home'),
    RUN_SERVER,
    B_ACQUIRE: acquire ? '1' : '',
    B_RUN: path.join(world.root, 'runB'),
    CM_UAT_SOCK_BASE: path.join(world.root, 'sock'),
    ...env,
  });
  const said: string[] = [];
  for (const raw of result.stderr.split('\n')) {
    const line = placeholders(raw.replace(/^run-server: /, ''), world);
    if (line.startsWith('REFUSED:')) said.push(line.slice('REFUSED:'.length).replace(/ \(.*$/, ''));
    else if (line.includes('<SOCK_A>')) said.push(line);
  }
  const rcLine = result.stdout.split('\n').find((line) => line.startsWith('RC:'));
  const refused = result.stderr.includes('REFUSED:');
  return {
    b: refused ? 'refused' : 'acquired',
    said,
    status: readState(world.state).status ?? '',
    sockDir: fs.existsSync(world.sockA) ? 'kept' : fs.existsSync(path.dirname(world.sockA)) && wasMade(world) ? 'removed' : 'absent',
    server: world.serverPid === null ? 'none' : isGone(world.serverPid) ? 'gone' : 'alive',
    rc: rcLine ? Number(rcLine.slice('RC:'.length)) : null,
  };
}

const made = new WeakSet<AWorld>();
function wasMade(world: AWorld): boolean {
  return made.has(world);
}
function noteMade(world: AWorld): AWorld {
  if (fs.existsSync(world.sockA)) made.add(world);
  return world;
}

const asRow = <R>(row: TableRow): R => row as unknown as R;

// ------------------------------------------------------------------ table P: the place (I1)

/** I3's helpers, looked up by name: they come with the fix (until then a row reads them as missing). */
const tsOld = (env: Record<string, string>): string => {
  const fn = (runLock as unknown as Record<string, unknown>).oldRunLockDir as ((e: Record<string, string>) => string | null) | undefined;
  if (typeof fn !== 'function') return '(oldRunLockDir missing)';
  return fn(env) ?? '';
};

defineTableTest<PlaceObservation>({
  name: '#4683 table P (I1): the lock\'s default place is /tmp/commandmate-run.lock in bash and TS, whatever TMPDIR is',
  axes: {
    tmpdir: {
      values: ['unset', '/var/folders/x/T', '/var/folders/x/T//'],
      neutral: 'unset',
    },
    configured: { values: ['unset', '/x/configured.lock'], neutral: 'unset' },
  },
  oracle: (row) => expectedPlace(asRow<PlaceRow>(row)),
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
    return { bash: pick('DIR'), ts: runLock.runLockDir(env), bashOld: pick('OLD'), tsOld: tsOld(env) };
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
  oracle: (row) => expectedCleanup(asRow<CleanupRow>(row)),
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
    const world = noteMade(buildA({ root, lockA, port, step: 'state:status=up', ashell: deadPid(), server, owner }));
    world.pids.set(owner.pid, '<OWNER>');
    const tmpdir = r.place === 'same-tmpdir' ? path.join(root, 'ta') : r.place === 'split' ? path.join(root, 'tb') : undefined;
    return runB(world, { TMPDIR: tmpdir, CM_RUN_LOCK_DIR: lockB }, true);
  },
});

// ------------------------------------------------------------------ table F: the state's form × the observation (I2)

defineTableTest<LeftoverObservation>({
  name: '#4683 table F (I2): the form of the state decides how its lock is read; what cannot be read is not stopped',
  axes: {
    form: {
      values: ['new', 'pre-4683', 'old'],
      neutral: 'new',
      alike: [{ value: 'pre-4683', reason: 'without lock_dir the lock is read at run_lock_dir, which is the same lock in this table' }],
    },
    lock: { values: ['held-recorded', 'unreadable'], neutral: 'held-recorded' },
  },
  oracle: (row) => expectedForm(asRow<FormRow>(row)),
  run: async (row) => {
    const r = asRow<FormRow>(row);
    const root = sandbox();
    const port = await freePort();
    const lockA = path.join(root, 'ta', 'commandmate-run.lock');
    const runA = path.join(root, 'runA');
    const server = sleeper(path.join(runA, 'uat.db'));
    // the old form (before #4288): the lock under the run id, held by the server's pid, no group
    const owner: OwnerSpec = r.form === 'old' ? { pid: server, token: T0, runDir: runA } : { pid: server, pgid: server, token: `${T0}-g${server}`, runDir: runA };
    const keep = (key: string) => !(key === 'lock_dir' && r.form !== 'new') && !(key === 'lock_token' && r.form === 'old');
    const world = noteMade(buildA({ root, lockA, port, step: 'state:status=up', ashell: deadPid(), server, owner, keep }));
    world.pids.set(server, '<OWNER>');
    if (r.lock === 'unreadable') fs.chmodSync(path.join(lockA, 'owner'), 0o000);
    return runB(world, { CM_RUN_LOCK_DIR: lockA }, false);
  },
});

// ------------------------------------------------------------------ table X: the crossing of the writers (I2)

defineTableTest<LeftoverObservation>({
  name: '#4683 table X (I2): B\'s cleanup between any two of A\'s writes leaves a live A\'s socket dir and server',
  axes: {
    step: { values: [...CROSS_STEPS], neutral: 'state:status=up' },
    a: { values: ['alive', 'dead'], neutral: 'alive' },
  },
  oracle: (row) => expectedCross(asRow<CrossRow>(row)),
  run: async (row) => {
    const r = asRow<CrossRow>(row);
    const root = sandbox();
    const port = await freePort();
    const lockA = path.join(root, 'ta', 'commandmate-run.lock');
    const lockB = path.join(root, 'tb', 'commandmate-run.lock');
    fs.mkdirSync(path.dirname(lockB), { recursive: true });
    const runA = path.join(root, 'runA');
    const down = (DOWN_STEPS as readonly string[]).includes(r.step);
    const ashell = r.a === 'alive' ? sleeper() : deadPid();
    const serverStarted = writtenThrough(r.step, 'state:server_pid');
    const server = r.a === 'alive' && !down && serverStarted ? sleeper(path.join(runA, 'uat.db')) : deadPid();
    const world = noteMade(buildA({ root, lockA, port, step: r.step, ashell, server }));
    world.pids.set(server, '<SERVER>');
    world.pids.set(ashell, '<ASHELL>');
    return runB(world, { CM_RUN_LOCK_DIR: lockB }, true);
  },
});

// ------------------------------------------------------------------ table M: the place before #4683 (I3)

type OldCheck = { held: false } | { held: true; error: string };

defineTableTest<MigrationObservation>({
  name: '#4683 table M (I3): a live or unreadable holder at the place before #4683 refuses the acquisition, and is left as it is',
  axes: {
    side: { values: ['bash', 'ts'], neutral: 'bash' },
    old: { values: ['none', 'alive', 'dead', 'unreadable'], neutral: 'none' },
  },
  oracle: (row) => expectedMigration(asRow<MigrationRow>(row)),
  run: (row) => {
    const r = asRow<MigrationRow>(row);
    const root = sandbox();
    const tmp = path.join(root, 'old-tmp');
    fs.mkdirSync(tmp);
    const old = path.join(tmp, 'commandmate-run.lock');
    const runA = path.join(root, 'runA');
    const holder = r.old === 'alive' ? process.pid : deadPid();
    if (r.old !== 'none') writeOwner(old, { pid: holder, token: 'old-run', runDir: runA });
    const ownerFile = path.join(old, 'owner');
    if (r.old === 'unreadable') fs.chmodSync(ownerFile, 0o000);
    const before = r.old === 'none' ? '' : JSON.stringify([fs.readdirSync(old), fs.statSync(ownerFile).mtimeMs, fs.statSync(ownerFile).mode]);

    let refused: boolean;
    let said: string;
    if (r.side === 'bash') {
      const result = bash(
        `. "$RUN_LOCK_SH"; if run_lock_old_place_held "$OLD" 2>/dev/null; then printf 'HELD:%s\\n' "$RUN_LOCK_ERROR"; else echo FREE; fi`,
        { PATH: process.env.PATH, HOME: path.join(root, 'home'), TMPDIR: tmp, RUN_LOCK_SH, OLD: old }
      );
      const line = result.stdout.split('\n').find((l) => l.startsWith('HELD:') || l === 'FREE') ?? '';
      refused = line.startsWith('HELD:');
      said = refused ? line.slice('HELD:'.length) : '';
    } else {
      const fn = (runLock as unknown as Record<string, unknown>).checkOldRunLockPlace as ((dir: string) => OldCheck) | undefined;
      if (typeof fn !== 'function') {
        refused = false;
        said = '(checkOldRunLockPlace missing)';
      } else {
        const answer = fn(old);
        refused = answer.held;
        said = answer.held ? answer.error : '';
      }
    }
    said = said.split(old).join('<OLD>').split(runA).join('<RUN_A>').replace(new RegExp(`\\bpid ${holder}\\b`), 'pid <HOLDER>');
    let oldDir: string;
    if (r.old === 'none') oldDir = fs.existsSync(old) ? 'made' : 'absent';
    else {
      const after = fs.existsSync(ownerFile) ? JSON.stringify([fs.readdirSync(old), fs.statSync(ownerFile).mtimeMs, fs.statSync(ownerFile).mode]) : 'removed';
      oldDir = after === before ? 'untouched' : `changed: ${after}`;
    }
    return { refused, said, oldDir: oldDir as MigrationObservation['oldDir'] };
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

  it('down stops the server before it releases the lock (the order of table X\'s down steps)', () => {
    const lines = code(body(RUN_SERVER, /^down_procedure\(\) \{/));
    const stop = lines.findIndex((line) => line.includes('stop_recorded'));
    const release = lines.findIndex((line) => line.includes('run_lock_release_as_head'));
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(release).toBeGreaterThan(stop);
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

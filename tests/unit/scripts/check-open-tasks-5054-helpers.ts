/**
 * Issue #5054: what the `check-open-tasks-5054*.test.ts` files share.
 *
 * NOTHING HERE LOOKS AT A SERVER OR A DATABASE OF THIS MACHINE. Only copies of the scripts under the temp
 * directory run, with an environment made from nothing; the database is one the test wrote there; who
 * listens on the port and who has the database open is said by a fake `lsof`; stop and start are fakes
 * that only write down that they were called. The one real server-like processes are idle children of the
 * test, named by `logs/server.pid`, so that `ps` has a family to list.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach } from 'vitest';

import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS, assertSubprocessCompleted } from '@tests/helpers/real-shell-budget';
import { removeTempDir } from '@tests/helpers/temp-dir';

export const REPO_ROOT = path.resolve(__dirname, '../../..');
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
/** Nothing listens or is looked for on it: the fake `lsof` answers. */
export const PORT = '39054';

const COPIED = [
  'load-env.sh',
  'check-open-tasks.sh',
  'restart-nobuild.sh',
  'lib/port-pids.sh',
  'lib/live-checkout.cjs',
  'lib/open-tasks.cjs',
];

/**
 * FAKE_LISTENERS listen on FAKE_PORT, FAKE_HOLDERS have the database open. FAKE_FAIL=listen|db makes that
 * look fail; FAKE_WARN=listen|db adds a warning to a real answer, which is only told as lsof tells it:
 * `-t` means `-w`, so not unless a `+w` is there.
 */
const FAKE_LSOF = `#!/bin/bash
echo "lsof $*" >> "$FAKE_DIR/lsof.calls"
case " $* " in
  *" -d cwd "*) PATH=${SYSTEM_PATH} exec lsof "$@" ;;
  *" -iTCP:"*) look=listen ;;
  *" -- "*) look=db ;;
  *) exit 1 ;;
esac
[ "$FAKE_FAIL" != "$look" ] || { echo 'lsof: cannot read the kernel tables' >&2; exit 2; }
if [ "$FAKE_WARN" = "$look" ]; then
  case " $* " in
    *" +w "*) echo "lsof: WARNING: can't stat() fuse file system /mnt/other" >&2 ;;
  esac
fi
answer=$FAKE_HOLDERS
if [ "$look" = listen ]; then
  answer=
  case " $* " in *" -iTCP:$FAKE_PORT "*) answer=$FAKE_LISTENERS ;; esac
fi
[ -n "$answer" ] || exit 1
printf '%s\\n' $answer
`;

/** A stop or a start that only says it was called, with what it was given. */
const fake = (name: string): string => `#!/bin/bash
echo "${name}|\${CM_PORT-unset}|\${CM_REBUILD_OVER_TASKS-unset}" >> "$FAKE_DIR/called"
`;

export interface Box {
  root: string;
  project: string;
  db: string;
  fakes: string;
}

const roots: string[] = [];
const families: ChildProcess[] = [];

afterEach(() => {
  for (const parent of families.splice(0)) {
    try {
      // The group the test made: the parent and its child.
      process.kill(-parent.pid!, 'SIGKILL');
    } catch {
      // It ended.
    }
  }
  for (const root of roots.splice(0)) removeTempDir(root);
});

const executable = (file: string, text: string): void => {
  fs.writeFileSync(file, text, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
};

export function makeBox(): Box {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'open-tasks-5054-')));
  roots.push(root);
  const project = path.join(root, 'repo');
  const box: Box = { root, project, db: path.join(project, 'data/cm.db'), fakes: path.join(root, 'fakes') };
  for (const dir of ['repo/scripts/lib', 'repo/logs', 'repo/data', 'bin', 'fakes', 'home', 'tmp']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  for (const name of COPIED) {
    executable(path.join(project, 'scripts', name), fs.readFileSync(path.join(REPO_ROOT, 'scripts', name), 'utf8'));
  }
  for (const name of ['stop-server.sh', 'start.sh']) executable(path.join(project, 'scripts', name), fake(name));
  fs.symlinkSync(fs.realpathSync(path.join(REPO_ROOT, 'node_modules')), path.join(project, 'node_modules'));
  fs.symlinkSync(process.execPath, path.join(root, 'bin/node'));
  executable(path.join(root, 'bin/lsof'), FAKE_LSOF);
  executable(path.join(root, 'bin/sleep'), '#!/bin/bash\nexit 0\n');
  return box;
}

/** Adds the stand-ins the lines of the rebuild skill call. */
export function addRebuildFakes(box: Box): void {
  const scripts = path.join(box.project, 'scripts');
  executable(path.join(scripts, 'stop.sh'), fake('stop.sh'));
  executable(path.join(scripts, 'build-and-start.sh'), fake('build-and-start.sh'));
  executable(path.join(scripts, 'check-live-checkout.sh'), '#!/bin/bash\n[ "$2" != auto ] || echo "$FAKE_PORT"\n');
}

/** Changes a copied script; a change that does not land is a fault of the test. */
export function mutate(box: Box, name: string, from: string, to: string): void {
  const file = path.join(box.project, 'scripts', name);
  const text = fs.readFileSync(file, 'utf8');
  if (!text.includes(from)) throw new Error(`the mutation did not land in ${name}: ${from}`);
  // A function: in a string, `$'` would stand for the text that follows.
  fs.writeFileSync(file, text.replace(from, () => to));
}

export interface Machine {
  listeners?: number[];
  holders?: number[];
  fail?: 'listen' | 'db';
  warn?: 'listen' | 'db';
  env?: Record<string, string>;
}

export interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** The only way these tests run anything: `command` is given to bash in the box's checkout. */
export function run(box: Box, command: string, machine: Machine = {}): Ran {
  const result = spawnSync('/bin/bash', ['-c', command], {
    cwd: box.project,
    env: {
      NODE_ENV: 'test',
      CM_PORT: PORT,
      ...machine.env,
      PATH: `${path.join(box.root, 'bin')}:${SYSTEM_PATH}`,
      HOME: path.join(box.root, 'home'),
      TMPDIR: path.join(box.root, 'tmp'),
      FAKE_DIR: box.fakes,
      FAKE_PORT: PORT,
      FAKE_LISTENERS: (machine.listeners ?? []).join(' '),
      FAKE_HOLDERS: (machine.holders ?? []).join(' '),
      FAKE_FAIL: machine.fail ?? '',
      FAKE_WARN: machine.warn ?? '',
    },
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
  assertSubprocessCompleted(result, command);
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

export const check = (box: Box, machine: Machine = {}): Ran => run(box, './scripts/check-open-tasks.sh', machine);

const linesOf = (box: Box, name: string): string[] => {
  const file = path.join(box.fakes, name);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
};
export const calledOf = (box: Box): string[] => linesOf(box, 'called');
export const lsofCallsOf = (box: Box): string[] => linesOf(box, 'lsof.calls');

// ---------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------

export const taskId = (n: number): string => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
export const shortId = (n: number): string => taskId(n).slice(0, 8);
export const HOUR = 3_600_000;

export interface TaskSpec {
  n: number;
  status: string;
  worktree?: string;
  tool?: string;
  instance?: string | null;
  /** Milliseconds before now; old by default, so that it is not one being registered. */
  age?: number;
  baseline?: boolean;
}

export interface RunSpec {
  id: number;
  status?: string;
  worktree?: string;
  task?: number;
}

/** The two tables as migrations v49 and v50 make them, without the constraints. */
const SCHEMA = `
  CREATE TABLE tasks (id TEXT PRIMARY KEY, worktree_id TEXT NOT NULL, cli_tool_id TEXT NOT NULL,
    instance_id TEXT, title TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE verification_runs (id INTEGER PRIMARY KEY, worktree_id TEXT NOT NULL, task_id TEXT, status TEXT NOT NULL);
`;

export function writeDb(box: Box, tasks: TaskSpec[] = [], runs: RunSpec[] = [], file = box.db): void {
  fs.mkdirSync(path.join(path.dirname(file), 'env-snapshots'), { recursive: true });
  const db = new Database(file);
  try {
    db.exec(SCHEMA);
    const task = db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const one of tasks) {
      task.run(taskId(one.n), one.worktree ?? `wt-${one.n}`, one.tool ?? 'claude', one.instance ?? null,
        `title-${one.n}`, one.status, Date.now() - (one.age ?? HOUR));
      if (one.baseline) fs.writeFileSync(path.join(path.dirname(file), 'env-snapshots', `${taskId(one.n)}.json`), '{}');
    }
    const run = db.prepare('INSERT INTO verification_runs VALUES (?, ?, ?, ?)');
    for (const one of runs) {
      run.run(one.id, one.worktree ?? `wt-run-${one.id}`, one.task === undefined ? null : taskId(one.task), one.status ?? 'running');
    }
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// A server named by logs/server.pid
// ---------------------------------------------------------------------------

const FAMILY = `
const { spawn } = require('node:child_process');
const idle = 'setTimeout(() => {}, 60000)';
const child = spawn(process.execPath, ['-e', idle], { stdio: 'ignore' });
process.stdout.write(String(child.pid));
setTimeout(() => {}, 60000);
`;

/** An `npm start` and its server, both idle; logs/server.pid names the parent, as the start writes it. */
export async function serverInPidFile(box: Box, fileAgeMs = 0): Promise<{ parent: number; child: number }> {
  const parent = spawn(process.execPath, ['-e', FAMILY], {
    cwd: box.project,
    env: { NODE_ENV: 'test', PATH: SYSTEM_PATH },
    stdio: ['ignore', 'pipe', 'ignore'],
    detached: true,
  });
  families.push(parent);
  const [text] = (await once(parent.stdout!, 'data')) as [Buffer];
  const file = path.join(box.project, 'logs/server.pid');
  fs.writeFileSync(file, `${parent.pid}\n`);
  const at = new Date(Date.now() - fileAgeMs);
  fs.utimesSync(file, at, at);
  return { parent: parent.pid!, child: Number(String(text)) };
}

/** Every file of the checkout with its size and time, SQLite's own side files left out. */
export function contentsOf(box: Box): string[] {
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      if (/-(wal|shm)$/.test(entry.name) || entry.isSymbolicLink()) return [];
      const stat = fs.statSync(full);
      return [`${path.relative(box.project, full)} ${stat.size} ${stat.mtimeMs}`];
    });
  return walk(box.project).sort();
}

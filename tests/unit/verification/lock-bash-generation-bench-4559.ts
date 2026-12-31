/**
 * #4559 PR-3b: the bench of the bash generation tests (moved out of lock-bash-generation-table-4559.test.ts unchanged, so the
 * rows of machine-lock-generation-bash-4559 run on the same bench). A test file calls installBench() once: every bash and every
 * child group a row starts is killed in afterEach (I10), and the private directories are removed.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { afterAll, afterEach, beforeAll } from 'vitest';
import { writeOut } from './lock-legacy-copies-4559-harness';
import type { Impl } from './lock-bash-generation-table-4559.oracle';

export const REPO = path.resolve(__dirname, '../../..');
/** #4559 PR-3c-1 (I-E3): the host name of the records is the env harness's one read (lock-env-axes-4559-harness.ts). */
import { HOST } from './lock-env-axes-4559-harness';
export { HOST };
/**
 * I9 (#4559 PR-3b): a holder's death is decided by the test seam, never by a real pid that happened to exit — every bash
 * of the bench runs kill -0 through CM_VERIFY_TEST_KILL0_CMD (kill0Shim): the pids of CM_T_DEAD_PIDS answer ESRCH
 * ("No such process"), the rest go to bash's own kill -0. `seamDeadPid` is one of them (and past any pid_max, for the JS).
 */
const DEAD_PID = 2147480001;
export const seamDeadPid = (): number => DEAD_PID;
export const DEAD_PIDS = [DEAD_PID];
let kill0Dir = '';
/** The shim kill -0 of the bench (written once per file, under os.tmpdir()). */
export const kill0Shim = (): string => path.join(kill0Dir, 'kill0');
export const ALIVE = process.pid;

export interface Tree {
  vr: string;
  ml: string;
  rl: string;
  lib: string;
}
export const HEAD: Tree = {
  vr: path.join(REPO, '.claude/skills/cmate-verify/scripts/verify-run.sh'),
  ml: path.join(REPO, 'scripts/lib/machine-lock.sh'),
  rl: path.join(REPO, 'scripts/uat/run-lock.sh'),
  lib: path.join(REPO, 'scripts/agent-health/product/lib.sh'),
};
let preBase = '';
export let PRE: Tree = HEAD;

export function installBench(): void {
beforeAll(() => {
  kill0Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-bash-gen-kill0-'));
  fs.writeFileSync(
    kill0Shim(),
    '#!/bin/bash\n# kill -0 of the bench (I9): <-0> <--> <target>\nfor d in ${CM_T_DEAD_PIDS:-}; do\n  if [ "$3" = "$d" ] || [ "$3" = "-$d" ]; then echo "kill: ($3) - No such process" >&2; exit 1; fi\ndone\nkill -0 -- "$3"\n',
    { mode: 0o755 },
  );
  preBase = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-bash-gen-pre-'));
  const w = writeOut(preBase, '7c8f5aa9b');
  PRE = { vr: w['verify-run.sh.txt'], ml: w['machine-lock.sh.txt'], rl: w['run-lock.sh.txt'], lib: w['lib.sh.txt'] };
});
afterAll(() => {
  // I10 (redirect 17 (2)): no process of this file is left — none has its cwd in a private directory of a row
  const left = processesWithCwdUnder(allBases);
  allBases = [];
  if (left.length) throw new Error(`I10: processes left after the file's rows: ${left.join('; ')}`);
  if (preBase) fs.rmSync(preBase, { recursive: true, force: true });
  if (kill0Dir) fs.rmSync(kill0Dir, { recursive: true, force: true });
});

afterEach(async () => {
  // I10: on every way out of a row (passed, failed, timed out) its bashes and groups are killed and reaped — red when one is left
  try {
    await reapStarted();
  } finally {
    for (const b of bases) fs.rmSync(b, { recursive: true, force: true });
    bases = [];
  }
});
}

/** I10: every bash and every child group a row started is killed (afterEach; a row may call it to check it). */
export function killStarted(): void {
  for (const c of children.splice(0)) {
    try {
      c.kill('SIGKILL');
    } catch {
      // gone already
    }
    killed.push(c);
  }
  for (const g of groups.splice(0)) {
    try {
      process.kill(-g, 'SIGKILL');
    } catch {
      // gone already
    }
    killedGroups.push(g);
  }
}

const groupAlive = (g: number): boolean => {
  try {
    process.kill(-g, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};
/**
 * I10 (redirect 17 (2)): kill every bash and group a row started, wait until each is reaped (its exit seen; a group no
 * longer answers kill -0), and throw when one is still there after `limitMs` — a bash stopped in lock_test_pause never
 * outlives its row, whichever way the row ended.
 */
export async function reapStarted(limitMs = 5000): Promise<void> {
  killStarted();
  const cs = killed.splice(0);
  const gs = killedGroups.splice(0);
  const end = Date.now() + limitMs;
  const reaped = (c: ChildProcess): boolean => c.exitCode !== null || c.signalCode !== null;
  while (Date.now() < end && (cs.some((c) => !reaped(c)) || gs.some(groupAlive))) await new Promise((r) => setTimeout(r, 20));
  const left = [...cs.filter((c) => !reaped(c)).map((c) => `bash ${c.pid}`), ...gs.filter(groupAlive).map((g) => `group ${g}`)];
  if (left.length) throw new Error(`I10: left after the row: ${left.join(', ')}`);
}

/** The processes of this user whose cwd is under one of `dirs` ("<pid> <cwd>"): lsof on macOS, /proc on Linux. */
export function processesWithCwdUnder(dirs: readonly string[]): string[] {
  if (dirs.length === 0) return [];
  const under = (cwd: string): boolean => dirs.some((d) => cwd === d || cwd.startsWith(`${d}/`) || cwd.startsWith(`/private${d}/`) || cwd === `/private${d}`);
  const out: string[] = [];
  if (process.platform === 'linux') {
    for (const pid of fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
      try {
        const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
        if (under(cwd.replace(/ \(deleted\)$/, ''))) out.push(`${pid} ${cwd}`);
      } catch {
        // another user's, or gone
      }
    }
    return out;
  }
  const r = spawnSync('lsof', ['-a', '-d', 'cwd', '-u', String(os.userInfo().uid), '-Fpn'], { encoding: 'utf8' });
  if (r.error) throw new Error(`I10: lsof could not be run: ${r.error.message}`);
  let pid = '';
  for (const l of r.stdout.split('\n')) {
    if (l.startsWith('p')) pid = l.slice(1);
    else if (l.startsWith('n') && under(l.slice(1))) out.push(`${pid} ${l.slice(1)}`);
  }
  return out;
}

// ------------------------------------------------------------------------------------------- the bench

const children: ChildProcess[] = [];
const groups: number[] = [];
const killed: ChildProcess[] = [];
const killedGroups: number[] = [];
let bases: string[] = [];
/** every private directory of the file's rows (afterAll: no process has its cwd under one) */
let allBases: string[] = [];



export interface Place {
  base: string;
  root: string;
  home: string;
  tmp: string;
  runLock: string;
  product: string;
  pause: string;
  env: Record<string, string>;
}

export function place(tag: string): Place {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `lock-bash-gen-${tag}-`));
  bases.push(base);
  allBases.push(base);
  const root = path.join(base, 'locks');
  const home = path.join(base, 'home');
  const tmp = path.join(base, 'tmp');
  const runLock = path.join(base, 'run', 'commandmate-run.lock');
  const product = path.join(base, 'product');
  const pause = path.join(base, 'pause');
  for (const d of [root, home, tmp, path.dirname(runLock), product, pause]) fs.mkdirSync(d, { recursive: true });
  return {
    base,
    root,
    home,
    tmp,
    runLock,
    product,
    pause,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      TMPDIR: tmp,
      LANG: 'C',
      CM_VERIFY_LOCK_ROOT: root,
      CM_RUN_LOCK_DIR: runLock,
      PRODUCT_BASE: product,
      CM_VERIFY_TEST_HANDOFF_DIR: pause,
      CM_VERIFY_TEST_KILL0_CMD: kill0Shim(),
      CM_T_DEAD_PIDS: DEAD_PIDS.join(' '),
    },
  };
}

export type Section = 'vr' | 'ml' | 'rl' | 'lib';
export const PRELUDE: Record<Section, string> = {
  vr: `eval "$(sed -n '/^# --- machine-wide gate lock/,/^# --- gate execution/p' "$CM_T_VR")"`,
  ml: '. "$CM_T_ML" || exit 3',
  rl: '. "$CM_T_RL" || exit 3',
  lib: '. "$CM_T_LIB" 2>/dev/null',
};

export interface Bash {
  child: ChildProcess;
  out: () => string;
  err: () => string;
  exited: Promise<number | null>;
  reached: (stage: string) => boolean;
  go: (stage: string) => void;
}

export function startBash(impl: Impl, p: Place, section: Section, body: string, env: Record<string, string> = {}): Bash {
  const tree = impl === 'head' ? HEAD : PRE;
  let out = '';
  let err = '';
  const child = spawn('/bin/bash', ['-c', `${PRELUDE[section]}\n${body}`], {
    env: { NODE_ENV: 'test', ...p.env, CM_T_VR: tree.vr, CM_T_ML: tree.ml, CM_T_RL: tree.rl, CM_T_LIB: tree.lib, ...env },
    cwd: p.tmp,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  child.stdout?.on('data', (d) => (out += String(d)));
  child.stderr?.on('data', (d) => (err += String(d)));
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  return {
    child,
    out: () => out,
    err: () => err,
    exited,
    reached: (stage) => fs.existsSync(path.join(p.pause, `${stage}.reached`)),
    go: (stage) => fs.writeFileSync(path.join(p.pause, `${stage}.go`), ''),
  };
}

export async function runBash(impl: Impl, p: Place, section: Section, body: string, env: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> {
  const b = startBash(impl, p, section, body, env);
  const code = await b.exited;
  return { code, out: b.out(), err: b.err() };
}

/** Polls until `cond` or the bash exited; true when cond held. */
export async function untilOr(b: Bash, cond: () => boolean, limitMs = 20000): Promise<boolean> {
  let done = false;
  void b.exited.then(() => (done = true));
  const end = Date.now() + limitMs;
  while (Date.now() < end) {
    if (cond()) return true;
    if (done) return cond();
    await new Promise((r) => setTimeout(r, 20));
  }
  return cond();
}

/**
 * #4956: the stage's signal file is there AND the bash's `KEY=…` line has arrived on stdout, up to its newline. The file
 * and the pipe are different roads, so the signal alone does not say that what was echoed before it has been read.
 */
export const reachedWith = (b: Bash, stage: string, key: string): boolean => b.reached(stage) && new RegExp(`^${key}=.*\\n`, 'm').test(b.out());

/** `untilOr` for reachedWith: for a row that reads `key` from stdout while the bash is still paused at `stage`. */
export const untilReached = (b: Bash, stage: string, key: string, limitMs?: number): Promise<boolean> => untilOr(b, () => reachedWith(b, stage, key), limitMs);

/** `KEY=value` lines of a bash's stdout. */
export const outVars = (out: string): Record<string, string> => {
  const vars: Record<string, string> = {};
  for (const line of out.split('\n')) {
    const m = /^([A-Za-z_0-9]+)=(.*)$/.exec(line);
    if (m) vars[m[1]] = m[2];
  }
  return vars;
};

/** The point an acquisition named unknown first (`machine-lock-unknown point=<p> …`), or null. */
export const namedPoint = (err: string): string | null => /machine-lock-unknown point=([a-z0-9-]+)/.exec(err)?.[1] ?? null;

export const G = (n: number): string => `g${String(n).padStart(12, '0')}`;
export const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
export const hash32 = (s: string): string => crypto.createHash('sha256').update(s).digest('hex').slice(0, 32);
export const real = (d: string): string => fs.realpathSync.native(d);
export const namedChain = (p: Place, name: string): string => path.join(p.root, `${name}.gen`);
export const byPathChain = (p: Place, lockPath: string): string => path.join(p.root, 'by-path', `${hash32(`${real(path.dirname(lockPath))}/${asciiLower(path.basename(lockPath))}`)}.gen`);

export interface GenView {
  name: string;
  owner: string | null;
  h: number;
  end: string | null;
}
export function gensAt(genDir: string): GenView[] {
  if (!fs.existsSync(genDir)) return [];
  return fs
    .readdirSync(genDir)
    .filter((n) => /^g\d{12}$/.test(n))
    .sort()
    .map((name) => {
      const dir = path.join(genDir, name);
      const read = (f: string): string | null => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : null);
      let h = 0;
      while (fs.existsSync(path.join(dir, `owner.h${h + 1}`))) h++;
      const end = read('end');
      return { name, owner: read('owner'), h, end: end === null ? null : end.trim().split(/\s+/)[0] };
    });
}
export const endOf = (genDir: string, n: number): string | null => gensAt(genDir).find((g) => g.name === G(n))?.end ?? null;
/** The generation whose owner names `token` (the record's token, JSON or kv), or null. A tomb is not a holding: its
 * token is its writer's (the recoverer's, §4.4), so a tomb never answers. */
export const genOfToken = (genDir: string, token: string): string | null =>
  gensAt(genDir).find(
    (g) =>
      g.owner !== null &&
      !g.owner.includes('"tomb":1') &&
      !g.owner.split('\n').includes('tomb=1') &&
      (g.owner.includes(`"token":"${token}"`) || g.owner.split('\n').includes(`token=${token}`)),
  )?.name ?? null;

export const jsonRec = (r: { pid: number; token: string; g?: number; tomb?: 1; pgid?: number; v?: number | null }): string =>
  `${JSON.stringify({ pid: r.pid, host: HOST, token: r.token, acquiredAt: Date.now(), ...(r.pgid ? { pgid: r.pgid } : {}), ...(r.v === null ? {} : { v: r.v ?? 1 }), ...(r.g ? { g: r.g } : {}), ...(r.tomb ? { tomb: 1 } : {}) })}\n`;
export const kvRec = (r: { pid: number; token: string; label: string; g?: number; extra?: string[] }): string =>
  [`pid=${r.pid}`, `host=${HOST}`, `token=${r.token}`, 'started_at=2026-01-01T00:00:00Z', 'v=1', `label=${r.label}`, ...(r.extra ?? []), ...(r.g ? [`g=${r.g}`] : [])].join('\n') + '\n';

export function mkGen(genDir: string, n: number, files: Record<string, string> = {}): string {
  const dir = path.join(genDir, G(n));
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
  return dir;
}
export function mkBeacon(lockPath: string, owner: string): void {
  fs.mkdirSync(lockPath, { recursive: true });
  fs.writeFileSync(path.join(lockPath, 'owner'), owner);
}
export const OLD = new Date('2020-01-01T00:00:00Z');

/**
 * A PATH of the commands the lock uses, without `drop` (each one a symlink to the machine's). #4559 PR-3c-1 (I-E1):
 * a command of `fakes` is that script instead (written executable; the env axes' fakes, lock-env-axes-4559-harness.ts).
 */
export function pathWithout(p: Place, drop: string[], fakes: Record<string, string> = {}): string {
  const bin = path.join(p.base, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const want = ['ls', 'mkdir', 'mv', 'cat', 'awk', 'date', 'hostname', 'rm', 'rmdir', 'sed', 'sort', 'grep', 'tr', 'ps', 'stat', 'find', 'tail', 'head', 'sleep', 'id', 'dirname', 'basename', 'touch', 'wc', 'cut', 'env', 'link', 'ln', 'realpath', 'shasum', 'sha256sum', 'perl', 'uname', 'kill', 'printf'];
  for (const [c, script] of Object.entries(fakes)) {
    if (drop.includes(c)) throw new Error(`pathWithout: ${c} is both dropped and faked`);
    fs.writeFileSync(path.join(bin, c), script, { mode: 0o755 });
  }
  for (const c of want) {
    if (drop.includes(c) || c in fakes) continue;
    for (const d of ['/bin', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin']) {
      const f = path.join(d, c);
      if (fs.existsSync(f)) {
        fs.symlinkSync(f, path.join(bin, c));
        break;
      }
    }
  }
  return bin;
}

/** I10: a group a row's bash started (`set -m; … &`) is the row's to stop — killed and reaped in afterEach with the rest. */
export function adoptGroup(pgid: number): void {
  if (Number.isInteger(pgid) && pgid > 1) groups.push(pgid);
}

/** A process group of its own that lives until afterEach (a gate's / a server's group). */
export function liveGroup(): number {
  const c = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' });
  children.push(c);
  if (typeof c.pid !== 'number') throw new Error('no group');
  groups.push(c.pid);
  return c.pid;
}


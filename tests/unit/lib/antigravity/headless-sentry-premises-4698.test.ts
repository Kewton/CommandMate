/**
 * The three premises S7 stands on (Issue #4698 t5, rca-4698-r2 §2-7, brief-4698-s15-t5 §2:
 * "S7 の前提 3 つを先に試験で確かめる"). Checked here with `/bin/sh`, this Node and a fake agy
 * (a shell script under `os.tmpdir()`): no real agy, nothing outside the temporary dir.
 *
 *  (i)   The sentry's shell ignores TERM / INT / HUP (`trap ""`), and a subshell that resets
 *        them (`trap -`) before `exec` hands the exec'd program the default disposition: the
 *        fake agy ends on SIGTERM, the sentry stays and exits only on its second line.
 *  (ii)  Node reaps a child and runs its `'exit'` in one synchronous callback: while
 *        `exitCode` and `signalCode` are null the number is still the child's (it is held,
 *        as a zombie at worst: `kill(pid, 0)` succeeds), and inside `'exit'` it is free.
 *        Source: `lib/internal/child_process.js` `this._handle.onexit` (read from this Node's
 *        embedded source, `process.binding('natives')`): it sets `signalCode`/`exitCode`
 *        and emits `'exit'` in the same function. The reap itself is libuv's (C, not on this
 *        machine): what is pinned here is the observation — JS held past the child's end
 *        sees a zombie and null codes, and no callback sees null codes with the number free.
 *  (iii) A process group's id is its leader's pid, and an active process's pid is unique
 *        (macOS intro(2) "DEFINITIONS": "Each active process in the system is uniquely
 *        identified by a non-negative integer called a process ID"; "Process Group … This is
 *        the process ID of the group leader"; fork(2): "The child process has a unique process
 *        ID"). So while the sentry P lives (unreaped), `-P` is the sentry's own group and no
 *        other group leader can be P. Observed: while the sentry lives `kill(-P, 0)` succeeds,
 *        and no process outside it carries pgid P. (POSIX.1-2017 XBD "Process ID Reuse"
 *        itself is not on this machine; S7 needs only the rule above.)
 *
 * @vitest-environment node
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let dir = '';
const started: ChildProcess[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-agy-premise-4698-'));
});

afterEach(() => {
  for (const child of started.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null || typeof child.pid !== 'number') continue;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function probe(target: number): true | string {
  try {
    process.kill(target, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? 'unknown';
  }
}

/** `pid pgid` of every process, from `/bin/ps` (its exit is checked). */
function processTable(): Array<{ pid: number; pgid: number }> {
  const text = execFileSync('/bin/ps', ['-A', '-o', 'pid=,pgid='], { encoding: 'utf8' });
  return text
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter((cols) => cols.length === 2 && Number.isInteger(cols[0]) && Number.isInteger(cols[1]))
    .map(([pid, pgid]) => ({ pid, pgid }));
}

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (check()) return true;
    await sleep(20);
  }
  return check();
}

/** A fake agy: writes its pid to `<dir>/agy.pid`, then loops until a signal ends it. */
function writeFakeAgy(): string {
  const file = path.join(dir, 'agy');
  fs.writeFileSync(file, `#!/bin/sh\necho $$ > "${path.join(dir, 'agy.pid')}"\nwhile :; do sleep 0.05; done\n`, { mode: 0o755 });
  return file;
}

/** The sentry's shape under test (rca §2-3): the shell ignores, the subshell resets and execs agy. */
const PREMISE_SENTRY = 'trap "" TERM INT HUP; read _ || exit 0; ( trap - TERM INT HUP; exec "$0" "$@" </dev/null ); rc=$?; read _; exit $rc';

describe('(i) trap: the exec\'d agy gets the default disposition, the sentry ignores', () => {
  it('SIGTERM to the group ends the fake agy (143); the sentry stays until its second line', async () => {
    const agy = writeFakeAgy();
    const sentry = spawn('/bin/sh', ['-c', PREMISE_SENTRY, agy, '-p', 'x'], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
    started.push(sentry);
    const pid = sentry.pid as number;
    sentry.stdin?.write('go\n');
    const pidFile = path.join(dir, 'agy.pid');
    expect(await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '', 5_000)).toBe(true);
    const agyPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(agyPid).not.toBe(pid);
    expect(processTable().find((row) => row.pid === agyPid)?.pgid).toBe(pid);

    process.kill(-pid, 'SIGTERM');
    expect(await until(() => probe(agyPid) !== true, 5_000)).toBe(true);
    await sleep(200);
    expect({ exitCode: sentry.exitCode, signalCode: sentry.signalCode }).toEqual({ exitCode: null, signalCode: null });
    expect(probe(-pid)).toBe(true);

    const exited = new Promise<number | null>((resolve) => sentry.once('exit', (code) => resolve(code)));
    sentry.stdin?.end('go\n');
    expect(await exited).toBe(143);
  });
});

describe('(ii) Node: the reap and \'exit\' are one callback', () => {
  it('JS held past the child\'s end: codes null, the number held (zombie); inside \'exit\' it is free', async () => {
    const child = spawn('/bin/sh', ['-c', 'exit 7'], { detached: true, stdio: 'ignore' });
    started.push(child);
    const pid = child.pid as number;
    const held = performance.now() + 500;
    while (performance.now() < held) {
      // hold the event loop: nothing of Node's runs, so nothing reaps
    }
    expect({ exitCode: child.exitCode, signalCode: child.signalCode }).toEqual({ exitCode: null, signalCode: null });
    expect(probe(pid)).toBe(true);
    expect(execFileSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim()).toMatch(/^Z/);
    const inExit = await new Promise<{ code: number | null; probe: true | string }>((resolve) =>
      child.once('exit', () => resolve({ code: child.exitCode, probe: probe(pid) })),
    );
    expect(inExit).toEqual({ code: 7, probe: 'ESRCH' });
  });

  it('over 100 children, no callback sees null codes with the number already free', async () => {
    const children = Array.from({ length: 100 }, () => spawn('/bin/sh', ['-c', 'exit 0'], { detached: true, stdio: 'ignore' }));
    started.push(...children);
    let checks = 0;
    let freed = 0;
    await new Promise<void>((resolve) => {
      const tick = (): void => {
        for (const child of children) {
          if (child.exitCode !== null || child.signalCode !== null) continue;
          checks += 1;
          if (probe(child.pid as number) !== true) freed += 1;
        }
        if (children.every((child) => child.exitCode !== null || child.signalCode !== null)) resolve();
        else setImmediate(tick);
      };
      tick();
    });
    expect(checks).toBeGreaterThan(0);
    expect(freed).toBe(0);
  });
});

describe('(iii) while the sentry lives, -P is its own group', () => {
  it('kill(-P, 0) succeeds and no process outside the sentry\'s group carries pgid P', async () => {
    const agy = writeFakeAgy();
    const sentry = spawn('/bin/sh', ['-c', PREMISE_SENTRY, agy, '-p', 'x'], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
    started.push(sentry);
    const pid = sentry.pid as number;
    // Many short processes meanwhile: none of them may lead a group numbered P.
    const others = Array.from({ length: 50 }, () => spawn('/bin/sh', ['-c', 'exit 0'], { detached: true, stdio: 'ignore' }));
    started.push(...others);
    expect(others.map((child) => child.pid)).not.toContain(pid);
    expect(probe(-pid)).toBe(true);
    const members = processTable().filter((row) => row.pgid === pid);
    expect(members.map((row) => row.pid)).toContain(pid);
    expect(members.every((row) => row.pid === pid || others.every((child) => child.pid !== row.pid))).toBe(true);
    sentry.stdin?.end();
    await new Promise<void>((resolve) => sentry.once('exit', () => resolve()));
  });
});

/**
 * t6 (opus r3 P3): (i) with the SHIPPED script, and an agy that does not install a handler of its
 * own (a `/bin/sh` loop of `sleep`, no `trap`): an ignored TERM would be inherited and the loop would
 * outlive the TERM. The status on fd 3 is 143 (128 + TERM) before any KILL.
 */
describe('(i) with the shipped AGY_HEADLESS_SENTRY_SCRIPT (opus r3 P3)', () => {
  it('a trap-less agy (sleep loop) ends on the group\'s SIGTERM: fd 3 says 143, no KILL sent', async () => {
    const { AGY_HEADLESS_SENTRY_SCRIPT, AGY_HEADLESS_SENTRY_SHELL } = await import('@/lib/antigravity/headless-run');
    const agy = path.join(dir, 'agy-sleeps');
    fs.writeFileSync(agy, '#!/bin/sh\nwhile :; do sleep 1; done\n', { mode: 0o755 });
    const child = spawn(AGY_HEADLESS_SENTRY_SHELL, ['-c', AGY_HEADLESS_SENTRY_SCRIPT, agy, '-p', 'x'], {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore', 'pipe'],
    });
    started.push(child);
    let status = '';
    const statusDone = new Promise<void>((resolve) => {
      const fd3 = child.stdio[3] as NodeJS.ReadableStream;
      fd3.on('data', (chunk: Buffer) => {
        status += chunk.toString('utf8');
      });
      fd3.on('end', () => resolve());
      fd3.on('error', () => resolve());
    });
    child.stdin?.write('go\n');
    await sleep(300);
    process.kill(-(child.pid as number), 'SIGTERM');
    const outcome = await Promise.race([statusDone.then(() => 'ended'), sleep(3_000).then(() => 'hung')]);
    expect(outcome).toBe('ended');
    expect(status.trim()).toBe('143');
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
  });
});

/**
 * t6 (opus r3 P3): the stop reads the group with `/usr/bin/pgrep` and the brood rows with `/bin/ps`
 * (procps on Linux). A runner without them would turn rows red for another reason: say it plainly.
 */
describe('the tools the stop and the rows read (opus r3 P3: procps on Linux)', () => {
  it.each([
    ['/usr/bin/pgrep', ['-f', 'node']],
    ['/bin/ps', ['-o', 'pid=', '-p', String(process.pid)]],
  ])('%s is there and answers', (tool, args) => {
    expect(fs.existsSync(tool), `${tool} is missing: install procps (Linux) — the headless stop and these rows read it`).toBe(true);
    expect(execFileSync(tool, args, { encoding: 'utf8' }).trim().length, `${tool} answered nothing`).toBeGreaterThan(0);
  });
});

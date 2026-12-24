/**
 * Issue #4631: the wait for the heavy runs (vitest / next build / precheck.mjs / verify-run.sh) lives in
 * scripts/orchestrate/heavy-runs.mjs instead of a line copied into requests, and the tools that start a
 * heavy run inside (wait-verify, precheck, merge-pr, merge-train) wait for it themselves.
 *
 * ## Range (I3): the wait is not a lock
 * Two waiters that both read zero both start — the same window v4 (the copied line) leaves. Nothing here
 * proves or asks for mutual exclusion; the machine lock `cpu.heavy` (resource-sem, precheck's heavy
 * steps) is unchanged and not exercised. What is fixed:
 *   表 A — which rows of a `ps -axo pid=,ppid=,comm=,args=` table count (I1 / I2, the three S12 mistakes);
 *   表 B — each tool waits before it starts the heavy run (the four overlaps of S12), and a `main` called
 *          without `waitHeavy` waits for nothing (I6) and keeps its exit code and record (I4);
 *   表 C — the `count` / `wait` entry, with the process table and the sleep faked.
 *
 * No real `ps` is read and nothing sleeps: inside vitest the sibling workers are `node …vitest…` rows, so a
 * real wait would never end. The fixture (tests/fixtures/heavy-runs-4631/) is a copy with dummy paths.
 * The run records, worktrees and git repositories are under os.tmpdir() and removed after each test.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NO_WAIT_ENV, toolChildEnv } from '@tests/helpers/orchestrate-tool-child';
import { appendRecord, readRecords } from '../../../../scripts/orchestrate/run-log.mjs';
import { main as waitVerifyMain, parseArgs as waitVerifyArgs } from '../../../../scripts/orchestrate/wait-verify.mjs';
import { parseArgs as launchWorkerArgs } from '../../../../scripts/orchestrate/launch-worker.mjs';
import { HEAVY_TEST_FILES, main as precheckMain } from '../../../../scripts/orchestrate/precheck.mjs';
import { LAST_REQUIRED_CHECKS, main as mergePrMain } from '../../../../scripts/orchestrate/merge-pr.mjs';
import { main as mergeTrainMain } from '../../../../scripts/orchestrate/merge-train.mjs';
import { HEAD_A, fakeGit, openPr } from './pr-fake';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const FIXTURE = path.join(REPO_ROOT, 'tests/fixtures/heavy-runs-4631/ps-table-a.txt');

type Run = { pid: number; args: string };
type PsRead = { ok: boolean; text: string; detail?: string };
interface HeavyModule {
  heavyRuns: (psText: string, options?: { selfPid?: number | null; precheckPeers?: boolean }) => Run[];
  waitForNoHeavy: (deps: {
    readPs: () => PsRead;
    sleep: (ms: number) => void;
    now: () => number;
    error: (line: string) => void;
    selfPid?: number | null;
    precheckPeers?: boolean;
  }) => { waitedMs: number; reads: number; unreadable: string | null };
  main: (
    argv: string[],
    deps?: { readPs?: () => PsRead; sleep?: (ms: number) => void; now?: () => number; selfPid?: number | null; log?: (l: string) => void; error?: (l: string) => void }
  ) => number;
  heavyWaiter: (options?: { label?: string; error?: (line: string) => void; precheckPeers?: boolean }) => () => { waitedMs: number; reads: number; unreadable: string | null };
  POLL_MS: number;
  NOTICE_MS: number;
  PS_ARGS: string[];
}

// Dynamic: before the script exists every test of 表 A and 表 C fails on its own (not the file at load).
const HEAVY_PATH = '../../../../scripts/orchestrate/heavy-runs.mjs';
const loadHeavy = async (): Promise<HeavyModule> => (await import(/* @vite-ignore */ HEAVY_PATH)) as HeavyModule;

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-heavy-runs-4631-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 表 A: which rows count
// ---------------------------------------------------------------------------

/** The waiting process of the fixture: a precheck under a precheck under merge-pr's inner and outer node. */
const SELF = 603;

const TABLE_A: { pid: number; count: boolean; why: string }[] = [
  { pid: 700, count: true, why: 'node の vitest の main' },
  { pid: 701, count: true, why: 'node の vitest の worker（forks の args）' },
  { pid: 702, count: true, why: 'comm がパスの node（basename で照合）の vitest の worker' },
  { pid: 710, count: true, why: 'node の next build' },
  { pid: 720, count: true, why: '他人の node precheck.mjs' },
  { pid: 730, count: true, why: 'bash の verify-run.sh' },
  { pid: 1, count: false, why: 'launchd' },
  { pid: 500, count: false, why: '端末の zsh' },
  { pid: 600, count: false, why: '祖先の node merge-pr.mjs（外側）' },
  { pid: 601, count: false, why: '祖先の node merge-pr.mjs（内側）' },
  { pid: 602, count: false, why: '祖先（ppid の鎖）の node precheck.mjs' },
  { pid: SELF, count: false, why: '自分の pid（node precheck.mjs が自分の args の precheck.mjs で自分を待たない）' },
  { pid: 800, count: false, why: "誤り 1: zsh で until ! pgrep -f 'vitest|next build' を走らせている行" },
  { pid: 801, count: false, why: 'zsh で v4 の 1 行そのもの（args に vitest・precheck.mjs・verify-run.sh）' },
  { pid: 802, count: false, why: '誤り 2: grep -q 走行中 の行（順番表の文字）' },
  { pid: 803, count: false, why: '誤り 3: node の wait-verify.mjs（返しを待つだけ）' },
  { pid: 804, count: false, why: 'comm が node でない vitest の文字（less vitest.log）' },
  { pid: 805, count: false, why: 'sh の -c で verify-run.sh の文字を含む行' },
  { pid: 806, count: false, why: 'bash の -c の vitest（bash は verify-run.sh だけが重い）' },
  { pid: 807, count: false, why: 'pgrep の行' },
  { pid: 808, count: false, why: 'ps の行（読み手）' },
];

describe('表 A: the rows of a process table that count (I1 / I2)', () => {
  const text = () => fs.readFileSync(FIXTURE, 'utf8');

  it('the table covers every row of the fixture once', () => {
    const pids = text()
      .split('\n')
      .map((l) => /^\s*(\d+)\s/.exec(l)?.[1])
      .filter(Boolean)
      .map(Number);
    expect(pids.sort((a, b) => a - b)).toEqual(TABLE_A.map((r) => r.pid).sort((a, b) => a - b));
  });

  it.each(TABLE_A)('pid $pid counted=$count — $why', async ({ pid, count }) => {
    const { heavyRuns } = await loadHeavy();
    const counted = heavyRuns(text(), { selfPid: SELF }).map((r) => r.pid);
    expect(counted.includes(pid)).toBe(count);
  });

  it('returns the pid and the args of each counted row, in table order', async () => {
    const { heavyRuns } = await loadHeavy();
    const runs = heavyRuns(text(), { selfPid: SELF });
    expect(runs.map((r) => r.pid)).toEqual([700, 701, 702, 710, 720, 730]);
    expect(runs[0]).toEqual({ pid: 700, args: 'node /work/b/node_modules/.bin/vitest run tests/unit/scripts/orchestrate' });
  });

  it('without a selfPid the waiting precheck and its precheck ancestor count (the lineage is what leaves them out)', async () => {
    const { heavyRuns } = await loadHeavy();
    const counted = heavyRuns(text()).map((r) => r.pid);
    expect(counted).toContain(SELF);
    expect(counted).toContain(602);
  });

  it("a precheck's own wait counts another precheck only through its vitest child (two waiting prechecks do not wait for each other)", async () => {
    const { heavyRuns } = await loadHeavy();
    const a = '  10     1 node node /w/a/scripts/orchestrate/precheck.mjs --issue 1\n';
    const b = '  20     1 node node /w/b/scripts/orchestrate/precheck.mjs --issue 2\n';
    // Both before their first vitest: each reads zero, as two v4 lines both reading zero (I3).
    expect(heavyRuns(a + b, { selfPid: 10, precheckPeers: false })).toEqual([]);
    expect(heavyRuns(a + b, { selfPid: 20, precheckPeers: false })).toEqual([]);
    // B's vitest child still counts for A, and a vitest naming precheck.mjs is still a vitest.
    const child = '  21    20 node node /w/b/node_modules/.bin/vitest related --run scripts/orchestrate/precheck.mjs\n';
    expect(heavyRuns(a + b + child, { selfPid: 10, precheckPeers: false }).map((r) => r.pid)).toEqual([21]);
    // Every other waiter (a shell's `wait`, wait-verify, merge-pr, merge-train) counts B itself, as v4 does.
    expect(heavyRuns(a + b, { selfPid: 10 }).map((r) => r.pid)).toEqual([20]);
  });
});

// ---------------------------------------------------------------------------
// 表 C: the entry
// ---------------------------------------------------------------------------

const BUSY = '  700     1 node node /work/b/node_modules/.bin/vitest run\n  900     1 /bin/zsh zsh\n';
const IDLE = '  900     1 /bin/zsh zsh\n';

/** A process table that answers `texts` in turn (the last repeats), and a clock the fake sleep moves. */
function fakeMachine(texts: (string | null)[]) {
  let reads = 0;
  let clock = 1_000_000;
  const sleeps: number[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const deps = {
    readPs: (): PsRead => {
      const text = texts[Math.min(reads, texts.length - 1)];
      reads += 1;
      return text === null ? { ok: false, text: '', detail: 'exit 1: ps: no' } : { ok: true, text };
    },
    sleep: (ms: number) => {
      sleeps.push(ms);
      if (sleeps.length > 10_000) throw new Error('the wait did not end');
      clock += ms;
    },
    now: () => clock,
    selfPid: 900,
    log: (l: string) => out.push(l),
    error: (l: string) => err.push(l),
  };
  return { deps, sleeps, out, err, reads: () => reads };
}

describe('表 C: the count / wait entry', () => {
  it('reads ps with pid, ppid, comm and args, polls every 15 s and speaks every 5 min', async () => {
    const h = await loadHeavy();
    expect(h.PS_ARGS).toEqual(['-axo', 'pid=,ppid=,comm=,args=']);
    expect(h.POLL_MS).toBe(15_000);
    expect(h.NOTICE_MS).toBe(300_000);
  });

  it('count: exit 0 with no line when none runs', async () => {
    const { main } = await loadHeavy();
    const m = fakeMachine([IDLE]);
    expect(main(['count'], m.deps)).toBe(0);
    expect(m.out).toEqual([]);
  });

  it('count: exit 1 with one `<pid> <args>` line per run', async () => {
    const { main } = await loadHeavy();
    const m = fakeMachine([BUSY]);
    expect(main(['count'], m.deps)).toBe(1);
    expect(m.out).toEqual(['700 node /work/b/node_modules/.bin/vitest run']);
  });

  it('wait: returns at once when none runs (no sleep, nothing on stderr)', async () => {
    const { main } = await loadHeavy();
    const m = fakeMachine([IDLE]);
    expect(main(['wait'], m.deps)).toBe(0);
    expect(m.sleeps).toEqual([]);
    expect(m.err).toEqual([]);
    expect(m.reads()).toBe(1);
  });

  it('wait: returns when the second read finds none, after one 15 s sleep, and says what it waited for', async () => {
    const { main } = await loadHeavy();
    const m = fakeMachine([BUSY, IDLE]);
    expect(main(['wait'], m.deps)).toBe(0);
    expect(m.sleeps).toEqual([15_000]);
    expect(m.reads()).toBe(2);
    expect(m.err).toHaveLength(1);
    expect(m.err[0]).toContain('1 heavy run(s): 700 node /work/b/node_modules/.bin/vitest run');
  });

  it('wait: the stderr line names the pid and the whole args of every run it waits for (what to look at to stop it)', async () => {
    const { main } = await loadHeavy();
    const two = `${BUSY}  730     1 bash bash /w/scripts/verify-run.sh --gates unit --extra a b c\n`;
    const m = fakeMachine([two, IDLE]);
    expect(main(['wait'], m.deps)).toBe(0);
    expect(m.err).toHaveLength(1);
    expect(m.err[0]).toContain('2 heavy run(s): 700 node /work/b/node_modules/.bin/vitest run | 730 bash /w/scripts/verify-run.sh --gates unit --extra a b c');
  });

  it('wait: one stderr line at the start and then every 5 min, no default limit', async () => {
    const { main } = await loadHeavy();
    // 41 busy reads: 40 sleeps of 15 s = 10 min, then none.
    const m = fakeMachine([...Array.from({ length: 41 }, () => BUSY), IDLE]);
    expect(main(['wait'], m.deps)).toBe(0);
    expect(m.sleeps).toHaveLength(41);
    expect(m.err.map((l) => /waiting (\d+)s/.exec(l)?.[1])).toEqual(['0', '300', '600']);
  });

  it('wait: an unreadable table ends the wait (exit 2, said on stderr) instead of hanging the caller', async () => {
    const { main, waitForNoHeavy } = await loadHeavy();
    const m = fakeMachine([null]);
    expect(main(['wait'], m.deps)).toBe(2);
    expect(m.err.join('\n')).toContain('could not be read');
    const again = fakeMachine([BUSY, null]);
    expect(waitForNoHeavy({ ...again.deps }).unreadable).toBe('exit 1: ps: no');
  });

  it('usage and a main without a process reader: exit 2, nothing read (I6)', async () => {
    const { main } = await loadHeavy();
    const err: string[] = [];
    expect(main([], { error: (l) => err.push(l) })).toBe(2);
    expect(main(['count', 'x'], { error: (l) => err.push(l) })).toBe(2);
    expect(main(['count'], { error: (l) => err.push(l) })).toBe(2);
    expect(main(['wait'], { readPs: () => ({ ok: true, text: BUSY }), error: (l) => err.push(l) })).toBe(2);
    expect(err).toHaveLength(4);
  });

  it('the self pid and its ancestors are left out of count', async () => {
    const { main } = await loadHeavy();
    const m = fakeMachine(['  700     1 node node /w/node_modules/.bin/vitest run\n  710   700 node node /w/x.mjs\n']);
    expect(main(['count'], { ...m.deps, selfPid: 710 })).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 表 B: each tool waits before the heavy run it starts
// ---------------------------------------------------------------------------

/** merge-pr, merge-train and wait-verify take all their waits from resource-budget.mjs entryWaits, once, in their entry (#4934 S1b). */
function expectEntryWaits(file: string) {
  const text = fs.readFileSync(path.join(REPO_ROOT, 'scripts/orchestrate', file), 'utf8');
  const at = text.lastIndexOf('\nif (isMain)');
  expect(at).toBeGreaterThan(0);
  expect(text.slice(0, at)).not.toMatch(/\b(?:entryWaits|budgetedOuterWait|heavyWaiter)\(/);
  const entry = text.slice(at);
  expect(entry.match(/\bentryWaits\([^)]*\)/g)).toEqual([`entryWaits('${file.replace('.mjs', '')}')`]);
  // Its answer is spread into the one call of `main`, last: neither dropped nor overwritten behind it.
  expect(entry.match(/\bmain\(/g)).toHaveLength(1);
  expect(entry).toMatch(/\bmain\(process\.argv\.slice\(2\), \{ (?:[^{}]*, )?\.\.\.entryWaits\('[\w-]+'\) \}\)/);
  expect(entry).not.toContain('heavyWaiter(');
}

describe('表 B: the real wait is given only by each entry (I6)', () => {
  it.each(['wait-verify.mjs', 'precheck.mjs', 'merge-pr.mjs', 'merge-train.mjs'])('%s passes heavyWaiter only inside `if (isMain)`', (file) => {
    if (file !== 'precheck.mjs') return expectEntryWaits(file);
    const text = fs.readFileSync(path.join(REPO_ROOT, 'scripts/orchestrate', file), 'utf8');
    const entry = text.lastIndexOf('\nif (isMain)');
    expect(entry).toBeGreaterThan(0);
    const calls = [...text.matchAll(/(?:heavyWaiter|budgetedOuterWait)\(/g)].map((m) => m.index ?? -1);
    expect(calls.length).toBeGreaterThan(0);
    for (const at of calls) expect(at).toBeGreaterThan(entry);
  });
});

describe("表 B: only precheck's entry leaves the other prechecks out of its wait (precheckPeers: false)", () => {
  // precheck waits before every heavy step, while it is itself a `node … precheck.mjs` row: counting the
  // other prechecks would make two of them wait for each other for ever. The other three tools are never
  // counted while they wait, and count a precheck as v4 does.
  const ENTRY_PEERS: { file: string; peersOff: boolean }[] = [
    { file: 'precheck.mjs', peersOff: true },
    { file: 'wait-verify.mjs', peersOff: false },
    { file: 'merge-pr.mjs', peersOff: false },
    { file: 'merge-train.mjs', peersOff: false },
  ];
  it.each(ENTRY_PEERS)('$file: precheckPeers: false given by its entry = $peersOff', ({ file, peersOff }) => {
    if (!peersOff) return expectEntryWaits(file);
    const text = fs.readFileSync(path.join(REPO_ROOT, 'scripts/orchestrate', file), 'utf8');
    const entry = text.slice(text.lastIndexOf('\nif (isMain)'));
    const waiters = [...entry.matchAll(/(?:heavyWaiter|budgetedOuterWait)\(\{([^}]*)\}\)/g)].map((m) => m[1]);
    expect(waiters.length).toBeGreaterThan(0);
    for (const options of waiters) {
      expect(/\bprecheckPeers:\s*false\b/.test(options)).toBe(peersOff);
      if (!peersOff) expect(options).not.toContain('precheckPeers');
    }
  });

  // #4934: the precheck merge-pr / merge-train run inside waits as precheck does (its peers by their vitest
  // child only), and to a deadline; what that wait counts is W9 and W10 of resource-budget-4934.test.ts. The wait each of
  // the two makes itself, before that precheck, is the row above.
  it.each(['merge-pr', 'merge-train'])("%s.mjs: its entry gives the inner precheck precheck's own step wait", (tool) => {
    expectEntryWaits(`${tool}.mjs`);
  });
});

// --- wait-verify ------------------------------------------------------------

const PASS_LOG = ['Completed: wt-1 (basis=hook_stop)', 'Verifying: wt-1 (run 12)', 'GATE lint PASS (exit=0, 1.0s)', 'RESULT passed', ''].join('\n');
const T0 = Date.UTC(2026, 10, 27, 1, 0);
const iso = (minute: number) => new Date(T0 + minute * 60_000).toISOString();

const BUSY_VERIFY_LOG = "Error: A verification run is already in progress for 'wt-1' (run 11). Wait for it to finish, then retry.\n";
/** Gates with the `[timing]` marker, so the record carries queueSec / mutexSec / runSec. */
const TIMED_GATES = [
  { gateId: 'lint', status: 'passed', exitCode: 0, durationMs: 40_000, logTail: '[timing] queue=4.0s mutex=0.0s run=40.0s' },
  { gateId: 'unit-related', status: 'passed', exitCode: 0, durationMs: 600_000, logTail: 'ok\n[timing] queue=30.0s mutex=120.0s run=600.0s' },
];

/**
 * commandmatedev and git faked; the verification run started at 01:05, the last commit at `commitMinute`.
 * `busyFirst`: the first verify finds another run of the worktree going (exit 99), which then ends.
 * `waitMs`: what the fake wait moves the clock by.
 */
function waitVerifyHarness({ commitMinute = 3, withWait = true, busyFirst = false, waitMs = 0 } = {}) {
  const events: string[] = [];
  let clock = T0;
  let verifies = 0;
  const worktree = path.join(tmp, 'wt');
  fs.mkdirSync(worktree, { recursive: true });
  const ok = (stdout: string) => ({ status: 0, stdout, stderr: '' });
  const deps = {
    spawnToLog: (_command: string, args: string[], { logFile }: { logFile: string }) => {
      events.push(args[0]);
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      if (args[0] === 'verify' && busyFirst && verifies++ === 0) {
        fs.writeFileSync(logFile, BUSY_VERIFY_LOG);
        return 99;
      }
      fs.writeFileSync(logFile, PASS_LOG);
      clock += 600_000;
      return 0;
    },
    run: (command: string, args: string[]) => {
      if (command === 'git') {
        const sub = args.slice(2);
        if (sub[0] === 'rev-parse') return ok(`${HEAD_A}\n`);
        if (sub[0] === 'status') return ok('');
        if (sub[0] === 'log') return ok(`${iso(commitMinute)}\n`);
        throw new Error(`unexpected git ${sub.join(' ')}`);
      }
      if (args[0] === 'task' && args[1] === 'list') return ok('[]');
      if (args[0] === 'task' && args[1] === 'show') {
        if (args[2] === 't-1') {
          return ok(JSON.stringify({ task: { id: 't-1', contract: {} }, lastVerificationRun: null }));
        }
        return { status: 1, stdout: '', stderr: 'not found' };
      }
      if (args[0] === 'verify' && args[1] === 'show') return ok(JSON.stringify({ run: { id: Number(args[2]), worktreeId: 'wt-1', status: 'passed', startedAt: iso(5), gates: TIMED_GATES } }));
      if (args[0] === 'verify' && args[1] === 'history') return ok(JSON.stringify([{ id: 12, startedAt: iso(5) }]));
      if (args[0] === 'capture' && args.includes('--json')) return ok(JSON.stringify({ lastStopEventAt: T0 + 4 * 60_000, autoYes: { enabled: false } }));
      if (args[0] === 'auto-yes') return ok('');
      throw new Error(`unexpected ${command} ${args.join(' ')}`);
    },
    resolveTarget: (_wt: string, selector: string) => ({ instanceId: selector }),
    sleep: (ms: number) => {
      clock += ms;
    },
    now: () => new Date(clock),
    home: tmp,
    log: () => {},
    error: () => {},
    ...(withWait
      ? {
          waitHeavy: () => {
            events.push('heavy');
            clock += waitMs;
          },
        }
      : {}),
  };
  const runDir = path.join(tmp, 'runs', '2026-11-27');
  const argv = (...extra: string[]) => [
    '--run-dir', runDir, '--issues', '4631', '--issue', '4631', '--wt', 'wt-1', '--worktree', worktree, '--instance', 'claude', '--task', 't-1', ...extra,
  ];
  const record = () => readRecords(runDir, '4631').records.filter((r: { stage: string }) => r.stage === 'verify').at(-1);
  return { deps, events, argv, record };
}

describe('表 B: wait-verify waits before every verify it starts (重なり: wait-verify が待たずに verify を始めた)', () => {
  it('the first verify — positive control: without the wait the order has no heavy before verify', () => {
    const h = waitVerifyHarness();
    expect(waitVerifyMain(h.argv(), h.deps)).toBe(0);
    expect(h.events).toEqual(['wait', 'heavy', 'verify']);
  });

  it('the re-verification after a commit landed during the first (reverify)', () => {
    const h = waitVerifyHarness({ commitMinute: 6 });
    expect(waitVerifyMain(h.argv(), h.deps)).toBe(0);
    expect(h.events).toEqual(['wait', 'heavy', 'verify', 'heavy', 'verify']);
  });

  it.each([['--after-reinstruct'], ['--reverify']])('the verify after a re-instruction (%s)', (flag) => {
    const h = waitVerifyHarness();
    expect(waitVerifyMain(h.argv(flag), h.deps)).toBe(0);
    expect(h.events).toEqual(['wait', 'heavy', 'verify']);
  });

  it('the retry after another run of the worktree kept the first from starting (busy, attempt 2)', () => {
    const h = waitVerifyHarness({ busyFirst: true });
    expect(waitVerifyMain(h.argv(), h.deps)).toBe(0);
    expect(h.events).toEqual(['wait', 'heavy', 'verify', 'heavy', 'verify']);
  });

  it('I4: a wait of 600 s adds 600 to durationSec only; queueSec / mutexSec / runSec and the result stay', () => {
    // The two harnesses share one run dir: each record is read right after its own run.
    const plain = waitVerifyHarness();
    expect(waitVerifyMain(plain.argv(), plain.deps)).toBe(0);
    const a = plain.record();
    const waited = waitVerifyHarness({ waitMs: 600_000 });
    expect(waitVerifyMain(waited.argv(), waited.deps)).toBe(0);
    const b = waited.record();
    expect(a.queueSec).toBe(34);
    expect(b.durationSec).toBe(a.durationSec + 600);
    expect({ result: b.result, queueSec: b.queueSec, mutexSec: b.mutexSec, runSec: b.runSec }).toEqual({
      result: a.result, queueSec: a.queueSec, mutexSec: a.mutexSec, runSec: a.runSec,
    });
  });

  it('negative control (I4 / I6): main without waitHeavy waits for nothing and records the same result', () => {
    const plain = waitVerifyHarness({ withWait: false });
    expect(waitVerifyMain(plain.argv(), plain.deps)).toBe(0);
    expect(plain.events).toEqual(['wait', 'verify']);
    const a = plain.record();
    const waited = waitVerifyHarness();
    expect(waitVerifyMain(waited.argv(), waited.deps)).toBe(0);
    const b = waited.record();
    expect(b.result).toBe(a.result);
    expect(b.durationSec).toBe(a.durationSec);
  });
});

// --- precheck ---------------------------------------------------------------

const manyTests = Array.from({ length: HEAVY_TEST_FILES }, (_, i) => `tests/unit/many/t${i}.test.ts`);

/**
 * precheck with git, the steps and cpu.heavy faked. `relatedTests`: estimateRelatedTests' count (50 on makes
 * `related` a wide step). `lockWaitMs`: what the fake lock says it waited. `waitMs`: what the fake wait moves
 * the clock by. `waitHeavy`: a wait of the test's own instead of the recording one.
 */
function precheckHarness({
  changed = ['scripts/orchestrate/precheck.mjs'],
  naming = [] as string[],
  withWait = true,
  relatedTests = 0,
  lockWaitMs = 0,
  waitMs = 0,
  waitHeavy = null as null | ((events: string[]) => void),
} = {}) {
  const events: string[] = [];
  let clock = T0;
  // Each harness its own home and run dir: a second precheck at the same HEAD would otherwise find the first's record.
  const own = fs.mkdtempSync(path.join(tmp, 'precheck-'));
  const deps = {
    run: (command: string, args: string[]) => {
      if (command === 'git') {
        const sub = args.slice(2);
        if (sub[0] === 'rev-parse') return { status: 0, stdout: `${HEAD_A}\n`, stderr: '' };
        if (sub[0] === 'status') return { status: 0, stdout: '', stderr: '' };
        if (sub.includes('--diff-filter=ACMR')) return { status: 0, stdout: changed.join('\n'), stderr: '' };
        if (sub.includes('--diff-filter=D')) return { status: 0, stdout: '', stderr: '' };
        if (sub.includes('--unified=0')) return { status: 0, stdout: '', stderr: '' };
        if (sub[0] === 'log' && sub.includes('--first-parent')) return { status: 0, stdout: `${HEAD_A} ${'f'.repeat(40)}\n`, stderr: '' };
        if (sub[0] === 'diff-tree') return { status: 0, stdout: `${changed[0]}\n`, stderr: '' };
        // The table's read layer (#4664 PR-2b α): no marker in HEAD, the changes as NUL pairs, no history.
        if (sub[0] === 'ls-tree') return { status: 0, stdout: '', stderr: '' };
        if (sub.includes('-z') && sub.includes('--name-status')) return { status: 0, stdout: changed.map((file) => `M\0${file}\0`).join(''), stderr: '' };
        if (sub[0] === 'rev-list' && sub.includes('--parents')) return { status: 0, stdout: '', stderr: '' };
        throw new Error(`unexpected git ${sub.join(' ')}`);
      }
      events.push(`run ${command} ${args.slice(0, 2).join(' ')}`);
      return { status: 0, stdout: '', stderr: '' };
    },
    findTestsNaming: () => naming,
    estimateRelatedTests: () => relatedTests,
    acquireHeavyLock: () => {
      events.push('lock');
      return { acquired: true, waitedMs: lockWaitMs, heldBy: null, release: () => {} };
    },
    home: own,
    now: () => new Date(clock),
    log: () => {},
    error: (line: string) => events.push(`error ${line}`),
    ...(withWait
      ? {
          waitHeavy: () => {
            if (waitHeavy) return waitHeavy(events);
            events.push('heavy');
            clock += waitMs;
          },
        }
      : {}),
  };
  const runDir = path.join(own, 'runs', '2026-11-27');
  const argv = (...extra: string[]) => ['--run-dir', runDir, '--issues', '4631', '--issue', '4631', '--worktree', path.join(tmp, 'wt'), ...extra];
  const record = () => readRecords(runDir, '4631').records.filter((r: { stage: string }) => r.stage === 'precheck').at(-1);
  return { deps, events, argv, record };
}

const startsHeavy = (e: string) => e.startsWith('run npx vitest') || e === 'run npm run build';

/** Each heavy step (vitest / `npm run build`) has the wait right before it, and no wait stands elsewhere. */
function expectWaitBeforeEachHeavy(events: string[]) {
  const heavySteps = events.filter(startsHeavy);
  expect(heavySteps.length).toBeGreaterThan(0);
  expect(events.filter((e) => e === 'heavy')).toHaveLength(heavySteps.length);
  events.forEach((e, i) => {
    if (e === 'heavy') expect(events.slice(i + 1).find((n) => n !== 'lock')).toSatisfy(startsHeavy);
  });
}

describe('表 B: precheck waits before each vitest / next build step it starts (重なり: precheck の段の移りの隙間)', () => {
  it('waits right before each vitest step, after the light steps — positive control', () => {
    const h = precheckHarness();
    expect(precheckMain(h.argv(), h.deps)).toBe(0);
    const first = h.events.findIndex(startsHeavy);
    expect(first).toBeGreaterThan(0);
    expect(h.events[first - 1]).toBe('heavy');
    expect(h.events.indexOf('run npx tsc')).toBeLessThan(first - 1);
    expect(h.events.filter(startsHeavy)).toEqual(['run npx vitest related', 'run npx vitest run']);
    expectWaitBeforeEachHeavy(h.events);
  });

  it('waits again before the build step (--build), and not before the light build:cli / build:server', () => {
    const h = precheckHarness({ naming: manyTests });
    expect(precheckMain(h.argv('--build'), h.deps)).toBe(0);
    expect(h.events).toContain('run npm run build');
    expect(h.events[h.events.indexOf('run npm run build') - 1]).toBe('heavy');
    expect(h.events[h.events.indexOf('run npm run build:cli') - 1]).not.toBe('heavy');
    expectWaitBeforeEachHeavy(h.events);
  });

  it('a wide step first (related with 50 tests on): the wait, then the lock, then the step', () => {
    const h = precheckHarness({ relatedTests: HEAVY_TEST_FILES });
    expect(precheckMain(h.argv(), h.deps)).toBe(0);
    const at = h.events.indexOf('heavy');
    expect(h.events.slice(at, at + 3)).toEqual(['heavy', 'lock', 'run npx vitest related']);
  });

  it("A moving on from related waits for B's vitest that started in the gap (two prechecks, precheckPeers: false)", async () => {
    const { waitForNoHeavy } = await loadHeavy();
    // A (pid 10) and B (pid 20) are both `node … precheck.mjs`; B's vitest (21) runs while A is between steps.
    const a = '  10     1 node node /w/a/scripts/orchestrate/precheck.mjs --issue 1\n';
    const b = '  20     1 node node /w/b/scripts/orchestrate/precheck.mjs --issue 2\n';
    const bVitest = '  21    20 node node /w/b/node_modules/.bin/vitest run tests/unit/guards\n';
    const tables = [a + b, a + b + bVitest, a + b + bVitest, a + b];
    let read = 0;
    const h = precheckHarness({
      waitHeavy: (events) => {
        let sleeps = 0;
        const waited = waitForNoHeavy({
          readPs: () => ({ ok: true, text: tables[Math.min(read++, tables.length - 1)] }),
          sleep: () => {
            sleeps += 1;
            if (sleeps > 100) throw new Error('the wait did not end');
          },
          now: () => 0,
          error: () => {},
          selfPid: 10,
          precheckPeers: false,
        });
        events.push(`heavy sleeps=${sleeps} unreadable=${waited.unreadable}`);
      },
    });
    expect(precheckMain(h.argv(), h.deps)).toBe(0);
    const waits = h.events.filter((e) => e.startsWith('heavy'));
    // Before related: B is only a precheck (not counted); before tests: B's vitest, two sleeps, then none.
    expect(waits).toEqual(['heavy sleeps=0 unreadable=null', 'heavy sleeps=2 unreadable=null']);
    // The wait, then the lock `tests` always takes (#4934), then the step.
    expect(h.events[h.events.indexOf('run npx vitest run') - 2]).toBe('heavy sleeps=2 unreadable=null');
  });

  it('negative control: a run of light steps only (heavy steps left to CI) does not wait', () => {
    const h = precheckHarness({ changed: ['docs/x.md'], naming: manyTests });
    expect(precheckMain(h.argv('--heavy-to-ci'), h.deps)).toBe(0);
    expect(h.events.some(startsHeavy)).toBe(false);
    expect(h.events).not.toContain('heavy');
  });

  it('negative control (I4 / I6): main without waitHeavy waits for nothing; exit and record are the same', () => {
    const plain = precheckHarness({ withWait: false });
    expect(precheckMain(plain.argv(), plain.deps)).toBe(0);
    expect(plain.events).not.toContain('heavy');
    const waited = precheckHarness();
    expect(precheckMain(waited.argv(), waited.deps)).toBe(0);
    expect(waited.events.filter((e) => e !== 'heavy')).toEqual(plain.events);
    const [a, b] = [plain.record(), waited.record()];
    expect({ result: b.result, mutexSec: b.mutexSec, durationSec: b.durationSec }).toEqual({ result: a.result, mutexSec: a.mutexSec, durationSec: a.durationSec });
  });

  it('I4: a wait of 600 s adds 600 to durationSec only; mutexSec / runSec and the result stay (one wide step)', () => {
    const opts = { changed: ['docs/x.md'], naming: manyTests, lockWaitMs: 30_000 };
    const plain = precheckHarness(opts);
    expect(precheckMain(plain.argv(), plain.deps)).toBe(0);
    const waited = precheckHarness({ ...opts, waitMs: 600_000 });
    expect(precheckMain(waited.argv(), waited.deps)).toBe(0);
    expect(waited.events.filter((e) => e === 'heavy')).toHaveLength(1);
    const [a, b] = [plain.record(), waited.record()];
    expect(a.mutexSec).toBe(30);
    expect(b.durationSec).toBe(a.durationSec + 600);
    expect({ result: b.result, mutexSec: b.mutexSec, runSec: b.runSec }).toEqual({ result: a.result, mutexSec: a.mutexSec, runSec: a.runSec });
  });
});

// --- merge-pr ---------------------------------------------------------------

describe('表 B: merge-pr waits before its inner precheck (重なり: develop が進んだ後の取り直しの precheck)', () => {
  const OPTS = 'opts=base:origin/develop,kind:-,metrics:false,allow-removed:false,build:false';

  function runMerge(fake: ReturnType<typeof fakeGit>, { withWait = true } = {}) {
    const runDir = path.join(tmp, 'runs', '2026-11-27');
    const worktree = path.join(tmp, 'wt');
    fs.mkdirSync(path.join(worktree, 'dev-reports', 'module-reference'), { recursive: true });
    fs.writeFileSync(path.join(worktree, 'dev-reports', 'module-reference', 'issue-3477.md'), '追記なし\n');
    const events: string[] = [];
    let clock = T0;
    const code = mergePrMain(['--run-dir', runDir, '--issues', '3477', '--issue', '3477', '--worktree', worktree], {
      run: fake.run,
      sleep: (ms: number) => {
        clock += ms;
      },
      now: () => new Date(clock),
      findTestsNaming: () => [],
      home: tmp,
      lockRoot: path.join(tmp, 'locks'),
      log: () => {},
      error: () => {},
      runPrecheck: () => {
        events.push('precheck');
        return 1;
      },
      ...(withWait ? { waitHeavy: () => events.push('heavy') } : {}),
    } as Parameters<typeof mergePrMain>[1]);
    return { code, events, runDir };
  }

  function recordWork(runDir: string, precheckHead: string, precheckResult: 'ok' | 'fail' = 'ok') {
    appendRecord(runDir, '3477', { issue: 3477, stage: 'verify', result: 'ok', head: HEAD_A, note: 'exit=0(passed) passed=lint,typecheck failed=-' });
    appendRecord(runDir, '3477', { issue: 3477, stage: 'review', result: 'ok', head: HEAD_A });
    appendRecord(runDir, '3477', { issue: 3477, stage: 'findings', result: 'ok', head: HEAD_A });
    appendRecord(runDir, '3477', { issue: 3477, stage: 'precheck', result: precheckResult, head: precheckHead, note: `tsc=${precheckResult} tests=ok ${OPTS}` });
  }

  it('the precheck after develop moved (the refresh) — positive control', () => {
    recordWork(path.join(tmp, 'runs', '2026-11-27'), HEAD_A);
    const r = runMerge(fakeGit({ prs: [openPr()], behind: true }));
    expect(r.code).toBe(1);
    expect(r.events).toEqual(['heavy', 'precheck']);
  });

  it('the precheck of a HEAD that has none yet (no refresh)', () => {
    // No passed precheck of this HEAD: the work HEAD's own (failed) tool line gives the options (#4617 run-log.mjs precheckFor).
    recordWork(path.join(tmp, 'runs', '2026-11-27'), HEAD_A, 'fail');
    const r = runMerge(fakeGit({ prs: [openPr()] }));
    expect(r.code).toBe(1);
    expect(r.events).toEqual(['heavy', 'precheck']);
  });

  it('negative control (I4 / I6): without waitHeavy the precheck runs as before, with the same exit', () => {
    recordWork(path.join(tmp, 'runs', '2026-11-27'), HEAD_A);
    const r = runMerge(fakeGit({ prs: [openPr()], behind: true }), { withWait: false });
    expect(r.code).toBe(1);
    expect(r.events).toEqual(['precheck']);
  });

  it('R1 (#4934): the inner precheck waits again right before each vitest step it runs, after the light ones', () => {
    const runDir = path.join(tmp, 'runs', '2026-11-27');
    const worktree = path.join(tmp, 'wt');
    fs.mkdirSync(path.join(worktree, 'dev-reports', 'module-reference'), { recursive: true });
    fs.writeFileSync(path.join(worktree, 'dev-reports', 'module-reference', 'issue-3477.md'), '追記なし\n');
    recordWork(runDir, HEAD_A);
    // The refresh, as in the overlap of #4571; the changelog step fails so that nothing is pushed.
    const fake = fakeGit({ prs: [openPr()], behind: true, failCommands: ['changelog-fragments'] });
    const events: string[] = [];
    let clock = T0;
    // No `runPrecheck`: the real one runs, with what merge-pr gives it.
    const code = mergePrMain(['--run-dir', runDir, '--issues', '3477', '--issue', '3477', '--worktree', worktree], {
      run: (command: string, args: string[], opts?: Parameters<typeof fake.run>[2]) => {
        if (command !== 'git' && command !== 'gh') events.push(`run ${command} ${args.slice(0, 2).join(' ')}`);
        return fake.run(command, args, opts);
      },
      sleep: (ms: number) => {
        clock += ms;
      },
      now: () => new Date(clock),
      findTestsNaming: () => [],
      estimateRelatedTests: () => 0,
      acquireHeavyLock: () => {
        events.push('lock');
        return { acquired: true, waitedMs: 0, heldBy: null, release: () => {} };
      },
      home: tmp,
      lockRoot: path.join(tmp, 'locks'),
      log: () => {},
      error: () => {},
      waitHeavy: () => events.push('heavy'),
    } as Parameters<typeof mergePrMain>[1]);
    expect(code).toBe(1);
    // The one wait merge-pr has always made, before the precheck; then one before each vitest step.
    expect(events[0]).toBe('heavy');
    expect(events.slice(events.indexOf('run npx tsc --noEmit') + 1)).toEqual(['heavy', 'lock', 'run npx vitest related', 'heavy', 'lock', 'run npx vitest run']);
    expect(events.filter((e) => e === 'heavy')).toHaveLength(3);
  });

  it('negative control: no precheck to run, no wait', () => {
    recordWork(path.join(tmp, 'runs', '2026-11-27'), HEAD_A);
    const r = runMerge(fakeGit({ prs: [openPr()], checks: [LAST_REQUIRED_CHECKS.map((name) => ({ name, bucket: 'pass' }))] }));
    expect(r.events).toEqual([]);
  });
});

// --- merge-train ------------------------------------------------------------

const GITHUB_URL = 'https://github.com/Kewton/CommandMate.git';
const GIT_ENV = { GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };

function g(cwd: string, ...args: string[]): string {
  const out = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
  if (out.status !== 0) throw new Error(`git ${args.join(' ')} in ${cwd}: ${out.stderr}`);
  return out.stdout.trim();
}

/**
 * A repository with a bare origin and one worktree / PR per Issue (as merge-train-4369.test.ts builds it),
 * a fake gh for what the train reads before its precheck, and the precheck faked to stop the train.
 */
function trainWorld(issues: number[]) {
  const bare = path.join(tmp, 'origin.git');
  const repo = path.join(tmp, 'repo');
  const runDir = path.join(tmp, 'runs', '2026-11-27');
  const home = path.join(tmp, 'home');
  const tmpdir = path.join(tmp, 'tmpdir');
  for (const dir of [home, tmpdir]) fs.mkdirSync(dir, { recursive: true });
  g(tmp, 'init', '-q', '--bare', '-b', 'develop', bare);
  g(tmp, 'init', '-q', '-b', 'develop', repo);
  g(repo, 'config', 'user.name', 'fixture');
  g(repo, 'config', 'user.email', 'fixture@localhost');
  g(repo, 'config', 'commit.gpgsign', 'false');
  g(repo, 'config', `url.${bare}.insteadOf`, GITHUB_URL);
  g(repo, 'remote', 'add', 'origin', GITHUB_URL);
  fs.writeFileSync(path.join(repo, '.gitignore'), '/node_modules\n/dev-reports/\n');
  fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"fixture"}\n');
  fs.writeFileSync(path.join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n');
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-m', 'base');
  g(repo, 'push', '-q', '-u', 'origin', 'develop');
  const ISSUES = '4401-4409';
  const prs = new Map<number, Record<string, unknown>>();
  for (const issue of issues) {
    const branch = `feature/${issue}-x`;
    const wt = path.join(tmp, `wt-${issue}`);
    g(repo, 'worktree', 'add', '-q', '-b', branch, wt, 'develop');
    fs.writeFileSync(path.join(wt, `f${issue}.txt`), `issue ${issue}\n`);
    fs.mkdirSync(path.join(wt, 'changelog.d'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'changelog.d', `${issue}.md`), `<!-- ### Added -->\n- **feat(x): y** (#${issue}): z\n`);
    g(wt, 'add', '-A');
    g(wt, 'commit', '-q', '-m', `feat: #${issue}`);
    g(wt, 'push', '-q', 'origin', branch);
    fs.mkdirSync(path.join(wt, 'dev-reports', 'module-reference'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'dev-reports', 'module-reference', `issue-${issue}.md`), '追記なし\n');
    fs.mkdirSync(path.join(wt, 'node_modules'));
    const head = g(wt, 'rev-parse', 'HEAD');
    const pr = issue + 1000;
    appendRecord(runDir, ISSUES, { issue, stage: 'verify', result: 'ok', head, note: 'exit=0(passed) passed=lint,typecheck,unit failed=-' });
    appendRecord(runDir, ISSUES, { issue, stage: 'review', result: 'ok', head });
    appendRecord(runDir, ISSUES, { issue, stage: 'findings', result: 'ok', head });
    appendRecord(runDir, ISSUES, { issue, stage: 'precheck', result: 'ok', head, note: 'tsc=ok tests=ok opts=base:origin/develop,kind:-,metrics:false,allow-removed:false,build:false' });
    appendRecord(runDir, ISSUES, { issue, stage: 'pr', result: 'ok', head, note: `pr=#${pr} opened` });
    prs.set(pr, {
      number: pr, state: 'OPEN', headRefOid: head, headRefName: branch, baseRefName: 'develop',
      headRepository: { name: 'CommandMate' }, headRepositoryOwner: { login: 'Kewton' }, isCrossRepository: false,
    });
  }
  const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
  const gh = (args: string[]) => {
    const key = args.slice(0, 2).join(' ');
    if (key === 'pr view') {
      const pr = prs.get(Number(args[2]));
      return pr ? ok(JSON.stringify(pr)) : { status: 1, stdout: '', stderr: 'no pull requests found for branch' };
    }
    if (key === 'pr checks') return ok(JSON.stringify(LAST_REQUIRED_CHECKS.map((name) => ({ name, bucket: 'pass' }))));
    if (args[0] === 'api') {
      const apiPath = args[args.length - 1];
      if (apiPath.endsWith('/protection')) return { status: 1, stdout: '', stderr: 'gh: Branch not protected (HTTP 404)' };
      if (apiPath.includes('/rules/branches/')) return ok('[]');
      if (args[1] === 'graphql') return ok(JSON.stringify({ data: { repository: { mergeQueue: null } } }));
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const run = (command: string, args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) => {
    if (command === 'git') {
      const out = spawnSync('git', args, { cwd: opts.cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV, ...(opts.env ?? {}) }, maxBuffer: 64 * 1024 * 1024 });
      return { status: out.status ?? 1, stdout: out.stdout ?? '', stderr: out.stderr ?? '' };
    }
    if (command === 'gh') return gh(args);
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  let clock = Date.parse('2026-11-27T00:00:00.000Z');
  let seq = 0;
  const go = (queue: string, { withWait = true, events = [] as string[], realPrecheck = false } = {}) => {
    const code = mergeTrainMain(['--run-dir', runDir, '--issues', ISSUES, '--queue', queue, '--poll', '30'], {
      run,
      // R2 (#4934): the real precheck, its steps faked; the changelog step fails so that nothing is pushed.
      ...(realPrecheck
        ? {
            run: (command: string, args: string[], opts?: { cwd?: string; env?: Record<string, string> }) => {
              if (command === 'git' || command === 'gh') return run(command, args, opts);
              events.push(`run ${command} ${args.slice(0, 2).join(' ')}`);
              return { status: args[0] === 'scripts/changelog-fragments.mjs' ? 1 : 0, stdout: '', stderr: '' };
            },
            acquireHeavyLock: () => {
              events.push('lock');
              return { acquired: true, waitedMs: 0, heldBy: null, release: () => {} };
            },
          }
        : {}),
      sleep: (ms: number) => {
        clock += ms;
      },
      now: () => new Date(clock),
      random: () => (++seq).toString(16).padStart(6, '0'),
      pid: 4631,
      home,
      repoDir: repo,
      tmpdir,
      lockRoot: path.join(tmp, 'locks', 'train'),
      mergeLockRoot: path.join(tmp, 'locks', 'merge'),
      log: () => {},
      error: () => {},
      out: () => {},
      runPrecheck: realPrecheck
        ? undefined
        : () => {
            events.push('precheck');
            return 1;
          },
      ...(withWait ? { waitHeavy: () => events.push('heavy') } : {}),
    } as Parameters<typeof mergeTrainMain>[1]);
    return { code, events };
  };
  return { go };
}

describe('表 B: merge-train waits before each inner precheck (重なり: 列車の内側の precheck 3 本)', () => {
  it('three trains, three prechecks: a wait before each — positive control', () => {
    const w = trainWorld([4401, 4402, 4403]);
    const events: string[] = [];
    for (const queue of ['4401', '4402', '4403']) expect(w.go(queue, { events }).code).toBe(1);
    expect(events).toEqual(['heavy', 'precheck', 'heavy', 'precheck', 'heavy', 'precheck']);
  });

  it('R2 (#4934): the inner precheck waits again right before the vitest step it runs, after the light ones', () => {
    const { code, events } = trainWorld([4401]).go('4401', { realPrecheck: true });
    expect(code).toBe(1);
    // The PR changes no source (no `related`), so one vitest step: the train's own wait, then that step's.
    expect(events).toEqual([
      'heavy',
      'run node scripts/changelog-fragments.mjs check',
      'run npx tsc --noEmit',
      'heavy',
      'lock',
      'run npx vitest run',
    ]);
  });

  it('negative control (I4 / I6): without waitHeavy the precheck runs as before, with the same exit', () => {
    const w = trainWorld([4401]);
    const r = w.go('4401', { withWait: false });
    expect(r.code).toBe(1);
    expect(r.events).toEqual(['precheck']);
  });
});

// ---------------------------------------------------------------------------
// 表 K: the role by the script position, not by a word in the args (#4651)
// ---------------------------------------------------------------------------

/**
 * The v4 line, copied whole into a request body (#4651): every heavy word sits in it, and nothing in it
 * is a heavy run.
 */
const V4_LINE = String.raw`until [ -z "$(ps -axo comm=,args= | awk '($1 ~ /(^|\/)node$/ && /vitest|next build|precheck\.mjs/) || ($1 ~ /(^|\/)bash$/ && /verify-run\.sh/)')" ]; do sleep 15; done;`;

/** One row of `ps -axo pid=,ppid=,comm=,args=` as the fixture writes it. */
const psRow = (pid: number, comm: string, args: string) => `  ${pid}     1 ${comm} ${args}\n`;

type RowK = { name: string; comm: string; args: string; count: boolean; precheckPeers?: boolean };

/** The four tools and the two waits that wait: never a heavy run themselves (K10-I2). */
const WAITER_ROWS: RowK[] = [
  { name: 'wait-verify with vitest in its args', comm: 'node', args: 'node /w/scripts/orchestrate/wait-verify.mjs --issue 1 --gates vitest', count: false },
  { name: 'merge-pr with next build in its args', comm: 'node', args: 'node /w/scripts/orchestrate/merge-pr.mjs --issue 1 --note next build', count: false },
  { name: 'merge-train with precheck.mjs in its args', comm: 'node', args: 'node /w/scripts/orchestrate/merge-train.mjs --queue 1 precheck.mjs', count: false },
  { name: 'heavy-runs wait', comm: 'node', args: 'node /w/scripts/orchestrate/heavy-runs.mjs wait', count: false },
  { name: 'commandmate wait with vitest in its args', comm: 'node', args: 'node /w/bin/commandmate.js wait wt-1 --instance c --timeout 60 --gates vitest', count: false },
  { name: 'commandmate wait --verify (the gates run in the server, under cpu.heavy)', comm: 'node', args: 'node /w/bin/commandmate.js wait wt-1 --instance c --timeout 60 --verify', count: false },
];

/** The row of the script position: A (the false positive), B (the CLI's verify) and C–G (what still counts). */
const TABLE_K: RowK[] = [
  // A: a request body carries every heavy word, and the row is `commandmate send` (not a run).
  { name: 'A: commandmate send with the v4 line in the body', comm: 'node', args: `node /w/bin/commandmate.js send wt-1 ${V4_LINE} --instance c`, count: false },
  { name: 'A: commandmate send with `commandmate verify` as words of the body', comm: 'node', args: 'node /w/bin/commandmate.js send wt-1 run commandmate verify wt-2 --gates vitest --instance c', count: false },
  // B: 値の語ではなく、サブコマンドの位置で数える。#4880 (the CLI's verify starts a run in the server, whatever --gates names).
  { name: 'B: commandmate verify --gates vitest', comm: 'node', args: 'node /w/bin/commandmate.js verify wt-1 --gates vitest', count: true },
  { name: 'B: commandmate verify --gates lint,vitest', comm: 'node', args: 'node /w/bin/commandmate.js verify wt-1 --gates lint,vitest', count: true },
  { name: 'B: commandmate verify --gates lint (no heavy word at all)', comm: 'node', args: 'node /w/bin/commandmate.js verify wt-1 --gates lint', count: true },
  { name: 'B: commandmate verify without --gates', comm: 'node', args: 'node /w/bin/commandmate.js verify wt-1', count: true },
  { name: 'B: the published CLI (the basename is commandmate)', comm: 'node', args: 'node /usr/local/bin/commandmate verify wt-1', count: true },
  { name: 'B: the development CLI (the symlink commandmatedev, as wait-verify starts it)', comm: 'node', args: 'node /Users/x/bin/commandmatedev verify wt-1 --instance claude', count: true },
  { name: 'B: commandmate verify --gates lint before the worktree id', comm: 'node', args: 'node /w/bin/commandmate.js verify --gates lint wt-1', count: true },
  { name: 'B: commandmate verify with show as an option value after the worktree id', comm: 'node', args: 'node /w/bin/commandmate.js verify wt-1 --instance show', count: true },
  // 申告した取りこぼし。直すなら期待を変える。
  { name: 'B: まだ落とす: commandmate verify --instance show before the worktree id', comm: 'node', args: 'node /w/bin/commandmate.js verify --instance show wt-1', count: false },
  // B: the subcommands of verify that start no run (wait-verify asks `verify show <id> --json` again and again).
  { name: 'B: commandmate verify show', comm: 'node', args: 'node /w/bin/commandmate.js verify show 12 --json', count: false },
  { name: 'B: commandmate verify --json show (an option before the subcommand)', comm: 'node', args: 'node /w/bin/commandmate.js verify --json show 12', count: false },
  { name: 'B: commandmate verify history', comm: 'node', args: 'node /w/bin/commandmate.js verify history --limit 5', count: false },
  { name: 'B: commandmate verify init', comm: 'node', args: 'node /w/bin/commandmate.js verify init --dry-run', count: false },
  { name: 'B: the published CLI, verify show', comm: 'node', args: 'node /usr/local/bin/commandmate verify show 12 --json', count: false },
  { name: 'B: the development CLI, verify show', comm: 'node', args: 'node /Users/x/bin/commandmatedev verify show 12 --json', count: false },
  { name: 'B: another script with verify next', comm: 'node', args: 'node /w/scripts/other.mjs verify wt-1', count: false },
  // C–G: the real runs count as before.
  { name: 'C: the vitest main', comm: 'node', args: 'node /w/node_modules/.bin/vitest run tests/unit/a.test.ts', count: true },
  { name: 'D: the vitest worker (forks.js under /vitest/)', comm: 'node', args: 'node /w/node_modules/vitest/dist/workers/forks.js', count: true },
  { name: "E: another precheck's precheck.mjs (precheckPeers: true)", comm: 'node', args: 'node /w/scripts/orchestrate/precheck.mjs --issue 1', count: true },
  { name: "E: precheck.mjs with precheckPeers: false (a precheck's own wait)", comm: 'node', args: 'node /w/scripts/orchestrate/precheck.mjs --issue 1', count: false, precheckPeers: false },
  { name: 'F: next build', comm: 'node', args: 'node /w/node_modules/.bin/next build', count: true },
  { name: 'G: bash with verify-run.sh as its script', comm: '/bin/bash', args: '/bin/bash /w/scripts/verify-run.sh --cwd /w', count: true },
  // The waiters (K10-I2).
  ...WAITER_ROWS,
  // Node's own options are skipped before the script; `-e` means there is no script.
  { name: 'option: --max-old-space-size=4096 before vitest', comm: 'node', args: 'node --max-old-space-size=4096 /w/node_modules/.bin/vitest run', count: true },
  { name: 'option: --import tsx (a value in the next word) before vitest', comm: 'node', args: 'node --import tsx /w/node_modules/.bin/vitest run', count: true },
  { name: 'option: -r x (a value in the next word) before precheck.mjs', comm: 'node', args: 'node -r x /w/scripts/orchestrate/precheck.mjs --issue 1', count: true },
  { name: 'option: -e with vitest in the code', comm: 'node', args: "node -e require('vitest')", count: false },
  { name: 'option: --disable-warning X (a value in the next word) before vitest', comm: 'node', args: 'node --disable-warning ExperimentalWarning /w/node_modules/.bin/vitest run', count: true },
  { name: 'option: --env-file .env (a value in the next word) before vitest', comm: 'node', args: 'node --env-file .env /w/node_modules/.bin/vitest run', count: true },
  { name: 'option: -pe (a bundle of -p and -e) with vitest next', comm: 'node', args: 'node -pe /w/node_modules/.bin/vitest', count: false },
  { name: 'option: -ep (a bundle of -e and -p) with vitest next', comm: 'node', args: 'node -ep /w/node_modules/.bin/vitest', count: false },
  { name: 'option: -e with vitest next (there is no script after -e)', comm: 'node', args: 'node -e /w/node_modules/.bin/vitest', count: false },
  { name: 'node -- (end of options) then vitest', comm: 'node', args: 'node -- /w/node_modules/.bin/vitest run', count: true },
  { name: 'next dev is not next build', comm: 'node', args: 'node /w/node_modules/.bin/next dev', count: false },
  { name: 'a script of another name with next build in its args', comm: 'node', args: 'node /w/scripts/build.mjs next build', count: false },
  // bash: a `-c` string is not a script file; another script with the word in its args is not one either.
  { name: 'bash -c with verify-run.sh in the string', comm: '/bin/bash', args: '/bin/bash -c /w/scripts/verify-run.sh unit', count: false },
  { name: 'bash with another script and verify-run.sh in its args', comm: '/bin/bash', args: '/bin/bash /w/scripts/other.sh verify-run.sh', count: false },
  // bash's options that take a value in the next word are skipped with it.
  { name: 'bash -o pipefail (a value in the next word) before verify-run.sh', comm: '/bin/bash', args: '/bin/bash -o pipefail /w/scripts/verify-run.sh --cwd /w', count: true },
  { name: 'bash -O extglob (a value in the next word) before verify-run.sh', comm: '/bin/bash', args: '/bin/bash -O extglob /w/scripts/verify-run.sh --cwd /w', count: true },
  { name: 'bash -euo pipefail (a bundle ending in the -o that takes a value) before verify-run.sh', comm: '/bin/bash', args: '/bin/bash -euo pipefail /w/scripts/verify-run.sh --cwd /w', count: true },
  { name: 'bash -- (end of options) then verify-run.sh', comm: '/bin/bash', args: '/bin/bash -- /w/scripts/verify-run.sh --cwd /w', count: true },
  // The npx / npm exec parent is counted too, so the wait starts before the child exists; npm rewrites
  // process.title (`npm exec vitest …`) and comm to npm right after, so the row lasts an instant.
  { name: 'the npx parent that runs vitest', comm: 'node', args: 'node /w/node_modules/npm/bin/npx-cli.js vitest run tests/unit/a.test.ts', count: true },
  { name: 'the npm exec parent that runs vitest', comm: 'node', args: 'node /usr/lib/node_modules/npm/bin/npm-cli.js exec vitest run tests/unit/a.test.ts', count: true },
];

describe('表 K: the role by the script position, not by a word in the args (#4651 K10-I1 / K10-I2)', () => {
  it.each(TABLE_K)('$name — counted=$count', async ({ comm, args, count, precheckPeers }) => {
    const { heavyRuns } = await loadHeavy();
    const runs = heavyRuns(psRow(700, comm, args), { precheckPeers: precheckPeers ?? true });
    expect(runs.map((r) => r.pid)).toEqual(count ? [700] : []);
  });

  it('K10-I2: a waiter row is not counted as a heavy run, whether it is this process or another', async () => {
    const { heavyRuns } = await loadHeavy();
    for (const [i, row] of WAITER_ROWS.entries()) {
      const pid = 900 + i;
      const text = psRow(pid, row.comm, row.args);
      expect({ name: row.name, asSelf: heavyRuns(text, { selfPid: pid }), asOther: heavyRuns(text, { selfPid: 1 }) }).toEqual({
        name: row.name,
        asSelf: [],
        asOther: [],
      });
    }
  });

  it('#4880: the CLI verify that is this process or an ancestor of it is not counted; another one is', async () => {
    const { heavyRuns } = await loadHeavy();
    const verify = (pid: number, ppid: number, wt: string) => `  ${pid}     ${ppid} node node /w/bin/commandmate.js verify ${wt}\n`;
    const text = verify(10, 1, 'wt-1') + '  11    10 /bin/zsh zsh\n' + verify(12, 11, 'wt-1') + verify(20, 1, 'wt-2');
    expect(heavyRuns(text, { selfPid: 12 }).map((r) => r.pid)).toEqual([20]);
    expect(heavyRuns(text, { selfPid: 20 }).map((r) => r.pid)).toEqual([10, 12]);
  });

  it('#4880: the CLI that wait-verify and launch-worker start by default is a name that counts', async () => {
    const { heavyRuns } = await loadHeavy();
    // The names are read from the tools, not copied: a default heavy-runs.mjs does not know fails here.
    const defaults = {
      'wait-verify': waitVerifyArgs(['--auto-yes-off', '--wt', 'wt-1', '--instance', 'claude']).options?.cli,
      'launch-worker': launchWorkerArgs(['check-model', '--wt', 'wt-1', '--model', 'opus']).options?.cli,
    };
    for (const [tool, cli] of Object.entries(defaults)) {
      expect(cli, tool).toBeTruthy();
      const runs = heavyRuns(psRow(700, 'node', `node /Users/x/bin/${cli} verify wt-1 --instance claude`));
      expect(runs.map((r) => r.pid), `${tool}: ${cli}`).toEqual([700]);
    }
  });

  it('#4880 control: live-checkout.cjs, which asks isHeavyRow where the script is, takes no CLI verify for a server', () => {
    const here = '/work/checkout';
    const rows: Record<number, string> = {
      50: 'node --import tsx dist/server/server.js',
      51: 'node --import tsx /w/bin/commandmate.js dist/server/server.js',
      52: 'node --import tsx /w/bin/commandmate.js verify dist/server/server.js',
      53: 'node --import tsx /w/bin/commandmate.js verify --json dist/server/server.js',
      54: 'node --import tsx /w/bin/commandmate.js verify wt-1 dist/server/server.js',
      55: 'node --import tsx /w/bin/commandmate.js verify show dist/server/server.js',
    };
    const io = {
      platform: 'darwin',
      env: {},
      realpath: (p: string) => p,
      kill: () => {},
      run: (command: string, args: string[]) => ({
        errorCode: null,
        status: 0,
        stderr: '',
        stdout:
          command === 'ps'
            ? Object.entries(rows).map(([pid, text]) => `  ${pid} ${text}\n`).join('')
            : args[args.indexOf('-p') + 1].split(',').map((pid) => `p${pid}\nfcwd\nn${here}\n`).join(''),
      }),
    };
    const { judge } = createRequire(import.meta.url)(path.join(REPO_ROOT, 'scripts/lib/live-checkout.cjs')) as {
      judge: (input: { checkout: string; io: object }) => { state: string; pids: number[]; confirmed: boolean };
    };
    expect(judge({ checkout: here, io })).toMatchObject({ state: 'refused', pids: [50], confirmed: true });
  });
});

// ---------------------------------------------------------------------------
// 表 L: a child the tests start does not wait on heavy runs (#4544 PR-c)
// ---------------------------------------------------------------------------

/**
 * A tool started with `spawnSync` / `spawn` is its own `isMain`, so it takes the real wait of
 * heavy-runs.mjs. Inside vitest that wait counts the sibling workers and any heavy run a test left
 * in a temp directory: #4651's acceptance watched it count a test's fake `next build` and wait about
 * 16 s. The fix is one env the real entries read (`CM_HEAVY_RUNS_NO_WAIT=1`), given to every such
 * child by tests/helpers/orchestrate-tool-child.ts. These rows fix both sides:
 *   L1  the child with the helper env does not wait, and says once that it skipped;
 *   L2  I1: the same child with no env still waits;
 *   L3  I1: a value that is not `1` (`0`, empty) waits as well;
 *   L4  the entry a tool gives its `main` (`heavyWaiter`) reads the same env and never reads `ps`.
 * What it does not prove: that a real heavy run is absent. The fake heavy run is a `node …vitest`
 * row this test starts and kills (`afterEach`), so the wait has something to count.
 *
 * A child that must still wait is started with `spawn` and closed as soon as its `waiting` line
 * appears (P2-1): under load, node's start plus one `ps` read can take longer than a fixed timeout
 * shorter than the 15 s poll, so a fixed one would go red with the product right. The cap is
 * {@link WAIT_CAP_MS}; the test is red if the line never came. L4 runs in a child of its own
 * (P2-2): a product that broke would sit in `heavyWaiter`'s unbounded `Atomics.wait` loop, where a
 * vitest timeout never fires and the whole run would stop.
 */
const HEAVY_SCRIPT = path.join(REPO_ROOT, 'scripts/orchestrate/heavy-runs.mjs');
/** Longer than a skipped wait could ever take, shorter than the first 15 s poll a real wait sleeps. */
const SKIP_TIMEOUT_MS = 6_000;
/** How long a waiter that must still wait is given to print `waiting`, before it is killed (P2-1). */
const WAIT_CAP_MS = 12_000;
/** A fake heavy run outlives the cap, or the wait it feeds would have nothing left to count. */
const FAKE_HEAVY_LIFE_MS = WAIT_CAP_MS + 3_000;
/** The L4 probe starts node once; a product that waits instead of skipping is killed here (P2-2). */
const L4_TIMEOUT_MS = 15_000;

/** The children this file starts: the fake heavy runs and the waiters it closes itself (P3-3). */
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) {
    // Only a child still running is killed: one that already exited must not take a reused pid with it.
    if (child.exitCode !== null || child.signalCode !== null) continue;
    for (const target of [child.pid ? -child.pid : 0, child.pid ?? 0]) {
      try {
        if (target) process.kill(target, 'SIGKILL');
      } catch {
        // gone already, or not a group leader
      }
    }
  }
});

const syncSleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * A heavy run the real `ps` counts, in the shape the brief names: a `node <tmp>/node_modules/.bin/
 * vitest run` this test starts, detached so it is not the child waiter's ancestor. It only sleeps,
 * so it lives a few seconds at most (killed in afterEach).
 *
 * Started as bare `node`, not `process.execPath`: macOS cuts `comm` to 16 characters, so a
 * `/opt/homebrew/…` path reads as `/opt/homebrew/Ce…` and `isHeavyRow` (which matches `node` by
 * base name) does not count it — a wait against that row would return at once and this test would
 * pass without ever exercising the wait.
 */
function startFakeHeavyRun(): void {
  const bin = path.join(tmp, 'fake-heavy', 'node_modules', '.bin');
  fs.mkdirSync(bin, { recursive: true });
  const script = path.join(bin, 'vitest');
  fs.writeFileSync(script, `setTimeout(() => {}, ${FAKE_HEAVY_LIFE_MS});\n`);
  const child = spawn('node', [script, 'run'], { detached: true, stdio: 'ignore' });
  children.push(child);
  let spawnError: Error | null = null;
  child.on('error', (err) => {
    spawnError = err;
  });
  // The row exists once node has exec'd; a `wait` that reads `ps` in the same instant must see it.
  for (let tries = 0; tries < 200; tries++) {
    if (spawnError) throw spawnError;
    const table = spawnSync('ps', PS_ARGS_LABELED, { encoding: 'utf8' }).stdout ?? '';
    if (table.split('\n').some((line) => Number(line.trim().split(/\s+/)[0]) === child.pid)) {
      child.unref();
      return;
    }
    syncSleep(5);
  }
  throw new Error('the fake heavy run never showed up in ps');
}

/** `pid` and `args` only: enough to see the row, and no comm to misread. */
const PS_ARGS_LABELED = ['-axo', 'pid=,args='];

const waitingLines = (stderr: string | null): string[] =>
  (stderr ?? '').split('\n').filter((line) => /waiting \d+s for \d+ heavy run\(s\)/.test(line));

const skippedLines = (stderr: string | null): string[] =>
  (stderr ?? '').split('\n').filter((line) => line.includes('heavy-run wait skipped'));

interface WaitProbe {
  /** What the child printed on stderr before it was closed (or exited). */
  stderr: string;
  waiting: string[];
  skipped: string[];
  /** True when the child ended by itself; false when the test closed it at its cap (still waiting). */
  exited: boolean;
}

/**
 * Start `heavy-runs.mjs wait` as a child and close it as soon as its `waiting` line appears, or at
 * `capMs` (P2-1). A product that skips prints the skip line and exits on its own, so `exited` stays
 * true and `waiting` stays empty; a product that waits is still running when it is killed.
 */
function runWaitingChild(env: NodeJS.ProcessEnv, capMs: number): Promise<WaitProbe> {
  return new Promise((resolve, reject) => {
    // The env has no skip mark: L2 / L3 must still wait (P3-2), so this line says so.
    const child = spawn(process.execPath, [HEAVY_SCRIPT, 'wait'], { env, stdio: ['ignore', 'pipe', 'pipe'] }); // heavy-wait-control
    children.push(child);
    let stderr = '';
    let done = false;
    const finish = (exited: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (!exited && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      resolve({ stderr, waiting: waitingLines(stderr), skipped: skippedLines(stderr), exited });
    };
    const timer = setTimeout(() => finish(false), capMs);
    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
      if (waitingLines(stderr).length > 0) finish(false);
    });
    child.on('exit', () => finish(true));
  });
}

describe('表 L: a child the tests start does not wait on heavy runs (#4544 PR-c)', () => {
  it('L1: the helper env makes the wait return at once, with one skip line and no waiting line', () => {
    startFakeHeavyRun();
    const started = Date.now();
    const r = spawnSync(process.execPath, [HEAVY_SCRIPT, 'wait'], {
      encoding: 'utf8',
      timeout: SKIP_TIMEOUT_MS,
      env: toolChildEnv(process.env),
    });
    const elapsed = Date.now() - started;

    expect(r.signal, `the child was still waiting when its ${SKIP_TIMEOUT_MS}ms guard fired`).toBeNull();
    expect(r.status).toBe(0);
    expect(waitingLines(r.stderr)).toEqual([]);
    const skipped = skippedLines(r.stderr);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toContain(`${NO_WAIT_ENV}=1`);
    expect(elapsed).toBeLessThan(SKIP_TIMEOUT_MS);
  });

  it('L2 (I1): with no env the same child still waits — the fake heavy run holds it past its timeout', async () => {
    startFakeHeavyRun();
    const probe = await runWaitingChild(toolChildEnv(process.env, { noWait: null }), WAIT_CAP_MS);
    // `exited` false = it was still waiting when the test closed it; true would mean it ended by itself.
    expect(probe.skipped, probe.stderr).toEqual([]);
    expect(probe.waiting.length, probe.stderr).toBeGreaterThanOrEqual(1);
    expect(probe.exited, probe.stderr).toBe(false);
  }, WAIT_CAP_MS + 5_000);

  // L3: the mark turns the wait off only at exactly `1`; `0` and empty are "not asked".
  it.each([['a value of 0', '0'], ['an empty value', '']])('L3 (I1): %s still waits', async (_name, value) => {
    startFakeHeavyRun();
    const probe = await runWaitingChild(toolChildEnv(process.env, { noWait: value }), WAIT_CAP_MS);
    expect(probe.skipped, probe.stderr).toEqual([]);
    expect(probe.waiting.length, probe.stderr).toBeGreaterThanOrEqual(1);
    expect(probe.exited, probe.stderr).toBe(false);
  }, WAIT_CAP_MS + 5_000);

  it('L4: heavyWaiter (what an entry gives its main) reads the env and returns without reading ps', () => {
    // A child of its own (P2-2): a product that stopped skipping would sit in the unbounded
    // Atomics.wait loop of a real wait, where a vitest timeout never fires. spawnSync's timeout
    // kills that child instead. The product is read as source too: the name is the helper's, and
    // the constant is not exported (P3-4).
    const source = fs.readFileSync(HEAVY_SCRIPT, 'utf8');
    expect(source).toContain(`const NO_WAIT_ENV = '${NO_WAIT_ENV}';`);
    expect(source).not.toContain('export const NO_WAIT_ENV');

    const probe = path.join(tmp, 'l4-probe.mjs');
    fs.writeFileSync(
      probe,
      [
        `import(${JSON.stringify(pathToFileURL(HEAVY_SCRIPT).href)}).then(({ heavyWaiter }) => {`,
        '  const lines = [];',
        "  const waited = heavyWaiter({ label: 'x', error: (line) => lines.push(line) })();",
        "  process.stdout.write(JSON.stringify({ waited, lines }));",
        '});',
        '',
      ].join('\n'),
    );
    const r = spawnSync(process.execPath, [probe], {
      encoding: 'utf8',
      timeout: L4_TIMEOUT_MS,
      env: toolChildEnv(process.env),
    });
    expect(r.signal, `the L4 child was still in the wait when its ${L4_TIMEOUT_MS}ms guard fired`).toBeNull();
    expect(r.status, r.stderr).toBe(0);
    const { waited, lines } = JSON.parse(r.stdout) as { waited: unknown; lines: string[] };
    expect(waited).toEqual({ waitedMs: 0, reads: 0, unreadable: null });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('x: heavy-run wait skipped');
    expect(lines[0]).toContain(`${NO_WAIT_ENV}=1`);
  });

  it('L4b: the pure side never reads the env — with it set, waitForNoHeavy and main(wait) still poll', () => {
    // What keeps the entry the only reader: a `waitForNoHeavy` or `main` that read the env would
    // make every call path (a tool's own `main`, a test's direct call) skip, not only the entry.
    // A child of its own, like L4: this test must not set the env in its own process.
    const probe = path.join(tmp, 'l4b-probe.mjs');
    fs.writeFileSync(
      probe,
      [
        `import(${JSON.stringify(pathToFileURL(HEAVY_SCRIPT).href)}).then(({ waitForNoHeavy, main }) => {`,
        '  const machine = (texts) => {',
        '    let reads = 0; let clock = 0; const sleeps = []; const err = [];',
        '    return {',
        '      reads: () => reads, sleeps, err,',
        '      deps: {',
        '        readPs: () => ({ ok: true, text: texts[Math.min(reads++, texts.length - 1)] }),',
        '        sleep: (ms) => { sleeps.push(ms); clock += ms; },',
        "        now: () => clock, error: (line) => err.push(line), selfPid: 900,",
        '      },',
        '    };',
        '  };',
        `  const busy = ${JSON.stringify(BUSY)}; const idle = ${JSON.stringify(IDLE)};`,
        '  const a = machine([busy, idle]);',
        '  const waited = waitForNoHeavy({ ...a.deps });',
        '  const b = machine([busy, idle]);',
        "  const code = main(['wait'], b.deps);",
        '  process.stdout.write(JSON.stringify({ waited, aErr: a.err, reads: a.reads(), code, sleeps: b.sleeps }));',
        '});',
        '',
      ].join('\n'),
    );
    const r = spawnSync(process.execPath, [probe], {
      encoding: 'utf8',
      timeout: L4_TIMEOUT_MS,
      env: toolChildEnv(process.env),
    });
    expect(r.signal, r.stderr).toBeNull();
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as { waited: { reads: number }; aErr: string[]; reads: number; code: number; sleeps: number[] };
    expect(out.waited).toMatchObject({ reads: 2, unreadable: null });
    expect(out.aErr).toHaveLength(1);
    expect(out.aErr[0]).toContain('waiting');
    expect(out.code).toBe(0);
    expect(out.sleeps).toEqual([15_000]);
  });
});

// ---------------------------------------------------------------------------
// 表 L: the static count — every child that starts one of the five tools goes through the helper
// ---------------------------------------------------------------------------

const TOOL_FIVE = ['merge-pr', 'merge-train', 'precheck', 'wait-verify', 'heavy-runs'];

/**
 * `source` with everything but code blanked out (string and template bodies, and comments, become
 * spaces; length and offsets are kept). A scan over this text cannot read a `spawnSync(` written in a
 * comment or inside a test's own fixture string as a real call — this file has both, and without the
 * mask they read as unhelped children of tools.
 */
function codeOnly(source: string): string {
  const out = source.split('');
  let i = 0;
  let quote: string | null = null;
  let line = false;
  let block = false;
  while (i < source.length) {
    const c = source[i];
    const n = source[i + 1];
    const blank = () => {
      out[i] = c === '\n' ? '\n' : ' ';
    };
    if (line) {
      if (c === '\n') line = false;
      else blank();
      i++;
    } else if (block) {
      if (c === '*' && n === '/') {
        out[i] = ' ';
        out[i + 1] = ' ';
        block = false;
        i += 2;
      } else {
        blank();
        i++;
      }
    } else if (quote) {
      if (c === '\\') {
        blank();
        if (i + 1 < source.length) out[i + 1] = ' ';
        i += 2;
      } else {
        blank();
        if (c === quote) quote = null;
        i++;
      }
    } else if (c === '/' && n === '/') {
      out[i] = ' ';
      out[i + 1] = ' ';
      line = true;
      i += 2;
    } else if (c === '/' && n === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      block = true;
      i += 2;
    } else if (c === '"' || c === "'" || c === '`') {
      out[i] = ' ';
      quote = c;
      i++;
    } else i++;
  }
  return out.join('');
}

/** The text of the call whose `(` is at `from`, up to its matching `)` (offsets from `source`). */
function callText(source: string, from: number): string {
  let depth = 1;
  let i = from;
  let quote: string | null = null;
  let line = false;
  let block = false;
  while (i < source.length && depth > 0) {
    const c = source[i];
    const n = source[i + 1];
    if (line) {
      if (c === '\n') line = false;
      i++;
    } else if (block) {
      if (c === '*' && n === '/') {
        block = false;
        i += 2;
      } else i++;
    } else if (quote) {
      if (c === '\\') i += 2;
      else {
        if (c === quote) quote = null;
        i++;
      }
    } else if (c === '/' && n === '/') {
      line = true;
      i += 2;
    } else if (c === '/' && n === '*') {
      block = true;
      i += 2;
    } else if (c === '"' || c === "'" || c === '`') {
      quote = c;
      i++;
    } else {
      if (c === '(') depth++;
      else if (c === ')') depth--;
      i++;
    }
  }
  return source.slice(from, i - 1);
}

type Declaration = { name: string; value: string };

/**
 * The declarations whose value is exactly one path (`path.join(…)`) or one string literal, read
 * from code positions only. `const block = find('…/precheck.mjs')` is not one: the value is a call
 * whose result is unknown, and counting it would make the scan say "a child" for a file that never
 * starts one.
 */
function pathDeclarations(source: string): Declaration[] {
  const code = codeOnly(source);
  const out: Declaration[] = [];
  for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/g)) {
    const at = (m.index ?? 0) + m[0].length;
    if (source.startsWith('path.join(', at)) {
      out.push({ name: m[1], value: callText(source, at + 'path.join('.length) });
    } else if (source[at] === '"' || source[at] === "'") {
      const end = source.indexOf(source[at], at + 1);
      if (end > at) out.push({ name: m[1], value: source.slice(at, end + 1) });
    }
  }
  return out;
}

/**
 * Every place a test file gives one of the five tool scripts to a process starter, and whether that
 * call gets the helper's env.
 *
 * What counts (P2-3): a starter named with any member prefix (`child_process.spawnSync(`,
 * `cp.spawn(`) and `fork(`, so a call through an imported module object is not missed; and the tool
 * name by basename anywhere in the call's arguments or in a path declaration the call names
 * (`path.join(REPO, 'scripts', 'orchestrate', 'merge-pr.mjs')`, a `path.resolve(…)`, a template
 * string). The env counts only when it is this call's own `env:` expression (P2-3): `toolChildEnv(…)`
 * inline, or `env: <name>` where `<name>` is declared as `toolChildEnv(…)` in the call's own block
 * or an enclosing one. A `const env = { ...process.env }` from a neighbouring function does not
 * count, and neither does `toolChildEnv(…, { noWait: null })` nor any value other than `'1'`
 * (P3-2) — those are the tests that must still wait (L2 / L3), and they say so on the line with
 * `// heavy-wait-control`. Over-inclusive on purpose: a call that merely names such a declaration
 * counts too (the monitor's `tool === 'contract.mjs' ? CONTRACT : WAIT_VERIFY` is the wait-verify
 * child it may become).
 *
 * What is out of scope, so the count is a guard against a child added by accident and not a proof:
 * a wrapper handed the script (or the env already built) as an argument, and a tool started
 * indirectly through a bash script (P3-5). A deliberate rewrite is a reviewer's concern.
 */
const TOOL_RE = /(merge-pr|merge-train|precheck|wait-verify|heavy-runs)\.mjs/g;
const STARTER_RE = /(?<![\w$.])((?:[A-Za-z_$][\w$]*\s*\.\s*)*)(spawnSync|spawn|execFileSync|execFile|execSync|exec|fork)\s*\(/g;
const WAIT_CONTROL_MARK = '// heavy-wait-control';

/** The tool names a text names, by basename (`…/scripts/orchestrate/precheck.mjs` → `precheck`). */
function toolsIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(TOOL_RE)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

/** The innermost `{` (or `[` / `(`) blocks enclosing `at`, outermost first, read from code only. */
function blockChain(code: string, at: number): number[] {
  const open: number[] = [];
  const stack: { at: number; close: string }[] = [];
  const pairs: Record<string, string> = { '{': '}', '[': ']', '(': ')' };
  for (let i = 0; i < at; i++) {
    const c = code[i];
    if (pairs[c]) stack.push({ at: i, close: pairs[c] });
    else if (c === '}' || c === ']' || c === ')') {
      if (stack.length && stack[stack.length - 1].close === c) stack.pop();
    }
  }
  for (const frame of stack) open.push(frame.at);
  return open;
}

/** The text from `from` to the `,` / `}` that closes the expression at its own depth. */
function expressionAt(text: string, from: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return text.slice(from, i);
      depth--;
    } else if ((c === ',' || c === ';') && depth === 0) return text.slice(from, i);
  }
  return text.slice(from);
}

/**
 * The call's own env expression: `env: <expr>` (up to the next top-level `,` / `}`), or the
 * shorthand `{ …, env }`. Both offsets and text are returned, so the caller can say which line.
 */
function envExpression(args: string, base: number): { expr: string; at: number } | null {
  const named = /\benv\s*:\s*/.exec(args);
  if (named) {
    const start = named.index + named[0].length;
    return { expr: expressionAt(args, start), at: base + named.index };
  }
  const shorthand = /[,{]\s*env\s*(?=[,}])/.exec(args);
  if (shorthand) return { expr: 'env', at: base + shorthand.index };
  return null;
}

type EnvDeclaration = { name: string; expr: string; at: number; chain: number[] };

/**
 * `const NAME = toolChildEnv(…)` etc., with the block chain each one sits in. Positions come from
 * the masked code, but the value is read from the source, so a literal (`noWait: '1'`) stays
 * readable (the mask blanks it).
 */
function envDeclarations(source: string, helpers: string[]): EnvDeclaration[] {
  const code = codeOnly(source);
  const helperCall = new RegExp(`\\b(?:${helpers.join('|')})\\s*\\(`);
  const out: EnvDeclaration[] = [];
  for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/g)) {
    const at = (m.index ?? 0) + m[0].length;
    const expr = expressionAt(source, at);
    if (!helperCall.test(expr)) continue;
    out.push({ name: m[1], expr, at, chain: blockChain(code, m.index ?? 0) });
  }
  return out;
}

/**
 * The value given to `noWait`, or `undefined` when it is not named. Read after the colon with no
 * backtracking into the lookahead (`\s*(?!…)` would stop one space short and always pass).
 */
const NO_WAIT_VALUE = new RegExp(String.raw`\bnoWait\s*:\s*([^\s,})]+)`);

/** Whether an env expression builds the helper's env with the default (skip) value (P3-2). */
function helpedExpr(expr: string, helpers: string[]): boolean {
  const helperCall = new RegExp(`\\b(?:${helpers.join('|')})\\s*\\(`);
  if (!helperCall.test(expr)) return false;
  const value = NO_WAIT_VALUE.exec(expr)?.[1];
  // `noWait: null` removes the mark; any value but the exact `'1'` (or `"1"`) is "not asked" (L3).
  return value === undefined || value === "'1'" || value === '"1"';
}

function lineOf(source: string, at: number): number {
  return source.slice(0, at).split('\n').length;
}

interface ToolChildSite {
  tool: string;
  starter: string;
  guarded: boolean;
  /** The line, which is exempt when it says {@link WAIT_CONTROL_MARK} (L2 / L3, P3-2). */
  line: string;
}

/**
 * Every child of one of the five tool scripts in a source, and whether it is guarded. `guarded`
 * is false for a site that must wait on purpose; such a site is allowed only with
 * {@link WAIT_CONTROL_MARK} on its line (or on the line of the declaration it passes).
 */
function toolChildSites(source: string): ToolChildSite[] {
  const code = codeOnly(source);
  const helpers = helperNames(source);
  const declarations = envDeclarations(source, helpers);
  const paths = pathDeclarations(source).filter((d) => toolsIn(d.value).length > 0);
  const out: ToolChildSite[] = [];
  for (const m of code.matchAll(STARTER_RE)) {
    const callAt = m.index ?? 0;
    const args = callText(source, callAt + m[0].length);
    const named = paths.find((d) => new RegExp(`\\b${d.name}\\b`).test(args));
    const tools = [...new Set([...toolsIn(args), ...(named ? toolsIn(named.value) : [])])];
    if (tools.length === 0) continue;
    const env = envExpression(args, callAt + m[0].length);
    let guarded = false;
    let declLine = '';
    if (env) {
      if (env.expr !== 'env' && helpedExpr(env.expr, helpers)) guarded = true;
      else if (/^[A-Za-z_$][\w$]*$/.test(env.expr)) {
        const callChain = blockChain(code, callAt);
        const decl = declarations.find((d) => d.name === env.expr && d.chain.every((b) => callChain.includes(b)));
        if (decl) {
          guarded = helpedExpr(decl.expr, helpers);
          declLine = source.split('\n')[lineOf(source, decl.at) - 1] ?? '';
        }
      }
    }
    for (const tool of tools) {
      out.push({ tool, starter: m[2], guarded, line: `${source.split('\n')[lineOf(source, callAt) - 1] ?? ''}\n${declLine}` });
    }
  }
  return out;
}

/** The helper's exported name, and whatever a file renames it to on import. */
function helperNames(source: string): string[] {
  const names = ['toolChildEnv'];
  const imports = /import\s*\{([^}]*)\}\s*from\s*['"][^'"]*orchestrate-tool-child['"]/g;
  for (const m of source.matchAll(imports)) {
    const alias = /\btoolChildEnv\s+as\s+([A-Za-z_$][\w$]*)/.exec(m[1]);
    if (alias) names.push(alias[1]);
  }
  return names;
}

/** The `tests/` sources a spawn can be written in (the fixtures' own data is not test code). */
function testSources(dir = path.join(REPO_ROOT, 'tests')): string[] {
  return sourceFiles(dir, (name) => name !== 'fixtures' && name !== 'node_modules');
}

/** The product's sources the env must not be set in: scripts / src / .claude / docs. */
function productSources(): string[] {
  return ['scripts', 'src', '.claude', 'docs'].flatMap((dir) => {
    const base = path.join(REPO_ROOT, dir);
    return fs.existsSync(base) ? sourceFiles(base) : [];
  });
}

/** The `.ts` / `.mjs` files under `dir`, skipping directories the filter rejects. */
function sourceFiles(dir: string, keepDir = (name: string) => name !== 'node_modules'): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (keepDir(entry.name)) out.push(...sourceFiles(p, keepDir));
    } else if (/\.(ts|mjs)$/.test(entry.name)) out.push(p);
  }
  return out;
}

/**
 * `source` with comments blanked but string contents kept (offsets unchanged). {@link codeOnly}
 * blanks strings too, which would hide `env['CM_HEAVY_RUNS_NO_WAIT'] = …`; for the addendum check
 * only comments are noise, so this is the right mask.
 */
function withoutComments(source: string): string {
  const out = source.split('');
  let i = 0;
  let quote: string | null = null;
  let line = false;
  let block = false;
  while (i < source.length) {
    const c = source[i];
    const n = source[i + 1];
    if (line) {
      if (c === '\n') line = false;
      else out[i] = ' ';
      i++;
    } else if (block) {
      if (c === '*' && n === '/') {
        out[i] = ' ';
        out[i + 1] = ' ';
        block = false;
        i += 2;
      } else {
        out[i] = c === '\n' ? '\n' : ' ';
        i++;
      }
    } else if (quote) {
      if (c === '\\') i += 2;
      else {
        if (c === quote) quote = null;
        i++;
      }
    } else if (c === '/' && n === '/') {
      out[i] = ' ';
      out[i + 1] = ' ';
      line = true;
      i += 2;
    } else if (c === '/' && n === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      block = true;
      i += 2;
    } else if (c === '"' || c === "'" || c === '`') {
      quote = c;
      i++;
    } else i++;
  }
  return out.join('');
}

/**
 * Whether the skip env is set in `source` (comments aside). The literal name and the constant's
 * name count; a set is an assignment to `process.env.X`, a bracket assignment (`env[NAME] =`), or
 * the name as an object key (`{ NAME: … }`, `{ [NAME]: … }`). A read (`=== '1'`), a `delete`, and
 * the constant's own declaration are not sets.
 */
function envSetIn(source: string): boolean {
  return ENV_ASSIGN_CODE.test(withoutComments(source));
}

/**
 * The assignment and object-key forms of a set, for the literal name (quoted or bare) and the
 * constant. Built from strings: a quote inside a regex literal desyncs {@link codeOnly}, and this
 * file is one of the sources it scans.
 */
const ENV_REF = String.raw`(?:['"]?${NO_WAIT_ENV}['"]?|NO_WAIT_ENV)`;
const ENV_ASSIGN_CODE = new RegExp(
  [
    String.raw`(?<![\w$])process\.env\.` + ENV_REF + String.raw`\s*=(?!=)`,
    String.raw`\[\s*` + ENV_REF + String.raw`\s*\]\s*=(?!=)`,
    String.raw`[{,]\s*\[?\s*` + ENV_REF + String.raw`\s*\]?\s*:(?!:)`,
  ].join('|'),
);

describe('表 L: the static count of tool children (#4544 PR-c 4)', () => {
  it('every test that starts one of the five tools as a child passes the helper env', () => {
    const sites: { file: string; tool: string; starter: string; guarded: boolean; allowed: boolean }[] = [];
    for (const file of testSources()) {
      for (const site of toolChildSites(fs.readFileSync(file, 'utf8'))) {
        sites.push({
          file: path.relative(REPO_ROOT, file),
          tool: site.tool,
          starter: site.starter,
          guarded: site.guarded,
          allowed: site.line.includes(WAIT_CONTROL_MARK),
        });
      }
    }
    // The table itself (P3-1): the two the brief names, plus this file's own children. An exact
    // list, so a new child shows up here as a difference rather than passing a loose count.
    expect(sites.map((s) => `${s.file}: ${s.starter} of ${s.tool}`)).toEqual([
      'tests/unit/scripts/orchestrate/heavy-runs-4631.test.ts: spawn of heavy-runs',
      'tests/unit/scripts/orchestrate/heavy-runs-4631.test.ts: spawnSync of heavy-runs',
      'tests/unit/scripts/orchestrate/merge-pr-queue-4277.test.ts: spawnSync of merge-pr',
      'tests/unit/skills/orchestrate-monitor/monitor-stale-checkout-4574.test.ts: spawnSync of wait-verify',
    ]);
    // A child that must wait (L2 / L3) is the only unguarded one, and it says so on its line.
    const unguarded = sites.filter((s) => !s.guarded).map((s) => `${s.file}: ${s.starter} of ${s.tool}`);
    expect(unguarded).toEqual(['tests/unit/scripts/orchestrate/heavy-runs-4631.test.ts: spawn of heavy-runs']);
    expect(sites.filter((s) => !s.guarded).every((s) => s.allowed)).toBe(true);
  });

  // P2-4 (the PM's addendum): the env is set in exactly one place — the helper. The product never
  // sets it (it reads it at one place, the entry-side read); a mention in a comment or a fixture
  // string is not a set; the string-keyed form is read from the raw text, the identifier forms from
  // the masked code.
  it('the skip env is set only by the helper; the product names it only to read it', () => {
    const setters: string[] = [];
    for (const file of [...testSources(), ...productSources()]) {
      if (!envSetIn(fs.readFileSync(file, 'utf8'))) continue;
      setters.push(path.relative(REPO_ROOT, file));
    }
    expect(setters).toEqual(['tests/helpers/orchestrate-tool-child.ts']);
  });

  it('the product names the env only to read it, and does not export it (P3-4)', () => {
    const product = fs.readFileSync(path.join(REPO_ROOT, 'scripts/orchestrate/heavy-runs.mjs'), 'utf8');
    // One string literal (the constant's value) and one read; no second `CM_HEAVY_RUNS_NO_WAIT=1`.
    expect(product.match(new RegExp(`'${NO_WAIT_ENV}'`, 'g'))).toHaveLength(1);
    expect(product).not.toContain('export const NO_WAIT_ENV');
    // The helper's copy is the same name: L1 proves it end to end (a child with the helper env skips).
    expect(product).toContain(`const NO_WAIT_ENV = '${NO_WAIT_ENV}';`);
    // What it does do: read the env once, through the constant.
    expect(codeOnly(product)).toContain(`process.env[NO_WAIT_ENV]`);
    // A set would be a finding: the product is not one (only the constant's own declaration).
    expect(envSetIn(product)).toBe(false);
  });

  // Negative controls for the addendum, confirmed red before the rule was written (r2).
  it('the addendum rule is not vacuous: each way of setting the env is a finding', () => {
    for (const source of [
      `process.env[${NO_WAIT_ENV}] = '1';`,
      `process.env.${NO_WAIT_ENV} = '1';`,
      `process.env['${NO_WAIT_ENV}'] = '1';`,
      `const out = {};\nout[${NO_WAIT_ENV}] = '1';`,
      `const env = { ${NO_WAIT_ENV}: '1' };`,
      `const env = { [${NO_WAIT_ENV}]: '1' };`,
    ]) {
      expect(envSetIn(source), source).toBe(true);
    }
    // A read, a comparison and the constant's own declaration are not sets.
    for (const source of [
      `return process.env[${NO_WAIT_ENV}] === '1';`,
      `if (process.env[${NO_WAIT_ENV}] !== '1') return false;`,
      `const ${NO_WAIT_ENV} = '${NO_WAIT_ENV}';`,
      `delete out[${NO_WAIT_ENV}];`,
      // The product's own read: `process.env[NO_WAIT_ENV]`.
      `return process.env[NO_WAIT_ENV] === '1';`,
    ]) {
      expect(envSetIn(source), source).toBe(false);
    }
  });

  it('the count is not vacuous: an unhelped spawn of each of the five is a finding', () => {
    for (const tool of TOOL_FIVE) {
      const source = [
        `const SCRIPT = path.join(REPO, 'scripts/orchestrate/${tool}.mjs');`,
        "const r = spawnSync(process.execPath, [SCRIPT, '--x'], { encoding: 'utf8' });",
        '',
      ].join('\n');
      expect(toolChildSites(source).map(({ tool: t, starter, guarded }) => ({ tool: t, starter, guarded })), tool).toEqual([
        { tool, starter: 'spawnSync', guarded: false },
      ]);
    }
    // ...and the helped form is not flagged, so the rule is about the env and nothing else.
    const helped = [
      "const SCRIPT = path.join(REPO, 'scripts/orchestrate/precheck.mjs');",
      'const r = spawnSync(process.execPath, [SCRIPT], { env: toolChildEnv(process.env) });',
      '',
    ].join('\n');
    expect(toolChildSites(helped).map(({ tool, starter, guarded }) => ({ tool, starter, guarded }))).toEqual([
      { tool: 'precheck', starter: 'spawnSync', guarded: true },
    ]);
    // A binding that is not a single path (a comment or a string that merely mentions the tool) is
    // not counted, so the count cannot be widened into "every file that says the word".
    expect(toolChildSites("const block = find('scripts/orchestrate/precheck.mjs');\nspawnSync('bash', ['-n'], { input: block });\n")).toEqual([]);
  });

  it('the count reads the forms the review named (P2-3): member prefixes, fork, and split paths', () => {
    const cases: { name: string; source: string; expect: { tool: string; starter: string; guarded: boolean }[] }[] = [
      // A starter through an imported module object, and `fork`.
      {
        name: 'child_process.spawnSync',
        source: "child_process.spawnSync(process.execPath, [path.join(REPO, 'scripts/orchestrate/precheck.mjs')], {});\n",
        expect: [{ tool: 'precheck', starter: 'spawnSync', guarded: false }],
      },
      {
        name: 'cp.spawn',
        source: "cp.spawn(process.execPath, [path.join(REPO, 'scripts/orchestrate/wait-verify.mjs')], {});\n",
        expect: [{ tool: 'wait-verify', starter: 'spawn', guarded: false }],
      },
      {
        name: 'fork',
        source: "fork(path.join(REPO, 'scripts/orchestrate/merge-train.mjs'), [], {});\n",
        expect: [{ tool: 'merge-train', starter: 'fork', guarded: false }],
      },
      // A path built by parts, by path.resolve, or by a template: the basename is what is read.
      {
        name: 'path.join by parts',
        source: "spawnSync(process.execPath, [path.join(REPO, 'scripts', 'orchestrate', 'merge-pr.mjs')], {});\n",
        expect: [{ tool: 'merge-pr', starter: 'spawnSync', guarded: false }],
      },
      {
        name: 'path.resolve',
        source: "spawnSync(process.execPath, [path.resolve(REPO, 'scripts/orchestrate/heavy-runs.mjs')], {});\n",
        expect: [{ tool: 'heavy-runs', starter: 'spawnSync', guarded: false }],
      },
      {
        name: 'a template string',
        source: 'spawnSync(process.execPath, [`${REPO}/scripts/orchestrate/precheck.mjs`], {});\n',
        expect: [{ tool: 'precheck', starter: 'spawnSync', guarded: false }],
      },
      // The same forms helped are not findings: the rule is the env, not the shape.
      {
        name: 'cp.spawn with the helper inline',
        source: "cp.spawn(process.execPath, [path.join(REPO, 'scripts/orchestrate/precheck.mjs')], { env: toolChildEnv(process.env) });\n",
        expect: [{ tool: 'precheck', starter: 'spawn', guarded: true }],
      },
      {
        name: 'fork with the helper inline',
        source: "fork(path.join(REPO, 'scripts/orchestrate/precheck.mjs'), [], { env: toolChildEnv(process.env) });\n",
        expect: [{ tool: 'precheck', starter: 'fork', guarded: true }],
      },
      // A neighbouring function's `const env = { ...process.env }` does not guard this call (P2-3).
      {
        name: 'an env of another function',
        source: [
          'function other() {',
          '  const env = { ...process.env };',
          '  return env;',
          '}',
          "const r = spawnSync(process.execPath, [path.join(REPO, 'scripts/orchestrate/precheck.mjs')], { env });",
          '',
        ].join('\n'),
        expect: [{ tool: 'precheck', starter: 'spawnSync', guarded: false }],
      },
      // ...while the same function's helper-built `env` does (the queue's real child).
      {
        name: 'an env of the same function',
        source: [
          'function child() {',
          '  const env = toolChildEnv(process.env, { omit: ["X"] });',
          "  return spawnSync(process.execPath, [path.join(REPO, 'scripts/orchestrate/merge-pr.mjs')], { env });",
          '}',
          '',
        ].join('\n'),
        expect: [{ tool: 'merge-pr', starter: 'spawnSync', guarded: true }],
      },
      // A value that is not exactly `1` (P3-2) is a finding unless the line says so.
      {
        name: 'noWait: null',
        source: "spawnSync(process.execPath, [path.join(REPO, 'scripts/orchestrate/heavy-runs.mjs')], { env: toolChildEnv(process.env, { noWait: null }) });\n",
        expect: [{ tool: 'heavy-runs', starter: 'spawnSync', guarded: false }],
      },
      {
        name: 'noWait: 0',
        source: "spawnSync(process.execPath, [path.join(REPO, 'scripts/orchestrate/heavy-runs.mjs')], { env: toolChildEnv(process.env, { noWait: '0' }) });\n",
        expect: [{ tool: 'heavy-runs', starter: 'spawnSync', guarded: false }],
      },
      {
        name: 'noWait: 1 is the default and is helped',
        source: "spawnSync(process.execPath, [path.join(REPO, 'scripts/orchestrate/heavy-runs.mjs')], { env: toolChildEnv(process.env, { noWait: '1' }) });\n",
        expect: [{ tool: 'heavy-runs', starter: 'spawnSync', guarded: true }],
      },
    ];
    for (const { name, source, expect: expected } of cases) {
      expect(toolChildSites(source).map(({ tool, starter, guarded }) => ({ tool, starter, guarded })), name).toEqual(expected);
    }
  });
});


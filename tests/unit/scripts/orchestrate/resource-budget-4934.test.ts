/**
 * Issue #4934 S1b: merge-pr, merge-train and wait-verify wait for the machine (the other heavy runs, and
 * cpu.heavy) within a budget. When it runs out, or `ps` / the lock cannot be read, they end as a hold —
 * exit 3, nothing started, nothing pushed, nothing recorded as ok.
 *
 * The rows and what each one expects are in resource-budget-4934.oracle.ts (design 4934-s1b §4). Here is
 * how each is played: the real `main`s, the real lock (machine-lock-sync.mjs) under a temporary root, the
 * real `spawnSync` on a fake `ps` found through PATH, and a fake `git` / `gh` (merge-train: real git in
 * repositories under os.tmpdir()). Two functions are wrapped, never replaced: `spawnSync` and
 * `acquireMachineLockSync` note what they were asked, answer what they answer, and let a row move the clock
 * between the two. The one exception is a lock asked for with no way to abandon it and more than 10 s to
 * wait — what the tools did before S1b: it is noted as asked, and tried for 500 ms.
 *
 * A row's clock is a number the fake sleep moves. In a row that waits for the lock in real time (`real`, with
 * a budget of at most 3 s) that number also takes in the time inside the lock's own call, and nothing else:
 * how long the fake `ps` takes to start is no part of any budget. For the same reason a `ps` that is to
 * answer may take 20 s for real, whatever cap the tool gave it (the cap is noted, and judged by `capsOk`);
 * one that is to hang is killed at the tool's own cap, 1 s or less.
 *
 * The waits are the ones the entries give (`entryWaits`, with a fake `error` and `sleep`), and the precheck
 * inside gets what merge-pr and merge-train gave it. A row changes the budget's number, or takes one key out.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from 'node:child_process';
import ts from 'typescript';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { toolChildEnv } from '../../../helpers/orchestrate-tool-child';
import { walkTree } from '../../../helpers/tolerant-walk';
import { appendRecord, readRecords } from '../../../../scripts/orchestrate/run-log.mjs';
import * as precheckModule from '../../../../scripts/orchestrate/precheck.mjs';
import { LAST_REQUIRED_CHECKS, main as mergePrMain, mergeLockName } from '../../../../scripts/orchestrate/merge-pr.mjs';
import { main as mergeTrainMain, trainLockName } from '../../../../scripts/orchestrate/merge-train.mjs';
import { main as waitVerifyMain } from '../../../../scripts/orchestrate/wait-verify.mjs';
import { readPsReal, waitForNoHeavy } from '../../../../scripts/orchestrate/heavy-runs.mjs';
import { acquireMachineLockSync, lockPathOf, queueDirOf, sleepSync, ticketName } from '../../../../scripts/orchestrate/machine-lock-sync.mjs';
import {
  COUNTS, EQUIVALENT_MUTATIONS, GREEN_CONTROLS, GUARD_ROWS, HELD_DOC, HELD_TEXT, MUTATIONS, ROWS, UNCONFIRMED_DOC, WAIT_FIRST, heldOf, unconfirmedOf,
  BUDGETS, ENTRY_KEYS, INNER_KEYS, MAY_MISS, NO_BUDGETS, NOT_GIVEN, OLD_ANSWERS, OUTSIDE_REDS, WAIT_VALUES, eachKey, type Tool,
} from './resource-budget-4934.oracle';
import { HEAD_A, HEAD_B, fakeGit, openPr } from './pr-fake';

type Obs = Record<string, unknown>;
type SpawnArgs = [string, string[]?, Record<string, unknown>?];
type RealSpawn = (...args: SpawnArgs) => SpawnSyncReturns<string>;
interface LockOptions { root: string; timeoutMs: number; shouldAbandon?: () => boolean }
interface Lock { acquired: boolean; waitedMs: number; heldBy: string | null; outcome?: string; unknown?: { point: string; code: string }; release: () => string }
type RealLock = (name: string, options: LockOptions) => Lock;

const bench = vi.hoisted(() => ({
  onSpawn: null as null | ((args: unknown[], real: unknown) => unknown),
  onLock: null as null | ((name: string, options: unknown, real: unknown) => unknown),
}));
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const wrapped = (...args: unknown[]) =>
    bench.onSpawn ? bench.onSpawn(args, real.spawnSync) : (real.spawnSync as (...a: unknown[]) => unknown)(...args);
  return { ...real, spawnSync: wrapped, default: { ...real, spawnSync: wrapped } };
});
vi.mock('../../../../scripts/orchestrate/machine-lock-sync.mjs', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../scripts/orchestrate/machine-lock-sync.mjs')>();
  const take = real.acquireMachineLockSync as unknown as (name: string, options: unknown) => unknown;
  return { ...real, acquireMachineLockSync: (name: string, options: unknown) => (bench.onLock ? bench.onLock(name, options, take) : take(name, options)) };
});

// ------------------------------------------------------------------ the product, by name

interface Timers { clock?: () => number; sleep?: (ms: number) => void }
interface Window { grant: (cap: number) => number | null; close: () => void; waitedMs: () => number }
interface Budget { open: () => Window }
interface WaitAnswer { state?: string; point?: string; errno?: string }
interface BudgetModule {
  makeResourceBudget: (totalMs: number, timers?: Timers) => Budget;
  budgetedWait: (o: Record<string, unknown>) => WaitAnswer;
  entryWaits?: (tool: string, seams?: Record<string, unknown>) => Obs;
  /** Until `entryWaits` (the 9th version), as `realStepWaiter` below. */
  budgetedOuterWait?: (o: Record<string, unknown>) => (budget: unknown) => WaitAnswer;
  budgetedAcquire: (o: Record<string, unknown>) => Lock;
  rerunHint: (cause: Record<string, unknown>, tool: string) => string;
}
const ORCH = path.resolve(__dirname, '../../../../scripts/orchestrate');
const BUDGET_PATH = path.join(ORCH, 'resource-budget.mjs');
/** null before the module exists: the entries then get today's waits, and the rows are red one by one. */
let budgetModule: BudgetModule | null = null;
beforeAll(async () => {
  if (fs.existsSync(BUDGET_PATH)) budgetModule = (await import(/* @vite-ignore */ BUDGET_PATH)) as unknown as BudgetModule;
});
const product = (): BudgetModule => {
  if (!budgetModule) throw new Error('scripts/orchestrate/resource-budget.mjs does not exist');
  return budgetModule;
};
const entryWaitsOf = (tool: Tool, seams?: Record<string, unknown>): Obs => {
  const { entryWaits } = product();
  if (!entryWaits) throw new Error('scripts/orchestrate/resource-budget.mjs entryWaits does not exist');
  return entryWaits(tool, seams);
};
const { main: precheckMain, parseNote } = precheckModule;
const steps = precheckModule as unknown as {
  realStepWaiter?: (label: string, seams: Record<string, unknown>) => (limit: unknown) => unknown;
  stepHeavyWaiter: (deps: Record<string, unknown>) => (timeoutMs: number) => unknown;
};

// ------------------------------------------------------------------ the rig of one row

type Stage = 'before' | 'outer' | 'between' | 'step';
type PsMode = 'idle' | 'busy' | 'precheck' | 'fail' | 'hang' | 'real';
interface Read { stage: Stage; n: number; ms: unknown; left: number }
interface Knobs {
  budgetMs?: number;
  /** The time inside the lock's own call is real, and so are its sleeps. */
  real?: boolean;
  ps?: (read: Read) => PsMode;
  /** After `ps` answered, before the tool reads the answer. */
  onRead?: (read: Read) => void;
  /** After the lock was taken, before the tool is told. */
  onLock?: (tries: number, lockPath: string) => void;
  /** Where the budget is used up between the window's opening and its first grant. */
  zeroAt?: 'outer' | 'step' | 'lock';
  /** What the handle says it waited. */
  handleWaitedMs?: number;
  etime?: PsMode;
  aroundEtime?: { before?: () => void; after?: () => void };
  /** A key taken out of what the entry gives its `main`; of what merge-pr / merge-train give their precheck. */
  drop?: string;
  dropInner?: string;
  /** What the precheck gets under `dropInner` instead of nothing. */
  innerAs?: unknown;
  /** More of what the precheck gets, over what it was given. */
  innerAlso?: Obs;
}

const HEAVY = 'cpu.heavy';
const T0 = Date.UTC(2026, 11, 23, 0, 0);
const BUDGET_MS = BUDGETS['merge-pr'];
const VERIFY_BUDGET_MS = BUDGETS['wait-verify'];
/** What a fake `ps` that answers may really take on a crowded machine. */
const PS_ANSWER_MS = 20_000;

interface Rig {
  t: number;
  wall: number;
  jump: number;
  stage: Stage;
  budgetMs: number;
  reads: Read[];
  etimes: unknown[];
  releases: string[];
  errors: string[];
  logs: string[];
  knobs: Knobs;
  /** What the entry gives its `main`, and the key the row takes out of it. */
  entry: Obs;
  absent: Obs;
  /** The keys the precheck inside was given; null: none was started. */
  inner: string[] | null;
  budgetDeps: { resourceBudgetMs: unknown; resourceTimers: Timers };
  outer: (budget: unknown) => unknown;
  step: (limit: unknown) => unknown;
  /** The step wait of a `main` without a budget (precheck.mjs stepHeavyWaiter). */
  plainStep: (timeoutMs: number) => unknown;
  error: (line: string) => void;
  log: (line: string) => void;
  sleep: (ms: number) => void;
  /** What the acquisition sleeps with: for real inside the lock's own call of a `real` row. */
  lockSleep: (ms: number) => void;
  now: () => Date;
  canTake: (name: string, root: string) => boolean;
  waits: () => Obs;
}
/** The rig of the call that is running: its clock is what a row moves. */
let running: Rig | null = null;
const current = (): Rig => {
  if (!running) throw new Error('no row is running');
  return running;
};

/** A fake sleep was cut off: the row did not end by itself. */
let endless = false;
/** What a row found gone when it read it: the row is red for that, whatever its keys say. Read by `readOr`, which gives a text no row expects, never an exception. */
const unread: string[] = [];
function readOr<T>(what: string, read: () => T): T | string {
  try {
    return read();
  } catch (err) {
    return `not read (${unread.push(`${what}: ${err}`)})`;
  }
}
let tmp: string;
let heavyRoot: string;
let modeFile: string;
const savedEnv: Record<string, string | undefined> = {};
const children: ChildProcess[] = [];
const locked: string[] = [];

function chmod(target: string, mode: number) {
  locked.push(target);
  fs.chmodSync(target, mode);
}
function restoreModes() {
  for (const target of locked.splice(0).reverse()) if (fs.existsSync(target)) fs.chmodSync(target, 0o755);
}

function makeRig(knobs: Knobs = {}, tool: Tool = 'merge-pr'): Rig {
  const budgetMs = knobs.budgetMs ?? (budgetModule?.entryWaits?.(tool).resourceBudgetMs as number | undefined) ?? BUDGETS[tool];
  const rig = {
    knobs, budgetMs, t: 0, slept: 0, lockedMs: 0, lockFrom: null as number | null, wall: 0, jump: 0, stage: 'before' as Stage, probing: false,
    counts: { before: 0, outer: 0, between: 0, step: 0 } as Record<Stage, number>,
    reads: [] as Read[], etimes: [] as unknown[], lockCaps: [] as number[], lockLeft: [] as number[], releases: [] as string[],
    errors: [] as string[], logs: [] as string[], inner: null as string[] | null,
  };
  const elapsed = () => rig.t + rig.lockedMs + (rig.lockFrom === null ? 0 : performance.now() - rig.lockFrom);
  const left = () => budgetMs - elapsed();
  const clock = () => {
    const at = elapsed();
    rig.t += rig.jump;
    rig.jump = 0;
    return at;
  };
  const sleep = (ms: number) => {
    rig.t += ms;
    rig.slept += ms;
    endless = rig.slept > 1_000_000;
    if (endless) throw new Error('the wait did not end');
  };
  const lockSleep = (ms: number) => (rig.lockFrom === null ? sleep(ms) : sleepSync(ms));
  const error = (line: string) => void rig.errors.push(line);
  const log = (line: string) => void rig.logs.push(line);

  bench.onSpawn = (args, real) => {
    const [command, argv = []] = args as SpawnArgs;
    const options = (args as SpawnArgs)[2] ?? {};
    const go = () => (real as RealSpawn)(...(args as SpawnArgs));
    if (command !== 'ps') return go();
    if (argv[0] !== '-axo') {
      rig.etimes.push(options.timeout);
      knobs.aroundEtime?.before?.();
      fs.writeFileSync(modeFile, knobs.etime ?? 'real');
      const out = go();
      knobs.aroundEtime?.after?.();
      return out;
    }
    const read: Read = { stage: rig.stage, n: ++rig.counts[rig.stage], ms: options.timeout, left: left() };
    rig.reads.push(read);
    const mode = knobs.ps?.(read) ?? 'idle';
    fs.writeFileSync(modeFile, mode);
    const answers = mode !== 'hang' && Number(options.timeout) > 0;
    const out = answers ? (real as RealSpawn)(command, argv, { ...options, timeout: PS_ANSWER_MS }) : go();
    knobs.onRead?.(read);
    return out;
  };
  bench.onLock = (name, given, realTake) => {
    const options = given as LockOptions;
    const take = realTake as RealLock;
    if (name !== HEAVY || rig.probing) return take(name, options);
    rig.lockCaps.push(options.timeoutMs);
    rig.lockLeft.push(left());
    const endless = options.timeoutMs > 10_000 && !options.shouldAbandon;
    if (knobs.real) rig.lockFrom = performance.now();
    let lock: Lock;
    try {
      lock = take(name, endless ? { ...options, timeoutMs: 500 } : options);
    } finally {
      if (rig.lockFrom !== null) rig.lockedMs += performance.now() - rig.lockFrom;
      rig.lockFrom = null;
    }
    if (!lock.acquired) return lock;
    const release = lock.release;
    lock.release = () => {
      try {
        const answer = release();
        rig.releases.push(answer);
        return answer;
      } catch (err) {
        rig.releases.push('threw');
        throw err;
      }
    };
    if (knobs.handleWaitedMs !== undefined) lock.waitedMs = knobs.handleWaitedMs;
    knobs.onLock?.(rig.lockCaps.length, lockPathOf(options.root, name));
    return lock;
  };

  const during = <T>(stage: Stage, wait: () => T): T => {
    rig.stage = stage;
    if (knobs.zeroAt === stage) rig.jump = budgetMs;
    try {
      return wait();
    } finally {
      rig.stage = 'between';
    }
  };
  const seams = { label: 't', error, sleep };
  const plain = { ...seams, readPs: readPsReal, now: () => rig.t, selfPid: process.pid };
  const plainWait = steps.stepHeavyWaiter(plain);
  /** What the entry gives (I6), from the function it calls; before that exists, what the entry then made. */
  const entry: Obs = budgetModule?.entryWaits || knobs.drop
    ? entryWaitsOf(tool, { error, sleep })
    : { resourceBudgetMs: budgetMs, waitHeavy: budgetModule?.budgetedOuterWait?.(seams) ?? (() => waitForNoHeavy(plain)), waitHeavyStep: budgetModule ? steps.realStepWaiter?.('t', seams) : plainWait };
  const outer = (budget: unknown) => during('outer', () => (entry.waitHeavy as (b: unknown) => unknown)(budget));
  const plainStep = (timeoutMs: number) => during('step', () => plainWait(timeoutMs));
  const step = (limit: unknown) => {
    const answer = during('step', () => (entry.waitHeavyStep as (b: unknown) => unknown)(limit));
    if (knobs.zeroAt === 'lock') rig.jump = budgetMs;
    return answer;
  };
  /** Whether another acquisition really gets the lock. */
  const canTake = (name: string, root: string) => {
    rig.probing = true;
    try {
      const lock = acquireMachineLockSync(name, { root, timeoutMs: 300 }) as unknown as Lock;
      return lock.acquired && lock.release() === 'released';
    } catch {
      return false;
    } finally {
      rig.probing = false;
    }
  };
  const within = (cap: unknown, limit: number) => Number.isInteger(cap) && (cap as number) >= 1 && (cap as number) <= limit;
  const capsOk = () => rig.reads.every((r) => within(r.ms, r.left)) && rig.lockCaps.every((cap, i) => within(cap, rig.lockLeft[i]));
  /** What every row can say about its waits; taken before the lock is probed. */
  const waits = (): Obs => ({
    reads: rig.reads.length,
    outerReads: rig.counts.outer,
    stepReads: rig.counts.step,
    firstOuterCap: rig.reads.find((r) => r.stage === 'outer')?.ms ?? null,
    lastOuterCap: rig.reads.filter((r) => r.stage === 'outer').at(-1)?.ms ?? null,
    zeroTimeouts: rig.reads.filter((r) => r.ms === 0).length,
    lockCaps: [...rig.lockCaps],
    lockTries: rig.lockCaps.length,
    releases: [...rig.releases],
    tickets: ticketsLeft(),
    capsOk: capsOk(),
    inBudget: rig.slept <= budgetMs,
    saidMoved: rig.errors.some((line) => /HEAD(?: of the train)? moved from/.test(line)),
  });
  running = Object.assign(rig, {
    entry, absent: knobs.drop ? { [knobs.drop]: undefined } : {}, outer, step, plainStep, error, log, sleep, lockSleep, canTake, waits, now: () => new Date(T0 + rig.wall + rig.t),
    budgetDeps: { resourceBudgetMs: knobs.budgetMs ?? entry.resourceBudgetMs, resourceTimers: { clock, sleep: lockSleep } },
  });
  return running;
}

function ticketsLeft(): number {
  try {
    return fs.readdirSync(queueDirOf(heavyRoot, HEAVY)).filter((name) => /^\d{12}$/.test(name)).length;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : -1;
  }
}

beforeEach(() => {
  endless = false;
  unread.length = 0;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-resource-budget-4934-'));
  heavyRoot = path.join(tmp, 'locks');
  const bin = path.join(tmp, 'bin');
  modeFile = path.join(bin, 'mode');
  for (const dir of [heavyRoot, bin]) fs.mkdirSync(dir);
  const own = 'echo "$PPID 1 node node /w/scripts/orchestrate/merge-pr.mjs"';
  fs.writeFileSync(path.join(bin, 'ps'), [
    '#!/bin/sh',
    `case "$(cat '${modeFile}')" in`,
    '  real) exec /bin/ps "$@" ;;',
    "  fail) echo 'ps: no' >&2; exit 1 ;;",
    '  hang) exec /bin/sleep 5 ;;',
    `  busy) ${own}; echo '999999 1 node node /w/node_modules/.bin/vitest run' ;;`,
    `  precheck) ${own}; echo '999998 1 node node /w/b/scripts/orchestrate/precheck.mjs --issue 2' ;;`,
    `  *) ${own} ;;`,
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });
  for (const name of ['HOME', 'PATH', 'CM_VERIFY_LOCK_ROOT', 'CM_HEAVY_RUNS_NO_WAIT']) savedEnv[name] = process.env[name];
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ''}`;
  process.env.CM_VERIFY_LOCK_ROOT = heavyRoot;
  delete process.env.CM_HEAVY_RUNS_NO_WAIT;
});
afterEach(() => {
  bench.onSpawn = null;
  bench.onLock = null;
  vi.restoreAllMocks();
  for (const child of children.splice(0)) child.kill('SIGKILL');
  restoreModes();
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ------------------------------------------------------------------ what a row puts on the lock

/** Another living process that holds cpu.heavy until the test ends. */
async function startHolder(): Promise<number> {
  const events = path.join(tmp, 'holder.jsonl');
  const actor = path.resolve(__dirname, '../../verification/fixtures/lock-actor-4277.mjs');
  const child = spawn(process.execPath, [actor, path.join(ORCH, 'machine-lock-sync.mjs'), heavyRoot, HEAVY, '50', '120000', '20000', events], { stdio: 'ignore' });
  children.push(child);
  const until = performance.now() + 20_000;
  while (!(fs.existsSync(events) && fs.readFileSync(events, 'utf8').includes('"acquired"'))) {
    if (performance.now() > until) throw new Error('the holder did not take the lock');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return child.pid as number;
}
function startSleeper(): ChildProcess & { pid: number } {
  const child = spawn('/bin/sleep', ['120'], { stdio: 'ignore' });
  children.push(child);
  return child as ChildProcess & { pid: number };
}
function sealQueue(mode: number) {
  const dir = queueDirOf(heavyRoot, HEAVY);
  fs.mkdirSync(dir, { recursive: true });
  chmod(dir, mode);
}
function putOwner(text: string): string {
  const dir = lockPathOf(heavyRoot, HEAVY);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'owner'), text);
  return path.join(dir, 'owner');
}
function putTicket(n: number, text: string): string {
  const dir = queueDirOf(heavyRoot, HEAVY);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, ticketName(n));
  fs.writeFileSync(file, text);
  return file;
}
const recordOf = (pid: number, more: Record<string, unknown> = {}) =>
  JSON.stringify({ pid, host: os.hostname(), token: `of-${pid}-${JSON.stringify(more).length}`, createdAt: Date.now(), deadline: Date.now() + 3_600_000, ...more });
const isDone = (file: string) => readOr('ticket', () => JSON.parse(fs.readFileSync(file, 'utf8')).done === true);

// ------------------------------------------------------------------ what every entry writes

const note = (text: unknown) => String(text ?? '');
const logOf = (log: ReturnType<typeof readRecords>) => (readOr('run log', () => fs.statSync(log.file)), log.logRecords);
/** The precheck lines a run wrote; the ones the row's work was recorded with have no `key=`. */
const writtenPrechecks = (runDir: string, issues: string): { result: string; note?: string; mutexSec?: number }[] =>
  readRecords(runDir, issues).records.filter((r: { stage: string; note?: string }) => r.stage === 'precheck' && /(^| )key=/.test(r.note ?? ''));

function precheckObs(runDir: string, issues: string): { obs: Obs; note: string } {
  const written = writtenPrechecks(runDir, issues);
  const last = written.at(-1);
  return {
    obs: { prechecks: written.length, precheckResult: last?.result ?? null, status: last ? parseNote(last.note) : null, mutexFromHandle: last?.mutexSec === 4 },
    note: note(last?.note),
  };
}
/** The hold as each place tells it, word for word. */
const heldTexts = (texts: string[]) => texts.map((text) => HELD_TEXT.exec(text)?.[0]).filter((text): text is string => text !== undefined);

function heldObs(rig: Rig, exitText: string, precheckNote: string, holder: number | null): Obs {
  const held = heldOf(exitText);
  const by = note(held?.heldBy);
  const told = [...heldTexts([exitText]), ...heldTexts(rig.errors), ...heldTexts(rig.logs), ...heldTexts([precheckNote])];
  return {
    held,
    waited: held?.waitedSec ?? null,
    heldByHolder: holder !== null && by.includes(`pid ${holder} `),
    heldByUnknown: /^unknown list-queue .* EACCES$/.test(by),
    heldByUnreadableTicket: /^queue ticket .* \(unreadable\)$/.test(by),
    sameCause: heldTexts([exitText]).length === 1 && heldTexts(rig.errors).length > 0 && heldTexts([precheckNote]).length === 1 && new Set(told).size === 1,
    heldLines: rig.logs.filter((line) => / held \(not run: /.test(line)).length,
    alsoNotRun: rig.logs.some((line) => line.includes('also not run:')),
    precheckStarted: [...rig.errors, exitText].some((line) => line.includes('the precheck of')),
  };
}

/** The cause as each place tells it; null: not told there. */
const toldOf = (places: Record<string, string>): Obs => Object.fromEntries(Object.entries(places).map(([place, text]) => [place, /point=\S+ errno=[\w-]+/.exec(text)?.[0] ?? null]));

/** What the hold's message says to do before the tool is run again: the wait first, then the same call. */
function hintObs(rig: Rig): Obs {
  const line = [...rig.errors, ...rig.logs].find((text) => text.includes('again with the same arguments')) ?? '';
  const wait = line.indexOf(WAIT_FIRST);
  return { waitFirst: wait >= 0 && wait < line.indexOf('again with the same arguments'), wideHere: line.includes('--heavy-to-ci') };
}

/** The real precheck with what merge-pr or merge-train gave it, less the key the row takes out. */
const innerPrecheck = (rig: Rig) => (argv: string[], deps: Obs) => {
  rig.inner = Object.keys(deps).filter((key) => deps[key] !== undefined).sort();
  return precheckMain(argv, { ...deps, ...(rig.knobs.dropInner ? { [rig.knobs.dropInner]: rig.knobs.innerAs } : {}), ...rig.knobs.innerAlso } as unknown as Parameters<typeof precheckMain>[1]);
};
const innerObs = (rig: Rig): Obs => ({
  inner: rig.inner,
  saidKey: [rig.knobs.dropInner, ...Object.keys(rig.knobs.innerAlso ?? {})].every((key) =>
    rig.errors.some((line) => line.startsWith('precheck ') && new RegExp(`did not give [^—]*\\b${key}\\b`).test(line))),
  saidHead: rig.errors.some((line) => /HEAD is \w+, not \w+ the caller decided on/.test(line)),
});

/** The steps that are neither git nor gh: every one passes, but for the ESLint of a row that says so. */
function stepRunner(ran: string[], eslintFails: boolean) {
  const names: Record<string, string> = { 'vitest related': 'related', 'vitest run': 'tests', 'run build': 'build', 'run build:cli': 'build-cli', 'run build:server': 'build-server' };
  return (_command: string, args: string[]) => {
    const name = names[args.slice(0, 2).join(' ')];
    if (name) ran.push(name);
    return { status: args[0] === 'eslint' && eslintFails ? 1 : 0, stdout: '', stderr: '' };
  };
}

const optsOf = (build: boolean) => `opts=base:origin/develop,kind:-,metrics:false,allow-removed:false,build:${build}`;

// ------------------------------------------------------------------ merge-pr

interface EntryKnobs extends Knobs {
  /** One call for one PR; its hold is read from stderr. Otherwise `--queue`, read from the queue record. */
  single?: boolean;
  /** false: no budget is given, as a test's `main` before S1b. */
  budget?: boolean;
  outerWait?: () => unknown;
  acquire?: () => unknown;
  build?: boolean;
  eslintFails?: boolean;
  /** develop is ahead: merge-pr takes it in before the wait. */
  behind?: boolean;
  /** During the first wait before the precheck. */
  meanwhile?: (at: { trainDir: () => string; moveHead: () => void }) => void;
  headFails?: boolean;
  /** HEAD moves right after the first look at it that follows the first wait. */
  movedAfterLook?: boolean;
  holder?: number;
  rebuild?: boolean;
  home?: string;
  /** The `tests` step names 50 files: --heavy-to-ci leaves it to CI. */
  wideTests?: boolean;
}
interface Unit { issue: number; pr: number; merged?: boolean }
const UNITS: Unit[] = [{ issue: 4245, pr: 4263 }];
const ISSUES = '4243-4257';
const WIDE = Array.from({ length: 50 }, (_, i) => `tests/unit/fixture/w${i}.test.ts`);

function mpWorld(units: Unit[] = UNITS, { build = false, eslintFails = false, behind = false }: EntryKnobs = {}) {
  const runDir = path.join(tmp, 'runs', '2026-12-23');
  const wts = units.map((unit) => {
    const wt = path.join(tmp, `wt-${unit.issue}`);
    const branch = `feature/${unit.issue}`;
    fs.mkdirSync(path.join(wt, 'dev-reports', 'module-reference'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'dev-reports', 'module-reference', `issue-${unit.issue}.md`), '追記なし\n');
    const add = (stage: string, result: string, text = '') => appendRecord(runDir, ISSUES, { issue: unit.issue, stage, result, head: HEAD_A, note: text });
    // A verify that passed `lint` would cover the ESLint step.
    add('verify', 'ok', `exit=0(passed) passed=${eslintFails ? 'typecheck' : 'lint,typecheck'} failed=-`);
    add('review', 'ok');
    add('findings', 'ok');
    // This HEAD's precheck did not pass: merge-pr runs it again, with this line's options (#4617).
    add('precheck', 'fail', `tsc=fail tests=ok ${optsOf(build)}`);
    add('pr', 'ok', `pr=#${unit.pr} opened`);
    const fake = fakeGit({
      branch,
      behind,
      prs: [openPr({ number: unit.pr, headRefName: branch, state: unit.merged ? 'MERGED' : 'OPEN' })],
      checks: [LAST_REQUIRED_CHECKS.map((name) => ({ name, bucket: 'pass' }))],
      changelogStatus: `A\tchangelog.d/${unit.issue}.md`,
      changed: [`changelog.d/${unit.issue}.md`, 'scripts/fixture/m0.mjs'],
    });
    return { unit, wt, branch, fake };
  });
  const closed = new Set<string>();
  const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
  const failed = (stderr: string, status = 1) => ({ status, stdout: '', stderr });

  function call(knobs: EntryKnobs = {}) {
    const rig = makeRig(knobs);
    const ran: string[] = [];
    const merges: number[] = [];
    const mainSleeps: number[] = [];
    const runStep = stepRunner(ran, eslintFails);
    const run = (command: string, args: string[], opts?: { cwd?: string; env?: Record<string, string> }) => {
      if (command === 'git' && args[2] === 'worktree') return ok(wts.map((w) => `worktree ${w.wt}\nHEAD ${HEAD_A}\nbranch refs/heads/${w.branch}\n`).join('\n'));
      if (command === 'git') {
        const target = wts.find((w) => w.wt === args[1]);
        if (!target) throw new Error(`git in an unknown worktree ${args[1]}`);
        if (knobs.headFails && rig.stage === 'between' && args.slice(2).join(' ') === 'rev-parse HEAD') return failed('fatal: not a git repository', 128);
        const out = target.fake.run(command, args, opts);
        if (knobs.movedAfterLook && rig.stage === 'between' && args.slice(2).join(' ') === 'rev-parse HEAD') target.fake.state.head = HEAD_B;
        return out;
      }
      if (command !== 'gh') return runStep(command, args);
      const key = args.slice(0, 2).join(' ');
      if (key === 'issue view') return ok(JSON.stringify({ state: closed.has(args[2]) ? 'CLOSED' : 'OPEN' }));
      if (key === 'issue close') {
        closed.add(args[2]);
        return ok();
      }
      const target = wts.find((w) => (args.includes('--head') ? w.branch === args[args.indexOf('--head') + 1] : String(w.unit.pr) === args[2])) ?? wts[0];
      if (key === 'pr merge') merges.push(Number(args[2]));
      return target.fake.run(command, args, opts);
    };
    let first = true;
    const outer = (budget: unknown) => {
      const answer = knobs.outerWait ? knobs.outerWait() : rig.outer(budget);
      if (knobs.outerWait) rig.stage = 'between';
      if (first) knobs.meanwhile?.({
        trainDir: () => '',
        moveHead: () => {
          wts[0].fake.state.head = HEAD_B;
        },
      });
      first = false;
      return answer;
    };
    const target = knobs.single ? ['--issue', String(units[0].issue), '--worktree', wts[0].wt] : ['--queue', units.map((u) => u.issue).join(',')];
    const exit = mergePrMain(['--run-dir', runDir, '--issues', ISSUES, ...target], {
      run,
      sleep: (ms: number) => {
        mainSleeps.push(ms);
        rig.wall += ms;
      },
      now: rig.now, log: rig.log, error: rig.error, home: knobs.home ?? tmp, repoDir: tmp,
      lockRoot: path.join(tmp, 'locks', 'merge'),
      findTestsNaming: () => (knobs.wideTests ? WIDE : []),
      estimateRelatedTests: () => 0,
      runPrecheck: innerPrecheck(rig),
      ...rig.entry,
      waitHeavy: outer,
      waitHeavyStep: knobs.outerWait ? () => knobs.outerWait?.() : rig.step,
      ...(knobs.acquire ? { acquireHeavyLock: knobs.acquire } : {}),
      ...(knobs.budget === false ? { resourceBudgetMs: undefined } : rig.budgetDeps),
      ...rig.absent,
    } as unknown as Parameters<typeof mergePrMain>[1]);

    const waits = rig.waits();
    const queue = logOf(readRecords(runDir, ISSUES)).filter((r: { stage: string }) => r.stage === 'queue') as { issue: number; note: string }[];
    const states = new Map(queue.map((r) => [r.issue, /state=(\S+)/.exec(r.note)?.[1]]));
    const stopped = queue.filter((r) => r.note.startsWith('state=stopped')).at(-1);
    const exitText = knobs.single ? rig.errors.join('\n') : note(stopped?.note);
    const precheck = precheckObs(runDir, ISSUES);
    const obs: Obs = {
      exit, steps: ran, merges, ...waits, ...precheck.obs, ...heldObs(rig, exitText, precheck.note, knobs.holder ?? null),
      hint: hintObs(rig), ...innerObs(rig), told: toldOf({ record: exitText, stderr: rig.errors.join('\n'), precheck: precheck.note }),
      pushes: wts.reduce((n, w) => n + w.fake.gitCalls('push').length, 0),
      retrySleeps: mainSleeps.filter((ms) => ms >= 60_000).length,
      attempts: queue.filter((r) => r.issue === stopped?.issue && r.note.startsWith('state=running')).length,
      queue: units.map((u) => `${u.issue}:${states.get(u.issue)}`),
      lockFree: rig.canTake(mergeLockName('Kewton/CommandMate', 'develop'), path.join(tmp, 'locks', 'merge')),
      heavyFree: rig.canTake(HEAVY, heavyRoot),
    };
    return { obs, rig, exitText };
  }
  return { wts, runDir, call };
}
const mp = (knobs: EntryKnobs = {}, units?: Unit[]) => mpWorld(units, knobs).call(knobs).obs;

/** A precheck on its own, with the deps the row gives. */
function precheckAlone(deps: (rig: Rig) => Record<string, unknown>, knobs: Knobs = {}): Obs {
  const rig = makeRig(knobs);
  const ran: string[] = [];
  const runDir = path.join(tmp, 'runs', '2026-12-23');
  const worktree = path.join(tmp, 'wt');
  fs.mkdirSync(worktree, { recursive: true });
  const fake = fakeGit({ changed: ['changelog.d/3477.md', 'scripts/fixture/m0.mjs'] });
  const runStep = stepRunner(ran, false);
  const exit = precheckMain(['--run-dir', runDir, '--issues', '3477', '--issue', '3477', '--worktree', worktree], {
    run: (command: string, args: string[], opts?: Parameters<typeof fake.run>[2]) => (command === 'git' || command === 'gh' ? fake.run(command, args, opts) : runStep(command, args)),
    now: rig.now, log: rig.log, error: rig.error, home: tmp,
    findTestsNaming: () => [],
    estimateRelatedTests: () => 0,
    ...deps(rig),
  } as unknown as Parameters<typeof precheckMain>[1]);
  return { exit, steps: ran, ...rig.waits(), ...precheckObs(runDir, '3477').obs, saidPoint: rig.logs.some((line) => /point=(?:ps-exit|acquire-answer)/.test(line)) };
}

// ------------------------------------------------------------------ merge-train (its git is real)

const GITHUB_URL = 'https://github.com/Kewton/CommandMate.git';
const GIT_ENV = {
  GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@localhost', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@localhost',
};
function realGit(args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  const out = spawnSync('git', args, { cwd: opts.cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV, ...(opts.env ?? {}) } });
  return { status: out.status ?? 1, stdout: out.stdout ?? '', stderr: out.stderr ?? '' };
}
function g(cwd: string, ...args: string[]): string {
  const out = realGit(args, { cwd });
  if (out.status !== 0) throw new Error(`git ${args.join(' ')} in ${cwd}: ${out.stderr}`);
  return out.stdout.trim();
}
function write(root: string, file: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}

/** One more commit in the train's worktree. */
const moveTrain = (dir: string) => void g(dir, '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'moved');

/** One PR of Issue 4401 over `develop`, and a train of that PR alone. Its push is stopped by the test. */
function mt(knobs: EntryKnobs = {}): Obs {
  const issue = 4401;
  const pr = 5401;
  const issues = '4401-4409';
  const branch = 'feature/4401-x';
  const [bare, repo, wt, home, tmpdir] = ['origin.git', 'repo', 'wt-4401', 'home', 'tmpdir'].map((name) => path.join(tmp, name));
  const runDir = path.join(tmp, 'runs', '2026-12-23');
  for (const dir of [home, tmpdir]) fs.mkdirSync(dir);
  g(tmp, 'init', '-q', '--bare', '-b', 'develop', bare);
  g(tmp, 'init', '-q', '-b', 'develop', repo);
  g(repo, 'config', 'commit.gpgsign', 'false');
  g(repo, 'config', `url.${bare}.insteadOf`, GITHUB_URL);
  g(repo, 'remote', 'add', 'origin', GITHUB_URL);
  write(repo, '.gitignore', '/node_modules\n/dev-reports/\n');
  write(repo, 'package.json', '{"name":"fixture"}\n');
  write(repo, 'package-lock.json', '{"lockfileVersion":3}\n');
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-m', 'base');
  g(repo, 'push', '-q', '-u', 'origin', 'develop');
  g(repo, 'worktree', 'add', '-q', '-b', branch, wt, 'develop');
  write(wt, 'changelog.d/4401.md', '<!-- ### Added -->\n- **feat(x): y** (#4401): z\n');
  write(wt, 'scripts/fixture/m0.mjs', 'export const m = 1;\n');
  if (knobs.wideTests) for (const file of WIDE) write(wt, file, 'export {};\n');
  g(wt, 'add', '-A');
  g(wt, 'commit', '-q', '-m', 'feat: #4401');
  g(wt, 'push', '-q', 'origin', branch);
  write(wt, 'dev-reports/module-reference/issue-4401.md', '追記なし\n');
  fs.mkdirSync(path.join(wt, 'node_modules'));
  const head = g(wt, 'rev-parse', 'HEAD');
  for (const stage of ['verify', 'review', 'findings', 'precheck', 'pr']) {
    const text = { verify: 'exit=0(passed) passed=lint,typecheck,unit failed=-', precheck: `tsc=ok tests=ok ${optsOf(false)}`, pr: `pr=#${pr} opened` }[stage] ?? '';
    appendRecord(runDir, issues, { issue, stage, result: 'ok', head, note: text });
  }
  /** Another PR lands: the base the first train was built on is no longer the base. */
  const moveBase = () => {
    const other = path.join(tmp, 'other');
    g(tmp, 'clone', '-q', bare, other);
    write(other, 'docs/landed.md', 'landed\n');
    g(other, 'add', '-A');
    g(other, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'landed');
    g(other, 'push', '-q', 'origin', 'HEAD:develop');
  };

  const ok = (stdout: string) => ({ status: 0, stdout, stderr: '' });
  const gh = (args: string[]) => {
    const key = args.slice(0, 2).join(' ');
    if (key === 'pr view') {
      return ok(JSON.stringify({
        number: pr, state: 'OPEN', headRefOid: head, headRefName: branch, baseRefName: 'develop',
        headRepository: { name: 'CommandMate' }, headRepositoryOwner: { login: 'Kewton' }, isCrossRepository: false,
      }));
    }
    if (key === 'pr checks') return ok(JSON.stringify(LAST_REQUIRED_CHECKS.map((name) => ({ name, bucket: 'pass' }))));
    if (args[0] === 'api') {
      const apiPath = args[args.length - 1];
      if (apiPath.endsWith('/protection')) return { status: 1, stdout: '', stderr: 'gh: Branch not protected (HTTP 404)' };
      if (apiPath.includes('/rules/branches/')) return ok('[]');
      if (args[1] === 'graphql') return ok(JSON.stringify({ data: { repository: { mergeQueue: null } } }));
      if (apiPath.includes('/actions/runs?')) return ok(JSON.stringify([{ workflow_runs: [] }]));
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };

  const rig = makeRig(knobs, 'merge-train');
  const ran: string[] = [];
  const looked = new Set<string>();
  let pushes = 0;
  let seq = 0;
  let first = true;
  let moved = false;
  const runStep = stepRunner(ran, knobs.eslintFails === true);
  const trainDir = () => path.join(tmpdir, fs.readdirSync(tmpdir).find((name) => name.startsWith('cm-train-')) ?? 'no-train');
  const exit = mergeTrainMain(['--run-dir', runDir, '--issues', issues, '--queue', String(issue), '--poll', '30', ...(knobs.rebuild ? ['--rebuild-max', '1'] : [])], {
    run: (command: string, args: string[], opts?: { cwd?: string; env?: Record<string, string> }) => {
      if (command === 'gh') return gh(args);
      if (command !== 'git') return runStep(command, args);
      const ref = args[args.length - 1];
      if (args[2] === 'ls-remote' && !ref.endsWith('*') && !looked.has(ref)) {
        // The look right before the train is pushed: the first of a rebuild goes on, and the base moves under it.
        looked.add(ref);
        if (!knobs.rebuild || looked.size > 1) return { status: 1, stdout: '', stderr: 'stopped by the test' };
        moveBase();
      }
      if (args.includes('push')) pushes += 1;
      const out = realGit(args, opts);
      if (knobs.movedAfterLook && !moved && rig.stage === 'between' && args.slice(2).join(' ') === 'rev-parse HEAD') {
        moved = true;
        moveTrain(args[1]);
      }
      return out;
    },
    sleep: (ms: number) => {
      rig.wall += ms;
    },
    now: rig.now, log: rig.log, error: rig.error, out: () => {},
    random: () => (++seq).toString(16).padStart(6, '0'),
    pid: 4934, home, repoDir: repo, tmpdir,
    lockRoot: path.join(tmp, 'locks', 'train'),
    mergeLockRoot: path.join(tmp, 'locks', 'merge'),
    runPrecheck: innerPrecheck(rig),
    ...rig.entry,
    waitHeavy: (budget: unknown) => {
      const answer = rig.outer(budget);
      if (first) readOr('train', () => knobs.meanwhile?.({ trainDir, moveHead: () => {} }));
      first = false;
      return answer;
    },
    waitHeavyStep: rig.step,
    ...rig.budgetDeps,
    ...rig.absent,
  } as unknown as Parameters<typeof mergeTrainMain>[1]);

  const waits = rig.waits();
  const trains = logOf(readRecords(runDir, issues)).filter((r: { stage: string }) => r.stage === 'train') as { note: string }[];
  const precheck = precheckObs(path.join(runDir, 'train'), issues);
  const report = rig.errors.map((line) => /^ {2}report: (.+)$/m.exec(line)?.[1]).find(Boolean);
  return {
    exit, steps: ran, merges: [], pushes, ...waits, ...precheck.obs, ...heldObs(rig, note(trains.at(-1)?.note), precheck.note, knobs.holder ?? null),
    hint: hintObs(rig), ...innerObs(rig),
    told: toldOf({ record: note(trains.at(-1)?.note), stderr: rig.errors.join('\n'), precheck: precheck.note, report: report ? note(readOr('report', () => JSON.parse(fs.readFileSync(report, 'utf8'))).reason) : '' }),
    trains: new Set(trains.map((r) => /train=(\S+)/.exec(r.note)?.[1])).size,
    reachedPush: looked.size > 0,
    lockFree: rig.canTake(trainLockName('Kewton/CommandMate', 'develop'), path.join(tmp, 'locks', 'train')),
    heavyFree: rig.canTake(HEAVY, heavyRoot),
  };
}

// ------------------------------------------------------------------ wait-verify

const iso = (minute: number) => new Date(T0 + minute * 60_000).toISOString();
const passLog = (id: number) => ['Completed: wt-1 (basis=hook_stop)', `Verifying: wt-1 (run ${id})`, 'GATE lint PASS (exit=0, 1.0s)', 'RESULT passed', ''].join('\n');
const SKIPPED_LOG = ['Verifying: wt-1 (run 12)', 'GATE unit SKIP (reason=mutex-wait)', 'RESULT error', ''].join('\n');
const BUSY_LOG = "Error: A verification run is already in progress for 'wt-1' (run 11). Wait for it to finish, then retry.\n";

interface VerifyKnobs extends Knobs {
  /** Whose verify ends first how: 409, sent back by the mutex, or passed before a later commit. */
  first?: 'busy' | 'requeue' | 'reverify';
  task?: string | null;
  tasks?: { id: string; instanceId: string; createdAt: string }[];
  flags?: string[];
  /** The run log cannot be written from the first wait on. */
  sealLog?: boolean;
  outerWait?: () => unknown;
}

function wv(knobs: VerifyKnobs = {}): Obs {
  const rig = makeRig(knobs, 'wait-verify');
  const runDir = path.join(tmp, 'runs', '2026-12-23');
  const worktree = path.join(tmp, 'wt');
  fs.mkdirSync(worktree, { recursive: true });
  const before = fs.existsSync(runDir) ? readRecords(runDir, '4934').records.length : 0;
  if (knobs.sealLog) chmod(appendRecord(runDir, '4934', { issue: 4934, stage: 'review', result: 'ok', head: HEAD_A }).file, 0o000);
  let verifies = 0;
  let autoYesOff = 0;
  const ok = (stdout: string) => ({ status: 0, stdout, stderr: '' });
  const task = knobs.task === undefined ? 't-1' : knobs.task;
  const exit = waitVerifyMain([
    '--run-dir', runDir, '--issues', '4934', '--issue', '4934', '--wt', 'wt-1', '--worktree', worktree, '--instance', 'claude',
    ...(task ? ['--task', task] : []), ...(knobs.flags ?? []),
  ], {
    spawnToLog: (_command: string, args: string[], { logFile }: { logFile: string }) => {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      rig.wall += 600_000;
      if (args[0] !== 'verify') {
        fs.writeFileSync(logFile, 'Completed: wt-1 (basis=hook_stop)\n');
        return 0;
      }
      verifies += 1;
      const undecided = verifies === 1 && (knobs.first === 'busy' || knobs.first === 'requeue');
      fs.writeFileSync(logFile, undecided ? (knobs.first === 'busy' ? BUSY_LOG : SKIPPED_LOG) : passLog(11 + verifies));
      return undecided ? 99 : 0;
    },
    run: (command: string, args: string[]) => {
      if (command === 'git') {
        const sub = args.slice(2);
        if (sub[0] === 'rev-parse') return ok(`${HEAD_A}\n`);
        if (sub[0] === 'status') return ok('');
        if (sub[0] === 'log') return ok(`${iso(knobs.first === 'reverify' ? 6 : 3)}\n`);
        throw new Error(`unexpected git ${sub.join(' ')}`);
      }
      const key = args.slice(0, 2).join(' ');
      if (key === 'task list') return ok(JSON.stringify(knobs.tasks ?? []));
      if (key === 'task show') return ok(JSON.stringify({ task: { id: args[2], contract: {}, createdAt: iso(-30) }, lastVerificationRun: null }));
      if (key === 'verify show') {
        const sentBack = knobs.first === 'requeue' && args[2] === '12';
        const gate = sentBack
          ? { gateId: 'unit', status: 'skipped', exitCode: null, durationMs: null, logTail: 'reason=mutex-wait cpu.heavy' }
          : { gateId: 'lint', status: 'passed', exitCode: 0, durationMs: 1000, logTail: '' };
        return ok(JSON.stringify({ run: { id: Number(args[2]), worktreeId: 'wt-1', status: sentBack ? 'error' : 'passed', startedAt: iso(5), gates: [gate] } }));
      }
      if (args[0] === 'capture') return ok(JSON.stringify({ lastStopEventAt: T0 + 4 * 60_000, autoYes: { enabled: false } }));
      if (args[0] === 'auto-yes') {
        autoYesOff += 1;
        return ok('');
      }
      throw new Error(`unexpected ${command} ${args.join(' ')}`);
    },
    resolveTarget: (_wt: string, selector: string) => ({ instanceId: selector }),
    sleep: (ms: number) => {
      rig.wall += ms;
    },
    now: rig.now, log: rig.log, error: rig.error, home: tmp,
    ...rig.entry,
    waitHeavy: knobs.outerWait ?? rig.outer,
    ...rig.budgetDeps,
    ...rig.absent,
  } as unknown as Parameters<typeof waitVerifyMain>[1]);

  if (knobs.sealLog) restoreModes();
  const waits = rig.waits();
  const records = (readRecords(runDir, '4934').records as { stage: string; result: string; note?: string }[]).slice(before).filter((r) => r.stage === 'verify');
  const text = note(records.at(-1)?.note);
  const held = unconfirmedOf(text);
  const said = rig.errors.find((line) => line.includes('on hold, unconfirmed: ')) ?? '';
  const [ps, again] = ['`ps -axo', '--reverify --task'].map((words) => said.indexOf(words));
  return {
    told: toldOf({ record: text, stderr: said }), hint: { fault: said.includes('a fault in the tool'), psFirst: ps >= 0 && ps < again, again: again >= 0, byHand: said.includes('find the task by hand') },
    exit, verifies, ...waits, records: records.length, result: records.at(-1)?.result ?? null, held, waited: held?.waitedSec ?? null, task: held?.task ?? null,
    note: text,
    verdictUsed: /\bexit=\d+\(/.test(text),
    autoYesKept: autoYesOff === 0 && / auto-yes=kept$/.test(text),
    since: /signal-since=(\S+)/.exec(text)?.[1] ?? null,
    saidNotRecorded: rig.errors.some((line) => line.includes('could not be recorded')),
    heavyFree: rig.canTake(HEAVY, heavyRoot),
  };
}

// ------------------------------------------------------------------ the parts on their own

/** `budgetedAcquire` alone. */
function acquireAlone(knobs: Knobs & { holder?: number }): { obs: Obs; rig: Rig } {
  const rig = makeRig(knobs);
  const budget = product().makeResourceBudget(rig.budgetMs, rig.budgetDeps.resourceTimers);
  if (knobs.zeroAt === 'lock') rig.jump = rig.budgetMs;
  const lock = product().budgetedAcquire({ budget, name: HEAVY, root: heavyRoot, sleep: rig.lockSleep });
  const by = note(lock.heldBy);
  return {
    rig,
    obs: {
      ...rig.waits(), acquired: lock.acquired, outcome: lock.outcome ?? null, unknown: lock.unknown ?? null, firstReleases: rig.releases.slice(0, 2),
      heldByHolder: knobs.holder !== undefined && by.includes(`pid ${knobs.holder} `), heldByQueue: by.startsWith('queue ticket '), etimeReads: rig.etimes.length,
    },
  };
}
/** The cap is `limit` or less: said as the limit itself, so that the oracle can name it. */
const atMost = (obs: Obs, limit: number): Obs => {
  const [cap] = obs.lockCaps as number[];
  return { ...obs, lockCapAtMost: cap >= 1 && cap <= limit ? limit : cap };
};

// ------------------------------------------------------------------ the scenes, by row id

type Scene = () => Obs | Promise<Obs>;
type Entry = (knobs?: EntryKnobs) => Obs;
const when = (stage: Stage, mode: PsMode, from = 1) => (r: Read): PsMode => (r.stage === stage && r.n >= from ? mode : 'idle');
/** `ps` answers after `ms` of the row's clock, at the n-th read of a stage. */
const slowRead = (stage: Stage, n: number, ms: number): Knobs => ({
  onRead: (r) => {
    if (r.stage === stage && r.n === n) current().t += ms;
  },
});
const BUSY_PS: Knobs = { ps: when('outer', 'busy') };
const NO_PS: Knobs = { ps: when('outer', 'fail') };
/** `ps` really sleeps: what is left of the budget is what `spawnSync` really waits for it. */
const HANGING: Knobs = { ps: when('outer', 'hang'), budgetMs: 900 };
const NO_STEP_PS: Knobs = { ps: when('step', 'fail') };
const HANGING_STEP: Knobs = { ps: when('step', 'hang'), budgetMs: 900 };
/** The lock is waited for in real time: it gives up at 2 s, and 1 s is left for its answer to come within the budget. */
const LOCK_MS = 3000;

/** What an earlier part of the row left is gone (the fake `ps` and the locks stay). */
function fresh() {
  for (const name of fs.readdirSync(tmp)) if (name !== 'bin' && name !== 'locks') fs.rmSync(path.join(tmp, name), { recursive: true, force: true });
}
function parts(scenes: Record<string, () => Obs>): Obs {
  const out: Obs = {};
  for (const [name, scene] of Object.entries(scenes)) {
    fresh();
    out[name] = scene();
  }
  return out;
}
/** One more precheck line of the first unit: a pass on the HEAD the run is about. */
const addPrecheck = (issues: string, issue: number) => () =>
  void appendRecord(path.join(tmp, 'runs', '2026-12-23'), issues, { issue, stage: 'precheck', result: 'ok', head: HEAD_A, note: `tsc=ok tests=ok ${optsOf(false)}` });
const MP_RECORD: EntryKnobs = { meanwhile: addPrecheck(ISSUES, 4245) };
const MT_RECORD: EntryKnobs = { meanwhile: addPrecheck('4401-4409', 4401) };
const MP_HEAD: EntryKnobs = { meanwhile: (at) => at.moveHead() };
const MT_HEAD: EntryKnobs = { meanwhile: (at) => moveTrain(at.trainDir()) };

const QUEUE: Unit[] = [{ issue: 4245, pr: 4263 }, { issue: 4257, pr: 4264 }, { issue: 4243, pr: 4265 }];
const TWO = QUEUE.slice(0, 2);
const LANDED: Unit[] = [{ ...QUEUE[0], merged: true }, QUEUE[1]];
const LANDED_AND_TWO: Unit[] = [...LANDED, QUEUE[2]];
/** The first wait takes `first` ms of the budget; the second finds a heavy run (once: 15 s; or for ever), or cannot read. */
const shared = (first: number, second: PsMode, forever: boolean): Knobs => ({
  ...slowRead('outer', 1, first),
  ps: (r) => (r.stage === 'outer' && (forever ? r.n >= 2 : r.n === 2) ? second : 'idle'),
});

const holding = (entry: Entry, knobs: EntryKnobs) => async () => {
  const holder = await startHolder();
  return entry({ ...knobs, holder });
};
const unlisted = (entry: Entry, knobs: EntryKnobs = { real: true, budgetMs: LOCK_MS }) => () => {
  sealQueue(0o300);
  return entry(knobs);
};
const unwritable = (entry: Entry, knobs: EntryKnobs = {}) => () => {
  sealQueue(0o000);
  return entry(knobs);
};
/** The lock is taken, and the budget ran out while it was. */
const LATE_LOCK: Knobs = {
  onLock: (tries) => {
    if (tries === 1) current().t += BUDGET_MS;
  },
};
const LATE_AND_SEALED: Knobs = {
  onLock: (tries, lockPath) => {
    if (tries !== 1) return;
    current().t += BUDGET_MS;
    chmod(lockPath, 0o000);
  },
};
const task = (id: string) => ({ id, instanceId: 'claude', createdAt: iso(-30) });

/** `waitForNoHeavy`'s own table, on a clock a row moves by hand. */
function smallBudget(totalMs: number) {
  const at = { t: 0, reads: 0 };
  const budget = product().makeResourceBudget(totalMs, {
    clock: () => {
      at.reads += 1;
      return at.t;
    },
  });
  return { at, budget };
}

const ENTRIES = ['precheck.mjs', 'merge-pr.mjs', 'merge-train.mjs', 'wait-verify.mjs'];
const sourceOf = (file: string) => fs.readFileSync(path.join(ORCH, file), 'utf8');
const withCall = (text: string, call: string) => text.replace('\nif (isMain)', () => `\n${call}\nif (isMain)`);
/** Made once, in the entry: precheck's by heavyWaiter; the others' by entryWaits, spread last into the one call of `main`. */
const givenByEntryOnly = (text: string, own = text.includes("label: 'precheck'")): boolean => {
  const entry = text.lastIndexOf('\nif (isMain)');
  const calls = [...text.matchAll(/(?:heavyWaiter|budgetedOuterWait|entryWaits)\(/g)].map((c) => c.index ?? -1);
  const given = own ? /\bmain\(process\.argv\.slice\(2\), \{ waitHeavy: heavyWaiter\(/ : /\bmain\(process\.argv\.slice\(2\), \{ (?:[^{}]*, )?\.\.\.entryWaits\('[\w-]+'\) \}\)/;
  return entry > 0 && calls.length === 1 && calls[0] > entry && given.test(text.slice(entry)) && text.slice(entry).match(/\bmain\(/g)?.length === 1;
};
const noPeersOption = (text: string): boolean => {
  const calls = [...text.matchAll(/entryWaits\(([^)]*)\)/g)];
  return calls.length > 0 && calls.every((c) => !c[1].includes('precheckPeers'));
};

/** What a `main` given `ms` as its budget did before it stopped. */
function refused(tool: Tool, ms: unknown): Obs {
  const rig = makeRig({}, tool);
  const touched: string[] = [];
  const seam = (name: string, answer: unknown) => () => {
    touched.push(name);
    return answer;
  };
  const runDir = path.join(tmp, 'runs', tool);
  const [main, own] = ({
    'merge-pr': [mergePrMain, ['--issue', '4245', '--worktree', tmp]], 'merge-train': [mergeTrainMain, ['--queue', '4401']],
    'wait-verify': [waitVerifyMain, ['--issue', '4934', '--wt', 'wt-1', '--worktree', tmp, '--instance', 'claude']],
  } as unknown as Record<Tool, [(argv: string[], deps: Obs) => number, string[]]>)[tool];
  const exit = main(['--run-dir', runDir, '--issues', '4243-4934', ...own], {
    run: seam('run', { status: 1, stdout: '', stderr: 'no' }), spawnToLog: seam('spawn', 1), resolveTarget: seam('resolve', { error: 'no' }), runPrecheck: seam('precheck', 1),
    sleep: rig.sleep, now: rig.now, log: rig.log, error: rig.error, home: tmp, tmpdir: tmp, repoDir: tmp, ...rig.entry, waitHeavy: seam('wait', undefined), resourceBudgetMs: ms,
  });
  return { exit, touched, reads: rig.reads.length, records: fs.existsSync(runDir), locks: fs.readdirSync(heavyRoot), said: rig.errors.some((line) => line.includes('resourceBudgetMs')) };
}

/** An ok precheck taken in one home, and merge-pr called with another; the default home is the first. */
function otherHome(dropInner?: string): Obs {
  const [first, second] = ['home-1', 'home-2'].map((name) => path.join(tmp, name));
  for (const home of [first, second]) write(home, '.claude/settings.json', JSON.stringify({ model: home }));
  process.env.HOME = first;
  if (os.homedir() !== first) throw new Error('the default home is not the temporary one');
  const { wts: [{ wt, fake }], runDir, call } = mpWorld();
  precheckMain(['--run-dir', runDir, '--issues', ISSUES, '--issue', '4245', '--worktree', wt], {
    run: fake.run, home: first, log: () => {}, error: () => {}, findTestsNaming: () => [], estimateRelatedTests: () => 0,
  } as unknown as Parameters<typeof precheckMain>[1]);
  return call({ home: second, dropInner }).obs;
}

/** No success of any kind: neither the exit code nor a record. */
const judged = (obs: Obs): Obs => ({ ...obs, passed: obs.exit === 0, okRecorded: obs.result === 'ok' || obs.precheckResult === 'ok' });
const played = (id: string, keys: readonly string[], scene: (key: string) => Obs) => Object.fromEntries(eachKey(id, keys, (row, key) => [row, () => scene(key)] as const));
/** Played with the waits told to be skipped too: that is no way around a missing key. */
const withoutKey = (id: string, tool: Tool, entry: Entry) => played(id, ENTRY_KEYS[tool], (drop) => parts({
  waits: () => judged(entry({ drop })),
  skipped: () => {
    Object.assign(process.env, toolChildEnv());
    return judged(entry({ drop }));
  },
}));
/** The same row for merge-pr (a) and merge-train (b). */
const both = (id: string, knobs: EntryKnobs) => ({ [`${id}a`]: () => judged(mp(knobs)), [`${id}b`]: () => judged(mt(knobs)) });
/** The step wait inside answers in each of the old forms. */
const oldAnswers = (entry: Entry) => () => parts(Object.fromEntries(Object.entries(OLD_ANSWERS).map(([name, answer]) =>
  [name, () => judged(entry({ dropInner: 'waitHeavy', innerAs: () => answer }))])));

/** The names precheck.mjs `main` reads from its `deps`, and every use of `deps` that hides a name. */
function depsReadByMain(more = ''): { names: string[]; hidden: string[] } {
  const names = new Set<string>();
  const hidden: string[] = [];
  const text = sourceOf('precheck.mjs').replace('  const parsed = parseArgs(argv);\n', (at) => `${more}\n${at}`);
  const visit = (node: ts.Node) => {
    const up = node.parent;
    if (ts.isIdentifier(node) && node.text === 'deps' && !ts.isParameter(up)) {
      const taken = ts.isVariableDeclaration(up) && ts.isObjectBindingPattern(up.name) ? up.name.elements.map((e) => (e.dotDotDotToken ? null : e.propertyName ?? e.name)) : [null];
      if (ts.isPropertyAccessExpression(up) && up.expression === node) names.add(up.name.text);
      else if (taken.every((name) => name !== null && ts.isIdentifier(name))) for (const name of taken) names.add((name as ts.Identifier).text);
      else hidden.push(up.getText());
    }
    ts.forEachChild(node, visit);
  };
  for (const s of ts.createSourceFile('precheck.mjs', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS).statements) if (ts.isFunctionDeclaration(s) && s.name?.text === 'main') visit(s);
  return { names: [...names].sort(), hidden };
}

/** The files under scripts/ that can be started by themselves and take a wait, or precheck's `main`; and the two parts. */
function waitingEntries(root = path.resolve(ORCH, '..')): string[] {
  const found: string[] = [];
  walkTree(root, (full, name, stat) => {
    if (name === 'node_modules') return false;
    if (!stat.isFile() || !/\.[cm]?[jt]s$/.test(name)) return undefined;
    const text = readOr('source', () => fs.readFileSync(full, 'utf8'));
    const imports = [...text.matchAll(/import\s*(\*|\{[^}]*\}|\()[^;]*?\b(heavy-runs|resource-budget|precheck)\.mjs['"]/g)];
    const waits = imports.some(([, names, from]) => from === 'resource-budget' || /^[*(]/.test(names) || (from === 'precheck' ? /\bmain\b/ : /\b(?:heavyWaiter|waitForNoHeavy)\b/).test(names));
    if (/\bisMain\b/.test(text) && (waits || /^(?:heavy-runs|resource-budget)\.mjs$/.test(name))) found.push(path.relative(root, full));
    return undefined;
  });
  return found.sort();
}

const SCENES: Record<string, Scene> = {
  G1: () => mp({ zeroAt: 'outer' }),
  G2: () => mt({ zeroAt: 'outer' }),
  G3: () => wv({ zeroAt: 'outer' }),
  G4: () => parts({ free: () => mp(), late: () => mp(slowRead('outer', 1, BUDGET_MS)) }),
  G5: () => mp({ ...BUSY_PS, budgetMs: 40_000 }),
  G6: () => mp(HANGING),
  G7: () => parts({ free: () => mt(), late: () => mt(slowRead('outer', 1, BUDGET_MS)) }),
  G8: () => mt({ ...BUSY_PS, budgetMs: 40_000 }),
  G9: () => mt(HANGING),
  G10: () => parts({ free: () => wv(), late: () => wv(slowRead('outer', 1, VERIFY_BUDGET_MS)) }),
  G11: () => wv(BUSY_PS),
  G12: () => wv(HANGING),
  G13: () => mp(shared(100_000, 'busy', false), TWO),
  G14: () => mp(shared(100_000, 'busy', true), QUEUE),
  // 5 s are left: a budget given back whole would hand the second read 10 s (M2).
  G15: () => mp(shared(115_000, 'fail', true), QUEUE),
  G16: () => mt({ ...shared(100_000, 'busy', false), rebuild: true }),
  G17: () => mt({ ...shared(100_000, 'busy', true), rebuild: true }),
  G18: () => mt({ ...shared(115_000, 'fail', true), rebuild: true }),
  G19: () => parts({
    busy: () => wv({ ...shared(460_000, 'busy', false), first: 'busy' }),
    requeue: () => wv({ ...shared(460_000, 'busy', false), first: 'requeue' }),
    reverify: () => wv({ ...shared(460_000, 'busy', false), first: 'reverify' }),
  }),
  G20: () => parts({
    busy: () => wv({ ...shared(460_000, 'busy', true), first: 'busy' }),
    requeue: () => wv({ ...shared(460_000, 'busy', true), first: 'requeue' }),
  }),
  G21: () => parts({
    busy: () => wv({ ...shared(475_000, 'fail', true), first: 'busy' }),
    reverify: () => wv({ ...shared(475_000, 'fail', true), first: 'reverify' }),
  }),
  G22: () => mp(MP_HEAD),
  G23: () => mp({ ...MP_HEAD, ...BUSY_PS }),
  G24: () => mp({ ...MP_HEAD, ...NO_PS }),
  G25: () => mt(MT_HEAD),
  G26: () => mt({ ...MT_HEAD, ...BUSY_PS }),
  G27: () => mt({ ...MT_HEAD, ...NO_PS }),
  G31: () => mp(MP_RECORD),
  G32: () => mp({ ...MP_RECORD, ...BUSY_PS }),
  G33: () => mp({ ...MP_RECORD, ...NO_PS }),
  G37: () => mp(),
  G38: () => mp(BUSY_PS),
  G39: () => mp(NO_PS),
  G40: () => mt(),
  G41: () => mt(BUSY_PS),
  G42: () => mt(NO_PS),
  G43: () => wv(),
  G44: () => ({ first: wv(BUSY_PS), again: wv({ flags: ['--reverify'] }) }),
  G45: () => ({ first: wv(NO_PS), again: wv({ flags: ['--reverify'] }) }),
  G46: () => mt(MT_RECORD),
  G47: () => mt({ ...MT_RECORD, ...BUSY_PS }),
  G48: () => mt({ ...MT_RECORD, ...NO_PS }),

  S1: () => mp(BUSY_PS),
  S2: () => mp({ ...NO_PS, single: true }),
  S3: () => mp({ ps: when('step', 'busy') }),
  S4: () => mp(NO_STEP_PS),
  S5: holding(mp, { real: true, budgetMs: LOCK_MS }),
  S6: unlisted(mp),
  S7: () => mt(BUSY_PS),
  S8: () => mt(NO_PS),
  S9: () => mt({ ps: when('step', 'busy') }),
  S10: () => mt(NO_STEP_PS),
  S11: holding(mt, { real: true, budgetMs: LOCK_MS }),
  S12: unlisted(mt),
  S13: holding(mp, { budgetMs: 5000 }),
  S14: () => mp(LATE_LOCK),
  S15: holding(mt, { budgetMs: 5000 }),
  S16: () => mt(LATE_LOCK),
  S17: () => mp({
    onRead: (r) => {
      if (r.n === 1) current().t += r.stage === 'outer' ? 100_000 : 15_000;
    },
  }),
  S18: () => mp({ ps: when('step', 'busy'), budgetMs: 40_000 }),
  S19: () => mp(slowRead('step', 1, BUDGET_MS)),
  S20: () => mt(slowRead('step', 1, BUDGET_MS)),
  S21: () => mp({ handleWaitedMs: 2000 }),
  S22: () => mt({ handleWaitedMs: 2000 }),
  S23: () => mp(LATE_AND_SEALED),
  S24: () => mt(LATE_AND_SEALED),
  S25: unwritable(mp, { build: true }),
  S26: unwritable(mp, { eslintFails: true }),
  S27: unwritable(mt, { eslintFails: true }),
  S28: unwritable(mp, { behind: true, wideTests: true }),
  S29: unwritable(mt, { wideTests: true }),

  X1: () => {
    const rig = makeRig();
    const { at, budget } = smallBudget(BUDGET_MS);
    const spent = budget.open();
    at.t += BUDGET_MS - 0.5;
    spent.close();
    const answer = product().budgetedWait({ budget, label: 't', error: rig.error, sleep: rig.sleep, precheckPeers: true });
    const lock = product().budgetedAcquire({ budget, name: HEAVY, root: heavyRoot, sleep: rig.sleep });
    return { ...rig.waits(), wait: answer.state, acquire: lock.outcome ?? null };
  },
  X1b: () => {
    const rig = makeRig();
    const { at, budget } = smallBudget(1.2);
    const window = budget.open();
    const before = at.reads;
    const granted = window.grant(10_000);
    const clockReads = at.reads - before;
    at.t = 0.4;
    const next = window.grant(10_000);
    const given: number[] = [];
    const again = smallBudget(1.2);
    const answer = product().budgetedWait({
      budget: again.budget, label: 't', error: rig.error, sleep: rig.sleep, precheckPeers: true,
      readPs: (ms: number) => {
        given.push(ms);
        again.at.t = 0.4;
        return { ok: true, text: '' };
      },
    });
    return { granted, clockReads, next, given, wait: answer.state };
  },
  X2a: async () => {
    const holder = await startHolder();
    return acquireAlone({ real: true, budgetMs: LOCK_MS, holder }).obs;
  },
  X2b: async () => {
    const old = startSleeper();
    putOwner(JSON.stringify({ pid: old.pid, host: os.hostname(), token: 'older-version', acquiredAt: Date.now() }));
    const { obs, rig } = acquireAlone({ real: true, budgetMs: LOCK_MS, holder: old.pid });
    const gone = new Promise((resolve) => old.once('exit', resolve));
    old.kill('SIGKILL');
    await gone;
    return { ...obs, laterTaken: rig.canTake(HEAVY, heavyRoot) };
  },
  X3a: () => {
    const { obs, rig } = acquireAlone(LATE_LOCK);
    return { ...obs, laterTaken: rig.canTake(HEAVY, heavyRoot) };
  },
  X3b: () => acquireAlone(LATE_AND_SEALED).obs,
  X3c: () => {
    const rig = makeRig({ onLock: () => {
      current().t += BUDGET_MS;
      chmod(heavyRoot, 0o555);
    } });
    // Node 24 removes the owner before the 1st release throws, Node 22 leaves it: gone in both before the 2nd.
    const lock = product().budgetedAcquire({ budget: product().makeResourceBudget(rig.budgetMs, rig.budgetDeps.resourceTimers), name: HEAVY, root: heavyRoot, sleep: (ms: number) => {
      if (rig.releases.join() === 'threw') fs.rmSync(path.join(lockPathOf(heavyRoot, HEAVY), 'owner'), { force: true });
      rig.lockSleep(ms);
    } });
    return { ...rig.waits(), acquired: lock.acquired, outcome: lock.outcome ?? null, firstReleases: rig.releases.slice(0, 2) };
  },
  X4a: () => {
    putTicket(1, recordOf(startSleeper().pid));
    const { obs, rig } = acquireAlone({ real: true, budgetMs: 2500, etime: 'hang' });
    return { ...obs, etimeWithinSecond: rig.etimes.length > 0 && rig.etimes.every((ms) => Number(ms) >= 1 && Number(ms) <= 1000) };
  },
  X4b: () => {
    const first = putTicket(1, recordOf(startSleeper().pid, { deadline: Date.now() - 120_000 }));
    const second = putTicket(2, recordOf(startSleeper().pid));
    const { obs } = acquireAlone({ real: true, budgetMs: 900, etime: 'hang' });
    return { ...obs, firstRetired: isDone(first), secondRetired: isDone(second) };
  },
  X4c: async () => {
    const holder = await startHolder();
    const wall = Date.now.bind(Date);
    const from = performance.now();
    vi.spyOn(Date, 'now').mockImplementation(() => wall() - (performance.now() - from > 200 ? 3_600_000 : 0));
    const { obs } = acquireAlone({ real: true, budgetMs: LOCK_MS, holder });
    return { ...obs, soon: performance.now() - from < 10_000 };
  },
  X4g: () => {
    const first = putTicket(1, recordOf(startSleeper().pid));
    const wall = Date.now.bind(Date);
    let ahead = 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => wall() + ahead);
    const { obs } = acquireAlone({
      real: true, budgetMs: LOCK_MS,
      aroundEtime: {
        after: () => {
          ahead = 0;
        },
      },
    });
    return { ...obs, firstRetired: isDone(first) };
  },
  X4d: () => {
    sealQueue(0o300);
    return atMost(acquireAlone({ real: true, budgetMs: 3000 }).obs, 2000);
  },
  X4e: () => {
    sealQueue(0o300);
    return {
      ms1000: atMost(acquireAlone({ real: true, budgetMs: 1000 }).obs, 500),
      ms1500: atMost(acquireAlone({ real: true, budgetMs: 1500 }).obs, 750),
    };
  },
  X4f: unlisted(mp, { budgetMs: 5000 }),
  X5: () => mp({ zeroAt: 'step' }),
  X6: () => precheckAlone((rig) => ({ waitHeavy: rig.plainStep, lockNarrowTests: true }), NO_STEP_PS),
  X7a: () => parts({ nothing: () => mp({ budget: false, outerWait: () => undefined }), number: () => mp({ budget: false, outerWait: () => 1 }) }),
  X7b: () => mp({ outerWait: () => undefined }),
  X7c: () => parts({
    budget: () => mp({ acquire: () => undefined }),
    none: () => precheckAlone(() => ({ lockNarrowTests: true, acquireHeavyLock: () => undefined })),
  }),
  X7d: () => mp({ zeroAt: 'lock' }),
  X8a: () => {
    const first = wv({ ...BUSY_PS, task: 'A', flags: ['--after-reinstruct'] });
    const again = wv({ task: 'A', flags: ['--reverify'] });
    return { first, again, sinceKept: first.since !== null && first.since === again.since };
  },
  X8b: () => ({ first: wv({ ...BUSY_PS, task: null, tasks: [task('A')] }), again: wv({ task: 'A', tasks: [task('A')], flags: ['--reverify'] }) }),
  X8c: () => wv({ ...NO_PS, task: null }),
  X9a: () => wv(NO_PS),
  X9b: () => wv({ ps: when('outer', 'fail', 2), first: 'reverify' }),
  X9c: () => wv({ ...NO_PS, sealLog: true }),
  X10: () => precheckAlone((rig) => ({ waitHeavy: rig.plainStep })),
  X11: async () => {
    const doc = fs.readFileSync(path.resolve(ORCH, '../../docs/orchestrate/exit-codes.md'), 'utf8');
    const stages = parts({ mp: () => mp(BUSY_PS), refreshed: () => mp({ ...BUSY_PS, behind: true }), mt: () => mt(BUSY_PS), wv: () => wv(BUSY_PS) }) as Record<string, Obs>;
    fresh();
    const acquire = (await holding(mp, { real: true, budgetMs: LOCK_MS })()).held as { stage?: string; cause?: string } | null;
    return {
      waitFirstDoc: doc.includes(WAIT_FIRST), hints: { mp: stages.mp.hint, refreshed: stages.refreshed.hint, mt: stages.mt.hint },
      heldDoc: doc.includes(HELD_DOC), unconfirmedDoc: doc.includes(UNCONFIRMED_DOC),
      outer: stages.mp.held !== null && stages.mt.held !== null, acquire: acquire?.stage === 'acquire' && acquire.cause === 'unconfirmed', unconfirmed: stages.wv.held !== null,
    };
  },
  X17: () => wv({ ...shared(460_000, 'busy', true), first: 'requeue' }),
  X12: () => {
    sealQueue(0o000);
    return acquireAlone({}).obs;
  },
  X13a: () => mp({}, LANDED),
  // The entry that runs first finds a heavy run three times (45 s) and goes on; the one after it finds one for ever.
  X13b: () => mp({ ps: (r) => (r.stage === 'outer' && r.n !== 4 ? 'busy' : 'idle') }, LANDED_AND_TWO),
  X14: () => precheckAlone(() => ({ expectHead: HEAD_B })),
  X15: () => ({
    entries: ENTRIES.map((file) => givenByEntryOnly(sourceOf(file))),
    copies: [
      withCall(sourceOf('merge-pr.mjs'), "const early = () => entryWaits('merge-pr');"),
      // Its answer dropped; a key of it overwritten behind it.
      sourceOf('merge-pr.mjs').replace(/(\n *)(process\.exit\(main\(.*), \.\.\.(entryWaits\('merge-pr'\)) /, '$1$3;$1$2 '),
      sourceOf('merge-pr.mjs').replace("...entryWaits('merge-pr') }", "...entryWaits('merge-pr'), resourceBudgetMs: 1 }"),
    ].map((text) => ({ changed: text !== sourceOf('merge-pr.mjs'), given: givenByEntryOnly(text) })),
  }),
  X16: () => ({
    entries: ENTRIES.slice(1).map((file) => noPeersOption(sourceOf(file))),
    copy: noPeersOption(withCall(sourceOf('merge-pr.mjs'), "const early = () => entryWaits('merge-pr', { precheckPeers: false });")),
  }),
  X18: () => {
    const at = { t: 0, reads: 0 };
    const own = `${process.pid} 1 node node /w/scripts/orchestrate/merge-pr.mjs\n`;
    const answer = steps.stepHeavyWaiter({
      label: 't', selfPid: process.pid, error: () => {}, now: () => at.t,
      readPs: () => {
        at.reads += 1;
        return { ok: true, text: at.t < 5_385_000 ? `${own}999999 1 node node /w/node_modules/.bin/vitest run\n` : own };
      },
      sleep: (ms: number) => {
        at.t += ms;
        if (at.t > 6_000_000) throw new Error('the wait did not end');
      },
    })(5_400_000) as { state?: string; timedOut: boolean; waitedMs: number };
    // Before S1b the answer had no `state`: not timed out was free.
    return { free: answer.state === undefined ? answer.timedOut === false : answer.state === 'free', waitedSec: answer.waitedMs / 1000, reads: at.reads };
  },
  X19: () => parts({
    answer: () => wv({ outerWait: () => undefined }), exit: () => wv(NO_PS), timeout: () => wv(HANGING), deadline: () => wv(BUSY_PS),
    unknown: () => wv({ ...NO_PS, task: null }), unknownAnswer: () => wv({ outerWait: () => undefined, task: null }),
  }),
  X20: () => parts({ kept: () => otherHome(), dropped: () => otherHome('home') }),

  F1: () => wv(NO_PS),
  F2: () => mp(NO_PS),
  F3: () => mt(NO_PS),
  F4: () => mp(NO_STEP_PS),
  F5: () => mt(NO_STEP_PS),
  F6: () => wv(HANGING),
  F7: () => mp(HANGING),
  F8: () => mt(HANGING),
  F9: () => mp(HANGING_STEP),
  F10: () => mt(HANGING_STEP),
  F36: () => mp({ headFails: true }),
  F37: () => mt({ meanwhile: (at) => fs.rmSync(path.join(at.trainDir(), '.git'), { recursive: true }) }),
  F38: unlisted(mp),
  F39: unwritable(mp),
  F40: () => {
    chmod(putOwner(recordOf(startSleeper().pid)), 0o000);
    return mp({ real: true, budgetMs: LOCK_MS });
  },
  F41: () => {
    putOwner('{"pid": 1');
    return mp({ real: true, budgetMs: LOCK_MS });
  },
  F42: () => {
    putTicket(1, '{"pid": 1');
    return mp({ real: true, budgetMs: LOCK_MS });
  },
  F43: () => parts({ mp: () => mp(), mt: () => mt(), wv: () => wv() }),
  F45: () => mp(),

  ...withoutKey('W1', 'merge-pr', mp),
  ...withoutKey('W2', 'merge-train', mt),
  ...withoutKey('W3', 'wait-verify', wv),
  ...played('W4', INNER_KEYS, (dropInner) => judged(mp({ dropInner }))),
  ...played('W5', INNER_KEYS, (dropInner) => judged(mt({ dropInner }))),
  W6: () => ({ entries: (Object.keys(BUDGETS) as Tool[]).map((tool) => Object.keys(entryWaitsOf(tool)).sort()), mp: mp().inner, mt: mt().inner }),
  W7: () => ({ ...depsReadByMain(), copies: ['  other(deps);', "  const v = deps['x' + argv];", '  const { ...all } = deps;'].map((code) => depsReadByMain(code).hidden.length) }),
  W8: () => {
    for (const [name, from] of [['new-entry', 'resource-budget'], ['other-entry', 'run-log']]) write(tmp, `placed/${name}.mjs`, `import { x } from './${from}.mjs';\nconst isMain = true;\n`);
    return { files: waitingEntries(), placed: waitingEntries(path.join(tmp, 'placed')) };
  },
  ...both('W9', { ps: when('step', 'precheck') }),
  ...both('W10', { ps: when('outer', 'precheck') }),
  W10c: () => wv({ ps: when('outer', 'precheck') }),
  ...both('W11', { movedAfterLook: true }),
  ...played('W12', Object.keys(BUDGETS), (tool) => ({ ms: entryWaitsOf(tool as Tool).resourceBudgetMs })),
  ...played('W13', Object.keys(BUDGETS), (tool) => ({ seen: NO_BUDGETS.map((ms) => refused(tool as Tool, ms)) })),
  ...both('W14', { dropInner: 'holdAllHeavy', innerAs: false }),
  W15a: oldAnswers(mp),
  W15b: oldAnswers(mt),
  ...both('W16', { dropInner: 'budget', innerAlso: { holdAllHeavy: false } }),
};

// ------------------------------------------------------------------ the table

const isObject = (value: unknown): value is Obs => typeof value === 'object' && value !== null && !Array.isArray(value);
/** What was seen, cut down to the keys the row names; `notes` keeps the texts the record's note really has. */
function seenAs(expected: Obs, seen: unknown): unknown {
  if (!isObject(seen)) return seen;
  return Object.fromEntries(Object.entries(expected).map(([key, value]) => {
    if (key === 'notes') return [key, (value as string[]).filter((text) => note(seen.note).includes(text))];
    return [key, isObject(value) ? seenAs(value, seen[key]) : seen[key]];
  }));
}

describe('#4934 S1b: the waits of merge-pr, merge-train and wait-verify end within a budget, as a hold', () => {
  it.each(ROWS)('$id $entry: $title', async ({ id, expect: expected }) => {
    const seen = await SCENES[id]();
    // The tool may have caught what the fake sleep threw: not the same as a wrong answer.
    expect({ ended: !endless }).toEqual({ ended: true });
    expect(seenAs(expected, seen)).toEqual(expected);
    expect({ unread }).toEqual({ unread: [] });
  }, 60_000);
});

describe('#4934 S1b: the table itself', () => {
  const functionsOf = (file: string): Set<string> => {
    const names = new Set<string>();
    const visit = (node: ts.Node) => {
      if (ts.isFunctionDeclaration(node) && node.name) names.add(node.name.text);
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isArrowFunction(node.initializer)) names.add(node.name.text);
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(file, sourceOf(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS));
    return names;
  };

  it('has the rows the design counts, each played once, and names its green controls', () => {
    const count = (letter: string) => ROWS.filter((r) => r.id.startsWith(letter)).length;
    expect({ G: count('G'), S: count('S'), X: count('X'), F: count('F'), W: count('W'), A: GUARD_ROWS.length, M: MUTATIONS.length }).toEqual(COUNTS);
    const ids = [...ROWS, ...GUARD_ROWS, ...MUTATIONS].map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(Object.keys(SCENES).sort()).toEqual(ROWS.map((r) => r.id).sort());
    expect([...ROWS, ...GUARD_ROWS].filter((r) => r.now === 'green').map((r) => r.id).sort()).toEqual([...GREEN_CONTROLS].sort());
  });

  it('every row names a function that makes its answer, and it is in the code', () => {
    const missing = [...ROWS, ...GUARD_ROWS, ...MUTATIONS].filter(({ source }) => {
      const [file, name] = source.split(':');
      return !fs.existsSync(path.join(ORCH, file)) || !functionsOf(file).has(name);
    });
    expect(missing.map((r) => `${r.id} ${r.source}`)).toEqual([]);
  });

  it('every mutation names rows of the table that are red when it is in', () => {
    expect(MUTATIONS.filter((r) => r.equivalent !== undefined).map((r) => r.id)).toEqual(EQUIVALENT_MUTATIONS);
    // X7a, X15 and the green W rows show by a mutation that they can be red; W7 and W8 by the copies in the row.
    const red = new Set(ROWS.filter((r) => r.now === 'red' || /^(?:X7a|X15|W\d+[a-z]?)$/.test(r.id)).map((r) => r.id));
    expect(Object.keys(OUTSIDE_REDS).filter((id) => !MUTATIONS.some((r) => r.id === id))).toEqual([]);
    for (const { id, reds } of MUTATIONS) expect({ id, unknown: reds.filter((name) => !red.has(name)), some: reds.length > 0 }).toEqual({ id, unknown: [], some: true });
  });

  it('every value entryWaits gives has a row that sees it, and a mutation that turns it red; no name precheck reads is left out', () => {
    for (const [tool, entry] of [['merge-pr', 'MP'], ['merge-train', 'MT'], ['wait-verify', 'WV']] as const) {
      const values = WAIT_VALUES[tool];
      expect(Object.keys(values)).toEqual(['resourceBudgetMs', 'waitHeavy', 'waitHeavyStep']);
      expect(Object.keys(values).filter((key) => typeof values[key] !== 'string').sort()).toEqual(Object.keys(entryWaitsOf(tool)).sort());
      if (tool !== 'wait-verify') expect([...INNER_KEYS, ...Object.keys(MAY_MISS[tool]), ...Object.keys(NOT_GIVEN[tool])].sort()).toEqual(depsReadByMain().names);
      for (const [key, given] of Object.entries(values)) {
        const [value, row, only] = typeof given === 'string' ? [given !== '', '-'] : given;
        const sees = ROWS.find((r) => r.id === row);
        const reds = MUTATIONS.filter((m) => m.reds.includes(row) && (key !== 'waitHeavy' || (m.id === only && m.title.startsWith(`${tool} だけ`) && m.reds.length === 1)));
        const right = key === 'resourceBudgetMs' ? sees?.title.startsWith(tool) && sees.expect.ms === value : sees?.entry === entry && sees.reader.includes('ほかの precheck の行だけを足す') && sees.expect.held !== undefined && (sees.expect.held !== null) === value;
        expect({ tool, key, ok: typeof given === 'string' ? value : right && reds.length > 0 }).toEqual({ tool, key, ok: true });
      }
    }
  });

  it.each([['wait-answer', ''], ['acquire-answer', ''], ['ps-exit', '`ps -axo'], ['ps-timeout', '`ps -axo'], ['list-queue', 'place of the cpu.heavy lock'], ['lock-owner', 'place of the cpu.heavy lock'], ['acquire-throw', 'place of the cpu.heavy lock'], [undefined, 'outside the merge lock']])('the hint of a hold with point=%s names first: %s', (point, first) => {
    const hint = product().rerunHint({ stage: 'acquire', reason: point ? 'unobservable' : 'deadline', point }, 'merge-pr');
    const at = [first || 'fault in the tool', WAIT_FIRST, 'again with the same arguments'].map((words) => hint.indexOf(words));
    expect({ named: at[0] >= 0, thenAgain: at[0] < at[1] && at[1] < at[2], again: at[2] >= 0 }).toEqual({ named: true, thenAgain: first !== '', again: first !== '' });
  });

  it('does not run as root, where a chmod is no fault', () => {
    expect(process.getuid?.()).not.toBe(0);
  });
});

/**
 * The budget of the waits for the machine (Issue #4934 S1b): the other heavy runs seen by `ps`, and
 * `cpu.heavy`. merge-pr and merge-train hold their merge / train lock while they wait, so all the waits of
 * one holding share RESOURCE_BUDGET_MS; the waits of one wait-verify call share VERIFY_BUDGET_MS.
 *
 * What goes on is an affirmative answer only: `state === 'free'` (`ps` answered, showed no heavy run, and
 * there was budget left after it) and a lock whose `acquired === true`. A budget that ran out is
 * `deadline`; a `ps` or a lock that could not be read is `unobservable`, with its `point` and `errno`.
 * Both are a hold: the caller starts nothing, pushes nothing, records no pass, and ends with exit 3.
 *
 * `free` says no more than heavy-runs.mjs reads in the table (its limits are #4967's). Nothing here reads
 * the lock's files: machine-lock-sync.mjs answers for them. 表: resource-budget-4934.oracle.ts.
 */

import { spawnSync } from 'node:child_process';
import { PS_ARGS, waitForNoHeavy } from './heavy-runs.mjs';
import { acquireMachineLockSync, parseEtime, sleepSync } from './machine-lock-sync.mjs';

/** The waits of one holding of the merge / train lock, in all. */
export const RESOURCE_BUDGET_MS = 120_000;
/** The waits before the verifications of one wait-verify call, in all. */
export const VERIFY_BUDGET_MS = 480_000;
/** One read of the process table, at most. */
export const PS_TIMEOUT_MS = 10_000;
/** One read of a process's start, at most: a longer one says nothing about the clock around it. */
const START_READ_MS = 1000;
const START_CACHE_MS = 10_000;
/** Kept back from the lock's own deadline, so that its last answer (`unknown`) comes before ours. */
const ANSWER_MARGIN_MS = 1000;
const RELEASE_TRIES = 3;
const RELEASE_RETRY_MS = 200;

const STATES = ['free', 'deadline', 'unobservable'];
/** Thrown through waitForNoHeavy when nothing is left; it never leaves budgetedWait. */
const WAIT_DEADLINE = Symbol('the wait used up its budget');
/** Thrown through acquireMachineLockSync, which then withdraws its ticket; it never leaves budgetedAcquire. */
const BUDGET_OUT = Symbol('the acquisition used up its budget');

/**
 * `totalMs` of waiting, on a clock that does not step back. Each wait opens a window; only the time inside
 * windows counts. One window at a time. What is left is never given out as a number: `grant(cap)` reads the
 * clock once and answers how long the next operation may take (1 ms or more), or null — do not start it.
 * Whether the budget ran out is judged at the last grant of a wait or an acquisition: a process stopped after
 * that starts what it waited for that much later. After an acquisition it holds cpu.heavy; after a wait it
 * does not yet, and another heavy run may start in between.
 *
 * @param {number} totalMs
 * @param {{ clock?: () => number }} [timers]
 */
export function makeResourceBudget(totalMs, { clock = () => performance.now() } = {}) {
  let spent = 0;
  return {
    open() {
      const opened = clock();
      const deadline = opened + totalMs - spent;
      let closed = false;
      return {
        /** @param {number} cap @returns {number | null} */
        grant(cap) {
          if (closed) return null;
          const ms = Math.floor(Math.min(deadline - clock(), cap));
          return ms >= 1 ? ms : null;
        },
        waitedMs: () => clock() - opened,
        close() {
          if (closed) return;
          closed = true;
          spent += clock() - opened;
        },
      };
    },
  };
}

/** Why `resourceBudgetMs` is no budget, or null. Asked before a `main` does anything: NaN or Infinity would never run out. */
export function budgetProblem({ resourceBudgetMs: ms }) {
  if (ms === undefined || (Number.isInteger(ms) && ms >= 1)) return null;
  // Only these two are written out: another value may have no text, and asking for it would throw.
  const got = typeof ms === 'number' || typeof ms === 'string' ? `${typeof ms} ${ms}` : typeof ms;
  return `resourceBudgetMs must be a whole number of ms, 1 or more (got ${got}) — nothing is started`;
}

/** The budget an entry's `resourceBudgetMs` asks for, or null: a `main` given none waits as before. */
export function budgetOf(deps) {
  return deps.resourceBudgetMs === undefined ? null : makeResourceBudget(deps.resourceBudgetMs, { clock: deps.resourceTimers?.clock });
}

/** One read of the process table that ends within `ms`. */
export function readPsBounded(ms) {
  const out = spawnSync('ps', PS_ARGS, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: ms, killSignal: 'SIGKILL' });
  if (out.error?.code === 'ETIMEDOUT') return { ok: false, text: '', detail: `no answer within ${ms}ms`, point: 'ps-timeout', errno: 'ETIMEDOUT' };
  if (out.error) return { ok: false, text: '', detail: out.error.message, point: 'ps-exit', errno: out.error.code ?? '-' };
  if (out.status !== 0) {
    const how = out.status === null ? `signal-${out.signal}` : `exit-${out.status}`;
    return { ok: false, text: '', detail: `${how}: ${(out.stderr ?? '').trim()}`, point: 'ps-exit', errno: how };
  }
  return { ok: true, text: out.stdout };
}

/**
 * heavy-runs.mjs waitForNoHeavy within a budget: every read and every sleep takes a grant first. `timedOut`
 * is for the callers of the step wait from before the budget; `state` is the answer.
 *
 * @param {{
 *   budget: ReturnType<typeof makeResourceBudget>,
 *   label: string,
 *   sleep?: (ms: number) => void,
 *   error?: (line: string) => void,
 *   precheckPeers: boolean,   whether another precheck counts as such, or by its vitest / next build child only: said by every caller
 *   selfPid?: number,
 *   readPs?: (ms: number) => { ok: boolean, text: string, detail?: string, point?: string, errno?: string },
 * }} options
 */
export function budgetedWait({ budget, label, sleep = sleepSync, error = (line) => console.error(line), precheckPeers, selfPid = process.pid, readPs = readPsBounded }) {
  if (typeof precheckPeers !== 'boolean') throw new Error(`${label}: the wait for the machine was not told whether it counts the other prechecks (precheckPeers)`);
  const window = budget.open();
  let failed = null;
  const answer = (state, more = {}) => ({ state, waitedMs: window.waitedMs(), timedOut: state === 'deadline', ...more });
  const granted = (cap) => {
    const ms = window.grant(cap);
    if (ms === null) throw WAIT_DEADLINE;
    return ms;
  };
  try {
    const table = waitForNoHeavy({
      readPs: () => {
        const read = readPs(granted(PS_TIMEOUT_MS));
        if (!read.ok) failed = read;
        return read;
      },
      sleep: (ms) => sleep(granted(ms)),
      now: () => window.waitedMs(),
      error, selfPid, label, precheckPeers,
    });
    if (table.unreadable === null) return answer(window.grant(1) === null ? 'deadline' : 'free');
    return answer('unobservable', { point: failed?.point ?? 'ps-exit', errno: failed?.errno ?? '-' });
  } catch (err) {
    if (err !== WAIT_DEADLINE) throw err;
    return answer('deadline');
  } finally {
    window.close();
  }
}

/** Ask a wait within the budget. An answer that is none of the three states was not an answer. */
export function askWait(budget, waiter) {
  const answer = waiter?.(budget);
  return STATES.includes(answer?.state) ? answer : { state: 'unobservable', waitedMs: 0, point: 'wait-answer', errno: '-' };
}

/** The one place where an answer without a state means free: a `main` that was given no budget. */
export function waitWithoutBudget(waiter) {
  const answer = waiter?.();
  return typeof answer?.state === 'string' ? answer : { state: 'free', waitedMs: 0 };
}

/** Whether the waits are told to be skipped (heavy-runs.mjs NO_WAIT_ENV, exactly `1`), said once when they are. */
export function waitSkipped(label, error) {
  if (process.env.CM_HEAVY_RUNS_NO_WAIT !== '1') return false;
  error(`${label}: heavy-run wait skipped (CM_HEAVY_RUNS_NO_WAIT=1)`);
  return true;
}

/** A wait asked with the budget. Without one it throws, told to be skipped or not: the caller lost a part of its wiring. */
function waitWithin({ label, precheckPeers, error = (line) => console.error(line), sleep = sleepSync }) {
  return (budget) => {
    if (typeof budget?.open !== 'function') throw new Error(`${label}: the wait for the machine was asked without its budget (resourceBudgetMs) — nothing is started`);
    return waitSkipped(label, error) ? { state: 'free', skipped: true, waitedMs: 0 } : budgetedWait({ budget, label, error, sleep, precheckPeers });
  };
}

/**
 * All that an entry gives its `main` for its waits (heavy-runs.mjs I6), made in this one place: the budget,
 * the wait before the tool's own start (`waitHeavy`), and — for the two that run a precheck inside — the wait
 * before each heavy step of it (`waitHeavyStep`). That one counts what precheck's own wait counts: another
 * precheck only by its vitest / next build child. A `main` given a part of these stops; it does not wait as before.
 *
 * @param {'merge-pr' | 'merge-train' | 'wait-verify'} tool
 * @param {{ error?: (line: string) => void, sleep?: (ms: number) => void }} [seams] a test's; the budget is not one of them
 */
export function entryWaits(tool, { error, sleep } = {}) {
  const waitHeavy = waitWithin({ label: tool, precheckPeers: true, error, sleep });
  if (tool === 'wait-verify') return { resourceBudgetMs: VERIFY_BUDGET_MS, waitHeavy };
  if (tool !== 'merge-pr' && tool !== 'merge-train') throw new Error(`entryWaits: ${tool} is not a tool that waits within a budget`);
  return { resourceBudgetMs: RESOURCE_BUDGET_MS, waitHeavy, waitHeavyStep: waitWithin({ label: tool, precheckPeers: false, error, sleep }) };
}

/**
 * When a process started (epoch ms), as machine-lock-sync.mjs processStartMs reads it, within the window.
 * null — `ps` did not say, or the wall clock stepped back or 1 s went by around it — is a live ticket to
 * the lock: the side that waits. Every call looks at the budget first, one that is answered from the cache too.
 */
export function boundedStartOf(window) {
  const seen = new Map();
  const read = (pid, ms) => {
    const before = Date.now();
    const out = spawnSync('ps', ['-o', 'etime=', '-p', String(pid)], { encoding: 'utf8', timeout: ms, killSignal: 'SIGKILL' });
    const after = Date.now();
    if (out.error || out.status !== 0) return null;
    if (after < before || after - before >= START_READ_MS) return null;
    const elapsed = parseEtime(out.stdout);
    return elapsed === null ? null : before - elapsed;
  };
  return (pid) => {
    const ms = window.grant(START_READ_MS);
    if (ms === null) throw BUDGET_OUT;
    const known = seen.get(pid);
    if (known && window.waitedMs() - known.at < START_CACHE_MS) return known.start;
    const start = read(pid, ms);
    seen.set(pid, { start, at: window.waitedMs() });
    return start;
  };
}

/** Give back a lock that came too late. Only `released` is given back: `kept` after a throw leaves the <lock> there. */
function givenBack(lock, sleep) {
  for (let tries = 1; tries <= RELEASE_TRIES; tries++) {
    try {
      if (lock.release() === 'released') return true;
    } catch {
      // Tried again; without a `released` it stays unconfirmed.
    }
    if (tries < RELEASE_TRIES) sleep(RELEASE_RETRY_MS);
  }
  return false;
}

/**
 * Take a machine lock within the budget. Taken in time: the lock's own handle. Anything else:
 * `{ acquired: false, outcome }` — `not-started` (no ticket was drawn), `late-returned`,
 * `release-unconfirmed`, `unobservable` (with `unknown`), or `gave-up`: the wait ended, and why the lock was
 * not to be had is not confirmed (`heldBy` is the lock's own text, or null).
 */
export function budgetedAcquire({ budget, name, root, sleep = sleepSync }) {
  const window = budget.open();
  const none = (outcome, more = {}) => ({ acquired: false, waitedMs: window.waitedMs(), heldBy: null, outcome, release: () => 'none', ...more });
  try {
    const granted = window.grant(Infinity);
    if (granted === null) return none('not-started');
    let lock;
    try {
      lock = acquireMachineLockSync(name, {
        root,
        timeoutMs: granted - Math.min(ANSWER_MARGIN_MS, Math.floor(granted / 2)),
        shouldAbandon: () => window.grant(1) === null,
        sleep: (ms) => {
          const left = window.grant(ms);
          if (left !== null) sleep(left);
        },
        hooks: { startOf: boundedStartOf(window) },
      });
    } catch (err) {
      if (err === BUDGET_OUT) return none('gave-up');
      return none('unobservable', { unknown: { point: 'acquire-throw', path: root, code: err?.code ?? '-' } });
    }
    if (lock.acquired === true) {
      if (window.grant(1) !== null) return lock;
      return none(givenBack(lock, sleep) ? 'late-returned' : 'release-unconfirmed');
    }
    return none(lock.unknown ? 'unobservable' : 'gave-up', { heldBy: lock.heldBy ?? null, ...(lock.unknown ? { unknown: lock.unknown } : {}) });
  } finally {
    window.close();
  }
}

// ---------------------------------------------------------------------------
// The cause of a hold: made once, where the wait or the lock answered, and written the same everywhere
// ---------------------------------------------------------------------------

/**
 * @typedef {{ stage: 'outer' | 'step-ps' | 'acquire' | 'precheck', reason: 'deadline' | 'unobservable' | 'unknown', step?: string,
 *   waitedMs?: number, unconfirmed?: boolean, heldBy?: string | null, point?: string, errno?: string, releaseUnconfirmed?: boolean }} HoldCause
 */

/** The hold of a wait that did not answer free. @returns {HoldCause} */
export function waitHold(stage, answer, step = undefined) {
  const waitedMs = answer?.waitedMs ?? 0;
  if (answer?.state === 'unobservable') return { stage, step, reason: 'unobservable', waitedMs, point: answer.point, errno: answer.errno };
  return { stage, step, reason: 'deadline', waitedMs };
}

/** The hold of a step whose lock was not taken; no answer at all is one that could not be read. @returns {HoldCause} */
export function acquireHold(step, lock) {
  const hold = { stage: /** @type {const} */ ('acquire'), step, waitedMs: lock?.waitedMs ?? 0 };
  if (!lock) return { ...hold, reason: 'unobservable', point: 'acquire-answer', errno: '-' };
  if (lock.unknown) return { ...hold, reason: 'unobservable', point: lock.unknown.point, errno: lock.unknown.code };
  if (lock.outcome === 'not-started' || lock.outcome === 'late-returned') return { ...hold, reason: 'deadline' };
  if (lock.outcome === 'release-unconfirmed') return { ...hold, reason: 'deadline', releaseUnconfirmed: true };
  return { ...hold, reason: 'deadline', unconfirmed: true, heldBy: lock.heldBy };
}

/** The hold of a precheck that ended with exit 3 and named no cause. */
export const UNNAMED_HOLD = Object.freeze({ stage: 'precheck', reason: 'unknown' });

/** ` waited=<s>s[ point=<point> errno=<errno>]` */
export function waitedFields(cause) {
  const waited = cause.waitedMs === undefined ? '' : ` waited=${Math.round(cause.waitedMs / 1000)}s`;
  return `${waited}${cause.point ? ` point=${cause.point} errno=${cause.errno ?? '-'}` : ''}`;
}

/** The hold as every record, report and message writes it (docs/orchestrate/exit-codes.md 6-1-1). */
export function holdFields(cause) {
  const by = cause.unconfirmed ? ` cause=unconfirmed held-by=${String(cause.heldBy ?? '-').replace(/\s+/g, ' ')}` : '';
  return `held=${cause.stage} reason=${cause.reason}${by}${waitedFields(cause)}${cause.releaseUnconfirmed ? ' release=unconfirmed' : ''}${cause.step ? ` step=${cause.step}` : ''}`;
}

/**
 * What to do about the hold before `tool` is run again. The hold gave the tool's lock back, so the next run
 * queues for it again at the end: the machine is waited for before that, not while holding it. What could not
 * be read is looked at before that wait: `ps`, or the lock's place. An answer that was none (`wait-answer`,
 * `acquire-answer`) is a fault of the tool: the same call ends the same way.
 *
 * @param {HoldCause} cause
 * @param {'merge-pr' | 'merge-train'} tool
 * @param {{ refreshed?: boolean }} [run] refreshed: this merge-pr run took develop in — a run that finds it
 *   taken in already does not pass --heavy-to-ci (#4265)
 */
export function rerunHint(cause, tool, { refreshed = false } = {}) {
  const lock = tool === 'merge-train' ? 'train' : 'merge';
  const again =
    `outside the ${lock} lock, let \`node scripts/orchestrate/heavy-runs.mjs wait\` end first, then run ${tool} again with the same arguments (it queues for the ${lock} lock again, at the end)` +
    `${refreshed ? '; develop is taken in already, so that run may not pass --heavy-to-ci and may run the wide steps here' : ''}`;
  return holdHint(cause, tool, again);
}

/** `again` — how to ask for the same once more — behind what the cause says to look at first; not said at all for a fault of the tool. */
export function holdHint(cause, tool, again) {
  const { point } = cause;
  if (point === 'wait-answer' || point === 'acquire-answer') return `a fault in the tool, not in the machine: ${tool} would end the same way — fix what gives it its waits (docs/orchestrate/exit-codes.md 6-1-1)`;
  if (cause.releaseUnconfirmed) return `look at the cpu.heavy lock directory first (its <lock> may be left there), then ${again}`;
  if (cause.unconfirmed) return `why the lock was not taken is not confirmed: start from held-by, then ${again}`;
  if (point?.startsWith('ps-')) return `run \`ps -axo pid=,ppid=,comm=,args=\` by hand first and see whether it answers; when it does, ${again}`;
  if (point) return `look at the place of the cpu.heavy lock first (its permissions, a broken file: ${point}), then ${again}`;
  return again;
}

/**
 * fa83674db's own drain (Issue #4698 t7, review-4698-pr1-r4-opus P1): the negative controls of
 * S7 and S8 (`tests/unit/lib/antigravity/headless-run-old-controls-4698.test.ts`) judge this code.
 * It was taken with `git show` at test time, which fails in a shallow clone (CI's depth-1
 * checkout has no fa83674db); it is kept here instead.
 *
 * Lines 110–182 of `git show fa83674db:src/lib/antigravity/headless-run.ts` (GroupObservation,
 * AgyHeadlessDeps, defaultAgyHeadlessDeps, sleep, sendToGroup, waitGroupGone, drainGroup), word
 * for word except:
 *  - the fields `startSteps` / `endSteps` are dropped from AgyHeadlessDeps and its default (the
 *    drain does not read them);
 *  - `agyHeadlessSeams` is the part of fa83674db's `headless-lock.ts` (lines 86–88) the drain
 *    reads — its `timing` (graceMs 5000, settleMs 2000, pollMs 25 there) and `coreHooks` — kept
 *    here, not imported;
 *  - the core is this checkout's (`machine-lock-sync-core.generated.ts`; its observer's `group`
 *    is unchanged since).
 *
 * Not product code: nothing in src/ imports it.
 */

import * as core from '../../../src/lib/verification/machine-lock-sync-core.generated';

/** fa83674db `headless-lock.ts`: the seams the drain reads. */
export const agyHeadlessSeams: { timing: { graceMs: number; settleMs: number; pollMs: number }; coreHooks?: Record<string, unknown> } = {
  timing: { graceMs: 5_000, settleMs: 2_000, pollMs: 25 },
};

// ---- fa83674db headless-run.ts:110- (verbatim but for the notes above) ----

export interface GroupObservation {
  state: 'alive' | 'gone' | 'unknown';
  code?: string;
}

/** The steps before agy may move, in order. */
export type AgyHeadlessStartStep = 'hand-off' | 'record-start' | 'signal';
/** The steps after the run ended, in order. */
export type AgyHeadlessEndStep = 'drain' | 'record-end' | 'release';

export const AGY_HEADLESS_START_STEPS: readonly AgyHeadlessStartStep[] = ['hand-off', 'record-start', 'signal'];
export const AGY_HEADLESS_END_STEPS: readonly AgyHeadlessEndStep[] = ['drain', 'record-end', 'release'];

/** What a run uses from outside (a test replaces one to show what it guards). */
export interface AgyHeadlessDeps {
  /** `process.kill`. */
  kill: (target: number, signal: NodeJS.Signals) => void;
  /** `kill(-pgid, 0)`, three-valued. */
  observeGroup: (pgid: number) => GroupObservation;
}

/** The product's: `process.kill`, the core's observer (with the seams' hooks), the steps in order. */
export function defaultAgyHeadlessDeps(): AgyHeadlessDeps {
  const observer = core.makeObserver(agyHeadlessSeams.coreHooks ?? {}) as {
    group: (point: string, pgid: number) => GroupObservation;
  };
  return {
    kill: (target, signal) => {
      process.kill(target, signal);
    },
    observeGroup: (pgid) => observer.group('drain-group', pgid),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function sendToGroup(deps: AgyHeadlessDeps, pgid: number, signal: NodeJS.Signals): void {
  try {
    deps.kill(-pgid, signal);
  } catch {
    // ESRCH: gone already; EPERM and the rest: the observation says so
  }
}

/** Poll the group until it is gone or `ms` ran out; the last observation. */
async function waitGroupGone(pgid: number, ms: number, deps: AgyHeadlessDeps): Promise<GroupObservation> {
  const until = Date.now() + ms;
  for (;;) {
    const seen = deps.observeGroup(pgid);
    if (seen.state === 'gone' || Date.now() >= until) return seen;
    await sleep(agyHeadlessSeams.timing.pollMs);
  }
}

/**
 * The one way a run is stopped (S5): SIGTERM to the group, wait up to the grace for it
 * to be gone, SIGKILL to the group, wait up to the settle. Answers the last observation:
 * `gone` only on ESRCH. The child's own `'exit'` is reaped by node meanwhile (a leader
 * that is not reaped is still a member).
 */
export async function drainGroup(pgid: number, deps: AgyHeadlessDeps = defaultAgyHeadlessDeps()): Promise<GroupObservation> {
  const { graceMs, settleMs } = agyHeadlessSeams.timing;
  sendToGroup(deps, pgid, 'SIGTERM');
  const first = await waitGroupGone(pgid, graceMs, deps);
  if (first.state === 'gone') return first;
  sendToGroup(deps, pgid, 'SIGKILL');
  return waitGroupGone(pgid, settleMs, deps);
}


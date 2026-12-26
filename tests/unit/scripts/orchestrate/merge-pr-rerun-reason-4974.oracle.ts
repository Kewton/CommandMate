/**
 * Reference readings for the CI re-run decision (Issue #4974, hole 1; goal-4974-b §1-2, §A).
 *
 * These expectations are written by hand from the goal and never built from the product's
 * functions or constants. `Outcome` is the small shape the test projects the product's answer to:
 * a send (`why` and `runs`, comma-joined) or the condition that stopped it (`<condition>:<reason>`,
 * or the product's `condition` and `reason` joined).
 *
 * The rule the product must meet (goal-4974-b §1):
 *   1. the diff is readable and touches none of the five root files nor .github/ below it;
 *   2. every red check names a run and a job once, and they are 1:1 with the failed jobs read;
 *   3. every run involved is completed, at the waited head, ci-pr.yml, pull_request, attempt 1;
 *   4. every run has >= 1 failed job and total_count equals the jobs received;
 *   5. every failed job is failure, has exactly one red step that is failure, and its name is
 *      E1 (Set up job), E2 (Checkout / Setup Node.js) or E3 (Install dependencies). A failed
 *      Unit Tests / E2E Tests summary job is left out only for `Require every shard to pass`
 *      with >= 1 failed shard of its own group in the same run, every one meeting 5.
 * Anything unreadable, not JSON or of another shape stops.
 */

import type { TableRow } from '../../../helpers/table-test';

export type Outcome =
  | { send: true; why: string; runs: string }
  | { send: false; stop: string };

const send = (why: string, runs = '555'): Outcome => ({ send: true, why, runs });
const stop = (reason: string): Outcome => ({ send: false, stop: reason });

/** I2: path sets come as the case object; the root list is written here, independent of the product. */
const GUARDED_ROOT = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', '.npmrc', 'binding.gyp'];

export function i2Oracle(row: TableRow): Outcome {
  const change = row.change as { diff?: { status?: unknown; stdout?: unknown } | null } | undefined;
  const diff = change?.diff;
  if (!diff || typeof diff !== 'object' || diff.status !== 0 || typeof diff.stdout !== 'string') {
    return stop('diff:unreadable');
  }
  const paths = diff.stdout.split('\0').filter((file) => file !== '');
  const guarded = paths.some((file) => GUARDED_ROOT.includes(file) || file.startsWith('.github/'));
  if (guarded) return stop('diff:guarded');
  return send('E3');
}

/** I3: a red check's run/job link, and the 1:1 pairing with the failed jobs read. */
const I3_EXPECT: Record<string, Outcome> = {
  'ok-one': send('E3'),
  'two-checks-one-run': send('E3'),
  'no-job-in-link': stop('checks:link'),
  'no-run-in-link': stop('checks:link'),
  'no-link': stop('checks:link'),
  'extra-failed-job': stop('checks:pairing'),
  'missing-failed-job': stop('checks:pairing'),
  'same-job-twice-in-checks': stop('checks:duplicate'),
  'same-job-twice-in-jobs': stop('checks:pairing'),
  'continuation-page': stop('jobs:total-count'),
};

export function i3Oracle(row: TableRow): Outcome {
  const id = String(row.link);
  const outcome = I3_EXPECT[id];
  if (!outcome) throw new Error(`unknown I3 case: ${id}`);
  return outcome;
}

/** I4: the five properties of every run involved, and two runs where only one is outside. */
const I4_EXPECT: Record<string, Outcome> = {
  'one-ok': send('E3'),
  'two-runs-ok': send('E3', '555,777'),
  'status-in-progress': stop('run:status'),
  'head-wrong': stop('run:head'),
  'path-other': stop('run:path'),
  'event-push': stop('run:event'),
  'attempt-2': stop('run:attempt'),
  'two-runs-second-attempt-2': stop('run:attempt'),
};

export function i4Oracle(row: TableRow): Outcome {
  const id = String(row.runs);
  const outcome = I4_EXPECT[id];
  if (!outcome) throw new Error(`unknown I4 case: ${id}`);
  return outcome;
}

/** I5: what the failed jobs and their steps say (the five stage names and what is outside them). */
const I5_EXPECT: Record<string, Outcome> = {
  'ok-e1': send('E1'),
  'ok-e2-checkout': send('E2'),
  'ok-e2-setup-node': send('E2'),
  'ok-e3-install': send('E3'),
  'ok-e1-and-e3': send('E1,E3'),
  'test-red': stop('stage:step-name'),
  'test-e2e-red': stop('stage:step-name'),
  'cancelled-job': stop('stage:job-conclusion'),
  'unknown-job-word': stop('stage:job-conclusion'),
  'no-red-step': stop('stage:step-count'),
  'two-red-steps': stop('stage:step-count'),
  'unknown-step-word': stop('stage:step-conclusion'),
  'e3-plus-test-red-job': stop('stage:step-name'),
  'playwright-install': stop('stage:step-name'),
  'security-audit-body': stop('stage:step-name'),
  'summary-only-failed': stop('stage:summary'),
  'summary-unit-with-e3-shard': send('E3'),
  'summary-unit-with-e2-shard': send('E2'),
  'summary-e2e-with-e3-shard': send('E3'),
  'summary-wrong-group': stop('stage:summary'),
  'summary-shard-test-red': stop('stage:step-name'),
  'summary-step-other': stop('stage:step-name'),
  'two-runs-e3-and-e2': send('E2,E3', '555,777'),
};

export function i5Oracle(row: TableRow): Outcome {
  const id = String(row.job);
  const outcome = I5_EXPECT[id];
  if (!outcome) throw new Error(`unknown I5 case: ${id}`);
  return outcome;
}

/** I6: the summary jobs `Unit Tests` / `E2E Tests` × their shard's state, both groups and the crossed pair. */
const I6_EXPECT: Record<string, Outcome> = {
  'unit-e3': send('E3'),
  'unit-two-e3-shards': send('E3'),
  'e2e-e3': send('E3'),
  'unit-test-red': stop('stage:step-name'),
  'unit-none': stop('stage:summary'),
  'unit-wrong-group': stop('stage:summary'),
  'unit-two-red-mix': stop('stage:step-name'),
  'e2e-test-red': stop('stage:step-name'),
  'e2e-none': stop('stage:summary'),
  'e2e-wrong-group': stop('stage:summary'),
};

export function i6Oracle(row: TableRow): Outcome {
  const id = String(row.summary);
  const outcome = I6_EXPECT[id];
  if (!outcome) throw new Error(`unknown I6 case: ${id}`);
  return outcome;
}

/** I9 (the judgement's part): unreadable, not JSON and other shapes from the API answers. */
const I9_EXPECT: Record<string, Outcome> = {
  ok: send('E3'),
  'run-http-504': stop('run:unreadable'),
  'run-not-json': stop('run:unreadable'),
  'run-json-array': stop('run:shape'),
  'run-json-null': stop('run:shape'),
  'run-missing-field': stop('run:shape'),
  'run-wrong-type': stop('run:shape'),
  'jobs-http-504': stop('jobs:unreadable'),
  'jobs-not-json': stop('jobs:unreadable'),
  'jobs-json-array': stop('jobs:shape'),
  'jobs-total-missing': stop('jobs:shape'),
  'jobs-total-string': stop('jobs:shape'),
  'jobs-not-array': stop('jobs:shape'),
  'job-missing-steps': stop('jobs:shape'),
  'step-missing-name': stop('jobs:shape'),
};

export function i9Oracle(row: TableRow): Outcome {
  const id = String(row.read);
  const outcome = I9_EXPECT[id];
  if (!outcome) throw new Error(`unknown I9 case: ${id}`);
  return outcome;
}

/** I1: what the fixed main does, written from goal-4974-b §1, for the combination table. */
export interface MainOutcome {
  exit: number;
  merged: boolean;
  reruns: number;
  /** The reason the run stopped, `''` when merged. */
  stopped: string;
}

/**
 * I1's reference reading, by hand, in this order:
 *   - green checks merge (exit 0, no re-run), whatever the other axes say;
 *   - a HEAD already re-run stops `after-rerun` (exit 1, no merge, no second re-run);
 *   - a diff touching the closed paths stops `diff:guarded`; attempt 2 stops `run:attempt`;
 *   - a test red stops `stage:step-name`; cancelled / cancel stop `stage:job-conclusion`;
 *   - an E3 red sends one re-run: a base that moved during the wait stops `base-moved`
 *     (exit 4); staying red (`next=red`) stops `after-rerun` (exit 1); turning green
 *     (`next=green`) merges with the one re-run (exit 0).
 * Unknown axis values throw.
 */
export function i1Oracle(row: TableRow): MainOutcome {
  const failure = row.failure;
  const diff = row.diff;
  const priorRerun = row.priorRerun;
  const attempt = row.attempt;
  const developMove = row.developMove;
  const next = row.next;
  if (!['e3', 'test-red', 'cancelled', 'cancel', 'green'].includes(failure as string)) {
    throw new Error(`unknown I1 failure: ${String(failure)}`);
  }
  if (!['safe', 'package'].includes(diff as string)) throw new Error(`unknown I1 diff: ${String(diff)}`);
  if (typeof priorRerun !== 'boolean') throw new Error(`unknown I1 priorRerun: ${String(priorRerun)}`);
  if (attempt !== 1 && attempt !== 2) throw new Error(`unknown I1 attempt: ${String(attempt)}`);
  if (!['stay', 'moves'].includes(developMove as string)) {
    throw new Error(`unknown I1 developMove: ${String(developMove)}`);
  }
  if (!['red', 'green'].includes(next as string)) throw new Error(`unknown I1 next: ${String(next)}`);

  if (failure === 'green') return { exit: 0, merged: true, reruns: 0, stopped: '' };
  if (priorRerun) return { exit: 1, merged: false, reruns: 0, stopped: 'after-rerun' };
  if (diff === 'package') return { exit: 1, merged: false, reruns: 0, stopped: 'diff:guarded' };
  if (attempt === 2) return { exit: 1, merged: false, reruns: 0, stopped: 'run:attempt' };
  if (failure === 'test-red') return { exit: 1, merged: false, reruns: 0, stopped: 'stage:step-name' };
  if (failure === 'cancelled' || failure === 'cancel') {
    return { exit: 1, merged: false, reruns: 0, stopped: 'stage:job-conclusion' };
  }
  if (developMove === 'moves') return { exit: 4, merged: false, reruns: 1, stopped: 'base-moved' };
  if (next === 'red') return { exit: 1, merged: false, reruns: 1, stopped: 'after-rerun' };
  return { exit: 0, merged: true, reruns: 1, stopped: '' };
}

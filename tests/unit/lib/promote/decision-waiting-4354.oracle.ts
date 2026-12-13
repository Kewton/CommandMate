/**
 * The expectations of `decision-waiting-4354.test.ts` (Issue #4354 PR2・#4493, design
 * `docs/design/mem-approval-4354.md` §4.1), read from the row alone — no `src/` value is imported
 * (`tests/unit/guards/table-oracle-independence.test.ts`).
 *
 * One stored decision per row, on a branch of its own, read at {@link NOW} by three readers: the new
 * summary (`GET /api/mem/decisions/summary`), the decision list (`GET
 * /api/repositories/:id/mem/decisions?branch=`) and `commandmate mem decisions --json`. The rule
 * written here, independently of the product:
 *
 * - `open` with a destination → 承認待ち (`pending`). With none: a marked expiry (`expires: true`)
 *   not passed → 許可 (`grants`); passed → `expiredGrants`; anything else (no condition, an
 *   unmarked `at`, `issue`) → `noDestination` (N3: an unmarked `at` is not an expiry).
 * - `recorded` → 反映待ち (`recorded`), whatever its destination. `promoted` → nothing.
 * - `closed` within 24 hours (exactly 24 hours ago is inside; 24 hours and a minute is not): a grant
 *   (no destination, a marked expiry) → `endedGrants`, whoever closed it and why; otherwise a
 *   withdrawal → `withdrawnDecisions`, whether the agent or a person withdrew it (PM, Q-E1-1: not
 *   filtered by who closed it); a close by a condition → nothing.
 * - The summary has a row only when one of the counts is above 0 (mode `on` here); the decision list
 *   lists the rows behind `endedGrants` / `withdrawnDecisions` (#4493).
 */

export const NOW = Date.parse('2026-12-01T00:00:00.000Z');
export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;

export const STATES = ['open', 'recorded', 'promoted', 'closed'] as const;
export const DESTS = ['yes', 'no'] as const;
export const CONDS = ['none', 'expiryFuture', 'expiryPast', 'atUnmarked', 'issue'] as const;
export const WINDOWS = ['1h', '24h', '24h+1m'] as const;
export const CLOSERS = ['agent-withdrawn', 'human-withdrawn', 'condition'] as const;

export type WaitingRow = {
  state: (typeof STATES)[number];
  dest: (typeof DESTS)[number];
  cond: (typeof CONDS)[number];
  window: (typeof WINDOWS)[number];
  closer: (typeof CLOSERS)[number];
};

/** How long before {@link NOW} a closed row was closed. */
export const CLOSED_AGO: Record<WaitingRow['window'], number> = { '1h': HOUR, '24h': DAY, '24h+1m': DAY + 60 * 1000 };

/** The row's own branch (one decision per branch, so each reader's answer is the row's alone). */
export function branchOf(row: WaitingRow): string {
  return `t/${row.state}-${row.dest}-${row.cond}-${row.window}-${row.closer}`;
}

/** The row's stored condition (`close_when`), as PR1c stores it. */
export function closeWhenOf(row: WaitingRow): string | null {
  switch (row.cond) {
    case 'none':
      return null;
    case 'expiryFuture':
      return JSON.stringify({ schema: 1, type: 'at', epochMs: NOW + HOUR, expires: true });
    case 'expiryPast':
      return JSON.stringify({ schema: 1, type: 'at', epochMs: NOW - HOUR, expires: true });
    case 'atUnmarked':
      return JSON.stringify({ schema: 1, type: 'at', epochMs: NOW - HOUR });
    case 'issue':
      return JSON.stringify({ schema: 1, type: 'issue', host: 'github.com', owner: 'o', repo: 'r', number: 1 });
  }
}

export interface Breakdown {
  open: number;
  recorded: number;
  pending: number;
  grants: number;
  expiredGrants: number;
  noDestination: number;
  endedGrants: number;
  withdrawnDecisions: number;
}

const ZERO: Breakdown = { open: 0, recorded: 0, pending: 0, grants: 0, expiredGrants: 0, noDestination: 0, endedGrants: 0, withdrawnDecisions: 0 };

const isGrant = (row: WaitingRow) => row.dest === 'no' && (row.cond === 'expiryFuture' || row.cond === 'expiryPast');

/** The one row's counts at {@link NOW}. */
export function breakdownOf(row: WaitingRow): Breakdown {
  if (row.state === 'open') {
    if (row.dest === 'yes') return { ...ZERO, open: 1, pending: 1 };
    if (row.cond === 'expiryFuture') return { ...ZERO, open: 1, grants: 1 };
    if (row.cond === 'expiryPast') return { ...ZERO, open: 1, expiredGrants: 1 };
    return { ...ZERO, open: 1, noDestination: 1 };
  }
  if (row.state === 'recorded') return { ...ZERO, recorded: 1 };
  if (row.state === 'promoted') return ZERO;
  if (CLOSED_AGO[row.window] > DAY) return ZERO;
  if (isGrant(row)) return { ...ZERO, endedGrants: 1 };
  if (row.closer === 'agent-withdrawn' || row.closer === 'human-withdrawn') return { ...ZERO, withdrawnDecisions: 1 };
  return ZERO;
}

/** What `--json`'s `counts` prints for the row (#4355's three keys first, PR2's added). */
export function cliCountsOf(row: WaitingRow) {
  const b = breakdownOf(row);
  return {
    open: b.open,
    recorded: b.recorded,
    approvable: true,
    pending: b.pending,
    grants: b.grants,
    expiredGrants: b.expiredGrants,
    noDestination: b.noDestination,
    endedGrants: b.endedGrants,
    withdrawnDecisions: b.withdrawnDecisions,
  };
}

/** The decision list's `counts` (mode `on`). */
export function listCountsOf(row: WaitingRow) {
  const b = breakdownOf(row);
  return { mode: 'on', approvable: true, ...b };
}

/** The decision list's rows behind the third line (#4493). */
export function recentlyEndedOf(row: WaitingRow): string[] {
  const b = breakdownOf(row);
  if (b.endedGrants > 0) return ['endedGrant'];
  if (b.withdrawnDecisions > 0) return ['withdrawn'];
  return [];
}

/** The summary's row for the row's branch, or null when it has nothing to show. */
export function summaryRowOf(row: WaitingRow, repositoryName: string) {
  const b = breakdownOf(row);
  const shows = b.open + b.recorded + b.endedGrants + b.withdrawnDecisions > 0;
  if (!shows) return null;
  return { repositoryId: '<repository>', repositoryName, branch: branchOf(row), ...listCountsOf(row) };
}

export const REPOSITORY_NAME = 'root-a';

/** Everything the three readers answer for the row. */
export function waitingOracle(row: Record<string, unknown>) {
  const r = row as unknown as WaitingRow;
  return {
    summary: summaryRowOf(r, REPOSITORY_NAME),
    list: listCountsOf(r),
    recentlyEnded: recentlyEndedOf(r),
    cli: cliCountsOf(r),
  };
}

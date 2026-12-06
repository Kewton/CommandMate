/**
 * The counts of a branch's decisions (Issue #4355, design `docs/design/mem-decisions-ux-4355.md`
 * §3.1.3・I6): one way of counting for every reader — `commandmate mem decisions`, the
 * screen's branch select and count line (PR2) and the waiting count of #4354.
 *
 * - `open` is the number of decisions whose state is `open`; `recorded` those `recorded`
 *   (written to the canonical place, the reflection not yet confirmed). `promoted` and
 *   `closed` are not counted.
 * - `approvable` is whether the branch's mode is `on` (only then can a person approve on the
 *   screen). `off` / `derived` count their open decisions all the same: an item is still
 *   waiting, it just cannot be approved now.
 * - `ambiguous` (the roots of the same git disagree on the branch's mode) cannot be counted:
 *   `open` / `recorded` are null, never 0, so no reader says "nothing waits" when it does not
 *   know.
 *
 * Issue #4354 (design `docs/design/mem-approval-4354.md` §4.1): given the clock (`now`), the same
 * function also answers the breakdown of the open decisions and what ended in the last 24 hours
 * ({@link DecisionCountsDetail}). The fields above keep their meaning and type; the new ones are
 * added beside them, and every `open` decision is in exactly one of `pending` / `grants` /
 * `expiredGrants` / `noDestination` (their sum is `open`).
 *
 * Pure and free of path aliases: the CLI build (`tsconfig.cli.json`, no `paths`) imports it.
 *
 * @module lib/promote/decision-counts
 */

import type { MemCloseReason, MemCloseWhen, MemKind, MemMode, MemState } from '../../types/mem';

/** The mode a count is taken under: mem's modes, or `ambiguous` when the roots disagree. */
export type DecisionCountsMode = MemMode | 'ambiguous';

export interface DecisionCounts {
  mode: DecisionCountsMode;
  /** The mode is `on`: a person can approve the open decisions on the screen. */
  approvable: boolean;
  /** Decisions in `open`; null when the mode is `ambiguous` (unknown, not 0). */
  open: number | null;
  /** Decisions in `recorded` (the reflection waits for a person); null when `ambiguous`. */
  recorded: number | null;
}

/**
 * Issue #4354 §4.1: the fields added when the clock is given. Each is null when `ambiguous`.
 *
 * - `pending` (承認待ち): an `open` decision with a destination. A withheld item (its destination
 *   not shown) counts here: it is not known to have none.
 * - `grants` (許可): an `open` decision with no destination whose `at` is marked as an expiry
 *   (`expires: true`) and has not passed.
 * - `expiredGrants`: the same, its expiry passed and the item not closed yet.
 * - `noDestination`: an `open` decision with no destination and no marked expiry, whatever its
 *   condition (none, an unmarked `at`, `issue`, `pr`, `branch`).
 * - `endedGrants`: grants closed within {@link DECISION_RECENT_WINDOW_MS} (expired or withdrawn).
 * - `withdrawnDecisions`: decisions that are not grants, withdrawn within the window.
 */
export interface DecisionCountsDetail extends DecisionCounts {
  pending: number | null;
  grants: number | null;
  expiredGrants: number | null;
  noDestination: number | null;
  endedGrants: number | null;
  withdrawnDecisions: number | null;
}

/** §4.1: how far back `endedGrants` / `withdrawnDecisions` look (the purge keeps these rows as long). */
export const DECISION_RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * The items as a count reads them (a `MemItemView` or a `MemRecord` both fit). The fields past
 * `state` are read only for the breakdown: the condition as stored (JSON) or as shown, the time of
 * the close as epoch ms or ISO.
 */
export interface DecisionCountsItem {
  kind: MemKind;
  state: MemState;
  promoteTo?: string | null;
  closeWhen?: string | MemCloseWhen | null;
  closedAt?: number | string | null;
  closeReason?: MemCloseReason | null;
}

/** The marked expiry (`{ type: 'at', expires: true }`) of a condition, in epoch ms, or null. */
function markedExpiryOf(closeWhen: DecisionCountsItem['closeWhen']): number | null {
  let value: unknown = closeWhen ?? null;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const at = value as { type?: unknown; epochMs?: unknown; expires?: unknown } | null;
  if (!at || at.type !== 'at' || at.expires !== true || typeof at.epochMs !== 'number') return null;
  return at.epochMs;
}

function closedAtOf(item: DecisionCountsItem): number | null {
  if (typeof item.closedAt === 'number') return item.closedAt;
  if (typeof item.closedAt === 'string') {
    const parsed = Date.parse(item.closedAt);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/** How a decision closed within the window ended, as the counts read it (Issue #4354 §4.1, #4493). */
export type DecisionRecentEnd = 'endedGrant' | 'withdrawn';

/**
 * Issue #4493: the one reading of "ended within the window" — the counts (`endedGrants` /
 * `withdrawnDecisions`) and the list of the rows behind them (the decision screen's third line)
 * both call it, so a row is listed exactly when it is counted. null: not a closed decision, closed
 * before the window (a close exactly {@link DECISION_RECENT_WINDOW_MS} ago is inside), or closed
 * otherwise than as a grant or by a withdrawal. Who closed it is not read (PM, Q-E1-1: the design's
 * sentence as it is — an agent's `mem close` and a person's close on the screen both count).
 */
export function recentEndOf(item: DecisionCountsItem, now: number): DecisionRecentEnd | null {
  if (item.kind !== 'decision' || item.state !== 'closed') return null;
  const closedAt = closedAtOf(item);
  if (closedAt === null || closedAt < now - DECISION_RECENT_WINDOW_MS) return null;
  // `undefined`: withheld (the destination is not shown), so not known to be absent.
  const expiry = item.promoteTo !== null ? null : markedExpiryOf(item.closeWhen);
  if (expiry !== null) return 'endedGrant';
  return item.closeReason === 'withdrawn' ? 'withdrawn' : null;
}

/** I6: the counts of `items` under `mode`. Items that are not decisions are ignored. */
export function decisionCountsOf(mode: DecisionCountsMode, items: readonly DecisionCountsItem[]): DecisionCounts;
/** Issue #4354 §4.1: the same, with the breakdown read at `now`. */
export function decisionCountsOf(mode: DecisionCountsMode, items: readonly DecisionCountsItem[], now: number): DecisionCountsDetail;
export function decisionCountsOf(mode: DecisionCountsMode, items: readonly DecisionCountsItem[], now?: number): DecisionCounts | DecisionCountsDetail {
  if (mode === 'ambiguous') {
    const unknown: DecisionCounts = { mode, approvable: false, open: null, recorded: null };
    if (now === undefined) return unknown;
    return { ...unknown, pending: null, grants: null, expiredGrants: null, noDestination: null, endedGrants: null, withdrawnDecisions: null };
  }
  let open = 0;
  let recorded = 0;
  let pending = 0;
  let grants = 0;
  let expiredGrants = 0;
  let noDestination = 0;
  let endedGrants = 0;
  let withdrawnDecisions = 0;
  for (const item of items) {
    if (item.kind !== 'decision') continue;
    if (item.state === 'recorded') recorded += 1;
    if (now === undefined) {
      if (item.state === 'open') open += 1;
      continue;
    }
    // `undefined`: withheld (the destination is not shown), so not known to be absent.
    const hasDestination = item.promoteTo !== null;
    const expiry = hasDestination ? null : markedExpiryOf(item.closeWhen);
    if (item.state === 'open') {
      open += 1;
      if (hasDestination) pending += 1;
      else if (expiry === null) noDestination += 1;
      else if (now >= expiry) expiredGrants += 1;
      else grants += 1;
    } else if (item.state === 'closed') {
      const ended = recentEndOf(item, now);
      if (ended === 'endedGrant') endedGrants += 1;
      else if (ended === 'withdrawn') withdrawnDecisions += 1;
    }
  }
  const counts: DecisionCounts = { mode, approvable: mode === 'on', open, recorded };
  if (now === undefined) return counts;
  return { ...counts, pending, grants, expiredGrants, noDestination, endedGrants, withdrawnDecisions };
}

/**
 * One branch of the decision screen's select (PR2, §3.1.2): its name and its counts. The
 * screen uses the name only (its count is the panel's list's, 5-2b); the counts are the API's.
 */
export interface DecisionBranchView extends DecisionCounts {
  branch: string;
}

/** `GET /api/repositories/:id/mem/decisions/branches` (§4.1). */
export interface DecisionBranchesBody {
  ok: true;
  branches: DecisionBranchView[];
}

/** `GET /api/mem/decisions/summary` (Issue #4354 PR2, §4.1): one branch's row, the counts spread as they are (I6). */
export interface DecisionWaitingRow extends DecisionCountsDetail {
  repositoryId: string;
  repositoryName: string;
  branch: string;
}

/** The badge's sums: the rows whose mode is `on` only (PM, Q3). */
export interface DecisionWaitingTotals {
  pending: number;
  recorded: number;
  grants: number;
  expiredGrants: number;
  noDestination: number;
  endedGrants: number;
  withdrawnDecisions: number;
}

/**
 * The keys whose sum is the badge's number (§4.1; `noDestination` is not on the badge, the decision
 * screen shows it). The one list: the badge's sum and where it leads both read it.
 */
export const DECISION_BADGE_KEYS = ['pending', 'recorded', 'grants', 'expiredGrants', 'endedGrants', 'withdrawnDecisions'] as const;

/** The badge's number of a row or of the totals (a null count, `ambiguous`, adds nothing). */
export function decisionBadgeSum(counts: Partial<Record<(typeof DECISION_BADGE_KEYS)[number], number | null>>): number {
  return DECISION_BADGE_KEYS.reduce((sum, key) => sum + (counts[key] ?? 0), 0);
}

export const DECISION_WAITING_TOTAL_KEYS = ['pending', 'recorded', 'grants', 'expiredGrants', 'noDestination', 'endedGrants', 'withdrawnDecisions'] as const;

/**
 * `GET /api/mem/decisions/summary` (Issue #4354 PR2, §4.1, PM Q6). Read only.
 *
 * - `rows`: every branch with something to show (an open or recorded decision, or one that ended
 *   within the window) or whose roots disagree on its mode (`ambiguous`, its counts null), whatever
 *   the mode. Sorted by the repository's name, its id, then the branch. A decision with no branch
 *   (detached) is not counted: the decision screen opens a branch only.
 * - `totals`: the sums over the rows whose mode is `on`.
 * - `unknown`: what could not be counted — never said as 0 (I-W6): branches whose roots disagree,
 *   and repositories whose membership did not settle (their rows are dropped).
 */
export interface DecisionWaitingBody {
  ok: true;
  /** The window of `endedGrants` / `withdrawnDecisions` in ms (the purge keeps these rows as long). */
  windowMs: number;
  totals: DecisionWaitingTotals;
  unknown: { ambiguousBranches: number; unsettledRepositories: number };
  rows: DecisionWaitingRow[];
}

/** Whether a row has anything to show (its counts are known and one is above 0). */
export function decisionRowHasCounts(counts: DecisionCountsDetail): boolean {
  return DECISION_WAITING_TOTAL_KEYS.some((key) => (counts[key] ?? 0) > 0);
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;

/** I-W8: a body of the summary as the screen trusts it; anything else (an older server, a mock, an error) is not. */
export function isDecisionWaitingBody(value: unknown): value is DecisionWaitingBody {
  if (typeof value !== 'object' || value === null) return false;
  const body = value as Partial<DecisionWaitingBody>;
  if (body.ok !== true || !isCount(body.windowMs)) return false;
  const totals = body.totals as Record<string, unknown> | undefined;
  if (typeof totals !== 'object' || totals === null || !DECISION_WAITING_TOTAL_KEYS.every((key) => isCount(totals[key]))) return false;
  const unknown = body.unknown as Record<string, unknown> | undefined;
  if (typeof unknown !== 'object' || unknown === null || !isCount(unknown.ambiguousBranches) || !isCount(unknown.unsettledRepositories)) return false;
  if (!Array.isArray(body.rows)) return false;
  return body.rows.every(
    (row) =>
      typeof row === 'object' &&
      row !== null &&
      typeof row.repositoryId === 'string' &&
      typeof row.repositoryName === 'string' &&
      typeof row.branch === 'string' &&
      typeof row.mode === 'string'
  );
}

/** The decision screen's path (`/repositories/:id/mem/decisions[?branch=]`), as the page itself builds it. */
export function decisionsScreenPath(repositoryId: string, branch?: string): string {
  return `/repositories/${encodeURIComponent(repositoryId)}/mem/decisions${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`;
}

/**
 * Where the badge leads (PM, Q4), from the rows its number or its "?" counts: an `on` row whose
 * {@link decisionBadgeSum} is 1 or more, or an `ambiguous` row (r1 P2-1: an `on` row with
 * `noDestination` only is not one, so the screen led to always holds what the badge counts). One
 * branch → that branch's decision screen; branches of one repository → that repository's screen (the
 * branch is chosen there); several repositories → the first row's repository. null when none.
 */
export function decisionWaitingHref(body: DecisionWaitingBody): string | null {
  const shown = body.rows.filter((row) => row.mode === 'ambiguous' || (row.mode === 'on' && decisionBadgeSum(row) > 0));
  if (shown.length === 0) return null;
  if (shown.length === 1) return decisionsScreenPath(shown[0].repositoryId, shown[0].branch);
  return decisionsScreenPath(shown[0].repositoryId);
}

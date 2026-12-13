/**
 * The decisions waiting on every registered repository's branches (Issue #4354 PR2, design
 * `docs/design/mem-approval-4354.md` §4.1): `GET /api/mem/decisions/summary`, what the sidebar's
 * badge reads. Read only.
 *
 * - One count (I-W1): each branch's row is `decisionCountsOf(mode, items, now)` as it is — the same
 *   function, items and clock the decision list (`promoteList`) and `commandmate mem decisions`
 *   answer with. Nothing here filters again.
 * - No side effect (I-W2): nothing writes the database, no condition is evaluated, no `gh` runs.
 *   The only git is the membership's `git rev-parse --git-common-dir` (the person's decision of
 *   12-06, Q2), asked once per root path for the whole read: the probe handed in is memoised for this
 *   read only (`RoleResolverDeps.probeCommonDir` / `resolveCommonDir`), so N roots cost N probes, not
 *   N × (N + 1). `src/lib/agent-roles/resolve.ts` is not changed.
 * - One repository once (I-W7): two registered roots of the same git share a membership; it is
 *   counted under its storage root (`members[0]`) only.
 * - Unknown is never 0 (I-W6): a branch whose roots disagree on its mode is a row with null counts;
 *   a repository whose membership does not settle is dropped and counted in `unknown` (PM, Q6), the
 *   answer still 200.
 * - The badge's totals are the `on` rows' (PM, Q3).
 *
 * @module lib/promote/decision-waiting
 */

import type Database from 'better-sqlite3';
import { getAllRepositories } from '@/lib/db/db-repository';
import { listMem } from '@/lib/db/mem-db';
import {
  AgentRoleTargetNotFoundError,
  MembershipUnsettledError,
  withSettledRepositoryMembership,
  type RoleRepositoryMembership,
  type RoleResolverDeps,
} from '@/lib/agent-roles/resolve';
import { decideMemTarget } from '@/lib/mem/target';
import type { MemOutcome } from '@/lib/mem/service';
import {
  DECISION_RECENT_WINDOW_MS,
  DECISION_WAITING_TOTAL_KEYS,
  decisionCountsOf,
  decisionRowHasCounts,
  type DecisionWaitingBody,
  type DecisionWaitingRow,
  type DecisionWaitingTotals,
} from './decision-counts';

export interface DecisionWaitingDeps extends RoleResolverDeps {
  now?: () => number;
}

/**
 * The deps with the probe memoised for one read (Q2). `resolveCommonDir` wins over `probeCommonDir`
 * in the resolver, so whichever is given is the one wrapped.
 */
export function memoisedProbeDeps(deps: RoleResolverDeps): RoleResolverDeps {
  if (deps.resolveCommonDir) {
    const resolve = deps.resolveCommonDir;
    const asked = new Map<string, Promise<string | null>>();
    return {
      ...deps,
      resolveCommonDir: (path) => {
        let answer = asked.get(path);
        if (!answer) {
          answer = resolve(path);
          asked.set(path, answer);
        }
        return answer;
      },
    };
  }
  if (deps.probeCommonDir) {
    const probe = deps.probeCommonDir;
    const asked = new Map<string, ReturnType<typeof probe>>();
    return {
      ...deps,
      probeCommonDir: (path) => {
        let answer = asked.get(path);
        if (!answer) {
          answer = probe(path);
          asked.set(path, answer);
        }
        return answer;
      },
    };
  }
  return deps;
}

/**
 * The branches of the repository's decisions that a row may show: open or recorded, or closed within
 * the window (a read of `mem_items` only). A decision with no branch is not read.
 */
function waitingBranchesOf(db: Database.Database, repositoryIds: readonly string[], now: number): string[] {
  if (repositoryIds.length === 0) return [];
  const marks = repositoryIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT DISTINCT branch FROM mem_items WHERE repository_id IN (${marks}) AND kind = 'decision' AND branch IS NOT NULL
         AND (state IN ('open','recorded') OR (state = 'closed' AND closed_at >= ?))`
    )
    .all(...repositoryIds, now - DECISION_RECENT_WINDOW_MS) as Array<{ branch: string }>;
  return rows.map((row) => row.branch);
}

/** The rows of one settled membership. */
function rowsOf(db: Database.Database, membership: RoleRepositoryMembership, now: number): DecisionWaitingRow[] {
  const storage = membership.members[0];
  const roots = membership.candidates && membership.candidates.length > 0 ? membership.candidates : membership.members;
  const rows: DecisionWaitingRow[] = [];
  for (const branch of waitingBranchesOf(
    db,
    roots.map((root) => root.id),
    now
  )) {
    const head = { repositoryId: storage.id, repositoryName: storage.displayName || storage.name, branch };
    const target = decideMemTarget(db, membership, branch, { via: 'repository', worktree: null, detached: false, head: null });
    if (!target.ok) {
      if (target.code === 'ambiguous') rows.push({ ...head, ...decisionCountsOf('ambiguous', [], now) });
      continue;
    }
    const items = listMem(db, { storageRepositoryId: target.storageRepositoryId, readRepositoryIds: target.readRepositoryIds, branch, worktreeId: null }, { all: true }).items;
    const counts = decisionCountsOf(target.mode, items, now);
    if (decisionRowHasCounts(counts)) rows.push({ ...head, ...counts });
  }
  return rows;
}

const byRepositoryThenBranch = (a: DecisionWaitingRow, b: DecisionWaitingRow): number =>
  a.repositoryName.localeCompare(b.repositoryName) || (a.repositoryId < b.repositoryId ? -1 : a.repositoryId > b.repositoryId ? 1 : 0) || (a.branch < b.branch ? -1 : a.branch > b.branch ? 1 : 0);

/** `GET /api/mem/decisions/summary` — read only (§4.1). */
export async function summarizeDecisionWaiting(db: Database.Database, deps: DecisionWaitingDeps = {}): Promise<MemOutcome> {
  const now = deps.now?.() ?? Date.now();
  const resolverDeps = memoisedProbeDeps(deps);
  const counted = new Set<string>();
  const rows: DecisionWaitingRow[] = [];
  let unsettledRepositories = 0;
  for (const repository of getAllRepositories(db)) {
    try {
      const found = await withSettledRepositoryMembership(db, repository.id, resolverDeps, (_repository, membership) => {
        // I-W7: the same git registered twice is one repository, counted under its storage root.
        if (membership.members.length === 0 || counted.has(membership.members[0].id)) return [];
        counted.add(membership.members[0].id);
        return rowsOf(db, membership, now);
      });
      rows.push(...found);
    } catch (error) {
      if (error instanceof AgentRoleTargetNotFoundError) continue;
      if (error instanceof MembershipUnsettledError) {
        unsettledRepositories += 1;
        continue;
      }
      throw error;
    }
  }
  rows.sort(byRepositoryThenBranch);
  const totals = Object.fromEntries(DECISION_WAITING_TOTAL_KEYS.map((key) => [key, 0])) as unknown as DecisionWaitingTotals;
  for (const row of rows) {
    if (row.mode !== 'on') continue;
    for (const key of DECISION_WAITING_TOTAL_KEYS) totals[key] += row[key] ?? 0;
  }
  const body: DecisionWaitingBody = {
    ok: true,
    windowMs: DECISION_RECENT_WINDOW_MS,
    totals,
    unknown: { ambiguousBranches: rows.filter((row) => row.mode === 'ambiguous').length, unsettledRepositories },
    rows,
  };
  return { status: 200, body };
}

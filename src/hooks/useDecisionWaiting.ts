/**
 * The decisions waiting on every branch, for the sidebar's badge (Issue #4354 PR2, design
 * `docs/design/mem-approval-4354.md` §4.1; the person's decision of 12-06, Q1).
 *
 * No timer of its own: it reads `GET /api/mem/decisions/summary` on the beat of the worktrees
 * poll that already runs (a new `worktrees` array from `WorktreesCacheProvider`) and on a change of
 * the page, and never sooner than {@link DECISION_WAITING_MIN_INTERVAL_MS} after its last read (a
 * comparison of times, no timer). Outside the provider there is no beat, so nothing is read.
 *
 * I-W8: a body that is not the summary's shape (an older server, a test's mock answering every
 * URL, an error) is not shown and never throws — the hook answers null, and so does a failed or
 * pending read.
 *
 * @module hooks/useDecisionWaiting
 */

'use client';

import { useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import { useOptionalWorktreesCacheContext } from '@/components/providers/WorktreesCacheProvider';
import { isDecisionWaitingBody, type DecisionWaitingBody } from '@/lib/promote/decision-counts';
import { decisionWaitingApi } from '@/lib/promote/screen-client';

/** No read within this long of the last one (Q1: the poll beats every 5 s while active). */
export const DECISION_WAITING_MIN_INTERVAL_MS = 30_000;

/**
 * The summary, or null (not read yet, failed, or not the summary's shape). Shared by the
 * sidebar and the rail through the module-level last read, so the two mounted at once read once.
 */
let shared: { at: number; body: DecisionWaitingBody | null } | null = null;
const listeners = new Set<(body: DecisionWaitingBody | null) => void>();

/** For tests: forget the last read. */
export function resetDecisionWaitingForTests(): void {
  shared = null;
  listeners.clear();
}

async function readSummary(now: number): Promise<void> {
  shared = { at: now, body: shared?.body ?? null };
  let body: DecisionWaitingBody | null = null;
  try {
    const result = await decisionWaitingApi.summary();
    body = result.ok && isDecisionWaitingBody(result.body) ? result.body : null;
  } catch {
    body = null;
  }
  shared = { at: now, body };
  for (const listener of listeners) listener(body);
}

export function useDecisionWaiting(): DecisionWaitingBody | null {
  const cache = useOptionalWorktreesCacheContext();
  const worktrees = cache?.worktrees;
  const pathname = usePathname();
  const [body, setBody] = useState<DecisionWaitingBody | null>(() => shared?.body ?? null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    const listener = (next: DecisionWaitingBody | null) => {
      if (mounted.current) setBody(next);
    };
    listeners.add(listener);
    return () => {
      mounted.current = false;
      listeners.delete(listener);
    };
  }, []);

  useEffect(() => {
    if (worktrees === undefined || typeof fetch !== 'function') return;
    const now = Date.now();
    if (shared !== null && now - shared.at < DECISION_WAITING_MIN_INTERVAL_MS) return;
    void readSummary(now);
  }, [worktrees, pathname]);

  return body;
}

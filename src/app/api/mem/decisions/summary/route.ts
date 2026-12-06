/**
 * `GET /api/mem/decisions/summary` — the decisions waiting on every registered repository's
 * branches, with the shared counts (I6), for the sidebar's badge. Read only; no screen mark.
 * Issue #4354 PR2, design `docs/design/mem-approval-4354.md` §4.1.
 *
 * The probe of the membership (`git rev-parse --git-common-dir`, the only git a read may run: the
 * person's decision of 12-06, Q2) is handed to the reader here, which memoises it for the one read.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getDbInstance } from '@/lib/db/db-instance';
import { probeGitCommonDir } from '@/lib/git/git-common-dir';
import { memInternalError } from '@/lib/mem/service';
import { summarizeDecisionWaiting } from '@/lib/promote/decision-waiting';

export const dynamic = 'force-dynamic';

export async function GET(_request: NextRequest) {
  try {
    const outcome = await summarizeDecisionWaiting(getDbInstance(), { probeCommonDir: probeGitCommonDir });
    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (error: unknown) {
    const outcome = memInternalError('mem-decisions-summary-failed', error);
    return NextResponse.json(outcome.body, { status: outcome.status });
  }
}

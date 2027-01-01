/**
 * ReviewTab Component
 * Extracted from review/page.tsx for separation of concerns.
 *
 * Issue #607: Daily summary feature (DR1-008)
 * Contains the existing review filter + card display logic.
 */

'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Card, Skeleton } from '@/components/ui';
import { cn } from '@/lib/utils/cn';
import {
  REVIEW_POLL_INTERVAL_MS,
  REVIEW_FILTERS,
  REVIEW_FILTER_QUERY_PARAM,
  DEFAULT_REVIEW_FILTER,
  parseReviewFilter,
  type ReviewFilter,
} from '@/config/review-config';
import {
  getClientDefaultSelectedAgents,
  setClientDefaultSelectedAgents,
} from '@/config/default-agents';
import { deriveCliStatus, isUnclassifiedCliStatus } from '@/types/sidebar';
import {
  UNCLASSIFIED_STATUS_DOT_CLASS,
  UNCLASSIFIED_STATUS_LABEL_KEY,
  resolveUnclassifiedDot,
} from '@/components/sidebar/BranchStatusIndicator';
import { getCliToolDisplayName } from '@/lib/cli-tools/types';
import { SIDEBAR_STATUS_CONFIG } from '@/config/status-colors';
import { buildWorktreeOpenHref } from '@/lib/waiting-instance-pick';
import { formatConfirmedTime } from '@/lib/utils/held-status-time';
import { useVisiblePolling, type VisiblePollingClaim } from '@/hooks/useVisiblePolling';
import type { Worktree } from '@/types/models';
import type { BranchStatus } from '@/types/sidebar';

/** Keys rather than literals: t() cannot be called at module scope, where a
 * literal would pin the chip labels to English (Issue #1271/#1273). A total
 * Record keyed by ReviewFilter so the active-filter badge and the chips read
 * the same label from one place. */
const FILTER_LABEL_KEYS: Record<ReviewFilter, string> = {
  in_review: 'status.inReview',
  approval: 'status.approval',
  stalled: 'status.stalled',
};

/** Chip display order. Owned by `review-config` since #1788, so the deep link
 * and the chips cannot name different filters. */
const FILTER_TABS: readonly ReviewFilter[] = REVIEW_FILTERS;

/** Membership predicate per filter. Shared by the visible list and the chip
 * counts so both always agree (counts are derived, never fetched separately). */
const FILTER_PREDICATES: Record<ReviewFilter, (wt: Worktree) => boolean> = {
  in_review: (wt) => wt.status === 'in_review',
  approval: (wt) => wt.isWaitingForResponse === true,
  stalled: (wt) => wt.isStalled === true,
};

/** Small CLI status dot */
function CliDot({
  status,
  label,
  unclassified,
  heldSince,
}: {
  status: BranchStatus;
  label: string;
  /** Issue #2775: `status` is a `ready` nothing actually read. */
  unclassified?: boolean;
  /** Issue #5036: when `status` was last confirmed (epoch ms), while tmux does not answer. */
  heldSince?: number;
}) {
  const tCommon = useTranslations('common');
  const config = SIDEBAR_STATUS_CONFIG[status];
  const base = 'w-2.5 h-2.5 rounded-full flex-shrink-0';

  /** The tooltip, and for a held status the label a screen reader gets. */
  const describe = (word: string): { title: string; 'aria-label'?: string } => {
    const plain = `${label}: ${word}`;
    if (heldSince === undefined) return { title: plain };
    const title = `${plain} (${tCommon('heldStatus.short', { time: formatConfirmedTime(heldSince) })}) · ${tCommon('heldStatus.long')}`;
    return { title, 'aria-label': title };
  };

  // Issue #2775: the "cannot tell" ring every agent-dot surface shares, in
  // place of the static green `ready` dot. Checked first and only for `ready`,
  // so the spinner branch below is untouched for every working agent.
  if (resolveUnclassifiedDot(status, unclassified)) {
    return (
      <span
        className={`${base} ${UNCLASSIFIED_STATUS_DOT_CLASS}`}
        {...describe(tCommon(UNCLASSIFIED_STATUS_LABEL_KEY))}
        data-unclassified="true"
      />
    );
  }

  const described = describe(tCommon(config.labelKey));

  if (config.type === 'spinner') {
    return (
      <span className={`${base} border-2 border-t-transparent animate-spin ${config.className}`} {...described} />
    );
  }
  return <span className={`${base} ${config.className}`} {...described} />;
}

/** Badge color per filter */
function getBadgeClass(filter: ReviewFilter): string {
  switch (filter) {
    case 'in_review':
      return 'bg-info-subtle text-info-foreground';
    case 'approval':
      return 'bg-warning-subtle text-warning-foreground';
    case 'stalled':
      return 'bg-danger-subtle text-danger-foreground';
  }
}

/** Border color per filter */
function getBorderClass(filter: ReviewFilter): string {
  switch (filter) {
    case 'in_review':
      return 'border-info-border hover:border-info-border';
    case 'approval':
      return 'border-warning-border hover:border-warning-border';
    case 'stalled':
      return 'border-danger-border hover:border-danger-border';
  }
}

export default function ReviewTab() {
  const t = useTranslations('review');
  const tCommon = useTranslations('common');
  const [worktrees, setWorktrees] = useState<Worktree[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  // Issue #1788: `/review?filter=approval` opens on the approval list, which is
  // where every "N need your attention" affordance points. Read once as the
  // initial state, not synced back into the URL on every chip click: the deep
  // link is an entry point, and rewriting the query as the user browses would
  // make Back walk the filter history instead of leaving the page.
  const searchParams = useSearchParams();
  const [activeFilter, setActiveFilter] = useState<ReviewFilter>(
    () => parseReviewFilter(searchParams?.get(REVIEW_FILTER_QUERY_PARAM)) ?? DEFAULT_REVIEW_FILTER,
  );

  // A deep link followed while already on /review is a same-route navigation:
  // this component does not remount, so the initializer above never re-runs and
  // the badge click would appear to do nothing. Keyed on the raw string rather
  // than the params object so a chip click (which does not touch the URL) does
  // not get overwritten.
  const filterParam = searchParams?.get(REVIEW_FILTER_QUERY_PARAM) ?? null;
  useEffect(() => {
    const fromUrl = parseReviewFilter(filterParam);
    if (fromUrl) setActiveFilter(fromUrl);
  }, [filterParam]);

  // Issue #4174: rests while the tab is hidden, reads once on coming back, and an
  // answer older than one already taken (or arriving after unmount) is dropped.
  // A failed read keeps the last list on screen, as before.
  const fetchWorktrees = useCallback(async (claim: VisiblePollingClaim) => {
    let data: { defaultSelectedAgents?: unknown; worktrees?: Worktree[] } | null = null;
    try {
      const response = await fetch('/api/worktrees?include=review');
      if (response.ok) data = await response.json();
    } catch {
      // Silently handle errors in polling
    }
    if (!claim()) return;
    if (data) {
      // Issue #2065: the list carries the server-wide default; adopt it so the
      // fallback below agrees with the server instead of with the constant.
      setClientDefaultSelectedAgents(data.defaultSelectedAgents);
      setWorktrees(data.worktrees ?? []);
    }
    setIsLoading(false);
  }, []);

  useVisiblePolling(fetchWorktrees, REVIEW_POLL_INTERVAL_MS);

  const filteredWorktrees = useMemo(
    () => worktrees.filter(FILTER_PREDICATES[activeFilter]),
    [worktrees, activeFilter]
  );

  const filterCounts = useMemo<Record<ReviewFilter, number>>(
    () => ({
      in_review: worktrees.filter(FILTER_PREDICATES.in_review).length,
      approval: worktrees.filter(FILTER_PREDICATES.approval).length,
      stalled: worktrees.filter(FILTER_PREDICATES.stalled).length,
    }),
    [worktrees]
  );

  const emptyMessage = useMemo(() => {
    switch (activeFilter) {
      case 'in_review':
        return t('empty.inReview');
      case 'approval':
        return t('empty.approval');
      case 'stalled':
        return t('empty.stalled');
    }
  }, [activeFilter, t]);

  return (
    <>
      {/* Filter segmented control: quiet selection (subtle accent tint), clearly
          distinct from a solid CTA. Each chip shows its live filtered count. */}
      <div
        className="mb-6 inline-flex items-center gap-1 rounded-lg bg-muted p-1"
        role="group"
        aria-label={t('filters.ariaLabel')}
        data-testid="review-filters"
      >
        {FILTER_TABS.map((filter) => {
          const isActive = activeFilter === filter;
          return (
            <button
              key={filter}
              type="button"
              aria-pressed={isActive}
              onClick={() => setActiveFilter(filter)}
              data-testid={`review-filter-${filter}`}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors',
                'focus:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                isActive
                  ? 'bg-accent-500/15 text-accent-700 dark:text-accent-300'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {t(FILTER_LABEL_KEYS[filter])}
              <span
                className={cn(
                  'text-xs font-semibold tabular-nums',
                  isActive ? 'text-accent-700 dark:text-accent-300' : 'text-muted-foreground'
                )}
              >
                {filterCounts[filter]}
              </span>
            </button>
          );
        })}
      </div>

      {/* Loading — card-shaped skeletons mirroring review list items (Issue #1118) */}
      {isLoading && (
        <div
          className="space-y-2"
          data-testid="review-loading"
          role="status"
          aria-label={t('filters.loading')}
        >
          {[0, 1, 2].map((i) => (
            <Card key={i} padding="md">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <Skeleton className="h-4 w-40 max-w-full" />
                  <Skeleton className="h-3 w-24 max-w-full" />
                </div>
                <Skeleton className="ml-4 h-5 w-16 flex-shrink-0" />
              </div>
            </Card>
          ))}
        </div>
      )}

      {/* Review list */}
      {!isLoading && (
        <div className="space-y-2" data-testid="review-list">
          {filteredWorktrees.length === 0 ? (
            <div className="text-muted-foreground py-8 text-center" data-testid="review-empty">
              {emptyMessage}
            </div>
          ) : (
            filteredWorktrees.map((wt) => {
              const agents = wt.selectedAgents ?? getClientDefaultSelectedAgents();
              // Issue #5036: with confirmation times the agents wrap instead of
              // squeezing the branch name out on a phone, as on Sessions.
              const anyHeld = agents.some((agent) => wt.sessionStatusByCli?.[agent]?.heldSince !== undefined);
              return (
                <Link
                  key={wt.id}
                  href={buildWorktreeOpenHref(wt)}
                  className="block"
                  data-testid={`review-item-${wt.id}`}
                >
                  <Card padding="md" className={`transition-colors ${getBorderClass(activeFilter)}`}>
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium text-foreground truncate">
                        {wt.name}
                      </div>
                      <div className="text-xs text-muted-foreground truncate">
                        {wt.repositoryName}
                      </div>
                    </div>
                    <div
                      className={`flex items-center gap-2 ml-4 ${
                        anyHeld ? 'min-w-0 max-w-[60%] flex-wrap justify-end' : 'flex-shrink-0'
                      }`}
                    >
                      <span className={`px-2 py-0.5 text-xs font-medium rounded ${getBadgeClass(activeFilter)}`}>
                        {t(FILTER_LABEL_KEYS[activeFilter])}
                      </span>
                      {agents.map((agent) => {
                        const agentEntry = wt.sessionStatusByCli?.[agent];
                        const agentStatus = deriveCliStatus(agentEntry);
                        const heldSince = agentEntry?.heldSince;
                        return (
                          <div
                            key={agent}
                            className={`flex items-center gap-1${heldSince === undefined ? '' : ' min-w-0 max-w-full'}`}
                          >
                            <CliDot
                              status={agentStatus}
                              label={getCliToolDisplayName(agent)}
                              unclassified={isUnclassifiedCliStatus(agentEntry)}
                              heldSince={heldSince}
                            />
                            <span
                              className={`text-xs text-muted-foreground${heldSince === undefined ? '' : ' min-w-0 truncate'}`}
                            >
                              {getCliToolDisplayName(agent)}
                            </span>
                            {heldSince !== undefined && (
                              <span
                                aria-hidden="true"
                                className="flex-shrink-0 whitespace-nowrap text-[10px] tabular-nums text-muted-foreground"
                              >
                                {tCommon('heldStatus.short', { time: formatConfirmedTime(heldSince) })}
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {wt.description && (
                    <div className="mt-2">
                      <p className="text-xs text-muted-foreground line-clamp-2 whitespace-pre-wrap">
                        {wt.description}
                      </p>
                    </div>
                  )}
                  </Card>
                </Link>
              );
            })
          )}
        </div>
      )}
    </>
  );
}

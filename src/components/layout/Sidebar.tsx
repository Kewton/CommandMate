/**
 * Sidebar Component
 *
 * Main sidebar component containing the branch list.
 * Includes search/filter functionality, branch status display,
 * and repository-based grouping (Issue #449).
 *
 * Issue #651: Compact w-56 sidebar + tooltips.
 * DnD group reordering (drag-and-drop) with DB persistence via /api/sidebar/group-order.
 *
 * Issue #2058: the hover-freeze no longer snapshots an empty list, and its
 * release re-renders instead of waiting for the next poll.
 * Issue #2059: the branch list distinguishes first load, load failure and a
 * genuinely empty list, instead of saying "No branches available" for all three.
 *
 * Issue #2374: the repository group order moved into `SidebarContext` so the
 * header's `RepositoryTabBar` re-orders in the same commit as a drag here, and
 * the ordering itself is `orderBranchGroups()` from sidebar-utils rather than
 * an inline sort. The fetch/PUT against `/api/sidebar/group-order` stays here.
 *
 * Issue #2644: header is now a nav list (Repositories+sync / Sessions / Review with count) + view/sort controls; "Branches" heading and the pill are gone.
 * Issue #2648: the view and sort controls are words (a labelled <select> and a labelled sort control), laid out as a two-column grid.
 * Issue #2656: a third view, "sessions", lists one row per agent instance (status first); a row opens its branch with ?instance=.
 * Issue #2706: フッターの言語セレクトの左に設定ボタン（`/more` へのリンク）。スマホのブランチ画面には他に設定への入口が無い。
 * Issue #2709: フッターの設定ボタンは PC ではモーダル、スマホでは `/more` へ。
 * Issue #3509: one-line rows; Needs attention preview; filter/View/Sort toolbar; detached rows fold into "Other".
 * Issue #3510: フッターは共通の設定メニュー（`SettingsMenu`）を開くボタン 1 つ。設定・言語・テーマ・ログアウトはメニューの中。
 * Issue #3512: PC の上部はロゴ＋開閉 → New task → 検索（⌘K）→ 移動先 3 行（`SidebarTopControls`）。
 * Issue #3515: スマホの引き出しも同じ並び。開閉は「閉じる（×）」、キー表示なし（`SidebarTopControls drawer`）。
 * Issue #5049: the hover-freeze holds order and membership only; each row is drawn from the live list.
 */

'use client';

import React, { memo, useState, useMemo, useCallback, useEffect, useLayoutEffect, useRef, useDeferredValue } from 'react';
import { TransitionLink } from '@/components/view-transitions/TransitionLink';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useViewTransitionRouter } from '@/components/providers/ViewTransitionsProvider';
import { AlignJustify, CircleCheck, Database, Settings, type LucideIcon } from 'lucide-react';
import {
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  closestCenter,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
  arrayMove,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useWorktreeSelection } from '@/contexts/WorktreeSelectionContext';
import { DecisionWaitingPill, DecisionWaitingWords } from '@/components/mem/DecisionWaitingBadge';
import { useSidebarContext } from '@/contexts/SidebarContext';
import {
  BranchListItem,
  BranchRowStatusPillContext,
  SIDEBAR_ROW_INSET_CLASS,
  sidebarRowCardClass,
} from '@/components/sidebar/BranchListItem';
import {
  resolveUnclassifiedDot,
  UNCLASSIFIED_STATUS_DOT_CLASS,
  UNCLASSIFIED_STATUS_LABEL_KEY,
} from '@/components/sidebar/BranchStatusIndicator';
import { NeedsAttentionSection } from '@/components/sidebar/NeedsAttentionSection';
import { OtherBranchesGroup } from '@/components/sidebar/OtherBranchesGroup';
import { SidebarListToolbar } from '@/components/sidebar/SidebarListToolbar';
import { Button, GroupIcon, Skeleton, StatusDot } from '@/components/ui';
import { Tooltip } from '@/components/common/Tooltip';
import { TruncationTooltip } from '@/components/common/TruncationTooltip';
import { SettingsMenu, SettingsMenuTrigger } from '@/components/layout/SettingsMenu';
import { SidebarTopControls } from '@/components/layout/SidebarTopControls';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useToast } from '@/components/common/Toast';
import { ATTENTION_REVIEW_HREF } from '@/config/review-config';
import { useAttentionCount, selectAttentionWorktrees } from '@/hooks/useAttentionCount';
import { repositoryApi, ApiError } from '@/lib/api-client';
import { formatConfirmedTime } from '@/lib/utils/held-status-time';
import { toBranchItem } from '@/types/sidebar';
import type { SidebarBranchItem } from '@/types/sidebar';
import {
  generateRepositoryColor,
  buildHiddenRepositoryPathSet,
  filterWorktreesByVisibility,
  orderBranchGroups,
  buildSessionRows,
  buildSessionRowHref,
  sortSessionRows,
  partitionOtherBranches,
  isBranchKeptInPlace,
  resolveActiveWorktreeId,
  SIDEBAR_NAV_ORDER,
} from '@/lib/sidebar-utils';
import { buildWorktreeOpenHref } from '@/lib/waiting-instance-pick';
import { useWorktreeList } from '@/hooks/useWorktreeList';
import type { BranchGroup, SessionRow, SidebarNavId } from '@/lib/sidebar-utils';

// ============================================================================
// Constants
// ============================================================================

/** LocalStorage key for group collapsed state */
const SIDEBAR_GROUP_COLLAPSED_STORAGE_KEY = 'mcbd-sidebar-group-collapsed';

/** LocalStorage key for branch list scroll position */
const SIDEBAR_SCROLL_TOP_STORAGE_KEY = 'mcbd-sidebar-scroll-top';

/**
 * Shared Tailwind size for the sidebar header action icons (Issue #946).
 * Applied to the sync button icon (Issue #946).
 */
const HEADER_ICON_CLASS = 'w-4 h-4';

/**
 * Issue #5049: the row to draw at a place the (possibly frozen) list decided.
 * Apply only AFTER sorting / filtering / grouping — live rows fed into those
 * would move under the pointer. A row gone from the live list keeps its copy.
 */
function liveRow(
  row: SidebarBranchItem,
  liveBranchById: ReadonlyMap<string, SidebarBranchItem>
): SidebarBranchItem {
  return liveBranchById.get(row.id) ?? row;
}

/** In-memory cache used across client-side remounts */
let lastSidebarScrollTop = 0;

function readSidebarScrollTop(): number {
  if (typeof window === 'undefined') return lastSidebarScrollTop;

  try {
    const stored = localStorage.getItem(SIDEBAR_SCROLL_TOP_STORAGE_KEY);
    if (!stored) {
      lastSidebarScrollTop = 0;
      return 0;
    }

    const parsed = Number(stored);
    if (Number.isFinite(parsed) && parsed >= 0) {
      lastSidebarScrollTop = parsed;
    }
  } catch {
    // Ignore localStorage errors
  }

  return lastSidebarScrollTop;
}

function persistSidebarScrollTop(scrollTop: number): void {
  const normalized = Number.isFinite(scrollTop) && scrollTop > 0 ? scrollTop : 0;
  lastSidebarScrollTop = normalized;

  if (typeof window === 'undefined') return;

  try {
    localStorage.setItem(SIDEBAR_SCROLL_TOP_STORAGE_KEY, String(normalized));
  } catch {
    // Ignore localStorage errors
  }
}

// ============================================================================
// Component
// ============================================================================

/**
 * Sidebar component with branch list
 *
 * @example
 * ```tsx
 * <Sidebar />
 * ```
 */
export const Sidebar = memo(function Sidebar() {
  // Worktree-detail navigation crossfades via the View Transitions API (#1122).
  const router = useViewTransitionRouter();
  const {
    worktrees,
    repositories,
    selectedWorktreeId: contextSelectedWorktreeId,
    selectWorktree,
    refreshWorktrees,
    // Issue #2059: without these two the branch list could only ever say
    // "No branches available", whether the list was empty, still loading, or
    // failed to load.
    isLoading,
    error,
  } = useWorktreeSelection();
  const {
    closeMobileDrawer,
    sortKey,
    sortDirection,
    viewMode,
    setViewMode,
    // Issue #2374: the group order now lives in SidebarContext so the header's
    // repository tab bar follows a drag here without a second fetch or a second
    // copy of the order.
    repositoryOrder,
    setRepositoryOrder,
  } = useSidebarContext();
  const t = useTranslations('common');
  const pathname = usePathname() ?? '';
  // Issue #3578: the URL wins over the context selection, which only follows
  // clicks — a direct open / reload / back-forward would otherwise select nothing.
  const selectedWorktreeId = resolveActiveWorktreeId(pathname, contextSelectedWorktreeId);
  // Issue #3512 / #3515: the logo / open-close / New task / search rows. The
  // drawer draws them too, with a close button and without the key hint.
  const isMobile = useIsMobile();
  const { count: attentionCount } = useAttentionCount();
  const [searchQuery, setSearchQuery] = useState('');
  const branchListRef = useRef<HTMLDivElement>(null);

  // Group collapsed state with localStorage sync
  const [groupCollapsed, setGroupCollapsed] = useState<Record<string, boolean>>(() => {
    if (typeof window === 'undefined') return {};
    try {
      const stored = localStorage.getItem(SIDEBAR_GROUP_COLLAPSED_STORAGE_KEY);
      return stored ? parseGroupCollapsed(stored) : {};
    } catch {
      return {};
    }
  });

  // Repository group display order is DB-backed. The Sidebar owns the fetch —
  // it is the component that is always mounted (AppShell renders it on every
  // route, merely translated off-screen when collapsed) — and publishes the
  // result through SidebarContext for the tab bar to read.
  const orderLoadedRef = useRef(false);

  // Fetch saved group order from server on mount
  useEffect(() => {
    if (orderLoadedRef.current) return;
    orderLoadedRef.current = true;

    fetch('/api/sidebar/group-order')
      .then((res) => res.json())
      .then((data: { success: boolean; order: string[] | null }) => {
        if (data.success && Array.isArray(data.order)) {
          setRepositoryOrder(data.order);
        }
      })
      .catch(() => {
        // Non-fatal: fall back to alphabetical order
      });
  }, [setRepositoryOrder]);

  // Issue #690: Filter out worktrees whose repository is hidden (visible=false).
  // This is a Sidebar-local filter — useWorktreeList is intentionally not
  // modified so the Sessions/Review screens continue to show every worktree
  // for management purposes.
  // See `buildHiddenRepositoryPathSet` / `filterWorktreesByVisibility` in
  // sidebar-utils for the matching rules and legacy-row fallback.
  const hiddenRepositoryPaths = useMemo(
    () => buildHiddenRepositoryPathSet(repositories),
    [repositories]
  );

  const visibleWorktrees = useMemo(
    () => filterWorktreesByVisibility(worktrees, hiddenRepositoryPaths),
    [worktrees, hiddenRepositoryPaths]
  );

  // Issue #3509: Needs attention counts the UNFILTERED list, exactly as Review's
  // approval tab does (see NeedsAttentionSection for why hidden repositories
  // stay in). `visibleWorktreeIds` is only used to label those rows.
  const attentionWorktrees = useMemo(() => selectAttentionWorktrees(worktrees), [worktrees]);
  const visibleWorktreeIds = useMemo(
    () => new Set(visibleWorktrees.map((wt) => wt.id)),
    [visibleWorktrees]
  );

  // Convert worktrees to sidebar items
  const branchItems = useMemo(() => visibleWorktrees.map(toBranchItem), [visibleWorktrees]);

  // Issue #3509: the live rows by id. The hover-freeze below holds the list
  // ORDER, so the rows it holds can be stale; whether a detached row folds
  // into "Other" is decided on these instead, and (Issue #5049) every row is
  // drawn from these (see `liveRow`).
  const liveBranchById = useMemo(
    () => new Map(branchItems.map((item) => [item.id, item])),
    [branchItems]
  );

  // Defer poll-driven branchItems updates so the list order only changes when
  // React's scheduler has idle time (i.e. the pointer is not moving).
  // This prevents visible reorders while the user's cursor is in transit toward
  // a branch — a window not covered by the hover-freeze below.
  const stableBranchItems = useDeferredValue(branchItems);

  // ---- Hover-freeze: snapshot list ORDER while cursor is over the branch list ----
  // Polling updates lastActivity every 5s for active sessions, causing sort-order
  // changes that visually reorder the list while the user is interacting with it.
  // We freeze the display ORDER while the cursor is inside the list (and for 1s
  // after it leaves) so items never jump under the pointer or during a click.
  //
  // Design: the freeze is entirely ref-based — no forced re-render on activation.
  // The freeze "activates" only when branchItems next changes (next poll), at
  // which point effectiveBranchItems returns frozen.items instead of the new live
  // order. This avoids any flash that occurred when a forced re-render combined
  // a new freezeVersion with a concurrently-committed poll transition.
  const frozenBranchItemsRef = useRef<{
    items: SidebarBranchItem[];
    expiresAt: number;
  } | null>(null);
  const freezeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Issue #3509: the rows visible (outside "Other") at any point of the current
  // freeze. The freeze holds what is under the cursor still, so a row may LEAVE
  // "Other" while frozen (it turned waiting / running / selected) but no visible
  // row may be folded INTO it until the freeze is released. Null = no freeze.
  const stickyShownIdsRef = useRef<Set<string> | null>(null);
  // The rows shown outside "Other" in the last committed render, for the
  // snapshot a new freeze starts from (same idea as displayedItemsRef).
  const displayedShownIdsRef = useRef<Set<string>>(new Set());

  // Issue #2058: bumped ONLY when a freeze is released, never when one is
  // activated. Release is the transition the user is waiting to see, and
  // nothing else re-renders the sidebar until the next poll (30s, or 60s with
  // a live push connection) — so without this counter, moving the cursor out
  // of the list left the frozen order on screen for up to a minute. Activation
  // deliberately still forces no re-render (see the flash described above), so
  // the failure mode this counter used to cause cannot come back.
  //
  // A `useState` counter rather than `useSyncExternalStore`: the freeze already
  // lives in a component-local ref with exactly one writer, so there is no
  // external store to subscribe to and no tearing to prevent — a version bump
  // is the whole subscription.
  const [freezeVersion, setFreezeVersion] = useState(0);

  useEffect(() => () => {
    if (freezeTimerRef.current !== null) clearTimeout(freezeTimerRef.current);
  }, []);

  /** Drop the freeze without touching React state (no re-render on its own). */
  const clearFreeze = useCallback(() => {
    if (freezeTimerRef.current !== null) {
      clearTimeout(freezeTimerRef.current);
      freezeTimerRef.current = null;
    }
    frozenBranchItemsRef.current = null;
    // Issue #3509: the freeze is over, so rows may fold into "Other" again.
    stickyShownIdsRef.current = null;
  }, []);

  const effectiveBranchItems = useMemo(() => {
    // `freezeVersion` carries no data — it is the invalidation key that makes
    // this memo re-read the ref below when a freeze is released (Issue #2058).
    void freezeVersion;
    const frozen = frozenBranchItemsRef.current;
    if (!frozen) return stableBranchItems;
    // Issue #2058: an empty snapshot never wins. A freeze taken while the list
    // was still loading (or after a failed fetch) would otherwise hide the
    // first payload behind `[]` until the next poll — the cursor merely resting
    // over the sidebar was enough to keep the branch list blank. The snapshot
    // itself is discarded in the layout effect below; returning the live items
    // here is what paints them in the very render they arrive in.
    if (frozen.items.length === 0) return stableBranchItems;
    if (Date.now() >= frozen.expiresAt) return stableBranchItems;
    return frozen.items;
  }, [stableBranchItems, freezeVersion]);

  // Track the currently-rendered items (updated after each committed render,
  // before paint). handleListMouseEnter reads this to freeze exactly what
  // the user is seeing — not just the live branchItems closure.
  const displayedItemsRef = useRef<SidebarBranchItem[]>(effectiveBranchItems);

  // Issue #3509: rows held in place during a freeze (see stickyShownIdsRef), and
  // the rows this render shows outside "Other". Recomputed every render: the
  // freeze itself lives in refs and never triggers a render of its own.
  const stickyShownIds = stickyShownIdsRef.current;
  const shownIds = new Set(
    effectiveBranchItems
      .filter(
        (item) =>
          stickyShownIds?.has(item.id) === true ||
          isBranchKeptInPlace(item, selectedWorktreeId, liveBranchById)
      )
      .map((item) => item.id)
  );

  useLayoutEffect(() => {
    displayedItemsRef.current = effectiveBranchItems;
    displayedShownIdsRef.current = shownIds;
    // While frozen, everything shown now stays shown until the release.
    if (stickyShownIdsRef.current) {
      for (const id of shownIds) stickyShownIdsRef.current.add(id);
    }
    // Issue #2058: the first arrival of data is not a reorder, so it must not
    // be suppressed. Discard the stale empty snapshot here (the memo above has
    // already rendered the live items) so a later poll is free to re-freeze a
    // real, non-empty order if the cursor is still inside the list.
    const frozen = frozenBranchItemsRef.current;
    if (frozen && frozen.items.length === 0 && stableBranchItems.length > 0) {
      clearFreeze();
    }
  });

  const handleListMouseEnter = useCallback(() => {
    // Issue #2058: never freeze an empty list. The whole point of the freeze is
    // to hold a visible ORDER still; `[]` has no order, and locking it in with
    // `expiresAt: Infinity` only hides the data that is about to arrive.
    if (displayedItemsRef.current.length === 0) return;

    if (freezeTimerRef.current !== null) {
      clearTimeout(freezeTimerRef.current);
      freezeTimerRef.current = null;
    }
    const currentFrozen = frozenBranchItemsRef.current;
    if (currentFrozen && Date.now() < currentFrozen.expiresAt) {
      // Re-entering during the 1s leave window: just extend to Infinity.
      // No state update, no re-render.
      frozenBranchItemsRef.current = { ...currentFrozen, expiresAt: Infinity };
      return;
    }
    // New freeze: silently lock in the currently-displayed order.
    // No setFreezeVersion → no re-render on hover, so nothing can flash.
    frozenBranchItemsRef.current = { items: displayedItemsRef.current, expiresAt: Infinity };
    stickyShownIdsRef.current = new Set(displayedShownIdsRef.current);
  }, []);

  // Hold freeze for 1s after cursor leaves (covers click + re-render settling),
  // then release so the list reflects the live order. Issue #2058: the release
  // bumps freezeVersion, which is what actually re-renders the list — before
  // that the ref was nulled silently and the stale order stayed on screen until
  // some other update happened to arrive.
  const handleListMouseLeave = useCallback(() => {
    if (!frozenBranchItemsRef.current) return;
    frozenBranchItemsRef.current = { ...frozenBranchItemsRef.current, expiresAt: Date.now() + 1000 };
    if (freezeTimerRef.current !== null) clearTimeout(freezeTimerRef.current);
    freezeTimerRef.current = setTimeout(() => {
      clearFreeze();
      setFreezeVersion((version) => version + 1);
    }, 1000);
  }, [clearFreeze]);
  // ---- end hover-freeze ----

  // Use shared useWorktreeList hook for sorting, filtering, and grouping (Issue #600 Task 3.8)
  const { sortedItems: flatBranches, groupedItems } = useWorktreeList({
    items: effectiveBranchItems,
    sortKey,
    sortDirection,
    viewMode,
    filterText: searchQuery,
  });

  // Apply saved repository order to groupedItems (only when not searching).
  // `orderBranchGroups` is shared with the repository tab bar (Issue #2374) so
  // "the tabs are in the sidebar's order" cannot drift into two orderings.
  const orderedGroups: BranchGroup[] | null = useMemo(() => {
    if (viewMode !== 'grouped' || !groupedItems) return null;
    // While searching, the alphabetical order from `groupBranches` is kept: the
    // DnD handles are disabled then, so a custom order the user cannot adjust
    // would only make the filtered result harder to scan.
    if (searchQuery.trim()) return groupedItems;
    return orderBranchGroups(groupedItems, repositoryOrder);
  }, [viewMode, groupedItems, repositoryOrder, searchQuery]);

  // Adapt groupedItems to match previous interface (null when flat mode)
  const groupedBranches = viewMode === 'grouped' ? orderedGroups : null;

  // Issue #2656: one row per agent instance. Built from the same filtered,
  // hover-frozen list as the flat view, so search and the freeze apply as-is.
  // Issue #5049: once sorted, each row is drawn from the live row of the same
  // key; an instance added while frozen waits for the release.
  // The live rows are memoised apart, so the deferred list catching up hands
  // the memoized rows the same objects again.
  const liveSessionRowByKey = useMemo(
    () =>
      new Map(
        (viewMode === 'sessions' ? buildSessionRows(branchItems) : []).map((row) => [row.key, row])
      ),
    [viewMode, branchItems]
  );
  const sessionRows = useMemo(
    () =>
      viewMode === 'sessions'
        ? sortSessionRows(buildSessionRows(flatBranches), sortKey, sortDirection).map(
            (row) => liveSessionRowByKey.get(row.key) ?? row
          )
        : [],
    [viewMode, flatBranches, liveSessionRowByKey, sortKey, sortDirection]
  );

  // Persist groupCollapsed to localStorage
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      localStorage.setItem(
        SIDEBAR_GROUP_COLLAPSED_STORAGE_KEY,
        JSON.stringify(groupCollapsed)
      );
    } catch {
      // Ignore localStorage errors
    }
  }, [groupCollapsed]);

  // Toggle group collapsed state
  const toggleGroup = useCallback((repositoryName: string) => {
    setGroupCollapsed((prev) => ({
      ...prev,
      [repositoryName]: !prev[repositoryName],
    }));
  }, []);

  const saveBranchListScroll = useCallback(() => {
    persistSidebarScrollTop(branchListRef.current?.scrollTop ?? 0);
  }, []);

  // Restore saved scroll position when items first appear (initial data load) and
  // on viewMode change. Intentionally NOT triggered by every list-length change —
  // that would cause visible scroll jumps whenever the hover-freeze/unfreeze cycle
  // briefly changes the rendered item count.
  const hasAnyItems =
    flatBranches.length > 0 || (groupedBranches?.length ?? 0) > 0 || sessionRows.length > 0;
  useEffect(() => {
    const branchList = branchListRef.current;
    if (!branchList) return;

    const frameId = window.requestAnimationFrame(() => {
      branchList.scrollTop = readSidebarScrollTop();
    });

    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [hasAnyItems, viewMode]);

  // Handle branch selection.
  // Note: no fallback timer — Next.js App Router defers history.pushState to a React
  // effect, so window.location.pathname does not update synchronously with router.push().
  // A fallback timer that checks window.location.pathname would fire before the URL
  // updates and trigger a spurious full-page reload on every navigation.
  //
  // Issue #4001: every branch click (Needs attention, flat, grouped, "Other")
  // ends here with just the id, so the waiting instance is picked here, from
  // the LIVE list — the rendered rows may be a hover-frozen snapshot. A waiting
  // instance opens with `?instance=`; otherwise the URL is the bare one and the
  // saved selection is restored as before. Read through a ref so this callback
  // keeps its identity across polls (the rows are memoized on it).
  const worktreesRef = useRef(worktrees);
  useEffect(() => {
    worktreesRef.current = worktrees;
  }, [worktrees]);
  const handleBranchClick = useCallback((branchId: string) => {
    saveBranchListScroll();
    selectWorktree(branchId);
    const worktree = worktreesRef.current.find((wt) => wt.id === branchId);
    router.push(worktree ? buildWorktreeOpenHref(worktree) : `/worktrees/${branchId}`);
    closeMobileDrawer();
  }, [saveBranchListScroll, selectWorktree, router, closeMobileDrawer]);

  // Issue #2656: a session row opens its branch with that instance selected.
  // The worktree screen reads `?instance=`, selects the instance once the
  // roster is loaded, and removes the query again.
  const handleSessionClick = useCallback((row: SessionRow) => {
    saveBranchListScroll();
    selectWorktree(row.worktreeId);
    router.push(buildSessionRowHref(row));
    closeMobileDrawer();
  }, [saveBranchListScroll, selectWorktree, router, closeMobileDrawer]);

  // DnD sensors: require 8px move before activating (distinguishes click from drag)
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } })
  );

  // Handle group reorder via DnD
  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event;
      if (!over || active.id === over.id || !groupedBranches) return;

      const currentOrder = groupedBranches.map((g) => g.repositoryName);
      const oldIndex = currentOrder.indexOf(String(active.id));
      const newIndex = currentOrder.indexOf(String(over.id));
      if (oldIndex === -1 || newIndex === -1) return;

      const newOrder = arrayMove(currentOrder, oldIndex, newIndex);

      // Optimistic update — writes through SidebarContext, so the header's
      // repository tabs re-order in the same commit as these group headers.
      setRepositoryOrder(newOrder);

      // Persist to server
      fetch('/api/sidebar/group-order', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order: newOrder }),
      }).catch(() => {
        // Revert on error
        setRepositoryOrder(currentOrder);
      });
    },
    [groupedBranches, setRepositoryOrder]
  );

  // Check if list is empty (for both modes)
  const isEmpty =
    viewMode === 'grouped'
      ? (groupedBranches?.length ?? 0) === 0
      : viewMode === 'sessions'
        ? sessionRows.length === 0
        : flatBranches.length === 0;

  // Issue #2059: "no branches" now means exactly that. The two states that used
  // to be indistinguishable from it get their own rendering:
  //
  // - `isFirstLoad` — mirrors src/app/page.tsx: skeletons only while the very
  //   first load is in flight. Once the cache holds data, a poll re-fetch never
  //   replaces the rendered list with placeholders.
  // - `showLoadError` — a failed fetch with nothing to fall back on. When the
  //   cache still holds rows the stale list stays up (the poll and the retry
  //   ladder in useWorktreesCache will heal it) rather than being replaced by
  //   an error panel.
  const isFirstLoad = isLoading && worktrees.length === 0;
  const showLoadError = !isFirstLoad && !!error && worktrees.length === 0;

  const handleRetryLoad = useCallback(() => {
    void refreshWorktrees();
  }, [refreshWorktrees]);

  const navItems: Record<SidebarNavId, React.ReactNode> = {
    sessions: (
      <li className="flex min-w-0">
        <SidebarNavLink
          href="/sessions"
          icon={AlignJustify}
          label={t('nav.sessions')}
          testId="sidebar-nav-sessions"
          isActive={pathname.startsWith('/sessions')}
          onNavigate={closeMobileDrawer}
        />
      </li>
    ),
    repositories: (
      <>
        <li className="flex min-w-0 items-center gap-1">
          <SidebarNavLink
            href="/repositories"
            icon={Database}
            label={t('nav.repositories')}
            testId="sidebar-nav-repositories"
            isActive={pathname.startsWith('/repositories')}
            onNavigate={closeMobileDrawer}
          />
          {/* Issue #4354 PR2 (Q1): the decisions waiting, a link to the decision screen; nothing while 0. */}
          <DecisionWaitingPill onNavigate={closeMobileDrawer} />
          <SyncButton refreshWorktrees={refreshWorktrees} />
        </li>
        {isMobile && <DecisionWaitingWords onNavigate={closeMobileDrawer} />}
      </>
    ),
    review: (
      <li className="flex min-w-0">
        <SidebarNavLink
          href={attentionCount > 0 ? ATTENTION_REVIEW_HREF : '/review'}
          icon={CircleCheck}
          label={t('nav.review')}
          testId="sidebar-nav-review"
          isActive={pathname.startsWith('/review')}
          onNavigate={closeMobileDrawer}
          trailing={
            attentionCount > 0 ? (
              <span
                data-testid="sidebar-nav-review-count"
                role="status"
                aria-label={t('attention.badgeLabel', { count: attentionCount })}
                className="flex-shrink-0 rounded-full bg-warning-subtle px-1.5 text-xs font-semibold leading-5 tabular-nums text-warning-foreground"
              >
                {attentionCount > 99 ? '99+' : attentionCount}
              </span>
            ) : null
          }
        />
      </li>
    ),
  };

  return (
    // Issue #3594: the worktree status pill is a PC affordance; the phone's
    // drawer keeps its rows as they were (the status is in the "…" menu).
    <BranchRowStatusPillContext.Provider value={!isMobile}>
    <nav
      data-testid="sidebar"
      aria-label={t('sidebar.branchNavigation')}
      className="h-full flex flex-col bg-sidebar text-sidebar-foreground"
      role="navigation"
    >
      {/* Issue #3512: logo + open/close, New task, search. First child, so the
          open/close cell sits at the sidebar's top-left like the rail's. */}
      <SidebarTopControls drawer={isMobile} />

      {/* Header */}
      <div
        data-testid="sidebar-header"
        className="flex-shrink-0 space-y-2 border-b border-sidebar-border px-2 py-2"
      >
        <ul data-testid="sidebar-nav" className="space-y-0.5">
          {SIDEBAR_NAV_ORDER.map((id) => (
            <React.Fragment key={id}>{navItems[id]}</React.Fragment>
          ))}
        </ul>
      </div>

      {/* Issue #3509: a few waiting worktrees + the way to Review's approval list. */}
      <NeedsAttentionSection
        worktrees={attentionWorktrees}
        visibleWorktreeIds={visibleWorktreeIds}
        selectedWorktreeId={selectedWorktreeId}
        onSelect={handleBranchClick}
        onNavigate={closeMobileDrawer}
      />

      {/* Issue #3509: filter + View + Sort, shared by all three views. */}
      <SidebarListToolbar
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        viewMode={viewMode}
        onViewModeChange={setViewMode}
      />

      {/* Branch list */}
      <div
        ref={branchListRef}
        data-testid="branch-list"
        onScroll={saveBranchListScroll}
        onMouseEnter={handleListMouseEnter}
        onMouseLeave={handleListMouseLeave}
        className="flex-1 overflow-y-auto overflow-x-hidden"
      >
        {isFirstLoad ? (
          <BranchListSkeleton label={t('sidebar.loadingBranches')} />
        ) : showLoadError ? (
          <div
            data-testid="branch-list-error"
            role="alert"
            className="px-4 py-8 text-center text-sidebar-muted"
          >
            <p className="text-sm">{t('sidebar.branchesLoadFailed')}</p>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="mt-3"
              data-testid="branch-list-retry"
              onClick={handleRetryLoad}
            >
              {t('sidebar.retryLoadBranches')}
            </Button>
          </div>
        ) : isEmpty ? (
          <div className="px-4 py-8 text-center text-sidebar-muted">
            {searchQuery ? t('sidebar.noBranchesFound') : t('sidebar.noBranchesAvailable')}
          </div>
        ) : viewMode === 'sessions' ? (
          // Issue #2656: sessions view — no DnD, no groups
          sessionRows.map((row) => (
            <SessionListItem
              key={row.key}
              row={row}
              isSelected={row.worktreeId === selectedWorktreeId}
              onClick={handleSessionClick}
            />
          ))
        ) : viewMode === 'grouped' && groupedBranches ? (
          // Grouped view with DnD reordering
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={handleDragEnd}
          >
            <SortableContext
              items={groupedBranches.map((g) => g.repositoryName)}
              strategy={verticalListSortingStrategy}
            >
              {groupedBranches.map((group) => {
                const isExpanded = !groupCollapsed[group.repositoryName] || !!searchQuery.trim();
                return (
                  <SortableGroupItem
                    key={group.repositoryName}
                    group={group}
                    isExpanded={isExpanded}
                    selectedWorktreeId={selectedWorktreeId}
                    onToggle={() => toggleGroup(group.repositoryName)}
                    onBranchClick={handleBranchClick}
                    isDragDisabled={!!searchQuery.trim()}
                    isFiltering={!!searchQuery.trim()}
                    liveBranchById={liveBranchById}
                    stickyShownIds={stickyShownIds}
                  />
                );
              })}
            </SortableContext>
          </DndContext>
        ) : (
          // Flat view
          flatBranches.map((branch) => (
            <BranchListItem
              key={branch.id}
              branch={liveRow(branch, liveBranchById)}
              isSelected={branch.id === selectedWorktreeId}
              onClick={() => handleBranchClick(branch.id)}
            />
          ))
        )}
      </div>

      {/* Footer (Issue #3510): one button that opens the shared settings
          menu. Settings… (#2706 / #2709), language, theme, logout and the PC
          display preferences are all inside it. */}
      <div data-testid="sidebar-footer" className="flex-shrink-0 px-4 py-3 border-t border-sidebar-border">
        <SidebarSettingsMenu onNavigate={closeMobileDrawer} />
      </div>
    </nav>
    </BranchRowStatusPillContext.Provider>
  );
});

// ============================================================================
// BranchListSkeleton
// ============================================================================

/**
 * Placeholder rows shown while the very first worktree fetch is in flight
 * (Issue #2059).
 *
 * The row count is fixed and arbitrary — the real count is exactly what is not
 * known yet. `role="status"` with the visually-hidden label is what a screen
 * reader gets, since the bars themselves are `aria-hidden` via the Skeleton
 * primitive.
 */
const BranchListSkeleton = memo(function BranchListSkeleton({ label }: { label: string }) {
  return (
    <div data-testid="branch-list-skeleton" role="status" aria-live="polite" className="px-4 py-3 space-y-3">
      <span className="sr-only">{label}</span>
      {[0, 1, 2, 3, 4].map((row) => (
        <div key={row} className="flex items-center gap-2">
          <Skeleton className="h-2 w-2 rounded-full" />
          <Skeleton className="h-3 flex-1" />
        </div>
      ))}
    </div>
  );
});

// ============================================================================
// SortableGroupItem
// ============================================================================

/** Sortable wrapper for a repository group (DnD-enabled) */
function SortableGroupItem({
  group,
  isExpanded,
  selectedWorktreeId,
  onToggle,
  onBranchClick,
  isDragDisabled,
  isFiltering,
  liveBranchById,
  stickyShownIds,
}: {
  group: BranchGroup;
  isExpanded: boolean;
  selectedWorktreeId: string | null;
  onToggle: () => void;
  onBranchClick: (branchId: string) => void;
  isDragDisabled: boolean;
  /** The filter field is in use: "Other" opens (Issue #3509) */
  isFiltering: boolean;
  /** Current rows by id: what is drawn, and the "Other" decision, under the hover-freeze */
  liveBranchById: ReadonlyMap<string, SidebarBranchItem>;
  /** Rows held outside "Other" until the hover-freeze ends, or null */
  stickyShownIds: ReadonlySet<string> | null;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: group.repositoryName, disabled: isDragDisabled });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };

  // Issue #3509: detached worktrees fold into "Other (n)" — except the selected,
  // waiting and running ones, which stay in place.
  // Not memoised: `stickyShownIds` is a ref-held Set that grows in place during
  // a freeze, so it cannot serve as a dependency. The work is O(rows).
  const { shown, other } = partitionOtherBranches(
    group.branches,
    selectedWorktreeId,
    liveBranchById,
    stickyShownIds ?? undefined
  );


  return (
    <div ref={setNodeRef} style={style} className="w-full min-w-0 pt-2">
      <GroupHeader
        repositoryName={group.repositoryName}
        branchCount={group.branches.length}
        isExpanded={isExpanded}
        onClick={onToggle}
        dragHandleRef={setActivatorNodeRef}
        dragHandleListeners={isDragDisabled ? undefined : listeners}
        dragHandleAttributes={isDragDisabled ? undefined : attributes}
      />
      {isExpanded &&
        shown.map((branch) => (
          <BranchListItem
            key={branch.id}
            branch={liveRow(branch, liveBranchById)}
            isSelected={branch.id === selectedWorktreeId}
            onClick={() => onBranchClick(branch.id)}
            showRepositoryName={false}
          />
        ))}
      {isExpanded && other.length > 0 && (
        <OtherBranchesGroup
          branches={other.map((branch) => liveRow(branch, liveBranchById))}
          selectedWorktreeId={selectedWorktreeId}
          onBranchClick={onBranchClick}
          forceExpanded={isFiltering}
        />
      )}
    </div>
  );
}

// ============================================================================
// Helper Functions
// ============================================================================

/** Maximum number of keys allowed in group collapsed state */
const MAX_GROUP_COLLAPSED_KEYS = 100;

/** Keys that are dangerous due to prototype pollution */
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Parse and validate group collapsed state from localStorage.
 * Includes prototype pollution protection and key limit.
 *
 * @internal Exported for unit testing only
 */
export function parseGroupCollapsed(raw: string): Record<string, boolean> {
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const safe: Record<string, boolean> = {};
    let count = 0;
    for (const [key, value] of Object.entries(parsed)) {
      if (DANGEROUS_KEYS.has(key)) continue;
      if (typeof value !== 'boolean') continue;
      if (++count > MAX_GROUP_COLLAPSED_KEYS) break;
      safe[key] = value;
    }
    return safe;
  } catch {
    return {};
  }
}

// ============================================================================
// Inline Sub-components
// ============================================================================

/** Group header showing repository name with collapse/expand toggle and drag handle */
function GroupHeader({
  repositoryName,
  branchCount,
  isExpanded,
  onClick,
  dragHandleRef,
  dragHandleListeners,
  dragHandleAttributes,
}: {
  repositoryName: string;
  branchCount: number;
  isExpanded: boolean;
  onClick: () => void;
  dragHandleRef?: (node: HTMLElement | null) => void;
  dragHandleListeners?: React.HTMLAttributes<HTMLElement>;
  dragHandleAttributes?: React.HTMLAttributes<HTMLElement>;
}) {
  const t = useTranslations('common');

  return (
    <div className="group/header flex items-center w-full">
      {/* Drag handle — separate from the clickable header button.
          Issue #3576: shown on hover / keyboard focus only, so at rest the
          heading is the chevron and the name. It keeps its width (no shift on
          hover) and stays visible on touch screens, which never hover. */}
      {dragHandleListeners && (
        <div
          ref={dragHandleRef}
          {...dragHandleListeners}
          {...dragHandleAttributes}
          data-testid="group-drag-handle"
          aria-label={t('sidebar.dragToReorderGroup')}
          className="
            flex-shrink-0 flex items-center justify-center
            w-6 h-full pl-2 cursor-grab active:cursor-grabbing
            text-sidebar-muted hover:text-sidebar-foreground transition-[color,opacity]
            opacity-0 group-hover/header:opacity-100 group-focus-within/header:opacity-100
            [@media(hover:none)]:opacity-100
            rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring
          "
        >
          <GripVerticalIcon />
        </div>
      )}

      <button
        data-testid="group-header"
        type="button"
        onClick={onClick}
        aria-expanded={isExpanded}
        className="
          flex-1 min-w-0 flex items-center gap-2 px-2 py-1
          text-xs font-normal text-sidebar-muted
          focus:outline-none focus:ring-2 focus:ring-inset focus:ring-ring
          transition-colors
        "
      >
        <ChevronIcon isExpanded={isExpanded} />
        <GroupIcon color={generateRepositoryColor(repositoryName)} />
        <TruncationTooltip content={repositoryName} className="flex-1 min-w-0 text-left truncate">
          {repositoryName}
        </TruncationTooltip>
        <span className="text-sidebar-muted font-normal tabular-nums pr-2">{branchCount}</span>
      </button>
    </div>
  );
}

/**
 * One row of the sidebar's top navigation (Repositories / Sessions / Review).
 * The label is visible text, so the row needs no tooltip and no aria-label.
 */
function SidebarNavLink({
  href,
  icon: Icon,
  label,
  testId,
  isActive,
  onNavigate,
  trailing,
}: {
  href: string;
  icon: LucideIcon;
  label: string;
  testId: string;
  isActive: boolean;
  onNavigate: () => void;
  trailing?: React.ReactNode;
}) {
  return (
    <TransitionLink
      href={href}
      data-testid={testId}
      aria-current={isActive ? 'page' : undefined}
      onClick={onNavigate}
      className={`flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors hover:bg-sidebar-hover hover:text-sidebar-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
        isActive ? 'bg-sidebar-hover font-medium text-sidebar-foreground' : 'text-sidebar-muted'
      }`}
    >
      <Icon className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {trailing}
    </TransitionLink>
  );
}

/**
 * One agent instance in the sessions view (Issue #2656): status dot, agent
 * label (bold), then branch · repository (muted). Selected = its branch is the
 * one open, so every row of that branch is highlighted.
 */
const SessionListItem = memo(function SessionListItem({
  row,
  isSelected,
  onClick,
}: {
  row: SessionRow;
  isSelected: boolean;
  onClick: (row: SessionRow) => void;
}) {
  const t = useTranslations('common');
  const unclassified = resolveUnclassifiedDot(row.status, row.unclassified);
  const statusLabel = t(unclassified ? UNCLASSIFIED_STATUS_LABEL_KEY : `status.${row.status}`);
  // Issue #5027: this status is the last confirmed one; null when it was just read.
  const bareHeldTime = row.heldSince === undefined ? null : formatConfirmedTime(row.heldSince);
  const heldTime = bareHeldTime === null ? null : t('heldStatus.short', { time: bareHeldTime });
  let dotLabel = statusLabel;
  if (row.exited) dotLabel = `${statusLabel} (${t('branchItem.agentExited')})`;
  else if (heldTime) dotLabel = `${statusLabel} (${heldTime}) · ${t('heldStatus.long')}`;

  // Issue #3576: the same inset card and 8px dot as the branch rows.
  return (
    <div className={`${heldTime ? '@container ' : ''}w-full min-w-0 ${SIDEBAR_ROW_INSET_CLASS}`}>
      <button
        type="button"
        data-testid="session-list-item"
        data-session-key={row.key}
        onClick={() => onClick(row)}
        aria-current={isSelected ? 'true' : undefined}
        className={`w-full min-w-0 min-h-[34px] px-3 py-1.5 flex items-center gap-2 text-left ${sidebarRowCardClass(
          isSelected
        )}`}
      >
        <StatusDot
          status={row.status}
          size="sm"
          label={dotLabel}
          className={unclassified ? UNCLASSIFIED_STATUS_DOT_CLASS : undefined}
        />
        {/* Issue #3509: one line — the agent first, then where it runs, muted. */}
        <span className={`${heldTime ? '' : 'flex-shrink-0 '}max-w-[45%] truncate text-sm font-semibold text-sidebar-foreground`}>{row.label}</span>
        {/* Issue #5027: the bare time in a narrow row, as in the branch rows: the
            words would leave no room for the branch. The dot's label has them. */}
        {heldTime && (
          <>
            <span
              aria-hidden="true"
              className="flex-shrink-0 whitespace-nowrap text-[10px] tabular-nums text-sidebar-muted @min-[22rem]:hidden"
            >
              {bareHeldTime}
            </span>
            <span
              aria-hidden="true"
              className="hidden flex-shrink-0 whitespace-nowrap text-[10px] tabular-nums text-sidebar-muted @min-[22rem]:inline"
            >
              {heldTime}
            </span>
          </>
        )}
        <span className="min-w-0 flex-1 truncate text-xs text-sidebar-muted">
          {row.branchName} · {row.repositoryName}
        </span>
      </button>
    </div>
  );
});

/** Chevron icon for collapse/expand */
function ChevronIcon({ isExpanded }: { isExpanded: boolean }) {
  return (
    <svg
      className={`w-3 h-3 flex-shrink-0 transition-transform ${isExpanded ? 'rotate-90' : ''}`}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
    </svg>
  );
}

/** Grip vertical (drag handle) icon */
function GripVerticalIcon() {
  return (
    <svg
      className="w-3 h-3"
      fill="currentColor"
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <circle cx="9" cy="5" r="1.5" />
      <circle cx="15" cy="5" r="1.5" />
      <circle cx="9" cy="12" r="1.5" />
      <circle cx="15" cy="12" r="1.5" />
      <circle cx="9" cy="19" r="1.5" />
      <circle cx="15" cy="19" r="1.5" />
    </svg>
  );
}

/** Sync (refresh) icon - rotating arrows */
function SyncIcon({ className = '' }: { className?: string }) {
  return (
    <svg
      className={`${HEADER_ICON_CLASS} ${className}`}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M4 4v5h5M20 20v-5h-5M20.49 9A9 9 0 005.64 5.64L4 4m16 16l-1.64-1.64A9 9 0 014.51 15"
      />
    </svg>
  );
}

/** Sync button with toast notifications */
const SyncButton = memo(function SyncButton({
  refreshWorktrees,
}: {
  refreshWorktrees: () => Promise<void>;
}) {
  const [isSyncing, setIsSyncing] = useState(false);
  const isSyncingRef = useRef(false);
  const { showToast } = useToast();
  const t = useTranslations('common');

  const handleSync = useCallback(async () => {
    if (isSyncingRef.current) return;
    isSyncingRef.current = true;
    setIsSyncing(true);
    try {
      const result = await repositoryApi.sync();
      await refreshWorktrees();
      showToast(
        t('syncSuccess', { count: result.worktreeCount }),
        'success',
        3000
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        showToast(t('syncAuthError'), 'error', 5000);
      } else {
        showToast(t('syncError'), 'error', 5000);
      }
    } finally {
      isSyncingRef.current = false;
      setIsSyncing(false);
    }
  }, [refreshWorktrees, showToast, t]);

  return (
    <>
      <Tooltip content={t('tooltips.sync')} placement="bottom">
        <button
          type="button"
          onClick={handleSync}
          disabled={isSyncing}
          aria-label={t('syncButtonLabel')}
          className="p-1 rounded-md text-sidebar-muted hover:text-sidebar-foreground hover:bg-sidebar-hover
            focus:outline-none focus:ring-2 focus:ring-ring
            disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          <SyncIcon className={isSyncing ? 'animate-spin' : ''} />
        </button>
      </Tooltip>
    </>
  );
});

/**
 * Issue #3510: the only control in the sidebar footer — it opens the shared
 * settings menu. It replaced the #2706 settings link, the language select, the
 * theme toggle and the logout button; all of them are items of the menu now.
 *
 * "Settings…" inside keeps #2709: the PC opens the modal, the phone (where
 * `/worktrees/*` renders no GlobalMobileNav, so this is the only way in) goes
 * to `/more`. Items that navigate close the mobile drawer via `onNavigate`.
 * The PC chrome preferences (display size, repository tabs) are included here
 * because the sidebar is on every PC screen.
 */
function SidebarSettingsMenu({ onNavigate }: { onNavigate: () => void }) {
  const t = useTranslations('common');
  const label = t('settings.title');

  return (
    <SettingsMenu testIdPrefix="sidebar-settings-menu" side="top" align="start" showDisplayPreferences onNavigate={onNavigate}>
      <SettingsMenuTrigger asChild>
        <button
          type="button"
          data-testid="sidebar-settings-menu"
          className="flex w-full items-center gap-2 px-2 py-1.5 rounded-md text-sm text-sidebar-muted hover:text-sidebar-foreground hover:bg-sidebar-hover focus:outline-none focus:ring-2 focus:ring-ring transition-colors"
        >
          <Settings size={20} aria-hidden="true" />
          <span className="truncate">{label}</span>
        </button>
      </SettingsMenuTrigger>
    </SettingsMenu>
  );
}

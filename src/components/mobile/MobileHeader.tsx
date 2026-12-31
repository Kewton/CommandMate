/**
 * MobileHeader Component
 *
 * Mobile header for displaying worktree info and status
 *
 * SF1: Uses centralized status colors from @/config/status-colors
 * Issue #111: Added branch name display
 *
 * Issue #2395: this header also carries the command palette's only entry point
 * on a phone. `/worktrees/*` is the one route with `showGlobalNav: false`, so
 * `GlobalMobileNav` — which owns the palette trigger everywhere else — is not
 * rendered there, while `AppShell` mounts `<CommandPalette />` on every mobile
 * route regardless. The palette was therefore mounted and unreachable: ⌘K is
 * not a gesture a phone has. This header is the surviving chrome on that
 * screen, hence the button.
 *
 * Issue #2653: 左上はサイドバー（ブランチ一覧）を開くボタン。Home ボタンは削除
 *
 * Issue #2810: the status dot draws "cannot tell" — the ring the PC header draws
 * (Issue #2775) — when the caller says its `ready` is a fallback for a frame no
 * rule could read.
 */

'use client';

import { memo } from 'react';
import { useTranslations } from 'next-intl';
import { type WorktreeStatusType } from '@/config/status-colors';
import { Button } from '@/components/ui';
import { StatusDot } from '@/components/ui/StatusDot';
import {
  UNCLASSIFIED_STATUS_DOT_CLASS,
  UNCLASSIFIED_STATUS_LABEL_KEY,
  resolveUnclassifiedDot,
} from '@/components/sidebar/BranchStatusIndicator';
import { useCommandPalette } from '@/contexts/CommandPaletteContext';
import { truncateString } from '@/lib/utils';
import { formatConfirmedTime } from '@/lib/utils/held-status-time';
import type { GitStatus } from '@/types/models';
import { MOBILE_DRAWER_OPENER_PROPS } from './mobile-drawer-opener';

/**
 * Status type for worktree
 */
export type WorktreeStatus = WorktreeStatusType;

/**
 * Props for MobileHeader component
 */
export interface MobileHeaderProps {
  /** Worktree name to display */
  worktreeName: string;
  /** Repository name to display */
  repositoryName?: string;
  /** Current status */
  status: WorktreeStatus;
  /**
   * Issue #2810: `status` is a `ready` nothing actually read — the caller's
   * `isWorktreeStatusUnclassified`, the same answer the PC header draws from.
   * Ignored for every status but `ready`; omitting it renders what it did before.
   */
  statusUnclassified?: boolean;
  /**
   * Issue #5027: when `status` was last confirmed (epoch ms) while tmux does not
   * answer. Omitted for a status that was just read, which draws no time.
   */
  statusHeldSince?: number;
  /** Git status for branch display (Issue #111) */
  gitStatus?: GitStatus;
  /** Optional callback for the top-left button that opens the sidebar (branch list) drawer */
  onMenuClick?: () => void;
}

/** Common SVG icon props */
interface IconProps {
  /** SVG path d attribute */
  path: string;
  /** Icon size class (default: w-6 h-6) */
  className?: string;
}

/**
 * Base icon component to reduce SVG attribute repetition
 */
const Icon = memo(function Icon({ path, className = 'w-6 h-6' }: IconProps) {
  return (
    <svg
      className={className}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      aria-hidden="true"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d={path}
      />
    </svg>
  );
});

/** Icon path definitions */
const ICON_PATHS = {
  menu: 'M4 6h16M4 12h16M4 18h16',
  // Issue #2395: the command palette trigger. A magnifier, matching the icon
  // `GlobalMobileNav` uses for the same action on every other route — drawn as
  // a path here rather than imported from lucide so it inherits this header's
  // own stroke weight and 24px box, like the menu button.
  search: 'M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z',
} as const;


/** Truncate branch name using shared utility (Issue #111 - DRY) */
const MOBILE_BRANCH_MAX_LENGTH = 20;

/**
 * MobileHeader - Header for mobile view
 *
 * Displays worktree name, status indicator, and optional navigation buttons.
 * Respects safe area insets for notched devices.
 */
export function MobileHeader({
  worktreeName,
  repositoryName,
  status,
  statusUnclassified,
  statusHeldSince,
  gitStatus,
  onMenuClick,
}: MobileHeaderProps) {
  const t = useTranslations('common');
  const tWorktree = useTranslations('worktree');
  // Issue #2395: the same wording `GlobalMobileNav` labels its trigger with —
  // one phrase for one action, rather than a second `worktree` key saying the
  // same thing in a different voice.
  const tPalette = useTranslations('commandPalette');
  // Issue #2395: the context defaults to a no-op, so this header still renders
  // (and unit-tests) with no provider above it.
  const { setOpen: setCommandPaletteOpen } = useCommandPalette();
  // Issue #2810: StatusDot would label this dot "Ready", the one word the
  // "cannot tell" look exists to avoid, so the label is resolved here.
  const showUnclassified = resolveUnclassifiedDot(status, statusUnclassified);
  const unclassifiedLabel = showUnclassified ? t(UNCLASSIFIED_STATUS_LABEL_KEY) : undefined;
  const heldTime =
    statusHeldSince === undefined
      ? null
      : t('heldStatus.short', { time: formatConfirmedTime(statusHeldSince) });
  const dotLabel = heldTime
    ? `${unclassifiedLabel ?? t(`status.${status}`)} (${heldTime}) · ${t('heldStatus.long')}`
    : unclassifiedLabel;

  return (
    <header
      data-testid="mobile-header"
      role="banner"
      className="sticky top-0 inset-x-0 bg-surface border-b border-border shadow-sm pt-safe z-40"
    >
      <div className="flex items-center justify-between h-14 px-4">
        {/* Left section: sidebar (branch list) drawer button, or a spacer.
            Issue #2653: replaces the Home button that used to sit here. */}
        <div className="w-10 flex-shrink-0">
          {onMenuClick && (
            <Button
              variant="ghost"
              type="button"
              data-testid="mobile-header-menu-button"
              {...MOBILE_DRAWER_OPENER_PROPS}
              onClick={onMenuClick}
              aria-label={t('menu')}
              className="p-2 -ml-2 rounded-full hover:bg-muted transition-colors dark:text-foreground"
            >
              <Icon path={ICON_PATHS.menu} />
            </Button>
          )}
        </div>

        {/* Center section: Worktree name, repository, and status */}
        <div className="flex-1 flex items-center justify-center min-w-0 px-2">
          {/* Status indicator (Issue #1078: unified StatusDot visual language) */}
          <StatusDot
            data-testid="status-indicator"
            status={status}
            size="sm"
            label={dotLabel}
            className={showUnclassified ? `mr-2 ${UNCLASSIFIED_STATUS_DOT_CLASS}` : 'mr-2'}
            data-unclassified={showUnclassified ? 'true' : undefined}
          />
          {/* Issue #5027: the name beside it gives way, never the buttons at
              the edges. Hidden from screen readers: the dot's label says it. */}
          {heldTime && (
            <span
              aria-hidden="true"
              className="mr-2 flex-shrink-0 whitespace-nowrap text-[10px] tabular-nums text-muted-foreground"
            >
              {heldTime}
            </span>
          )}

          {/* Worktree name and repository */}
          <div className="flex flex-col items-center min-w-0">
            <h1
              role="heading"
              data-testid="worktree-name"
              title={worktreeName}
              // Issue #5027: a centred column item is as wide as its text, so
              // beside the time it needs a cap to truncate at all.
              className={`text-sm font-medium text-foreground truncate text-center leading-tight${heldTime ? ' max-w-full' : ''}`}
            >
              {worktreeName}
            </h1>
            <div className={`flex items-center gap-1 text-xs text-muted-foreground${heldTime ? ' min-w-0 max-w-full' : ''}`}>
              {repositoryName && (
                <span className={`truncate max-w-[100px] text-center${heldTime ? ' min-w-0' : ''}`}>
                  {repositoryName}
                </span>
              )}
              {gitStatus && gitStatus.currentBranch !== '(unknown)' && (
                <>
                  {repositoryName && <span className={`text-muted-foreground/50${heldTime ? ' flex-shrink-0' : ''}`}>/</span>}
                  <span
                    className={`truncate max-w-[80px] font-mono${heldTime ? ' min-w-0' : ''}`}
                    title={gitStatus.currentBranch}
                    data-testid="mobile-branch-name"
                  >
                    {truncateString(gitStatus.currentBranch, MOBILE_BRANCH_MAX_LENGTH)}
                  </span>
                  {gitStatus.isDirty && (
                    <span
                      className={`text-warning${heldTime ? ' flex-shrink-0' : ''}`}
                      title={tWorktree('git.uncommittedChanges')}
                    >
                      *
                    </span>
                  )}
                  {gitStatus.statusUnknown && (
                    <span
                      className={`text-muted-foreground${heldTime ? ' flex-shrink-0' : ''}`}
                      title={tWorktree('git.statusUnknown')}
                      data-testid="mobile-git-status-unknown"
                    >
                      ?
                    </span>
                  )}
                </>
              )}
            </div>
          </div>
        </div>

        {/* Right section: command palette trigger (Issue #2395). `w-10`
            mirrors the left slot so the title stays centred (Issue #2653). */}
        <div className="w-10 flex-shrink-0 flex items-center justify-end">
          <Button
            variant="ghost"
            type="button"
            data-testid="mobile-header-command-palette-trigger"
            onClick={() => setCommandPaletteOpen(true)}
            aria-label={tPalette('mobileTrigger')}
            title={tPalette('mobileTrigger')}
            className="p-2 -mr-2 rounded-full hover:bg-muted transition-colors dark:text-foreground"
          >
            <Icon path={ICON_PATHS.search} />
          </Button>
        </div>
      </div>
    </header>
  );
}

export default MobileHeader;

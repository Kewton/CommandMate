/**
 * useDangerZone (Issue #782, extracted in #922)
 *
 * Owns the Danger Zone reset / revert mutation state (busy / error / conflict)
 * and handlers. Both ops move HEAD, so their success runs `onHeadMoved` — the
 * S3-005 cascade (current status + changes + branches ahead/behind freshness +
 * commit history). This hook holds no read state of its own; the reset target /
 * revert commit hash are supplied by the caller from the Commit History
 * selectedCommit (S3-003). Force-push lives in the network hook (not here).
 *
 * Issue #4398 (a1): reset / revert are operations of the page that cannot be taken back — each press takes
 * its token (`beginHandoffPageOperation`) and goes through the page's gate (`fetchForHandoffPage`). Refused
 * (another entry took a 401), nothing happens: nothing is sent, no failure is shown, HEAD's cascade does not
 * run, the flags are not touched. Outside a worktree page (no owner) the same `fetch` as before.
 */

'use client';

import { useCallback, useState } from 'react';
import type { GitResetMode } from '@/types/git';
import { useHandoffPageOwner } from '@/hooks/useHandoffPageOwner';
import {
  beginHandoffPageOperation,
  fetchForHandoffPage,
  handoffPageOperationOptions,
  isHandoffPageOperationRefused,
} from '@/lib/handoff/page-owner';

export interface UseDangerZoneOptions {
  /**
   * Cross-section refresh run after a reset / revert (HEAD moved): current
   * status + changes + branches + commit history.
   */
  onHeadMoved: () => Promise<void>;
}

export interface UseDangerZoneResult {
  dangerBusy: boolean;
  dangerActionError: string | null;
  dangerConflictNotice: string | null;
  handleReset: (target: string, mode: GitResetMode, confirmBranch: string | undefined) => Promise<void>;
  handleRevert: (commitHash: string, noCommit: boolean) => Promise<void>;
}

export function useDangerZone(worktreeId: string, options: UseDangerZoneOptions): UseDangerZoneResult {
  const { onHeadMoved } = options;
  // Issue #4398 (a1): the worktree page's registration holder (none outside a worktree page).
  const handoffOwner = useHandoffPageOwner();

  const [dangerBusy, setDangerBusy] = useState(false);
  const [dangerActionError, setDangerActionError] = useState<string | null>(null);
  const [dangerConflictNotice, setDangerConflictNotice] = useState<string | null>(null);

  const handleReset = useCallback(
    async (target: string, mode: GitResetMode, confirmBranch: string | undefined) => {
      // Issue #4398 (a1): refused at the press, nothing happens (the flags are not touched).
      const pressed = beginHandoffPageOperation(handoffOwner);
      if (!pressed.mayStart()) return;
      setDangerBusy(true);
      setDangerActionError(null);
      setDangerConflictNotice(null);
      try {
        const response = await fetchForHandoffPage(handoffOwner, `/api/worktrees/${worktreeId}/git/reset`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ target, mode, confirmBranch }),
        }, handoffPageOperationOptions(pressed));
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          setDangerActionError(data.error || 'Failed to reset');
          return;
        }
        await onHeadMoved();
      } catch (err) {
        // Not sent (the gate refused it after the press): nothing happened.
        if (isHandoffPageOperationRefused(err)) return;
        setDangerActionError('Failed to reset');
      } finally {
        setDangerBusy(false);
      }
    },
    [worktreeId, onHeadMoved, handoffOwner]
  );

  const handleRevert = useCallback(
    async (commitHash: string, noCommit: boolean) => {
      // Issue #4398 (a1): refused at the press, nothing happens (the flags are not touched).
      const pressed = beginHandoffPageOperation(handoffOwner);
      if (!pressed.mayStart()) return;
      setDangerBusy(true);
      setDangerActionError(null);
      setDangerConflictNotice(null);
      try {
        const response = await fetchForHandoffPage(handoffOwner, `/api/worktrees/${worktreeId}/git/revert`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ commitHash, noCommit }),
        }, handoffPageOperationOptions(pressed));
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          setDangerActionError(data.error || 'Failed to revert');
          return;
        }
        const data = await response.json().catch(() => ({}));
        if (data.conflict) {
          const files = Array.isArray(data.conflictFiles) ? data.conflictFiles.join(', ') : '';
          setDangerConflictNotice(`Revert produced conflicts: ${files}`);
        }
        await onHeadMoved();
      } catch (err) {
        // Not sent (the gate refused it after the press): nothing happened.
        if (isHandoffPageOperationRefused(err)) return;
        setDangerActionError('Failed to revert');
      } finally {
        setDangerBusy(false);
      }
    },
    [worktreeId, onHeadMoved, handoffOwner]
  );

  return {
    dangerBusy,
    dangerActionError,
    dangerConflictNotice,
    handleReset,
    handleRevert,
  };
}

'use client';

/**
 * UnsentComposerBar — surface and dispose of text left in the CLI composer
 * (Issue #1879).
 *
 * Claude Code often leaves a recommended command pre-filled in its input box,
 * where a terminal user would just press Enter. Through CommandMate's read-only
 * terminal that text could only be re-typed by hand, because every Enter-capable
 * surface (NavigationButtons, TerminalEscapeHatch) is gated on a detection flag
 * that is false at a normal input prompt — a guard #1017/#1494 put there so a
 * STRAY Enter can never reach a live composer.
 *
 * This bar does not weaken that guard, and does not touch it: it appears on the
 * strength of the composer's CONTENTS, shows them, and offers the two actions a
 * person holding a keyboard would have. The distinction the guard cares about is
 * intact — a stray Enter is one nobody aimed; this one is aimed at text the user
 * is reading in the same bar as the button.
 *
 * Two things it deliberately does NOT do:
 *
 *  - **It does not call the text a recommendation.** Nothing in the frame says
 *    whether the agent pre-filled it or a human typed half a sentence and walked
 *    away (both were observed live in #1879/#1878), so the label is neutral.
 *  - **It never renders for ghost text.** `extractComposerText` drops the CLI's
 *    dim suggestions upstream of this component — Claude's rotating hints and,
 *    since #1890, codex's `Ask Codex to do anything` — because a bar offering to
 *    run a hint, with a Clear button that provably cannot remove it, is a defect
 *    the user sees.
 *
 * [Run] posts `['Enter']` to the EXISTING special-keys endpoint (no new API:
 * `NAVIGATION_KEY_VALUES` has carried `'Enter'` since #473). [Clear] posts to
 * `clear-composer`, which loops `C-e`+`C-u` (`C-e`+`BSpace` when a codex
 * composer holds only a `[Pasted Content N chars]` placeholder, #3937) and reads
 * the frame back — one `C-u` is not enough, as #1878 §5-1 measured.
 */

import { useCallback, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import type { CLIToolType } from '@/lib/cli-tools/types';
import { useSpecialKeys } from '@/hooks/useSpecialKeys';
import { clearTargetKey } from '@/components/worktree/clear-notice';
import { NAV_KEY_REFRESH_DELAY_MS } from '@/config/ui-feedback-config';
import { useHandoffPageOwner } from '@/hooks/useHandoffPageOwner';
import { fetchForHandoffPage, isHandoffPageOperationRefused } from '@/lib/handoff/page-owner';

/** Why the last Clear did not empty the composer (Issue #3954). */
export type ClearComposerNotice = 'busy' | 'otherServer' | 'ownerUnknown' | 'notCleared' | 'failed';

/**
 * The 409 `code` for a session another CommandMate server owns; spelled out so the
 * bar does not import the polling hook, and pinned to `FOREIGN_SESSION_ERROR_CODE`
 * by UnsentComposerBar.test.tsx.
 */
export const FOREIGN_SESSION_CODE = 'session_owned_by_other_server';

/** The clear-composer 409 for a send that holds the instance's input (route.ts). */
const INSTANCE_INPUT_BUSY_CODE = 'INSTANCE_INPUT_BUSY';

export interface UnsentComposerBarProps {
  worktreeId: string;
  cliToolId: CLIToolType;
  /** Agent instance to target; defaults to the primary instance when omitted. */
  instanceId?: string;
  /** The unsent text. The bar renders nothing when this is blank. */
  composerText: string;
  /** Trigger an immediate terminal refresh once the action has been sent. */
  onActionSent?: () => void;
  /**
   * The Clear result, lifted by a parent that must keep showing it after the bar
   * itself is hidden (a dialog on screen empties `composerText`). Omit both and
   * the bar keeps its own.
   */
  clearNotice?: ClearComposerNotice | null;
  /** `targetKey` is the destination the Clear was aimed at ({@link clearTargetKey}). */
  onClearNoticeChange?: (
    notice: ClearComposerNotice | null,
    targetKey: string,
    generation?: number,
  ) => number;
}

/** The one-line Clear failure; rendered by the bar and, alone, by a parent whose bar is hidden. */
export function UnsentComposerClearNotice({
  notice,
  onDismiss,
}: {
  notice: ClearComposerNotice | null;
  onDismiss?: () => void;
}) {
  const t = useTranslations('worktree');
  if (!notice) return null;
  return (
    <p
      role="alert"
      data-testid="unsent-composer-clear-error"
      className="basis-full text-xs text-danger-foreground"
    >
      {t(`unsentComposer.clearError.${notice}`)}
      {onDismiss ? (
        <button
          type="button"
          onClick={onDismiss}
          aria-label={t('unsentComposer.clearError.dismiss')}
          className="ml-2 underline"
        >
          {t('unsentComposer.clearError.dismiss')}
        </button>
      ) : null}
    </p>
  );
}

/**
 * How much of the composer is shown inline.
 *
 * The bar identifies what is about to run; it is not an editor. A pasted
 * document would otherwise push the buttons off a phone screen, and the Enter
 * that [Run] sends acts on the buffer itself, never on this excerpt.
 */
export const COMPOSER_PREVIEW_MAX_CHARS = 300;

/**
 * The bar's display gate, shared by the PC footer and the mobile terminal tab.
 *
 * Contents-only *by construction*: it takes the text and nothing else, so no
 * detection flag can creep into the condition on one surface and not the other.
 * That is the property #1879 asks to be fixed, and a shared predicate holds it
 * better than two copies of the same expression.
 *
 * Tolerates a missing value on purpose. The type says it is always a string and
 * `useTerminalPanePolling` always sets one, but this is a decoration on top of
 * the terminal: a pane that renders nothing at all because the composer read was
 * absent would be a far worse failure than a bar that does not appear.
 */
export function hasUnsentComposerText(composerText: string | null | undefined): boolean {
  return (composerText ?? '').trim() !== '';
}

export function UnsentComposerBar({
  worktreeId,
  cliToolId,
  instanceId,
  composerText,
  onActionSent,
  clearNotice,
  onClearNoticeChange,
}: UnsentComposerBarProps) {
  const t = useTranslations('worktree');
  // Issue #4345 1c 再指示 1: the worktree page's registration holder (none outside a worktree page).
  const handoffOwner = useHandoffPageOwner();
  const [clearing, setClearing] = useState(false);
  const [ownNotice, setOwnNotice] = useState<ClearComposerNotice | null>(null);
  const controlled = onClearNoticeChange !== undefined;
  const clearError = controlled ? (clearNotice ?? null) : ownNotice;
  const targetKey = clearTargetKey(worktreeId, cliToolId, instanceId);
  // A Clear's answer is adopted only if nothing (Run, a dismissal, a newer Clear)
  // has started a new generation since it was sent.
  const ownGeneration = useRef(0);
  const setClearError = useCallback(
    (notice: ClearComposerNotice | null, generation?: number): number => {
      if (onClearNoticeChange) return onClearNoticeChange(notice, targetKey, generation);
      if (notice === null) ownGeneration.current += 1;
      else if (generation !== undefined && generation !== ownGeneration.current) return ownGeneration.current;
      setOwnNotice(notice);
      return ownGeneration.current;
    },
    [onClearNoticeChange, targetKey],
  );
  const sendKeys = useSpecialKeys(worktreeId, cliToolId, instanceId, onActionSent);

  const handleRun = useCallback(() => {
    // The existing navigation endpoint, with the key it has always accepted.
    sendKeys(['Enter']);
    // The composer is about to be emptied by Run: a leftover Clear failure is stale.
    setClearError(null);
  }, [sendKeys, setClearError]);

  const handleClear = useCallback(() => {
    setClearing(true);
    const generation = setClearError(null);
    const body = instanceId && instanceId !== cliToolId
      ? { cliToolId, instanceId }
      : { cliToolId };
    // Issue #4345 1c 再指示 1: the 401 reaches the gateway before the status is folded.
    fetchForHandoffPage(handoffOwner, `/api/worktrees/${encodeURIComponent(worktreeId)}/clear-composer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
      .then(async (res) => {
        if (res.status === 409) {
          const body = await res.json().catch(() => null) as { code?: unknown; unreadable?: unknown } | null;
          setClearError(
            body?.code === INSTANCE_INPUT_BUSY_CODE ? 'busy'
              // Issue #5027: marked, the server could not ask who owns the session.
              : body?.code === FOREIGN_SESSION_CODE ? (body.unreadable === true ? 'ownerUnknown' : 'otherServer')
              : 'failed',
            generation,
          );
        } else if (!res.ok) {
          setClearError('failed', generation);
        } else {
          // HTTP 200 also carries `cleared: false` when the text is still there.
          const data = await res.json().catch(() => null) as { cleared?: boolean } | null;
          if (data?.cleared === false) setClearError('notCleared', generation);
        }
        if (onActionSent) setTimeout(onActionSent, NAV_KEY_REFRESH_DELAY_MS);
      })
      .catch((err) => {
        // Issue #4345 1c 再指示 2 (K1): not sent (the page's gate refused it) — nothing happened.
        if (isHandoffPageOperationRefused(err)) return;
        console.error('Failed to clear composer:', err);
        setClearError('failed', generation);
      })
      .finally(() => {
        setClearing(false);
      });
  }, [worktreeId, cliToolId, instanceId, onActionSent, setClearError, handoffOwner]);

  // The single display gate, and it reads the text only. Nothing here consults
  // isUnclassifiedActive / isSelectionListActive / isPromptWaiting.
  if (!hasUnsentComposerText(composerText)) return null;

  const preview = composerText.length > COMPOSER_PREVIEW_MAX_CHARS
    ? `${composerText.slice(0, COMPOSER_PREVIEW_MAX_CHARS)}…`
    : composerText;

  return (
    <div
      data-testid="unsent-composer-bar"
      role="region"
      aria-label={t('unsentComposer.regionLabel')}
      className="flex flex-wrap items-center gap-2 px-2 py-1.5 bg-info-subtle border border-info-border rounded-lg"
    >
      <span className="text-xs font-medium text-info-foreground shrink-0">
        {t('unsentComposer.label')}
      </span>
      <code
        data-testid="unsent-composer-text"
        className="flex-1 min-w-0 font-mono text-xs text-foreground break-all line-clamp-3 whitespace-pre-wrap"
      >
        {preview}
      </code>
      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={handleRun}
          aria-label={t('unsentComposer.run')}
          className="min-h-[32px] px-3 rounded-md text-xs font-medium bg-info-foreground text-info-subtle hover:opacity-90 transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ring-offset-background"
        >
          {t('unsentComposer.run')}
        </button>
        <button
          type="button"
          onClick={handleClear}
          disabled={clearing}
          aria-label={t('unsentComposer.clear')}
          className="min-h-[32px] px-3 rounded-md text-xs font-medium bg-surface border border-info-border text-info-foreground hover:bg-muted disabled:opacity-50 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ring-offset-background"
        >
          {t('unsentComposer.clear')}
        </button>
      </div>
      <UnsentComposerClearNotice notice={clearError} onDismiss={() => setClearError(null)} />
    </div>
  );
}

export default UnsentComposerBar;

/**
 * InterruptButton Component
 * Asks the CLI tool to abort whatever it is processing
 *
 * Issue #46: エスケープを入力可能にしたい
 *
 * The button posts to `/api/worktrees/:id/interrupt` and the route calls
 * `ICLITool.interrupt()`; how the abort is delivered is the tool's decision and
 * is deliberately invisible from here. It is not always a keystroke: opencode
 * ends the turn over its own HTTP API when the port is live and falls back to
 * Escape twice when it is not (Issue #2034).
 */

'use client';

import React, { memo, useState, useCallback, useRef } from 'react';
import { useTranslations } from 'next-intl';
import type { CLIToolType } from '@/lib/cli-tools/types';
import { Spinner } from '@/components/ui/Spinner';
import { useToast } from '@/components/common/Toast';
import { useHandoffPageOwner } from '@/hooks/useHandoffPageOwner';
import { fetchForHandoffPage, isHandoffPageOperationRefused } from '@/lib/handoff/page-owner';
import { isUnknownDeliveryReply, keySendUnknownNotice } from '@/lib/prompt-response-outcome';
import { newSendOperationKey } from '@/types/send-operation-key';

export interface InterruptButtonProps {
  worktreeId: string;
  cliToolId: CLIToolType;
  /**
   * Issue #901: agent instance id to target. Defaults to the primary instance
   * (`=== cliToolId`) when omitted, so interrupt no longer broadcasts to other
   * instances of the same cliTool (e.g. split `claude` vs `claude-2`).
   */
  instanceId?: string;
  disabled?: boolean;
  onInterrupt?: () => void;
}

/** Debounce delay in milliseconds */
const DEBOUNCE_DELAY_MS = 1000;

/**
 * Stop/Interrupt button component
 * Interrupts the CLI session via /api/worktrees/:id/interrupt
 *
 * Features:
 * - 1 second debounce to prevent rapid fire
 * - Loading state during API call
 * - Error handling with console logging
 *
 * @example
 * ```tsx
 * <InterruptButton
 *   worktreeId="wt-1"
 *   cliToolId="claude"
 *   disabled={!isSessionRunning}
 * />
 * ```
 */

export const InterruptButton = memo(function InterruptButton({
  worktreeId,
  cliToolId,
  instanceId,
  disabled = false,
  onInterrupt,
}: InterruptButtonProps) {
  const t = useTranslations('worktree');
  const { showToast } = useToast();
  // Issue #4345 1c 再指示 1: the worktree page's registration holder (none outside a worktree page).
  const handoffOwner = useHandoffPageOwner();
  const [isLoading, setIsLoading] = useState(false);
  const lastClickTimeRef = useRef<number>(0);

  const handleInterrupt = useCallback(async () => {
    // Debounce: ignore if clicked within DEBOUNCE_DELAY_MS
    const now = Date.now();
    if (now - lastClickTimeRef.current < DEBOUNCE_DELAY_MS) {
      return;
    }
    lastClickTimeRef.current = now;

    setIsLoading(true);
    let responseReceived = false;
    const showUnknownNotice = (): void => {
      const notice = keySendUnknownNotice(worktreeId, cliToolId, instanceId);
      showToast(
        t(notice.messageKey, notice.messageParams),
        notice.type,
        undefined,
        { onceKey: notice.onceKey },
      );
    };
    try {
      // Issue #901: include instanceId so interrupt targets only this split's
      // session. The primary instance (`=== cliToolId` or omitted) sends no
      // `instanceId`, preserving the CLI broadcast behavior.
      // Issue #4684: one press, one key: a resend of this request carries it.
      const body = {
        cliToolId,
        ...(instanceId && instanceId !== cliToolId ? { instanceId } : {}),
        operationKey: newSendOperationKey(),
      };
      // Issue #4345 1c 再指示 1: the 401 reaches the gateway before the status is folded.
      const response = await fetchForHandoffPage(handoffOwner, `/api/worktrees/${worktreeId}/interrupt`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      responseReceived = true;

      if (!response.ok) {
        // Issue #4794: read the body once; an unreadable body is null (never thrown out of here).
        let parsed: unknown = null;
        try {
          parsed = await response.json();
        } catch {
          parsed = null;
        }
        const errorData: Record<string, unknown> =
          typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : {};
        console.error(
          '[InterruptButton] Failed to send interrupt:',
          (errorData.error as string | undefined) || response.statusText,
        );
        if (isUnknownDeliveryReply(response.status, parsed)) showUnknownNotice();
      } else {
        onInterrupt?.();
      }
    } catch (error) {
      // Issue #4345 1c 再指示 2 (K1): not sent (the page's gate refused it) — nothing happened.
      if (isHandoffPageOperationRefused(error)) return;
      console.error('[InterruptButton] Error sending interrupt:', error);
      // Issue #4794: only a rejected fetch (no reply at all) is delivery unknown; an answer was
      // already received when the reply was handled or `onInterrupt` threw.
      if (!responseReceived) showUnknownNotice();
    } finally {
      setIsLoading(false);
    }
  }, [worktreeId, cliToolId, instanceId, onInterrupt, handoffOwner, showToast, t]);

  return (
    <button
      type="button"
      onClick={handleInterrupt}
      disabled={disabled || isLoading}
      className="flex-shrink-0 p-2 text-danger hover:bg-danger/10 rounded-full transition-colors disabled:text-muted-foreground/40 disabled:hover:bg-transparent"
      aria-label={t('interrupt.stopProcessing')}
      data-testid="interrupt-button"
    >
      {isLoading ? (
        <Spinner size="md" />
      ) : (
        <StopIcon />
      )}
    </button>
  );
});

/**
 * Stop icon (square with rounded corners)
 */
function StopIcon() {
  return (
    <svg className="h-5 w-5" fill="currentColor" viewBox="0 0 24 24">
      <rect x="6" y="6" width="12" height="12" rx="2" />
    </svg>
  );
}

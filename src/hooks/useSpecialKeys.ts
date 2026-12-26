'use client';

/**
 * useSpecialKeys — shared sender for the special-keys API (Issue #1017).
 *
 * Extracted from NavigationButtons so both NavigationButtons (TUI selection-list
 * navigation) and TerminalEscapeHatch (the detection-independent Esc/q safety net)
 * post to the same endpoint with identical instance-targeting and refresh behavior,
 * without duplicating the fetch logic (DRY).
 *
 * Issue #869: `instanceId` is included only when it differs from the primary
 * instance (`=== cliToolId`): the primary instance sends no `instanceId`.
 *
 * Issue #4684: every call carries a new `operationKey` (#4673's key), so the server types one
 * press once even when the browser's network layer resends its POST.
 */

import { useCallback, useRef } from 'react';
import { useTranslations } from 'next-intl';
import type { CLIToolType } from '@/lib/cli-tools/types';
import { NAV_KEY_REFRESH_DELAY_MS } from '@/config/ui-feedback-config';
import { useHandoffPageOwner } from '@/hooks/useHandoffPageOwner';
import { useToast } from '@/components/common/Toast';
import {
  beginHandoffPageOperation,
  fetchForHandoffPage,
  handoffPageOperationOptions,
  isHandoffPageOperationRefused,
  type HandoffPageOperation,
} from '@/lib/handoff/page-owner';
import { isUnknownDeliveryReply, keySendUnknownNotice } from '@/lib/prompt-response-outcome';
import { newSendOperationKey } from '@/types/send-operation-key';

/**
 * Returns a stable `sendKeys(keys)` callback that POSTs the given tmux key names
 * to the worktree's special-keys endpoint and, after a short delay for tmux to
 * process the keys, invokes `onKeysSent` (typically a terminal refresh).
 *
 * Issue #4345 1c 再指示 2 (K1): an operation of the page — the press's token (`operation`, or one made
 * now) goes to the gate; not sent once a 401 was taken (nothing happens: no refresh, no error).
 */
export function useSpecialKeys(
  worktreeId: string,
  cliToolId: CLIToolType,
  instanceId?: string,
  onKeysSent?: () => void,
): (keys: string[], operation?: HandoffPageOperation) => void {
  // Issue #4345 1c 再指示 1: the worktree page's registration holder (none outside a worktree page).
  const handoffOwner = useHandoffPageOwner();
  const { showToast } = useToast();
  const t = useTranslations('worktree');
  // Issue #4794 J6: read the latest translator and showToast through refs so neither enters the
  // useCallback dependencies (the returned function stays the same even after a notice shows).
  const tRef = useRef(t);
  tRef.current = t;
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;
  return useCallback(
    (keys: string[], operation?: HandoffPageOperation) => {
      const pressed = operation ?? beginHandoffPageOperation(handoffOwner);
      // Issue #4684: one call, one key (a press): a resend of this request carries it.
      const body = {
        cliToolId,
        keys,
        ...(instanceId && instanceId !== cliToolId ? { instanceId } : {}),
        operationKey: newSendOperationKey(),
      };
      const announceUnknown = (): void => {
        const notice = keySendUnknownNotice(worktreeId, cliToolId, instanceId);
        showToastRef.current(
          tRef.current(notice.messageKey, notice.messageParams),
          notice.type,
          undefined,
          { onceKey: notice.onceKey },
        );
      };
      // Issue #4345 1c 再指示 1: the 401 reaches the gateway before the status is folded.
      fetchForHandoffPage(handoffOwner, `/api/worktrees/${encodeURIComponent(worktreeId)}/special-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }, handoffPageOperationOptions(pressed))
        .then((response) => {
          // Trigger an immediate terminal refresh once tmux has processed the key.
          // Issue #4794 J6: schedule it before reading the body, as today, so the read never delays it.
          if (onKeysSent) {
            setTimeout(onKeysSent, NAV_KEY_REFRESH_DELAY_MS);
          }
          if (response.ok) return;
          // Issue #4794: read the body only for a non-2xx answer, and contain every failure of the
          // read/judgement here so it never reaches the fetch catch below as a "no reply".
          void (async () => {
            try {
              let parsed: unknown = null;
              try {
                parsed = await response.json();
              } catch {
                parsed = null;
              }
              if (isUnknownDeliveryReply(response.status, parsed)) announceUnknown();
            } catch {
              // Reading or judging the body is not a "no reply": the fetch catch below stays fetch-only.
            }
          })();
        })
        .catch((err) => {
          // 再指示 2: not sent (the page's gate refused it) — nothing happened.
          if (isHandoffPageOperationRefused(err)) return;
          console.error('Failed to send special keys:', err);
          // Issue #4794: no reply at all is delivery unknown — keep the log and add the notice.
          announceUnknown();
        });
    },
    [worktreeId, cliToolId, instanceId, onKeysSent, handoffOwner],
  );
}

import { useCallback, useMemo } from 'react';
import { useTranslations } from 'next-intl';
import {
  usePendingMessages,
  isSendOutcomeUnknown,
  type OptimisticResendOf,
  type OptimisticSendOptions,
  type ResendAnswered,
  type UsePendingMessagesResult,
} from '@/hooks/usePendingMessages';
import { useToast } from '@/components/common/Toast';
import {
  useConnectivity,
  isServerConfirmedReachable,
  isConnectionKnownDown,
} from '@/hooks/useConnectivity';
import { isHandoffPageOperationRefused, sendMessageForHandoffPage } from '@/lib/handoff/page-owner';
import { useHandoffPageOwner } from '@/hooks/useHandoffPageOwner';
import type { ChatMessage } from '@/types/models';
import { useSendRefusalNotice } from '@/hooks/useSendRefusalNotice';
import {
  readPaneUnknownMarks,
  returnRetargetedText,
  sendUnknownMarkTarget,
  writeSendUnknownMark,
  type RetargetedText,
} from '@/lib/drafts/message-draft';

export interface UseOptimisticPaneMessagesArgs {
  worktreeId: string;
  /** The server-side transcript the pending bubbles are merged into. */
  serverMessages: ChatMessage[];
  /** Refetch after a send resolves, so reconciliation is prompt. */
  onSent: () => void | Promise<void>;
  /**
   * Issue #4345 1c 再指示 2: a new send the page's gate refused (not sent) — its text, for the
   * composer to keep (no bubble is left).
   */
  onNotSent?: (content: string) => void;
  /**
   * Issue #4535 r7 (INV-V2a): the draft of the composer this pane sends from (the PC split's, the
   * phone's docked one) — a send the fence stopped (409 `SEND_TARGET_CHANGED` `not_sent`) hands its
   * text back into it with its tag ({@link returnRetargetedText}), never through `onNotSent`.
   * Omitted: a fence's text is not handed back.
   */
  retargetDraftKey?: string;
  /**
   * Issue #4638: a send whose answer leaves its outcome unknown is kept as an entry of the draft
   * `retargetDraftKey`'s "did it arrive?" set (`{ text, target }`, `via: 'pane'`), outside the mount, and
   * let go once that text arrives there (no other live row of it, or the person's confirmed resend of it
   * arrived). The PC split only (its [terminal] surface shows the entries and asks before the same text
   * goes again); the phone does not pass it (its chat surface shows the row). Omitted: nothing is written.
   */
  recordUnknownMarks?: boolean;
}

/**
 * Shared by `TerminalSplitPaneContent` (PC) and `MobileTerminalTab` (phone).
 *
 * Issue #1121: optimistic-UI layer. Merges a just-sent message into this
 * split's history as a pending bubble (< 100ms) before the send resolves, then
 * reconciles it against the server echo (no duplicate) or surfaces a
 * retry/discard error on failure. onSent refetches so reconciliation is prompt.
 *
 * Issue #2213: the same optimistic layer PC has had since #1121, wired the same
 * way (`TerminalSplitPaneContent`) — the send is `worktreeApi.sendMessage` and
 * `onSent` refetches so the bubble reconciles promptly rather than waiting for
 * the next poll. The push from #2195 usually beats that refetch; both land on
 * the same row id, and a bubble ends by its send's key.
 */
export function useOptimisticPaneMessages({
  worktreeId,
  serverMessages,
  onSent,
  onNotSent,
  retargetDraftKey,
  recordUnknownMarks = false,
}: UseOptimisticPaneMessagesArgs): UsePendingMessagesResult {
  // Issue #4345 1c: the worktree page's registration holder (PC split, phone). Each send — a resend
  // included — is owned by the registration held when it leaves; its 401 reaches the gateway before
  // it becomes an ApiError. Outside a worktree page nothing changes in the call.
  const handoffOwner = useHandoffPageOwner();
  const sendMessageFn = useCallback(
    // 再指示 2 (K1): gated as it leaves (no press: the registration held then) — a retry and an
    // automatic resend included; refused, it rejects "not sent" (`isNotSent` below).
    (content: string, options: OptimisticSendOptions) => sendMessageForHandoffPage(handoffOwner, worktreeId, content, options),
    [worktreeId, handoffOwner],
  );
  // Issue #2503: the same connection verdict the header pill renders (#2501),
  // read here so a send made in a tunnel is held as "waiting" and resent once
  // the server answers again, instead of failing after 30s of no network.
  // Both halves read the *signals* rather than `status`, because both decide
  // to act: `isServerConfirmedReachable` rather than `isOnline`, so a desktop
  // carried by polling with the WebSocket down still counts as able to send;
  // `isConnectionKnownDown` rather than `isOffline`, so a send is only held back
  // from failing when something actually measured the network as gone.
  // (Phone, #2503: the same verdict MobileConnectionBanner shows (#2501) decides
  // whether a send that could not get out is "送信待ち" or a failure — and, on
  // the way back, triggers exactly one automatic resend of what is still
  // waiting. Read through the two evidence-only helpers rather than the
  // banner's verdict: holding a failure back needs proof the network is gone,
  // not merely a socket that is closed.)
  const connectivity = useConnectivity();
  const pendingConnectivity = useMemo(
    () => ({
      offline: isConnectionKnownDown(connectivity.signals),
      reachable: isServerConfirmedReachable(connectivity.signals),
    }),
    [connectivity.signals],
  );
  // Issue #4385: a send the server refused because of its role (409 `roleRefusal`, nothing typed)
  // says why right away (the app's toast) and on its failed row; a new send's text goes back to the
  // composer (the same insert as `onNotSent`). Shared with the `/sessions` tile.
  // Issue #4535 r7: the send fence's 409 `SEND_TARGET_CHANGED` hands its text back into this pane's
  // composer's draft with its tag (INV-V2a) — the composer asks while its To is not the original.
  const returnRetargeted = useCallback(
    (returned: RetargetedText) => retargetDraftKey !== undefined && returnRetargetedText(retargetDraftKey, returned),
    [retargetDraftKey],
  );
  const { readRoleRefusal, onRoleRefused, readTargetChanged, onTargetChanged, onTargetChangedDiscard } =
    useSendRefusalNotice(onNotSent, returnRetargeted);
  const onAttachmentNotReturned = useAttachmentNotReturnedNotice();
  const onResendAnswered = useResendAnsweredNotice();
  // Issue #4638: the fact goes into this split's draft value only (one place, one write); the composers
  // read it from there (this split's, and the same worktree's other splits when they ask).
  const markKey = recordUnknownMarks ? retargetDraftKey : undefined;
  const onOutcomeUnknown = useCallback(
    (content: string, options: OptimisticSendOptions, { operationKeys }: { operationKeys: string[] }) => {
      if (markKey === undefined) return;
      const target = sendUnknownMarkTarget(worktreeId, options.instanceId ?? options.cliToolId);
      // A confirmed resend that did not arrive is unknown again: its yes went with its row (the next asks).
      writeSendUnknownMark(markKey, { add: { text: content, target, via: 'pane', operationKeys } });
    },
    [markKey, worktreeId],
  );
  const waitingKeys = useCallback(
    (content: string, options: OptimisticSendOptions): readonly string[] | undefined => {
      if (markKey === undefined) return undefined;
      const target = sendUnknownMarkTarget(worktreeId, options.instanceId ?? options.cliToolId);
      return readPaneUnknownMarks(markKey).find((e) => e.text === content && e.target === target)?.operationKeys;
    },
    [markKey, worktreeId],
  );
  const onDelivered = useCallback(
    (
      content: string,
      options: OptimisticSendOptions,
      { liveSame, keysMissing, resendOf }: { liveSame: boolean; keysMissing?: boolean; resendOf?: OptimisticResendOf },
    ) => {
      if (markKey === undefined) return;
      const target = sendUnknownMarkTarget(worktreeId, options.instanceId ?? options.cliToolId);
      const entry = { text: content, target, via: 'pane' as const };
      // Issue #4638 S15 t3 (I-2′ 3): the person's confirmed resend of the item asked about arrived — the
      // item goes from the key that holds it (another split's too: P2), and from this split's own.
      if (resendOf !== undefined && resendOf.text === content && resendOf.target === target) {
        writeSendUnknownMark(resendOf.key, { release: entry });
        if (resendOf.key !== markKey) writeSendUnknownMark(markKey, { release: entry });
        return;
      }
      if (liveSame || keysMissing) return;
      writeSendUnknownMark(markKey, { release: entry });
    },
    [markKey, worktreeId],
  );
  return usePendingMessages({
    worktreeId,
    serverMessages,
    sendFn: sendMessageFn,
    onSent,
    connectivity: pendingConnectivity,
    isNotSent: isHandoffPageOperationRefused,
    onNotSent,
    readRoleRefusal,
    onRoleRefused,
    readTargetChanged,
    onTargetChanged,
    onTargetChangedDiscard,
    // Issue #4503: an unknown outcome is not a failure (no direct retry, no automatic resend), and
    // a clock that runs out while the request is in flight waits for the answer.
    isOutcomeUnknown: isSendOutcomeUnknown,
    holdInFlightOnTimeout: true,
    onAttachmentNotReturned,
    onOutcomeUnknown: markKey === undefined ? undefined : onOutcomeUnknown,
    onDelivered: markKey === undefined ? undefined : onDelivered,
    waitingKeys: markKey === undefined ? undefined : waitingKeys,
    onResendAnswered,
  });
}

/**
 * Issue #4417: a not-sent send's text goes back to the composer, but its attached image cannot
 * (the composer's attachment holds an uploaded file, not a path) — the screen says so, so the
 * person attaches it again before sending. Shared with the `/sessions` tile.
 */
export function useAttachmentNotReturnedNotice(): (imagePath: string) => void {
  const t = useTranslations('worktree');
  const { showToast } = useToast();
  return useCallback(() => {
    showToast(t('conversation.attachmentNotReturned'), 'warning');
  }, [showToast, t]);
}

/**
 * Issue #4962: what a resend found about its earlier send — it had arrived (nothing was sent again), it arrived
 * in the previous session, or the server could not tell either. Shared with the `/sessions` tile.
 */
export function useResendAnsweredNotice(): (kind: ResendAnswered) => void {
  const t = useTranslations('worktree');
  const { showToast } = useToast();
  return useCallback(
    (kind: ResendAnswered) => {
      if (kind === 'arrived') showToast(t('conversation.resendAnswered.arrived'), 'info');
      else if (kind === 'arrived-before-session') {
        showToast(t('conversation.resendAnswered.arrivedBeforeSession'), 'info');
      } else showToast(t('conversation.resendAnswered.stillUnknown'), 'warning');
    },
    [showToast, t],
  );
}

/**
 * Issue #1121: discarding a failed optimistic message removes its bubble and
 * restores the text to the composer (via the existing insert-to-message
 * pathway) so the user can edit and re-send.
 */
export function useDiscardPending(
  discardPending: (tempId: string) => string | undefined,
  insertToComposer: ((content: string) => void) | undefined,
): (tempId: string) => void {
  return useCallback(
    (tempId: string) => {
      const content = discardPending(tempId);
      if (content) {
        insertToComposer?.(content);
      }
    },
    [discardPending, insertToComposer],
  );
}

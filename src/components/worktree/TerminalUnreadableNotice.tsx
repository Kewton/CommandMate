/**
 * The line an opened terminal shows while tmux does not answer (Issue #5036):
 * what is on screen is the last read that worked, and when that was. The same
 * part on the PC split and on the phone, over the terminal and the chat surface.
 *
 * It only informs: nothing that sends, answers or stops reads it.
 *
 * A row in the flow, not an overlay, so it sits on nothing. Its coming and going
 * changes the height of the output above or below it, which
 * {@link KeepTailInView} is for.
 */

'use client';

import { Component, type RefObject } from 'react';
import { useTranslations } from 'next-intl';
import { CHAT_TRANSCRIPT_SCROLL_CONTAINER_TESTID } from '@/components/worktree/ChatTranscript';
import { isNearBottom } from '@/lib/history-virtualization';
import { formatConfirmedTime } from '@/lib/utils/held-status-time';

export interface TerminalUnreadableNoticeProps {
  /** Epoch ms the screen was last read, or null when it never has been. */
  lastReadAt: number | null;
}

export function TerminalUnreadableNotice({ lastReadAt }: TerminalUnreadableNoticeProps) {
  const t = useTranslations('common');
  const text =
    lastReadAt === null
      ? t('heldStatus.screenNeverRead')
      : `${t('heldStatus.short', { time: formatConfirmedTime(lastReadAt) })} · ${t('heldStatus.screen')}`;

  return (
    // Wraps, and is never truncated: a cut time misreads.
    <div
      role="status"
      data-testid="terminal-unreadable-notice"
      className="break-words rounded-md border border-warning-border bg-warning-subtle px-2 py-1 text-xs text-warning-foreground"
    >
      {text}
    </div>
  );
}

export interface KeepTailInViewProps {
  /**
   * Which notice is on screen, or false for none. Only a change of it moves
   * anything: one line replacing another may be of another height (Issue #5023).
   */
  marked: boolean | string;
  /** The box holding the output surface: the terminal, or the chat transcript. */
  boxRef: RefObject<HTMLElement | null>;
  /**
   * The terminal is following its last row (and is not a pane read from the
   * top). The chat transcript is judged by where it is scrolled instead.
   */
  followTerminal: boolean;
}

/**
 * Keeps the last row in view across the notice coming or going. A box that loses
 * height keeps its `scrollTop` and sends no scroll event, so the rows it loses
 * are the bottom ones — the options of the question that is waiting.
 *
 * A class for `getSnapshotBeforeUpdate`: whether the transcript was at its end
 * has to be read before the row is added.
 */
export class KeepTailInView extends Component<KeepTailInViewProps> {
  getSnapshotBeforeUpdate(previous: KeepTailInViewProps): HTMLElement | null {
    const { marked, boxRef, followTerminal } = this.props;
    const box = boxRef.current;
    if (previous.marked === marked || box === null) return null;
    const transcript = box.querySelector<HTMLElement>(
      `[data-testid="${CHAT_TRANSCRIPT_SCROLL_CONTAINER_TESTID}"]`,
    );
    if (transcript !== null) return isNearBottom(transcript) ? transcript : null;
    return followTerminal ? box.querySelector<HTMLElement>('[role="log"]') : null;
  }

  componentDidUpdate(_previous: KeepTailInViewProps, _state: unknown, tail: HTMLElement | null): void {
    if (tail) tail.scrollTop = tail.scrollHeight;
  }

  render(): null {
    return null;
  }
}

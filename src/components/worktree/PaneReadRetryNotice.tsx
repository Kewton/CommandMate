/**
 * The line an opened pane shows while its reads keep failing (Issue #5023): what
 * cannot be loaded, and that it is being tried again. The same part on the PC
 * split and on the phone, in the place and the look of the #5036 line.
 *
 * It only informs: nothing that sends, answers or stops reads it.
 */

'use client';

import { useTranslations } from 'next-intl';

/** What cannot be loaded. */
export type ReadRetryKind = 'screen' | 'history' | 'both';

export interface ReadRetryFacts {
  /** The #5036 line is up: it says why, and one pane shows one line. */
  screenUnreadable: boolean;
  /** The screen reads keep failing. */
  screenFailing: boolean;
  /** The history reads keep failing, and the history is on screen. */
  historyFailing: boolean;
}

/** Which line to show, or false for none. */
export function readRetryKind({
  screenUnreadable,
  screenFailing,
  historyFailing,
}: ReadRetryFacts): ReadRetryKind | false {
  if (screenUnreadable) return false;
  if (screenFailing) return historyFailing ? 'both' : 'screen';
  return historyFailing ? 'history' : false;
}

export function PaneReadRetryNotice({ kind }: { kind: ReadRetryKind }) {
  const t = useTranslations('common');

  return (
    // Wraps, and is never truncated.
    <div
      role="status"
      data-testid="pane-read-retry-notice"
      className="break-words rounded-md border border-warning-border bg-warning-subtle px-2 py-1 text-xs text-warning-foreground"
    >
      {t(`readRetry.${kind}`)}
    </div>
  );
}

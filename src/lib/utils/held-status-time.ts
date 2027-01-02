/**
 * Whether the PC header has room for the clock time shown beside a status that
 * tmux has not re-confirmed (Issue #5027). The time itself is written by
 * `confirmed-time.ts`, which the CLI reads too; the screens import it from here.
 *
 * @module lib/utils/held-status-time
 */

'use client';

import { useLayoutEffect, useState } from 'react';
import type React from 'react';
import { flushSync } from 'react-dom';

export { formatConfirmedTime } from './confirmed-time';

/**
 * Whether the PC header is wide enough to draw the time whole. Narrower, the
 * time would be cut, and a cut time misreads.
 *
 * Measured rather than a container query: a query container can be a stacking
 * context, which would put the folded tools' list (`HeaderToolBar`, drawn inside
 * the header) under the terminal. Nor the window's width: the sidebar beside the
 * header can be resized.
 *
 * @param headerRef - The header, whose outer width counts
 * @param active - There is a time to draw. Nothing is measured while there is none
 * @param minWidthPx - The narrowest header that has room for it
 */
export function useDrawsHeldTime(
  headerRef: React.RefObject<HTMLElement | null>,
  active: boolean,
  minWidthPx: number
): boolean {
  const [wideEnough, setWideEnough] = useState(false);
  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!active || !header) return;
    const isWideEnough = (): boolean => header.getBoundingClientRect().width >= minWidthPx;
    setWideEnough(isWideEnough());
    if (typeof ResizeObserver === 'undefined') return;
    // Flushed, so that the time and what gives way to it are in the same paint
    // as the new width.
    const observer = new ResizeObserver(() => {
      const next = isWideEnough();
      flushSync(() => setWideEnough(next));
    });
    observer.observe(header);
    return () => observer.disconnect();
  }, [headerRef, active, minWidthPx]);
  return active && wideEnough;
}

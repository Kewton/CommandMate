/**
 * The clock time shown beside a status that tmux has not re-confirmed, and
 * whether the PC header has room for it (Issue #5027).
 *
 * @module lib/utils/held-status-time
 */

'use client';

import { useLayoutEffect, useState } from 'react';
import type React from 'react';
import { flushSync } from 'react-dom';

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Epoch milliseconds → `HH:MM:SS` in the viewer's own time zone, 24-hour.
 *
 * Built from the local parts rather than `toLocaleTimeString`: some engines
 * answer `24:05:09` for five past midnight when asked for a 24-hour clock, and
 * the result must not change with the display language.
 */
export function formatConfirmedTime(epochMs: number): string {
  const date = new Date(epochMs);
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map(twoDigits).join(':');
}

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

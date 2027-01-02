/**
 * useReadRetryMark (Issue #5023)
 *
 * Whether the reads behind a pane keep failing, so that it stops saying
 * "Attaching…" / "Loading…" and says so instead. The one place for the count:
 * the terminal pane (`useTerminalPanePolling`) and the history
 * (`useSplitMessages`) both call it. It changes nothing about what is asked,
 * when, or which answer is taken.
 *
 * Call order for one request: `ask` before it is sent, `failed` if it ends with
 * nothing read, `ended` when it is over whatever happened. `failed` is also what
 * a poll calls on the previous poll's request when its turn comes and that one
 * is still out: a server that is always slower than the interval has every
 * answer dropped as old, and would otherwise never count once.
 */

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

/** One blip or two is recovered from by the next poll without anyone noticing. */
const FAILURES_IN_A_ROW_TO_MARK = 3;

/** One request, as it was when it left. Opaque to the caller. */
export interface ReadAsk {
  target: number;
  readsAtAsk: number;
  /** It has been counted, or is over: nothing more can be counted for it. */
  spent: boolean;
}

export interface UseReadRetryMarkReturn {
  readFailing: boolean;
  ask: () => ReadAsk;
  failed: (ask: ReadAsk) => void;
  ended: (ask: ReadAsk) => void;
  /**
   * Something was read: the run of failures is over. With the request that
   * brought the news, it says so only if that request asked about the current
   * target.
   */
  read: (ask?: ReadAsk) => void;
  /** The target changed: the count and every request so far are the previous one's. */
  reset: () => void;
}

/**
 * @param enabled - False while nothing is retried: no mark, and nothing counts.
 * Every function returned keeps its identity for the life of the caller.
 */
export function useReadRetryMark(enabled: boolean): UseReadRetryMarkReturn {
  // The refs are what the callbacks read; the state is what renders, and it is
  // set only when the value changes.
  const [failing, setFailing] = useState(false);
  const failingRef = useRef(false);
  const failuresRef = useRef(0);
  const targetRef = useRef(0);
  const readsRef = useRef(0);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  // A request outlives the pane; an update after unmount throws once the window
  // is gone (Issue #2559).
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const publish = useCallback((next: boolean): void => {
    if (!mountedRef.current || failingRef.current === next) return;
    failingRef.current = next;
    setFailing(next);
  }, []);

  const ask = useCallback(
    (): ReadAsk => ({ target: targetRef.current, readsAtAsk: readsRef.current, spent: false }),
    [],
  );

  // Being overtaken by a later request does not drop a failure: at a 2 second
  // interval a slow one always has been. Only something read since it left does.
  const failed = useCallback(
    (request: ReadAsk): void => {
      if (request.spent) return;
      request.spent = true;
      if (!enabledRef.current) return;
      if (request.target !== targetRef.current || request.readsAtAsk !== readsRef.current) return;
      failuresRef.current += 1;
      if (failuresRef.current >= FAILURES_IN_A_ROW_TO_MARK) publish(true);
    },
    [publish],
  );

  const ended = useCallback((request: ReadAsk): void => {
    request.spent = true;
  }, []);

  const read = useCallback((request?: ReadAsk): void => {
    if (request && request.target !== targetRef.current) return;
    readsRef.current += 1;
    failuresRef.current = 0;
    publish(false);
  }, [publish]);

  const reset = useCallback((): void => {
    targetRef.current += 1;
    failuresRef.current = 0;
    publish(false);
  }, [publish]);

  // Declared before the caller's poll effect, so the first request of a
  // re-enabled poll is counted from zero.
  useEffect(() => {
    reset();
  }, [enabled, reset]);

  return { readFailing: enabled && failing, ask, failed, ended, read, reset };
}

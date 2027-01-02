/**
 * useScreenUnreadable (Issue #5036)
 *
 * Whether the screen held is not the current one because tmux does not answer,
 * and when it was last read. The one place for the rule: the terminal pane
 * (`useTerminalPanePolling`) and the worktree screen's own read
 * (`useWorktreeDetailController`, the phone's question sheet) both call it.
 *
 * `/current-output` then answers 503 with a code of its own. tmux is given 5
 * seconds and a running screen asks every 2, so that 503 is nearly always behind
 * a later request that has not been answered yet: being overtaken alone does not
 * drop it. It is dropped once something newer has been heard — a later answer, a
 * screen from any path, or a change of target.
 *
 * Call order for one request: `ask` before it is sent, `answered` when any
 * response arrives, then `applied` if its screen is taken, or `unreadable` if it
 * is the 503 and the screen still shows the target it asked about.
 */

'use client';

import { useCallback, useRef, useState } from 'react';
import { SESSION_STATE_UNREADABLE_CODE } from '@/lib/session/session-state-unreadable';

/** The screen held is not the current one. */
export interface ScreenUnreadable {
  /**
   * Epoch ms (this browser's clock) a screen of the current target was last
   * applied, or null when none has been.
   */
  lastReadAt: number | null;
}

/** One request, as it was when it left. Opaque to the caller. */
export interface ScreenAsk {
  id: number;
  appliedAtAsk: number;
}

export interface UseScreenUnreadableReturn {
  /** Null while the screen is being read. */
  screenUnreadable: ScreenUnreadable | null;
  ask: () => ScreenAsk;
  answered: (ask: ScreenAsk) => void;
  /** A screen of the current target was applied, whatever brought it. */
  applied: () => void;
  unreadable: (ask: ScreenAsk) => void;
  /** Every request so far is too old to mark: what it read may be gone. The mark stays. */
  writeOff: () => void;
  /** The target changed: the mark, the time and every request so far are the previous one's. */
  reset: () => void;
}

/** The `code` of a failed response's body, or undefined. Never throws. Reads the body. */
export async function failureCodeOf(response: Response): Promise<unknown> {
  try {
    const body: unknown = await response.json();
    return typeof body === 'object' && body !== null ? (body as { code?: unknown }).code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a failed response says tmux could not be asked. Never throws. Reads the
 * body of a 503 only.
 */
export async function isUnreadableResponse(response: Response): Promise<boolean> {
  return response.status === 503 && (await failureCodeOf(response)) === SESSION_STATE_UNREADABLE_CODE;
}

/** Every function returned keeps its identity for the life of the caller. */
export function useScreenUnreadable(): UseScreenUnreadableReturn {
  // The refs are what the callbacks read; the state is what renders, and it is
  // set only when the value changes, so a run of 503s renders once.
  const [screenUnreadable, setScreenUnreadable] = useState<ScreenUnreadable | null>(null);
  const screenUnreadableRef = useRef<ScreenUnreadable | null>(null);
  const lastReadAtRef = useRef<number | null>(null);
  // Requests sent, screens applied, and the newest request the server has
  // answered (or that a reset wrote off): what makes a 503 too old to say anything.
  const askedIdRef = useRef(0);
  const appliedCountRef = useRef(0);
  const answeredIdRef = useRef(0);

  const publish = useCallback((next: ScreenUnreadable | null): void => {
    if (screenUnreadableRef.current === next) return;
    screenUnreadableRef.current = next;
    setScreenUnreadable(next);
  }, []);

  const ask = useCallback(
    (): ScreenAsk => ({ id: ++askedIdRef.current, appliedAtAsk: appliedCountRef.current }),
    [],
  );

  const answered = useCallback(({ id }: ScreenAsk): void => {
    answeredIdRef.current = Math.max(answeredIdRef.current, id);
  }, []);

  const applied = useCallback((): void => {
    lastReadAtRef.current = Date.now();
    appliedCountRef.current += 1;
    publish(null);
  }, [publish]);

  const unreadable = useCallback(
    ({ id, appliedAtAsk }: ScreenAsk): void => {
      if (answeredIdRef.current !== id || appliedCountRef.current !== appliedAtAsk) return;
      publish(screenUnreadableRef.current ?? { lastReadAt: lastReadAtRef.current });
    },
    [publish],
  );

  const writeOff = useCallback((): void => {
    answeredIdRef.current = ++askedIdRef.current;
  }, []);

  const reset = useCallback((): void => {
    writeOff();
    lastReadAtRef.current = null;
    publish(null);
  }, [publish, writeOff]);

  return { screenUnreadable, ask, answered, applied, unreadable, writeOff, reset };
}

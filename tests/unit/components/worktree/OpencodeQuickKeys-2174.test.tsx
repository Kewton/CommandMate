/**
 * Tests for the press-feedback timer of OpencodeQuickKeys (Issue #2174).
 *
 * #2046 landed the press highlight as a bare `setTimeout(() => setActiveId(null),
 * KEY_PRESS_FEEDBACK_RESET_MS)` — no id kept, so nothing could cancel it. (#2174's
 * text blames #2131 because `git log -1 -- <file>` names the file's last commit;
 * `git blame` on the line itself says `ceb1059d`, i.e. #2046.) A pane
 * unmounted inside those 150 ms therefore left a callback that still ran and
 * still wrote state into a tree that was gone. In a browser that is harmless
 * (React drops the update). Under jsdom it is not: the callback outlives the
 * test that armed it and fires against an environment whose `window` has already
 * been torn down, which surfaces as an unhandled error charged to whichever test
 * is running at the time.
 *
 * What is asserted here, in order of what would hurt most if it regressed:
 *
 *   1. The armed callback does NOT run after unmount, and nothing is left on the
 *      timer queue. This is the issue.
 *   2. A second press re-arms from zero instead of inheriting the first press's
 *      pending timer — the guard that makes the highlight last the full
 *      `KEY_PRESS_FEEDBACK_RESET_MS` from the LAST press.
 *   3. The visible behaviour #2131 shipped is unchanged: the highlight is on
 *      synchronously at press time, off exactly `KEY_PRESS_FEEDBACK_RESET_MS`
 *      later, and the key request still goes out with the same body.
 *
 * Mutation-checked: deleting the unmount `clearTimeout` reddens (1), deleting the
 * re-arm `clearTimeout` reddens (2).
 *
 * Real dictionary rather than the echo mock, matching the #2106 / #2131 files —
 * these render the same accessible names.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { OpencodeQuickKeys } from '@/components/worktree/OpencodeQuickKeys';
import { KEY_PRESS_FEEDBACK_RESET_MS } from '@/config/ui-feedback-config';

vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('en');
});

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  window.localStorage.clear();
  fetchMock = vi.fn(() =>
    Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true }) })
  );
  vi.stubGlobal('fetch', fetchMock);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderStrip(props: Partial<React.ComponentProps<typeof OpencodeQuickKeys>> = {}) {
  return render(
    <OpencodeQuickKeys worktreeId="w-1" cliToolId="opencode" hasAgentSession {...props} />
  );
}

/**
 * Wrap the feedback `setTimeout` so the test can see whether the scheduled
 * callback ever RAN, which is the only externally visible thing about it — its
 * sole effect is `setActiveId(null)`, and React 19 swallows that on a torn-down
 * root rather than reporting it.
 *
 * Installed after `vi.useFakeTimers()` so it wraps the fake timer, and only
 * intercepts the 150 ms feedback delay; every other caller is passed through
 * untouched.
 */
function trackFeedbackCallbacks(): { ran: number; armed: number } {
  const counters = { ran: 0, armed: 0 };
  const passthrough = globalThis.setTimeout;

  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    handler: Parameters<typeof setTimeout>[0],
    timeout?: number,
    ...args: unknown[]
  ) => {
    if (typeof handler === 'function' && timeout === KEY_PRESS_FEEDBACK_RESET_MS) {
      counters.armed += 1;
      return passthrough(() => {
        counters.ran += 1;
        (handler as () => void)();
      }, timeout);
    }
    return (passthrough as (...a: unknown[]) => unknown)(handler, timeout, ...args);
  }) as unknown as typeof setTimeout);

  return counters;
}

/** The pressed-state classes #2131 renders on the active button. */
function isHighlighted(id: string): boolean {
  return screen.getByTestId(`opencode-quick-key-${id}`).className.includes('bg-accent-500');
}

describe('OpencodeQuickKeys press feedback survives unmount (Issue #2174)', () => {
  it('does not run the feedback callback after the pane unmounts', () => {
    const feedback = trackFeedbackCallbacks();
    const { unmount } = renderStrip();

    fireEvent.click(screen.getByTestId('opencode-quick-key-agentNext'));
    expect(feedback.armed).toBe(1);
    expect(feedback.ran).toBe(0);

    unmount();

    // The id was kept and cleared on unmount, so draining the whole queue never
    // reaches the callback. Without that clear it runs here, writing state into
    // a tree that no longer exists — and, once the file's jsdom is torn down,
    // into an environment that no longer exists either.
    act(() => {
      vi.advanceTimersByTime(KEY_PRESS_FEEDBACK_RESET_MS * 10);
    });
    expect(feedback.ran).toBe(0);
  });

  it('unmounting mid-press throws nothing, for every group on the strip', () => {
    const feedback = trackFeedbackCallbacks();

    // One key out of each of the four groups: a direct key, a global chord, a
    // session-scoped chord and a scroll key all go through the same handler.
    for (const id of ['agentNext', 'agents', 'timeline', 'pageUp']) {
      const { unmount } = renderStrip();
      fireEvent.click(screen.getByTestId(`opencode-quick-key-${id}`));

      expect(() => {
        unmount();
        act(() => {
          vi.advanceTimersByTime(KEY_PRESS_FEEDBACK_RESET_MS * 10);
        });
      }).not.toThrow();
    }

    expect(feedback.armed).toBe(4);
    expect(feedback.ran).toBe(0);
  });

  it('leaves nothing pending when the collapsible PC strip unmounts mid-press', () => {
    const feedback = trackFeedbackCallbacks();
    // Both real callers pass `collapsible`; PC (`layout: 'desktop'`) opens by
    // default, so the keys are reachable without touching the toggle.
    const { unmount } = renderStrip({ collapsible: true, layout: 'desktop' });

    fireEvent.click(screen.getByTestId('opencode-quick-key-commands'));
    expect(feedback.armed).toBe(1);

    unmount();
    act(() => {
      vi.advanceTimersByTime(KEY_PRESS_FEEDBACK_RESET_MS * 10);
    });

    expect(feedback.ran).toBe(0);
  });
});

describe('OpencodeQuickKeys press feedback re-arms from zero (Issue #2174)', () => {
  it('keeps the second press highlighted for its own full duration', () => {
    renderStrip();

    fireEvent.click(screen.getByTestId('opencode-quick-key-agentNext'));
    expect(isHighlighted('agentNext')).toBe(true);

    act(() => {
      vi.advanceTimersByTime(KEY_PRESS_FEEDBACK_RESET_MS - 50);
    });
    fireEvent.click(screen.getByTestId('opencode-quick-key-agentPrev'));
    expect(isHighlighted('agentPrev')).toBe(true);
    expect(isHighlighted('agentNext')).toBe(false);

    // Past the FIRST press's original deadline. Its timer was cleared, so the
    // second press's highlight is still on.
    act(() => {
      vi.advanceTimersByTime(50 + 1);
    });
    expect(isHighlighted('agentPrev')).toBe(true);

    act(() => {
      vi.advanceTimersByTime(KEY_PRESS_FEEDBACK_RESET_MS);
    });
    expect(isHighlighted('agentPrev')).toBe(false);
  });

  it('arms exactly one feedback timer per press', () => {
    const feedback = trackFeedbackCallbacks();
    renderStrip();

    fireEvent.click(screen.getByTestId('opencode-quick-key-agentNext'));
    fireEvent.click(screen.getByTestId('opencode-quick-key-agentNext'));
    expect(feedback.armed).toBe(2);

    // Two presses armed two timers, but the first was cleared by the second, so
    // draining the queue runs exactly one callback.
    act(() => {
      vi.advanceTimersByTime(KEY_PRESS_FEEDBACK_RESET_MS * 10);
    });
    expect(feedback.ran).toBe(1);
  });
});

describe('OpencodeQuickKeys press feedback is otherwise unchanged (Issue #2174)', () => {
  it('highlights synchronously and clears after KEY_PRESS_FEEDBACK_RESET_MS', () => {
    renderStrip();
    const button = screen.getByTestId('opencode-quick-key-agents');

    fireEvent.click(button);
    expect(button.className).toContain('bg-accent-500');
    expect(button.className).toContain('scale-95');

    act(() => {
      vi.advanceTimersByTime(KEY_PRESS_FEEDBACK_RESET_MS - 1);
    });
    expect(button.className).toContain('bg-accent-500');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(button.className).not.toContain('bg-accent-500');
    expect(button.className).toContain('bg-surface');
  });

  it('still sends the same chord, in the same one request', () => {
    renderStrip();

    fireEvent.click(screen.getByTestId('opencode-quick-key-agents'));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/worktrees/w-1/special-keys');
    expect(JSON.parse(String(init.body))).toEqual({
      cliToolId: 'opencode',
      keys: ['C-x', 'a'],
      operationKey: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/),
    });
  });
});

/**
 * A modal opened outside act() is in the DOM before it listens for Escape (Issue #4413)
 *
 * Sidebar-settings-modal-2709 "returns focus to the menu button" failed on CI
 * three times (#3674, #3867, #4413) with `expected <div data-state="open" …> to
 * be null`. Its modal opens from SettingsMenu's `queueMicrotask(openSettings)`,
 * outside act(), so React's Scheduler commits the panel in one deadline and
 * runs Modal's passive effects (focus trap, the Escape listener on `document`,
 * the scroll lock) in a later one. `waitFor(panel in the DOM)` can hand control
 * back in between: the Scheduler yields after a commit (`requestPaint()` makes
 * `shouldYieldToHost()` true) and re-enters through `setImmediate`, so the
 * passive effects are always a second slice. When the machine is loaded, the
 * test's own drain gets to run before that second slice; the Escape then finds
 * no listener and is lost for good.
 *
 * This was emulated with a 3 ms delay on `setImmediate`, which the Scheduler's
 * next slice beat only when the machine was idle enough — the very race the
 * file is about, reintroduced into the test (#4680: it failed twice on CI). It
 * is now emulated by *order*, not time: `setImmediate` (the Scheduler's channel
 * under Node) feeds a queue this file drains by hand. A test `hold()`s the
 * queue, runs the commit slice, and only then `pump`s the passive one, so the
 * window between "panel in the DOM" and "Modal listens" exists on every machine
 * at the same point — no timer to be beaten. It must be in place before
 * react-dom's scheduler module reads `setImmediate`, hence `vi.hoisted`.
 * Without an explicit hold the queue passes straight through to the real
 * `setImmediate`; the positive control and the `waitForModalSettled` tests do
 * hold, and assert what they held (a slice is queued, and releasing it is what
 * attaches the listener / lets the wait resolve), so the file cannot go green on
 * an emulation that did nothing. In the positive control the `waitFor(panel in
 * the DOM)` returns at once because the window is already made — it only shows
 * that such a DOM-only wait hands control back inside the window; that the drain
 * can come before the Scheduler's slice is #4413's CI record and the helper's
 * note, kept as the premise, not proven here.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, vi, afterEach } from 'vitest';

interface ModalSchedulerControl {
  /** Start queueing Scheduler slices instead of running them. */
  hold(): void;
  /** Stop queueing: later slices pass through to the real `setImmediate`. */
  release(): void;
  /** Stop holding and run whatever is queued, so the Scheduler settles (from `afterEach`). */
  reset(): void;
  /** How many held slices are waiting to run. */
  queued(): number;
  /** Run the oldest held slice on the real `setImmediate`. */
  pumpOne(): void;
  /** Run every held slice on the real `setImmediate`, oldest first. */
  pumpAll(): void;
  /** Resolves on a real macrotask, after anything already scheduled. */
  tick(): Promise<void>;
}

const modalScheduler: ModalSchedulerControl = vi.hoisted(() => {
  type Slice = () => void;
  const realSetImmediate = globalThis.setImmediate as (slice: Slice) => unknown;
  const queue: Slice[] = [];
  let holding = false;
  const shim = (slice: (...args: unknown[]) => void, ...args: unknown[]) => {
    if (holding) {
      queue.push(() => slice(...args));
      return;
    }
    realSetImmediate(() => slice(...args));
  };
  (globalThis as { setImmediate: unknown }).setImmediate = shim;
  return {
    hold: () => {
      holding = true;
    },
    release: () => {
      holding = false;
    },
    reset: () => {
      // Never drop held slices: the Scheduler is mid-work-loop while a slice is
      // queued (`isMessageLoopRunning` stays true), so discarding it leaves the
      // loop stopped and every later slice of the file stuck (#4680 review P2-2).
      // Release first, then run them, so the file's remaining tests flow as usual.
      holding = false;
      while (queue.length > 0) {
        const next = queue.shift();
        if (next) realSetImmediate(next);
      }
    },
    queued: () => queue.length,
    pumpOne: () => {
      const next = queue.shift();
      if (next) realSetImmediate(next);
    },
    pumpAll: () => {
      while (queue.length > 0) {
        const next = queue.shift();
        if (next) realSetImmediate(next);
      }
    },
    tick: () => new Promise<void>((resolve) => realSetImmediate(() => resolve())),
  };
});

import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import React, { useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { EXIT_ANIMATION_DURATION_MS } from '@/config/ui-feedback-config';
import { isModalSettled, ModalSettledAmbiguousError, waitForModalSettled } from '@tests/helpers/modal-settled';

const onClose = vi.fn();

/**
 * An opener whose modal opens a task later, outside act() — the shape of
 * SettingsMenu (Radix's close timer, then a microtask). `deferred={false}`
 * opens it inside the click's act() instead (the ordinary path).
 */
function Host({ autoFocusInside = false, deferred = true }: { autoFocusInside?: boolean; deferred?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        data-testid="opener"
        onClick={() => {
          if (deferred) setTimeout(() => queueMicrotask(() => setOpen(true)), 0);
          else setOpen(true);
        }}
      >
        open
      </button>
      <Modal
        isOpen={open}
        onClose={() => {
          onClose();
          setOpen(false);
        }}
        title="Probe"
      >
        {/* eslint-disable-next-line jsx-a11y/no-autofocus -- ConfirmDialog's shape */}
        <button type="button" autoFocus={autoFocusInside} data-testid="inside">
          inside
        </button>
      </Modal>
    </>
  );
}

function renderAndOpen(props: { autoFocusInside?: boolean; deferred?: boolean } = {}): HTMLElement {
  render(<Host {...props} />);
  const opener = screen.getByTestId('opener');
  act(() => opener.focus());
  fireEvent.click(opener);
  return opener;
}

const outerOnClose = vi.fn();

/**
 * A Modal already open (and settled, inside act()) over which a second one
 * opens a task later, outside act() — a ConfirmDialog raised from a dialog.
 * The inner one's child takes focus itself, as ConfirmDialog's buttons do.
 * The inner Modal is mounted only while open: a closed Modal that mounts after
 * the outer one runs its scroll-lock effect with `isOpen=false` and sets the
 * body back to `unset` (see the commit body), which would hide the overlap.
 */
function StackedHost() {
  const [inner, setInner] = useState(false);
  return (
    <>
      <Modal isOpen onClose={outerOnClose} title="Outer">
        <button
          type="button"
          data-testid="open-inner"
          onClick={() => setTimeout(() => queueMicrotask(() => setInner(true)), 0)}
        >
          open inner
        </button>
      </Modal>
      {inner && (
        <Modal
          isOpen
          onClose={() => {
            onClose();
            setInner(false);
          }}
          title="Inner"
          size="sm"
        >
          {/* eslint-disable-next-line jsx-a11y/no-autofocus -- ConfirmDialog's shape */}
          <button type="button" autoFocus data-testid="inner-confirm">
            confirm
          </button>
        </Modal>
      )}
    </>
  );
}

/**
 * Resolves in the microtask right after the commit that inserts the panel
 * (the one holding `contentTestId`, when given).
 */
function atPanelCommit<T>(read: (panel: HTMLElement) => T, contentTestId?: string): Promise<T> {
  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      const panel = contentTestId
        ? document
            .querySelector(`[data-testid="${contentTestId}"]`)
            ?.closest<HTMLElement>('[data-testid="modal-panel"]')
        : document.querySelector<HTMLElement>('[data-testid="modal-panel"]');
      if (!panel) return;
      observer.disconnect();
      resolve(read(panel));
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

/**
 * Resolves once the Scheduler has a slice waiting in the held queue — i.e. after
 * the deferred open's 0 ms timeout and its microtask have run. Uses real timers
 * only, so it is not itself held.
 */
async function waitForQueuedSlice(): Promise<void> {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    if (modalScheduler.queued() > 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('the Scheduler never queued a slice');
}

/**
 * Opens the modal the deferred way (outside act()) and runs the Scheduler's
 * commit slices until the panel is in the DOM, leaving the passive-effect slice
 * — the one that adds Modal's Escape listener — queued. That is the window a
 * loaded machine reaches by chance; here it is reached on every machine.
 *
 * The window is asserted, not assumed: the panel must be committed and NOT yet
 * settled (the listener is still held). If the commit never reaches the DOM, this
 * throws rather than handing back a window with no panel — otherwise a test that
 * starts here and "does not resolve while held" would pass for the wrong reason
 * (nothing to find), hiding the mutation it is meant to catch (#4680 review P2-1).
 */
async function openAndHoldEffects(props: { autoFocusInside?: boolean } = {}): Promise<HTMLElement> {
  modalScheduler.hold();
  const opener = renderAndOpen(props);
  await waitForQueuedSlice();
  for (let attempt = 0; attempt < 20 && screen.queryByTestId('modal-panel') === null; attempt += 1) {
    if (modalScheduler.queued() === 0) throw new Error('the Scheduler stopped before the panel was committed');
    modalScheduler.pumpOne();
    await modalScheduler.tick();
  }
  const panel = screen.queryByTestId('modal-panel');
  if (panel === null) throw new Error('the panel was never committed while the effects were held');
  if (isModalSettled(panel)) throw new Error('the modal settled while the effects were supposedly still held');
  return opener;
}

/** Release the queue and run everything still held; new slices pass straight through. */
async function releaseAndPump(): Promise<void> {
  modalScheduler.release();
  modalScheduler.pumpAll();
  await modalScheduler.tick();
}

afterEach(async () => {
  // Drained, not dropped (see reset): one tick runs the released slices before
  // RTL unmounts, so a test that failed mid-hold cannot stall the file's loop.
  modalScheduler.reset();
  await modalScheduler.tick();
  onClose.mockClear();
  outerOnClose.mockClear();
});

describe('Modal opened outside act() under load (Issue #4413)', () => {
  it('positive control: waiting for the panel alone loses the Escape — the CI failure', async () => {
    const opener = await openAndHoldEffects();

    // The wait the three earlier fixes kept: it resolves on the DOM alone. The
    // panel is committed, so it returns at once — but Modal's passive slice (the
    // Escape listener) is still held, exactly the window a loaded machine hands
    // control back in.
    await waitFor(() => expect(screen.getByTestId('modal-panel')).toBeInTheDocument());
    expect(modalScheduler.queued()).toBeGreaterThanOrEqual(1);
    expect(document.activeElement).toBe(opener);

    const focusStillOnOpener = document.activeElement === opener;
    fireEvent.keyDown(document, { key: 'Escape' }); // no listener yet — lost for good

    // Release the slice: Modal's effects run and the listener goes up (the scroll
    // lock is its last effect, so `isModalSettled` proves the listener is there).
    // No second Escape is sent, so a handled one would still have closed it.
    await releaseAndPump();
    expect(isModalSettled(screen.getByTestId('modal-panel'))).toBe(true);

    // Well past the exit window: a handled Escape would have unmounted it.
    await new Promise((resolve) => setTimeout(resolve, EXIT_ANIMATION_DURATION_MS * 2));
    expect(focusStillOnOpener).toBe(true); // so "focus is back on the opener" passed vacuously
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('modal-panel')).toHaveAttribute('data-state', 'open');
  });

  it.each([
    ['the focus trap', false],
    ['a child autoFocus (ConfirmDialog)', true],
  ])('is not settled at the commit that inserts the panel (%s)', async (_name, autoFocusInside) => {
    const commit = atPanelCommit((panel) => ({
      inDom: document.body.contains(panel),
      focusInside: panel.contains(document.activeElement),
      settled: isModalSettled(panel),
    }));
    renderAndOpen({ autoFocusInside });
    const seen = await commit;

    expect(seen.inDom).toBe(true);
    // With autoFocus the focus is inside already, before any effect: focus alone is no proof.
    expect(seen.focusInside).toBe(autoFocusInside);
    expect(seen.settled).toBe(false);
  });

  it('waitForModalSettled holds the Escape until Modal listens; focus goes back to the opener', async () => {
    const opener = await openAndHoldEffects();

    // Starts while the passive slice is held: it must not resolve yet.
    const waiting = waitForModalSettled();
    let resolved = false;
    void waiting.then(() => {
      resolved = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resolved).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(modalScheduler.queued()).toBeGreaterThanOrEqual(1);

    // Release it: the listener goes up and the wait resolves to the settled panel.
    await releaseAndPump();
    const panel = await waiting;
    expect(document.activeElement).toBe(panel);
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(document.activeElement).toBe(opener));
    await waitFor(() => expect(screen.queryByTestId('modal-panel')).toBeNull());
  });

  it('waitForModalSettled also covers a modal whose child takes focus itself', async () => {
    await openAndHoldEffects({ autoFocusInside: true });

    // The child's autoFocus put focus inside during the commit; the listener is
    // still held, so the wait must not resolve on that focus alone.
    const waiting = waitForModalSettled({ contentTestId: 'inside' });
    let resolved = false;
    void waiting.then(() => {
      resolved = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resolved).toBe(false);
    expect(modalScheduler.queued()).toBeGreaterThanOrEqual(1);

    await releaseAndPump();
    await waiting;
    expect(document.activeElement).toBe(screen.getByTestId('inside'));
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByTestId('modal-panel')).toBeNull());
  });

  it('negative control: a modal opened inside act() is settled at once and closes as before', async () => {
    const opener = renderAndOpen({ deferred: false });

    expect(isModalSettled(screen.getByTestId('modal-panel'))).toBe(true);
    await waitForModalSettled();
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(document.activeElement).toBe(opener));
    await waitFor(() => expect(screen.queryByTestId('modal-panel')).toBeNull());
  });
});

describe('a modal opened over another one (review of #4413)', () => {
  function renderStackedAndOpenInner(): void {
    render(<StackedHost />);
    // The outer Modal opened inside render's act(), so it is settled already.
    expect(isModalSettled(screen.getByTestId('open-inner').closest('[data-testid="modal-panel"]')!)).toBe(true);
    fireEvent.click(screen.getByTestId('open-inner'));
  }

  it('positive control: the three signals already hold at the inner commit, and an Escape then reaches only the outer one', async () => {
    const commit = atPanelCommit((panel) => {
      const settled = isModalSettled(panel);
      fireEvent.keyDown(document, { key: 'Escape' });
      return settled;
    }, 'inner-confirm');
    renderStackedAndOpenInner();

    // The outer lock and the inner autoFocus make the inner look settled
    // before its own effects ran — the helper before this fix resolved here.
    expect(await commit).toBe(true);
    expect(outerOnClose).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('waitForModalSettled refuses it instead of resolving early', async () => {
    renderStackedAndOpenInner();

    await expect(waitForModalSettled({ contentTestId: 'inner-confirm' })).rejects.toBeInstanceOf(
      ModalSettledAmbiguousError,
    );
    await expect(waitForModalSettled()).rejects.toThrow(/one modal at a time/);
    expect(outerOnClose).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  // Only that the inner listener is there: the outer Modal registered its own
  // listener earlier and hears the same Escape — stacked Modals are not this
  // issue's to change (see the commit body).
  it('the way it points to: settled inside act(), the inner Modal hears the Escape', async () => {
    render(<StackedHost />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('open-inner'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByTestId('inner-confirm')).toHaveFocus();

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

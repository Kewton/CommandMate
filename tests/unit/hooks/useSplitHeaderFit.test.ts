/**
 * Issue #4873 r4: the split title bar gives up its arbitrary operations by
 * their real width, not a fixed container threshold.
 *
 * jsdom has no layout, so the row's width is a model: a 100px fixed content
 * plus the widths of the operation controls that are not display:none. The
 * fake ResizeObserver hands the hook the header width; the harness applies
 * the hook's hidden set as display:none, mirroring TerminalSplitPane.
 *
 * @vitest-environment jsdom
 */

import React, { useEffect, useRef } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';
import {
  useSplitHeaderFit,
  hiddenSplitHeaderOperations,
  SPLIT_HEADER_HIDE_ORDER,
  type SplitHeaderOperation,
} from '@/hooks/useSplitHeaderFit';

const OP_WIDTHS: Record<SplitHeaderOperation, number> = {
  roleRestart: 20,
  note: 30,
  end: 25,
  search: 30,
  maximize: 30,
};
const BASE_WIDTH = 100;

const saved = {
  scroll: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollWidth'),
  client: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth'),
};

let layoutWidth = 300;

function visibleContentWidth(row: HTMLElement): number {
  let total = 0;
  row.querySelectorAll<HTMLElement>('[data-width]').forEach((el) => {
    if (el.style.display === 'none') return;
    total += Number(el.getAttribute('data-width') ?? '0');
  });
  return total;
}

type ResizeCallback = (entries: ResizeObserverEntry[], observer: ResizeObserver) => void;
let resizeCallbacks: ResizeCallback[] = [];
let observedTargets: Element[] = [];
let observerCount = 0;
let disconnectCount = 0;

class FakeResizeObserver {
  private readonly callback: ResizeCallback;
  constructor(callback: ResizeCallback) {
    this.callback = callback;
    resizeCallbacks.push(callback);
    observerCount += 1;
  }
  observe(target: Element): void {
    observedTargets.push(target);
  }
  unobserve(): void {}
  disconnect(): void {
    disconnectCount += 1;
  }
}

function deliverWidth(width: number): void {
  const entry = { contentRect: { width } } as ResizeObserverEntry;
  act(() => {
    resizeCallbacks.forEach((callback) => callback([entry], {} as ResizeObserver));
  });
}

function harness(props: HarnessProps = {}): React.ReactElement {
  return React.createElement(Harness, props);
}

function hiddenOps(): SplitHeaderOperation[] {
  const row = screen.getByTestId('fit-row');
  return Array.from(row.querySelectorAll<HTMLElement>('[data-op]'))
    .filter((el) => el.style.display === 'none')
    .map((el) => el.getAttribute('data-op') as SplitHeaderOperation)
    .sort();
}

interface HarnessProps {
  contentKey?: string;
  enabled?: boolean;
  noteWidth?: number;
  onHidden?: (hiddenCount: number) => void;
  onRender?: () => void;
}

function Harness({
  contentKey = 'k',
  enabled = true,
  noteWidth = OP_WIDTHS.note,
  onHidden,
  onRender,
}: HarnessProps) {
  onRender?.();
  const headerRef = useRef<HTMLDivElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const { hiddenOperations, hiddenCount } = useSplitHeaderFit({
    headerRef,
    rowRef,
    enabled,
    contentKey,
  });

  useEffect(() => {
    onHidden?.(hiddenCount);
  }, [hiddenOperations, hiddenCount, onHidden]);

  if (!enabled) {
    return React.createElement('div', { 'data-testid': 'action-bar' }, 'action bar has no title row');
  }

  return React.createElement(
    'div',
    { ref: headerRef, 'data-testid': 'fit-header' },
    React.createElement(
      'div',
      { ref: rowRef, 'data-testid': 'fit-row' },
      React.createElement('span', { 'data-width': BASE_WIDTH }),
      SPLIT_HEADER_HIDE_ORDER.map((operation) =>
        React.createElement('span', {
          key: operation,
          'data-op': operation,
          'data-width': operation === 'note' ? noteWidth : OP_WIDTHS[operation],
          style: { display: hiddenOperations.has(operation) ? 'none' : 'inline-flex' },
        }),
      ),
    ),
  );
}

beforeEach(() => {
  layoutWidth = 300;
  resizeCallbacks = [];
  observedTargets = [];
  observerCount = 0;
  disconnectCount = 0;
  Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.getAttribute('data-testid') !== 'fit-row') return 0;
      if (layoutWidth === 0) return 0;
      return Math.max(visibleContentWidth(this), layoutWidth);
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.getAttribute('data-testid') !== 'fit-row') return 0;
      return layoutWidth;
    },
  });
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});

afterEach(() => {
  cleanup();
  if (saved.scroll) Object.defineProperty(HTMLElement.prototype, 'scrollWidth', saved.scroll);
  if (saved.client) Object.defineProperty(HTMLElement.prototype, 'clientWidth', saved.client);
  vi.unstubAllGlobals();
});

describe('[#4873 r4] useSplitHeaderFit', () => {
  it('hides every arbitrary operation until the first measurement, then reveals what fits', () => {
    layoutWidth = 300;
    render(harness());

    // First render, before ResizeObserver delivered: safe all-hidden state.
    expect(hiddenOps()).toEqual([...SPLIT_HEADER_HIDE_ORDER].sort());
    expect(observerCount).toBe(1);
    expect(observedTargets).toContain(screen.getByTestId('fit-header'));

    // At 300px the 235px row fits: every operation is shown.
    deliverWidth(300);
    expect(hiddenOps()).toEqual([]);
  });

  it('gives operations up in priority order: role restart → note → End × → search → maximize', () => {
    layoutWidth = 190;
    render(harness());
    deliverWidth(190);
    // 190px fits only after hiding role restarts (20) and note (30): 235-50=185.
    expect(hiddenOps()).toEqual(['note', 'roleRestart'].sort());

    act(() => {
      layoutWidth = 170;
    });
    deliverWidth(170);
    // Still needs End × hidden (25): 235-75=160 <= 170.
    expect(hiddenOps()).toEqual(['end', 'note', 'roleRestart'].sort());

    act(() => {
      layoutWidth = 140;
    });
    deliverWidth(140);
    // Search gives way next (30): 235-105=130 <= 140.
    expect(hiddenOps()).toEqual(['end', 'note', 'roleRestart', 'search'].sort());

    act(() => {
      layoutWidth = 100;
    });
    deliverWidth(100);
    // Maximize is last: everything hidden leaves the 100px fixed content.
    expect(hiddenOps()).toEqual([...SPLIT_HEADER_HIDE_ORDER].sort());
  });

  it('settles without oscillation at the 1px fold (state changes once per width step)', () => {
    layoutWidth = 235;
    const changes: number[] = [];
    render(harness({ onHidden: (count) => changes.push(count) }));
    deliverWidth(235);
    expect(hiddenOps()).toEqual([]);
    changes.length = 0;

    act(() => {
      layoutWidth = 234;
    });
    deliverWidth(234);
    act(() => {
      layoutWidth = 235;
    });
    deliverWidth(235);
    act(() => {
      layoutWidth = 234;
    });
    deliverWidth(234);
    // Each 1px move crosses the fold once: visible ↔ role restart hidden.
    expect(changes).toEqual([1, 0, 1]);
    expect(hiddenOps()).toEqual(['roleRestart']);

    // Re-delivering the same width does not flip the state again.
    changes.length = 0;
    deliverWidth(234);
    expect(changes).toEqual([]);
    expect(hiddenOps()).toEqual(['roleRestart']);
  });

  it('re-measures when content changes at the same width (longer note / stale-like growth)', () => {
    layoutWidth = 250;
    const { rerender } = render(harness({ contentKey: 'k1', noteWidth: 30 }));
    deliverWidth(250);
    expect(hiddenOps()).toEqual([]);

    // The note grows while the width stays 250px: total 285px must hide
    // role restart (20) and note (80): 285-100=185.
    rerender(harness({ contentKey: 'k2', noteWidth: 80 }));
    expect(hiddenOps()).toEqual(['note', 'roleRestart'].sort());
  });

  it('leaves the action bar untouched (enabled=false negative control)', () => {
    render(harness({ enabled: false }));
    expect(screen.getByTestId('action-bar')).toBeInTheDocument();
    expect(observerCount).toBe(0);
  });

  it('T11: brings hidden operations back when content shrinks at the same width', () => {
    layoutWidth = 250;
    const { rerender } = render(harness({ contentKey: 'k1', noteWidth: 30 }));
    deliverWidth(250);
    expect(hiddenOps()).toEqual([]);

    rerender(harness({ contentKey: 'k2', noteWidth: 80 }));
    expect(hiddenOps()).toEqual(['note', 'roleRestart'].sort());

    rerender(harness({ contentKey: 'k3', noteWidth: 30 }));
    expect(hiddenOps()).toEqual([]);
  });

  it('T11: works narrow → wide → narrow', () => {
    layoutWidth = 190;
    render(harness());
    deliverWidth(190);
    expect(hiddenOps()).toEqual(['note', 'roleRestart'].sort());

    act(() => {
      layoutWidth = 235;
    });
    deliverWidth(235);
    expect(hiddenOps()).toEqual([]);

    act(() => {
      layoutWidth = 190;
    });
    deliverWidth(190);
    expect(hiddenOps()).toEqual(['note', 'roleRestart'].sort());
  });

  it('T11: a failed reveal tries 2 → 1 → 2 and settles at 2', () => {
    layoutWidth = 190;
    const changes: number[] = [];
    render(harness({ onHidden: (count) => changes.push(count) }));
    deliverWidth(190);
    expect(hiddenOps()).toEqual(['note', 'roleRestart'].sort());
    changes.length = 0;

    act(() => {
      layoutWidth = 200;
    });
    deliverWidth(200);
    // 200px fits hidden=2 (185px), but trying hidden=1 shows the note
    // (215px) and overflows; the guarded search settles back at 2.
    expect(hiddenOps()).toEqual(['note', 'roleRestart'].sort());
    expect(changes).toEqual([1, 2]);
  });

  it('T11: unmount disconnects ResizeObserver and MutationObserver and removes the font listener', () => {
    const listeners = new Set<unknown>();
    const fakeFonts = {
      addEventListener: vi.fn((type: string, listener: unknown) => {
        if (type === 'loadingdone') listeners.add(listener);
      }),
      removeEventListener: vi.fn((type: string, listener: unknown) => {
        if (type === 'loadingdone') listeners.delete(listener);
      }),
      ready: Promise.resolve(),
    };
    const descriptor = Object.getOwnPropertyDescriptor(document, 'fonts');
    Object.defineProperty(document, 'fonts', { configurable: true, value: fakeFonts });
    const moDisconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
    try {
      const { unmount } = render(harness());
      expect(fakeFonts.addEventListener).toHaveBeenCalledWith('loadingdone', expect.any(Function));
      expect(listeners.size).toBe(1);
      unmount();
      expect(disconnectCount).toBe(1);
      expect(moDisconnect).toHaveBeenCalled();
      expect(fakeFonts.removeEventListener).toHaveBeenCalledWith('loadingdone', expect.any(Function));
      expect(listeners.size).toBe(0);
    } finally {
      if (descriptor) Object.defineProperty(document, 'fonts', descriptor);
      else delete (document as unknown as { fonts?: unknown }).fonts;
      moDisconnect.mockRestore();
    }
  });

  it('T11: a zero-width header is unmeasured and hides every operation again', () => {
    layoutWidth = 190;
    render(harness());
    deliverWidth(190);
    expect(hiddenOps()).toEqual(['note', 'roleRestart'].sort());

    act(() => {
      layoutWidth = 0;
    });
    deliverWidth(0);
    expect(hiddenOps()).toEqual([...SPLIT_HEADER_HIDE_ORDER].sort());
  });

  it('T11: enabled true → false → true resets and measures again', () => {
    layoutWidth = 190;
    const { rerender } = render(harness({ enabled: true }));
    deliverWidth(190);
    expect(hiddenOps()).toEqual(['note', 'roleRestart'].sort());

    rerender(harness({ enabled: false }));
    expect(screen.getByTestId('action-bar')).toBeInTheDocument();

    rerender(harness({ enabled: true }));
    expect(hiddenOps()).toEqual([...SPLIT_HEADER_HIDE_ORDER].sort());
    deliverWidth(190);
    expect(hiddenOps()).toEqual(['note', 'roleRestart'].sort());
  });

  it('T11: narrowing does not attempt reveals (render count for one width decrease)', () => {
    layoutWidth = 235;
    let renders = 0;
    render(harness({ onRender: () => { renders += 1; } }));
    deliverWidth(235);
    expect(hiddenOps()).toEqual([]);
    renders = 0;

    act(() => {
      layoutWidth = 190;
    });
    deliverWidth(190);
    expect(hiddenOps()).toEqual(['note', 'roleRestart'].sort());
    expect(renders, `renders for narrowing 235→190px`).toBeLessThanOrEqual(2);
  });

  it('exposes the hide order and count helper', () => {
    expect(SPLIT_HEADER_HIDE_ORDER).toEqual([
      'roleRestart',
      'note',
      'end',
      'search',
      'maximize',
    ]);
    expect([...hiddenSplitHeaderOperations(0)]).toEqual([]);
    expect([...hiddenSplitHeaderOperations(2)]).toEqual(['roleRestart', 'note']);
    expect([...hiddenSplitHeaderOperations(99)]).toEqual([...SPLIT_HEADER_HIDE_ORDER]);
  });
});

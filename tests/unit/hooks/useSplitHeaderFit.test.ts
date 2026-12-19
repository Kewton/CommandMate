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
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';
import {
  useSplitHeaderFit,
  hiddenSplitHeaderOperations,
  SPLIT_HEADER_HIDE_ORDER,
  type SplitHeaderOperation,
} from '@/hooks/useSplitHeaderFit';

// U7 counts the hook's synchronous React commits (flushSync calls), not
// whether React happened to batch a normal update on its own.
const flushSyncSpy = vi.hoisted(() => ({ calls: 0 }));
vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return {
    ...actual,
    flushSync: (callback: () => void) => {
      flushSyncSpy.calls += 1;
      return actual.flushSync(callback);
    },
  };
});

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
const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;

let layoutWidth = 300;
/** r7 V1-V3: simulated glyph width so a font or DOM-only change moves content. */
const DYNAMIC_CHAR_WIDTH = 5;
let fontWidthScale = 1;

function visibleContentWidth(row: HTMLElement): number {
  let total = 0;
  row.querySelectorAll<HTMLElement>('[data-width]').forEach((el) => {
    if (el.style.display === 'none') return;
    total += Number(el.getAttribute('data-width') ?? '0');
  });
  // A floor-bearing chip's box is at least its inline min-width (the stale
  // min-width bug makes a short chip keep occupying 48px).
  row.querySelectorAll<HTMLElement>('[data-whole]').forEach((el) => {
    if (el.style.display === 'none') return;
    const whole = Number(el.getAttribute('data-whole') ?? '0');
    const minWidth = Number.parseFloat(el.style.minWidth) || 0;
    total += Math.max(whole, minWidth);
  });
  row.querySelectorAll<HTMLElement>('[data-dynamic-width]').forEach((el) => {
    if (el.style.display === 'none') return;
    const text = el.textContent ?? '';
    total += text.length * DYNAMIC_CHAR_WIDTH * fontWidthScale;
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
  /** Whole (scrollWidth-shaped) content width of a floor-bearing chip. */
  modelWhole?: number;
  usageWhole?: number;
  modelText?: string;
  usageText?: string;
  readableFloorPx?: number;
  /** r7 V1-V3: a shrinkable/growable content span driven by font or DOM only. */
  dynamicText?: string;
}

function Harness({
  contentKey = 'k',
  enabled = true,
  noteWidth = OP_WIDTHS.note,
  onHidden,
  onRender,
  modelWhole,
  usageWhole,
  modelText = 'model',
  usageText = 'usage',
  readableFloorPx,
  dynamicText,
}: HarnessProps) {
  onRender?.();
  const headerRef = useRef<HTMLDivElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const { hiddenOperations, hiddenCount } = useSplitHeaderFit({
    headerRef,
    rowRef,
    enabled,
    contentKey,
    readableFloorPx,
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
      modelWhole === undefined
        ? null
        : React.createElement(
            'span',
            {
              'data-testid': 'split-agent-model-0',
              'data-whole': modelWhole,
              className: 'truncate',
            },
            modelText,
          ),
      usageWhole === undefined
        ? null
        : React.createElement(
            'span',
            {
              'data-testid': 'split-agent-usage-0',
              'data-whole': usageWhole,
              className: 'truncate',
            },
            usageText,
          ),
      dynamicText === undefined
        ? null
        : React.createElement(
            'span',
            { 'data-dynamic-width': 'true', 'data-testid': 'dynamic-content' },
            dynamicText,
          ),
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
  fontWidthScale = 1;
  resizeCallbacks = [];
  observedTargets = [];
  observerCount = 0;
  disconnectCount = 0;
  flushSyncSpy.calls = 0;
  Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute('data-whole')) {
        const whole = Number(this.getAttribute('data-whole') ?? '0');
        const minWidth = Number.parseFloat(this.style.minWidth) || 0;
        return Math.max(whole, minWidth);
      }
      if (this.hasAttribute('data-layout-width')) {
        const width = Number(this.getAttribute('data-layout-width') ?? '0');
        if (width === 0) return 0;
        return Math.max(visibleContentWidth(this), width);
      }
      if (this.getAttribute('data-testid') !== 'fit-row') return 0;
      if (layoutWidth === 0) return 0;
      return Math.max(visibleContentWidth(this), layoutWidth);
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute('data-layout-width')) {
        return Number(this.getAttribute('data-layout-width') ?? '0');
      }
      if (this.getAttribute('data-testid') !== 'fit-row') return 0;
      return layoutWidth;
    },
  });
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement): DOMRect {
    if (this.hasAttribute('data-whole')) {
      const whole = Number(this.getAttribute('data-whole') ?? '0');
      const minWidth = Number.parseFloat(this.style.minWidth) || 0;
      const width = Math.max(whole, minWidth);
      return {
        width,
        height: 10,
        top: 0,
        left: 0,
        right: width,
        bottom: 10,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    }
    return originalGetBoundingClientRect.call(this);
  };
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});

afterEach(() => {
  cleanup();
  if (saved.scroll) Object.defineProperty(HTMLElement.prototype, 'scrollWidth', saved.scroll);
  if (saved.client) Object.defineProperty(HTMLElement.prototype, 'clientWidth', saved.client);
  HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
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

function FourPaneHarness(): React.ReactElement {
  return React.createElement(
    'div',
    null,
    [0, 1, 2, 3].map((pane) =>
      React.createElement(FourPanePane, { key: pane, pane }),
    ),
  );
}

function FourPanePane({ pane }: { pane: number }): React.ReactElement {
  const headerRef = useRef<HTMLDivElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const { hiddenOperations } = useSplitHeaderFit({
    headerRef,
    rowRef,
    enabled: true,
    contentKey: 'k',
  });
  return React.createElement(
    'div',
    { ref: headerRef, 'data-testid': `fit-header-${pane}` },
    React.createElement(
      'div',
      {
        ref: rowRef,
        'data-testid': `fit-row-${pane}`,
        'data-layout-width': '235',
      },
      React.createElement('span', { 'data-width': BASE_WIDTH }),
      SPLIT_HEADER_HIDE_ORDER.map((operation) =>
        React.createElement('span', {
          key: operation,
          'data-op': operation,
          'data-width': OP_WIDTHS[operation],
          style: { display: hiddenOperations.has(operation) ? 'none' : 'inline-flex' },
        }),
      ),
    ),
  );
}

interface FloorWrite {
  file: string;
  line: number;
  fn: ts.Node;
  fnLabel: string;
  sourceFile: ts.SourceFile;
}

function enclosingFunction(node: ts.Node): ts.Node | null {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (
      ts.isFunctionDeclaration(current) ||
      ts.isFunctionExpression(current) ||
      ts.isArrowFunction(current) ||
      ts.isMethodDeclaration(current)
    ) {
      return current;
    }
    current = current.parent;
  }
  return null;
}

function functionLabel(fn: ts.Node, sourceFile: ts.SourceFile): string {
  if (ts.isFunctionDeclaration(fn) && fn.name) return fn.name.text;
  if (ts.isFunctionExpression(fn) && fn.name) return fn.name.text;
  if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
    const parent = fn.parent;
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
      return parent.name.text;
    }
  }
  const line = sourceFile.getLineAndCharacterOfPosition(fn.getStart(sourceFile)).line + 1;
  return `<anonymous@${line}>`;
}

/**
 * U4 (r6): the readable-floor measurement has one writer and its callers
 * match the four floor-bearing parts (name, model, usage, note).
 *
 * Counting method (source read, not runtime): parse the two source files that
 * can touch the title-bar DOM (useSplitHeaderFit.ts and TerminalSplitPane.tsx)
 * with the TypeScript AST, ignore comments/strings, and collect every
 * imperative write of the floor mark (`setAttribute('data-fit-min-width' |
 * FIT_MIN_WIDTH_ATTR, ...)`) and every `style.minWidth = ...` assignment. The
 * static JSX `[FIT_MIN_WIDTH_ATTR]` prop of the lone-split action bar (#3615)
 * is not an imperative floor writer. Each write's nearest enclosing function
 * is recorded: exactly one function may contain writes, that function must
 * measure (`scrollWidth`), and its identifier must be called exactly four
 * times across the two files.
 */
describe('[#4873 r6] readable floor measurement (INV-F\')', () => {
  function collectFloorWrites(): { writes: FloorWrite[]; files: Map<string, ts.SourceFile> } {
    const files = new Map<string, ts.SourceFile>();
    const writes: FloorWrite[] = [];
    for (const relative of [
      'src/hooks/useSplitHeaderFit.ts',
      'src/components/worktree/TerminalSplitPane.tsx',
    ]) {
      const sourceText = readFileSync(resolve(process.cwd(), relative), 'utf8');
      const sourceFile = ts.createSourceFile(
        relative,
        sourceText,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TSX,
      );
      files.set(relative, sourceFile);
      const visit = (node: ts.Node): void => {
        let isWrite = false;
        if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          node.left.getText(sourceFile).replace(/\s+/g, '').endsWith('.style.minWidth')
        ) {
          isWrite = true;
        }
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'setAttribute'
        ) {
          const first = node.arguments[0];
          if (
            first &&
            ((ts.isStringLiteral(first) && first.text === 'data-fit-min-width') ||
              (ts.isIdentifier(first) && first.text === 'FIT_MIN_WIDTH_ATTR'))
          ) {
            isWrite = true;
          }
        }
        if (isWrite) {
          const fn = enclosingFunction(node);
          if (fn) {
            const line =
              sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
            writes.push({
              file: relative,
              line,
              fn,
              fnLabel: functionLabel(fn, sourceFile),
              sourceFile,
            });
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }
    return { writes, files };
  }

  it('U4: one measurement writer function, called once per floor-bearing part (4)', () => {
    const { writes, files } = collectFloorWrites();
    const details = writes.map((w) => `${w.file}:${w.line} in ${w.fnLabel}`);
    expect(writes.length, `floor write sites: ${details.join('; ')}`).toBeGreaterThan(0);
    const writerFns = Array.from(new Set(writes.map((w) => w.fn)));
    expect(
      writerFns.length,
      `floor writers must be one function, found: ${Array.from(new Set(writes.map((w) => w.fnLabel))).join(', ')}`,
    ).toBe(1);

    const writer = writerFns[0];
    const writerSource = writes.find((w) => w.fn === writer)!.sourceFile;
    const writerName = functionLabel(writer, writerSource);
    expect(
      writerSource.getFullText().includes('scrollWidth'),
      'the single floor writer must be the measurement function',
    ).toBe(true);
    expect(writer.getText(writerSource)).toContain('scrollWidth');

    let calls = 0;
    for (const sourceFile of files.values()) {
      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === writerName
        ) {
          calls += 1;
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }
    expect(
      calls,
      `calls to ${writerName} must equal the four floor-bearing parts (name, model, usage, note)`,
    ).toBe(4);
  });

  it('U1: a long → short model returns the chip min-width and floor to the short whole width and hides nothing at a roomy width', async () => {
    layoutWidth = 260;
    const { rerender } = render(
      harness({
        contentKey: 'model-long',
        modelWhole: 100,
        modelText: 'very-long-model-id',
        readableFloorPx: 48,
      }),
    );
    deliverWidth(260);
    const chip = screen.getByTestId('split-agent-model-0');
    expect(chip.style.minWidth).toBe('48px');
    expect(chip.getAttribute('data-fit-min-width')).toBe('48');

    rerender(
      harness({
        contentKey: 'model-short',
        modelWhole: 20,
        modelText: 'o',
        readableFloorPx: 48,
      }),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(chip.style.minWidth).toBe('20px');
    expect(chip.getAttribute('data-fit-min-width')).toBe('20');
    expect(chip.style.whiteSpace).toBe('');
    expect(chip.style.overflowWrap).toBe('');
    expect(hiddenOps()).toEqual([]);
  });

  it('U2: a long → short usage returns the chip min-width and floor to the short whole width and hides nothing at a roomy width', async () => {
    layoutWidth = 260;
    const { rerender } = render(
      harness({
        contentKey: 'usage-long',
        usageWhole: 70,
        usageText: '1.2M tok',
        readableFloorPx: 48,
      }),
    );
    deliverWidth(260);
    const chip = screen.getByTestId('split-agent-usage-0');
    expect(chip.style.minWidth).toBe('48px');
    expect(chip.getAttribute('data-fit-min-width')).toBe('48');

    rerender(
      harness({
        contentKey: 'usage-short',
        usageWhole: 17,
        usageText: '45k',
        readableFloorPx: 48,
      }),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(chip.style.minWidth).toBe('17px');
    expect(chip.getAttribute('data-fit-min-width')).toBe('17');
    expect(chip.style.whiteSpace).toBe('');
    expect(chip.style.overflowWrap).toBe('');
    expect(hiddenOps()).toEqual([]);
  });

  it('U5: widening 1px at a time does not retry the failed reveal before the needed width', () => {
    layoutWidth = 190;
    let renders = 0;
    render(harness({ onRender: () => { renders += 1; } }));
    deliverWidth(190);
    expect(hiddenOps()).toEqual(['note', 'roleRestart'].sort());
    renders = 0;

    for (let width = 191; width <= 210; width += 1) {
      layoutWidth = width;
      deliverWidth(width);
    }
    expect(hiddenOps()).toEqual(['note', 'roleRestart'].sort());
    // Twenty 1px steps need at most one width render each. A reveal attempt
    // that fails adds two more renders (try + hide back); 191..210 is below
    // the 215px width the note needs to be shown.
    expect(
      renders,
      `renders while widening 191..210px after a failed reveal at 190px`,
    ).toBeLessThanOrEqual(20);
  });

  it('U6: a MutationObserver change with the same scrollWidth and floor state renders 0 times', async () => {
    layoutWidth = 235;
    let renders = 0;
    render(harness({ onRender: () => { renders += 1; } }));
    deliverWidth(235);
    expect(hiddenOps()).toEqual([]);
    renders = 0;

    const row = screen.getByTestId('fit-row');
    await act(async () => {
      const pulse = document.createElement('span');
      pulse.setAttribute('data-width', '0');
      pulse.textContent = 'pulse';
      row.appendChild(pulse);
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      renders,
      'renders for a MutationObserver change with unchanged scrollWidth and floors',
    ).toBe(0);
  });

  it('U7: four headers changing width in the same frame flush synchronously once', async () => {
    render(React.createElement(FourPaneHarness));
    // Initial widths: all four settle at 235px (everything fits).
    deliverWidth(235);
    expect(resizeCallbacks).toHaveLength(4);
    flushSyncSpy.calls = 0;

    const rows = [0, 1, 2, 3].map((pane) => screen.getByTestId(`fit-row-${pane}`));
    await act(async () => {
      rows.forEach((row) => row.setAttribute('data-layout-width', '190'));
      resizeCallbacks.forEach((callback) => {
        callback([{ contentRect: { width: 190 } } as ResizeObserverEntry], {} as ResizeObserver);
      });
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(
      flushSyncSpy.calls,
      'flushSync calls for four panes resized in the same frame (expected one batched commit)',
    ).toBe(1);
  });
});

/**
 * Issue #4873 r7 (review close2 disposition): font-only and DOM-only shrinks
 * must reopen hidden operations even when contentKey and width do not change.
 * The load optimisations (failed-width memory, same-snapshot MO skip, pane
 * batching) and U5-U7 were split out to #4892; here correctness only.
 */
describe('[#4873 r7] font-only and DOM-only content changes', () => {
  function fontEnvironment() {
    const listeners = new Set<() => void>();
    const descriptor = Object.getOwnPropertyDescriptor(document, 'fonts');
    const fakeFonts = {
      addEventListener: vi.fn((type: string, listener: unknown) => {
        if (type === 'loadingdone' && typeof listener === 'function') {
          listeners.add(listener as () => void);
        }
      }),
      removeEventListener: vi.fn((type: string, listener: unknown) => {
        if (type === 'loadingdone' && typeof listener === 'function') {
          listeners.delete(listener as () => void);
        }
      }),
      ready: new Promise<void>(() => undefined),
    };
    Object.defineProperty(document, 'fonts', { configurable: true, value: fakeFonts });
    return {
      listeners,
      restore: () => {
        if (descriptor) Object.defineProperty(document, 'fonts', descriptor);
        else delete (document as unknown as { fonts?: unknown }).fonts;
      },
    };
  }

  it('V1: a font-only shrink (fonts.ready / loadingdone) restores hidden operations at the same width and contentKey', async () => {
    // 220px fits hidden=3 (100 base + 50 dynamic + 60 search/max = 210);
    // shrinking the 50px dynamic text by font brings end -> note -> roleRestart
    // back until only roleRestart remains hidden.
    layoutWidth = 220;
    const fonts = fontEnvironment();
    try {
      render(harness({ contentKey: 'font-k', dynamicText: 'abcdefghij' }));
      deliverWidth(220);
      expect(hiddenOps()).toEqual(['end', 'note', 'roleRestart'].sort());

      fontWidthScale = 0;
      await act(async () => {
        fonts.listeners.forEach((listener) => listener());
        await Promise.resolve();
      });
      expect(hiddenOps()).toEqual(['roleRestart']);
    } finally {
      fonts.restore();
    }
  });

  it('V2: a DOM-only shrink of a child text restores hidden operations at the same width and contentKey', async () => {
    layoutWidth = 220;
    render(harness({ contentKey: 'dom-k', dynamicText: 'abcdefghij' }));
    deliverWidth(220);
    expect(hiddenOps()).toEqual(['end', 'note', 'roleRestart'].sort());

    const dynamic = screen.getByTestId('dynamic-content');
    await act(async () => {
      dynamic.textContent = '';
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(hiddenOps()).toEqual(['roleRestart']);
  });

  it('V3 control: the same DOM path growing content hides again', async () => {
    layoutWidth = 220;
    render(harness({ contentKey: 'dom-grow', dynamicText: '' }));
    deliverWidth(220);
    expect(hiddenOps()).toEqual(['roleRestart']);

    const dynamic = screen.getByTestId('dynamic-content');
    await act(async () => {
      dynamic.textContent = 'abcdefghij';
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(hiddenOps()).toEqual(['end', 'note', 'roleRestart'].sort());
  });
});


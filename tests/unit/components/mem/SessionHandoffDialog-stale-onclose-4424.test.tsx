/**
 * Issue #4424 item 2 — the dialog's `onClose` after an await.
 *
 * I1: when the dialog closes, the `onClose` it calls is the one of the render it is showing at that
 * moment — the last committed props — not the one captured when the close began. I1': the props of a
 * render that is never committed (a transition that suspends) are never called. I2: once another
 * opening began (another token), nothing is closed. I3: a rule that blocks keeps it open and says
 * why, and is asked under the deciding path's own name. I4: a registration no longer current
 * (another page, or the host's inert pair `NO_CLOSE` + registration `null`) closes nothing after the
 * await.
 *
 * The dialog is drawn directly (inside a `Suspense` with a probe that records each render and
 * commit of the props it is handed) and its props are replaced with `rerender`. `cancel-answer` (the
 * cancel is answered) and `plain-stop-done` (the plain stop's end) both decide the close after an
 * await; the person's own `close` decides synchronously and is kept as its own negative control below.
 *
 * The table is written through the mouth `defineTableTest` (`tests/helpers/table-test.ts`); the
 * expectation is the independent reference implementation
 * `./SessionHandoffDialog-stale-onclose-4424.oracle.ts`, never read from the product. The rule
 * (`closeHandoffOpening`) is wrapped: it records the path it is asked under, and for `rule=block` it
 * answers `unknown` (a decide being sent or unknown) instead of closing — no start of a decide can be
 * made while a cancel or a stop is awaited, so the block is injected at the rule.
 *
 * Axes (2 × 4 × 3 × 2 × 3 × 2 = 288; 230 excluded with reasons; 58 rows):
 * - `path`: `cancel-answer` | `plain-stop-done`.
 * - `held`: what happened while the answer was awaited — `none` | `new-onclose` (same opening and
 *   registration, the parent handed another `onClose`) | `new-opening` | `reopened` (another token).
 * - `registration`: when the answer arrives — `current` | `replaced` (another page registered; the
 *   dialog rerendered with its `onClose` and registration) | `null` (the page unregistered; the dialog
 *   rerendered with the host's `NO_CLOSE` and registration `null`).
 * - `rule`: what the close rule answers — `pass` | `block`.
 * - `order`: the rerender handing the new `onClose` — `commit` (committed, then the answer) |
 *   `same-act` (rerender and answer in one act: the continuation runs before the commit) |
 *   `uncommitted` (a transition that suspends: rendered, never committed).
 * - `start`: the props the close began with — `orig` (the page's own, registered) | `inert` (the host's pair).
 *
 * Observed per row: calls of each of the three `onClose`s, whether the shown opening ended closed or
 * keeps the plain stop's "stopped", which answer ran, the notice text, the paths the rule was asked
 * under. In-row positive controls: the held answer ran exactly once and anything closed after it; the
 * order of the probe's render / commit against the rule's being asked is the one the row names.
 *
 * @vitest-environment jsdom
 */
import React, { Suspense, startTransition, use, useLayoutEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const rule = vi.hoisted(() => ({ block: false, asked: [] as string[], onAsk: (): void => undefined }));

vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('ja');
});
vi.mock('@/lib/handoff/close-rule', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff/close-rule')>();
  return {
    ...actual,
    closeHandoffOpening: (token: Parameters<typeof actual.closeHandoffOpening>[0], path: Parameters<typeof actual.closeHandoffOpening>[1]) => {
      // Another opening: `stale`, the rule itself is not asked.
      if (actual.handoffStoreSnapshot().opening?.token !== token) return actual.closeHandoffOpening(token, path);
      rule.asked.push(path);
      rule.onAsk();
      if (rule.block) return 'unknown' as const;
      return actual.closeHandoffOpening(token, path);
    },
  };
});

import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import {
  staleOnCloseOracle,
  type StaleHeld,
  type StaleOrder,
  type StalePath,
  type StaleRegistration,
  type StaleRule,
  type StaleSeen,
  type StaleStart,
} from './SessionHandoffDialog-stale-onclose-4424.oracle';
import { SessionHandoffDialog } from '@/components/mem/SessionHandoffDialog';
import {
  beginHandoffOpening,
  handoffStoreSnapshot,
  noteHandoffHidden,
  patchHandoffOpening,
  resetHandoffStoreForTests,
  type HandoffOpening,
} from '@/lib/handoff/close-rule';
import {
  registerHandoffPage,
  resetHandoffRegistryForTests,
  unregisterHandoffPage,
  type HandoffPageRegistration,
} from '@/lib/handoff/page-registration';
import type { HandoffReadResponse, HandoffRequestView } from '@/lib/handoff/types';

const A = 'wt-1';
const TARGET = { cliToolId: 'claude', instanceId: 'claude', label: 'Claude' };

const PATHS: readonly StalePath[] = ['cancel-answer', 'plain-stop-done'];
const HELDS: readonly StaleHeld[] = ['none', 'new-onclose', 'new-opening', 'reopened'];
const REGISTRATIONS: readonly StaleRegistration[] = ['current', 'replaced', 'null'];
const RULES: readonly StaleRule[] = ['pass', 'block'];
const ORDERS: readonly StaleOrder[] = ['commit', 'same-act', 'uncommitted'];
const STARTS: readonly StaleStart[] = ['orig', 'inert'];

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function requestView(state: HandoffRequestView['state']): HandoffRequestView {
  return {
    id: 'r1',
    worktreeId: A,
    instanceId: 'claude',
    cliToolId: 'claude',
    branch: 'feat/x',
    detached: false,
    state,
    sendState: 'sent',
    endForced: false,
    endToken: null,
    outcome: null,
    outcomeReason: null,
    agentDeadlineAt: '2026-11-10T00:05:00.000Z',
    extensions: 0,
    expiresAt: '2026-11-10T01:00:00.000Z',
    agentDoneAt: '2026-11-10T00:01:00.000Z',
    endedAt: null,
    agentTimedOut: false,
    version: 3,
  };
}

const readView = (state: HandoffRequestView['state']): HandoffReadResponse => ({
  ok: true,
  request: requestView(state),
  proposals: [],
  direct: [],
});

/** The order things happened, for the injection and the order assertions. */
let events: string[];
/** Resolves the held `/cancel`; set once the request is in hand. */
let releaseCancel: (() => void) | null;

/** Seeds the opening the dialog will show (already made: the create is not asked again). */
function seedOpening(kind: 'cancel' | 'plain' | 'ended'): HandoffOpening {
  const opening = beginHandoffOpening(A, TARGET);
  if (kind === 'plain') {
    patchHandoffOpening(opening.token, { created: 'done', plainOnly: 'the session changed' });
    return opening;
  }
  patchHandoffOpening(opening.token, {
    created: 'done',
    view: readView(kind === 'ended' ? 'ended' : 'reviewing'),
    text: 'the request text',
  });
  return opening;
}

beforeEach(() => {
  resetHandoffStoreForTests();
  resetHandoffRegistryForTests();
  events = [];
  releaseCancel = null;
  rule.block = false;
  rule.asked = [];
  rule.onAsk = () => {
    events.push('rule:asked');
  };
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input).replace(/^\/api\/worktrees\/wt-1/, '');
    if (path === '/mem/handoff/requests/r1/cancel') {
      events.push('cancel:start');
      await new Promise<void>((resolve) => {
        releaseCancel = resolve;
      });
      events.push('cancel:end');
      return json(200, readView('cancelled'));
    }
    return json(404, {});
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  resetHandoffStoreForTests();
  resetHandoffRegistryForTests();
  vi.restoreAllMocks();
});

const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));

/** Never resolves: a transition that renders this never commits. */
const NEVER = new Promise<never>(() => undefined);
function Suspender(): null {
  use(NEVER);
  return null;
}

/** Records each render and each commit of the props it is handed (by label). */
function Probe({ label }: { label: string }): null {
  events.push(`render:${label}`);
  useLayoutEffect(() => {
    events.push(`commit:${label}`);
  }, [label]);
  return null;
}

/** One row: press the path's closing operation, hold its answer, let the axes happen, answer it. */
async function runRow(row: TableRow): Promise<StaleSeen> {
  const path = row.path as StalePath;
  const held = row.held as StaleHeld;
  const registration = row.registration as StaleRegistration;
  const order = row.order as StaleOrder;
  const start = row.start as StaleStart;
  const opened = seedOpening(path === 'cancel-answer' ? 'cancel' : 'plain');
  const oldClose = vi.fn(() => {
    events.push('close:old');
  });
  const nextClose = vi.fn(() => {
    events.push('close:next');
  });
  const inertClose = vi.fn(() => {
    events.push('close:inert');
  });
  let releaseStop: (() => void) | null = null;
  const onStop = vi.fn(async () => {
    events.push('stop:start');
    await new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    events.push('stop:end');
    return 'stopped' as const;
  });
  const labelOf = (onClose: () => void) => (onClose === oldClose ? 'old' : onClose === nextClose ? 'next' : 'inert');
  const frame = (onClose: () => void, reg: HandoffPageRegistration | null, suspend = false) => (
    <Suspense fallback={null}>
      <Probe label={labelOf(onClose)} />
      <SessionHandoffDialog isOpen worktreeId={A} target={TARGET} onClose={onClose} onStop={onStop} registration={reg} />
      {suspend ? <Suspender /> : null}
    </Suspense>
  );

  const page = start === 'orig' ? registerHandoffPage(A) : null;
  const ui = render(frame(start === 'orig' ? oldClose : inertClose, page));
  await screen.findByTestId('handoff-dialog');
  fireEvent.click(screen.getByTestId(path === 'cancel-answer' ? 'handoff-cancel' : 'handoff-plain-stop'));
  const held1 = () => (path === 'cancel-answer' ? releaseCancel : releaseStop);
  if (start === 'inert') {
    // Nothing starts under the inert pair: the press sent nothing to hold.
    await settle();
    expect(held1()).toBeNull();
  } else {
    await waitFor(() => expect(held1()).not.toBeNull());
  }

  // While the answer is awaited: the registration, the opening, the rule, a rerender.
  const nextOnClose = registration === 'null' ? inertClose : registration === 'replaced' || held === 'new-onclose' ? nextClose : null;
  let nextReg: HandoffPageRegistration | null = page;
  await act(async () => {
    if (registration === 'replaced') nextReg = registerHandoffPage(A);
    if (registration === 'null' && page !== null) {
      unregisterHandoffPage(page);
      nextReg = null;
    }
    if (held === 'new-opening') {
      const next = beginHandoffOpening(A, TARGET);
      patchHandoffOpening(next.token, { created: 'done', view: readView('reviewing'), text: 'the request text' });
      events.push('opening:new');
    } else if (held === 'reopened') {
      noteHandoffHidden(opened.token);
      const next = beginHandoffOpening(A, TARGET);
      patchHandoffOpening(next.token, { created: 'done', view: readView('reviewing'), text: 'the request text' });
      events.push('opening:reopened');
    }
    if (row.rule === 'block') rule.block = true;
  });
  if (nextOnClose !== null && order === 'commit') {
    await act(async () => {
      ui.rerender(frame(nextOnClose, nextReg));
    });
  } else if (nextOnClose !== null && order === 'uncommitted') {
    await act(async () => {
      startTransition(() => {
        ui.rerender(frame(nextOnClose, nextReg, true));
      });
    });
  }

  const release = () => held1()?.();
  if (nextOnClose !== null && order === 'same-act') {
    await act(async () => {
      ui.rerender(frame(nextOnClose, nextReg));
      release();
      // The continuation runs here, before the act flushes (commits) the rerender.
      for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  } else {
    await act(async () => {
      release();
    });
  }
  await settle();

  if (start === 'orig') {
    // The injection ran exactly once: the held answer is the one this row's close waited for.
    const startEvent = path === 'cancel-answer' ? 'cancel:start' : 'stop:start';
    expect(events.filter((event) => event === startEvent)).toHaveLength(1);
    // Anything closed, and the rule's being asked, came after the answer.
    const answerAt = events.indexOf(path === 'cancel-answer' ? 'cancel:end' : 'stop:end');
    expect(answerAt).toBeGreaterThan(-1);
    const closeAt = events.findIndex((event) => event.startsWith('close:'));
    if (closeAt !== -1) expect(closeAt).toBeGreaterThan(answerAt);
    const askedAt = events.indexOf('rule:asked');
    if (askedAt !== -1) expect(askedAt).toBeGreaterThan(answerAt);
    // The order the row names, against the probe (positive control of the order axis).
    if (nextOnClose !== null) {
      const label = labelOf(nextOnClose);
      const renderedAt = events.indexOf(`render:${label}`);
      const committedAt = events.indexOf(`commit:${label}`);
      expect(renderedAt).toBeGreaterThan(-1);
      if (order === 'uncommitted') expect(committedAt).toBe(-1);
      else expect(committedAt).toBeGreaterThan(-1);
      if (askedAt !== -1 && order === 'commit') expect(committedAt).toBeLessThan(askedAt);
      if (askedAt !== -1 && order === 'same-act') expect(committedAt).toBeGreaterThan(askedAt);
      if (askedAt !== -1 && order === 'uncommitted') expect(renderedAt).toBeLessThan(askedAt);
    }
  }

  const shown = handoffStoreSnapshot().opening;
  return {
    old: oldClose.mock.calls.length,
    next: nextClose.mock.calls.length,
    inert: inertClose.mock.calls.length,
    closed: shown?.closed === true,
    plainStopped: shown?.closed !== true && shown?.plainStopped === true,
    answer: events.includes('cancel:end') ? 'cancel' : events.includes('stop:end') ? 'stop' : 'none',
    notice: screen.queryByTestId('handoff-notice')?.textContent ?? null,
    asked: [...rule.asked],
  };
}

const isNeutral = (row: TableRow) =>
  row.held === 'none' && row.registration === 'current' && row.rule === 'pass' && row.order === 'commit';

defineTableTest<StaleSeen>({
  name: '[#4424 item 2] the close decided after an await × what happened meanwhile × the registration × the rule × the commit order × the props it began with',
  axes: {
    path: { values: PATHS, neutral: 'cancel-answer' },
    held: { values: HELDS, neutral: 'none' },
    registration: { values: REGISTRATIONS, neutral: 'current' },
    rule: { values: RULES, neutral: 'pass' },
    order: { values: ORDERS, neutral: 'commit' },
    start: {
      values: STARTS,
      neutral: 'orig',
      label: (value) => (value === 'orig' ? 'orig-onClose' : 'inert-NO_CLOSE+null'),
    },
  },
  exclude: [
    {
      when: (row) => row.start === 'inert' && !isNeutral(row),
      reason: 'under the host’s inert pair the press starts nothing: there is no await for the other axes to act in (the all-neutral row shows it)',
    },
    {
      when: (row) => row.order !== 'commit' && !(row.held === 'new-onclose' && row.registration === 'current'),
      reason: 'the order axis orders a rerender that hands another onClose under the same registration; without one there is nothing to order, and a lapsed registration is read from the registry, not from a render (I4)',
    },
  ],
  oracle: staleOnCloseOracle,
  run: runRow,
});

/**
 * The person's own `close` decides synchronously (no await, nothing can happen in between): the
 * `onClose` of the render the button was pressed in is the current one, and it is called. Both rows
 * are green before and after the fix — they are the negative control that the fix does not change
 * what already held.
 */
describe('[#4424 item 2] the person’s close, decided without an await', () => {
  const endedProps = (onClose: () => void) => (
    <SessionHandoffDialog isOpen worktreeId={A} target={TARGET} onClose={onClose} onStop={vi.fn(async () => 'stopped' as const)} />
  );

  it('pressed before any rerender: the first onClose is called once', async () => {
    seedOpening('ended');
    const oldClose = vi.fn();
    const nextClose = vi.fn();
    render(endedProps(oldClose));
    fireEvent.click(await screen.findByTestId('handoff-close'));
    await settle();
    expect(oldClose).toHaveBeenCalledTimes(1);
    expect(nextClose).toHaveBeenCalledTimes(0);
  });

  it('pressed after a rerender replaced onClose: the new one is called once', async () => {
    seedOpening('ended');
    const oldClose = vi.fn();
    const nextClose = vi.fn();
    const ui = render(endedProps(oldClose));
    ui.rerender(endedProps(nextClose));
    fireEvent.click(await screen.findByTestId('handoff-close'));
    await settle();
    expect(oldClose).toHaveBeenCalledTimes(0);
    expect(nextClose).toHaveBeenCalledTimes(1);
  });
});

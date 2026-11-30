/**
 * Issue #4424 item 2 — the dialog's `onClose` after an await.
 *
 * I1: when the dialog closes (`closeBy` answers `closed`), the `onClose` it calls is the one of the
 * opening it is showing at that moment (this render's props, this opening), not the one captured
 * when the close began. I2: once another opening began (another token), nothing is closed. I3: the
 * close rule, cancel and stop are unchanged.
 *
 * The dialog is drawn directly here and its props are replaced with `rerender`, so the close's
 * window is made unambiguous: `cancel-answer` (the cancel is answered) and `plain-stop-done` (the
 * plain stop's end) both decide the close after an await; the person's own `close` decides it
 * synchronously and is kept as its own negative control below.
 *
 * The expectation is a reference implementation written from I1–I3 here, never read from the
 * product (the product is imported only to draw it).
 *
 * Axes (direct product, no exclusions: 2 × 5 = 10 rows):
 * - `path`: `cancel-answer` | `plain-stop-done` (the two close decisions after an await).
 * - `held`: what happened before the answer —
 *   `none` (nothing; the negative control: it closes with the same `onClose`),
 *   `new-onclose` (same opening, the parent rerendered with a different `onClose`: the finding),
 *   `no-close` (same opening, rerendered with the inert close `NO_CLOSE` the host hands on a page
 *   that has published nothing: the old one must not be called either),
 *   `new-opening` (another opening began: another token — I2, nothing closes),
 *   `reopened` (this opening was hidden and the same target opened again: another token — I2).
 *
 * Observed per row: how many times each of the three `onClose`s was called, whether the shown
 * opening ended closed, which answer ran exactly once (`cancel` / `stop` — the injection's positive
 * control, with the order close-after-answer asserted below), and whether a notice is shown.
 *
 * Red before the fix: `new-onclose` and `no-close` rows of both paths (4 rows) call the old
 * `onClose`. The other six rows are the negative controls (same `onClose`; another token) and stay
 * green.
 *
 * @vitest-environment jsdom
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('ja');
});

import { SessionHandoffDialog } from '@/components/mem/SessionHandoffDialog';
import {
  beginHandoffOpening,
  handoffStoreSnapshot,
  noteHandoffHidden,
  patchHandoffOpening,
  resetHandoffStoreForTests,
  type HandoffOpening,
} from '@/lib/handoff/close-rule';
import type { HandoffReadResponse, HandoffRequestView } from '@/lib/handoff/types';

const A = 'wt-1';
const TARGET = { cliToolId: 'claude', instanceId: 'claude', label: 'Claude' };

type Path = 'cancel-answer' | 'plain-stop-done';
type Held = 'none' | 'new-onclose' | 'no-close' | 'new-opening' | 'reopened';

const PATHS: readonly Path[] = ['cancel-answer', 'plain-stop-done'];
const HELDS: readonly Held[] = ['none', 'new-onclose', 'no-close', 'new-opening', 'reopened'];
const ROWS: readonly { path: Path; held: Held }[] = PATHS.flatMap((path) => HELDS.map((held) => ({ path, held })));

/** What one row observes. */
interface Seen {
  /** Calls of the `onClose` the first render was given. */
  old: number;
  /** Calls of the `onClose` a rerender handed (the finding's row). */
  next: number;
  /** Calls of the inert close a rerender handed (the host's `NO_CLOSE`). */
  inert: number;
  /** The shown opening ended closed (the close was decided and it was the current one). */
  closed: boolean;
  /** The answer that ran exactly once before anything was closed: the injection's control. */
  answer: 'cancel' | 'stop' | 'none';
  /** A notice is shown (`role=status|alert`). */
  notice: boolean;
}

/**
 * The independent answer, from I1–I3 only. `path` says which answer ran; `held` says whether the
 * opening the close was started for is still the current one and which `onClose` is current when
 * the close is decided.
 */
function oracle(path: Path, held: Held): Seen {
  const answer: Seen['answer'] = path === 'cancel-answer' ? 'cancel' : 'stop';
  // Another token: nothing is closed (I2).
  if (held === 'new-opening' || held === 'reopened') return { old: 0, next: 0, inert: 0, closed: false, answer, notice: false };
  // Same opening: the close is decided, and the one called is the onClose of the answer-time render (I1).
  const current = held === 'none' ? 'old' : held === 'new-onclose' ? 'next' : 'inert';
  return {
    old: current === 'old' ? 1 : 0,
    next: current === 'next' ? 1 : 0,
    inert: current === 'inert' ? 1 : 0,
    closed: true,
    answer,
    notice: false,
  };
}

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

/** The order things happened, for the injection and the close-after-answer assertions. */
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
  events = [];
  releaseCancel = null;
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
  vi.restoreAllMocks();
});

const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));

async function run(path: Path, held: Held): Promise<Seen> {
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
  const dialog = (onClose: () => void) => (
    <SessionHandoffDialog isOpen worktreeId={A} target={TARGET} onClose={onClose} onStop={onStop} />
  );

  const ui = render(dialog(oldClose));
  await screen.findByTestId('handoff-dialog');
  fireEvent.click(screen.getByTestId(path === 'cancel-answer' ? 'handoff-cancel' : 'handoff-plain-stop'));
  await waitFor(() => expect(path === 'cancel-answer' ? releaseCancel : releaseStop).not.toBeNull());

  await act(async () => {
    if (held === 'new-onclose') {
      events.push('rerender:next');
      ui.rerender(dialog(nextClose));
    } else if (held === 'no-close') {
      events.push('rerender:inert');
      ui.rerender(dialog(inertClose));
    } else if (held === 'new-opening') {
      const next = beginHandoffOpening(A, TARGET);
      patchHandoffOpening(next.token, { created: 'done', view: readView('reviewing'), text: 'the request text' });
      events.push('opening:new');
    } else if (held === 'reopened') {
      noteHandoffHidden(opened.token);
      const next = beginHandoffOpening(A, TARGET);
      patchHandoffOpening(next.token, { created: 'done', view: readView('reviewing'), text: 'the request text' });
      events.push('opening:reopened');
    }
  });

  await act(async () => {
    if (path === 'cancel-answer') releaseCancel?.();
    else releaseStop?.();
  });
  await settle();

  return {
    old: oldClose.mock.calls.length,
    next: nextClose.mock.calls.length,
    inert: inertClose.mock.calls.length,
    closed: handoffStoreSnapshot().opening?.closed === true,
    answer: events.includes('cancel:end') ? 'cancel' : events.includes('stop:end') ? 'stop' : 'none',
    notice: screen.queryByTestId('handoff-notice') !== null,
  };
}

describe('[#4424 item 2] the close decided after an await × what happened before the answer', () => {
  it.each(ROWS)('path=$path held=$held', async ({ path, held }) => {
    const seen = await run(path, held);
    const expected = oracle(path, held);
    // The injection ran exactly once: the held answer is the one this row's close waited for.
    expect(events.filter((event) => event === (path === 'cancel-answer' ? 'cancel:start' : 'stop:start'))).toHaveLength(1);
    expect(seen.answer).toBe(expected.answer);
    // Anything closed was closed after the answer (the close is the continuation of that await).
    const answerAt = events.indexOf(expected.answer === 'cancel' ? 'cancel:end' : 'stop:end');
    const closeAt = events.findIndex((event) => event.startsWith('close:'));
    if (closeAt !== -1) expect(closeAt).toBeGreaterThan(answerAt);
    expect(seen).toStrictEqual(expected);
  });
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

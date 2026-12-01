/**
 * Issue #4680 P2-1 (the #4481 review b left X1 and X5 alive): a parent's re-read
 * of an instance decides whether the toggle's refusal survives leaving it.
 *
 * #4481's owner table crosses "what was read" with "what was shown" for reads
 * that happen after the answer, and its REREADS axis only re-reads the target
 * after the answer. So nothing in it can tell a read that happened BEFORE the
 * refusal from one that happened after — which is the whole of (iii): "coming
 * back, show the refusal again only when the parent read that target after the
 * refusal". X1 (remembering the request-time token instead of the answer-time
 * one) and X5 (not taking the token of an instance not shown) both survive
 * there. This table adds the axis: WHEN the read happened, relative to the
 * request and to the answer.
 *
 * `AutoYesToggle` is drawn directly and driven by `rerender`, so the toggle stays
 * mounted across a switch (as it does in the product). The rows are the direct
 * product of five axes; the expectation is `AutoYesToggle-read-timing-4680.oracle`,
 * which reads the invariants alone.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import {
  AutoYesToggle,
  type AutoYesInstanceState,
  type AutoYesToggleParams,
} from '@/components/worktree/AutoYesToggle';
import { ToolPolicyRefusalError } from '@/lib/tool-policy/refusal-view';
import {
  expectedObservation,
  type Answer,
  type Back,
  type Observed,
  type ReadAt,
  type ReadTimingRow,
  type ShownRefusal,
  type Target,
} from './AutoYesToggle-read-timing-4680.oracle';

const NOTICE = 'auto-yes-tool-policy-refusal';

/** R and O are two instances of one worktree (the parents hand every one of them). */
const PROPS: Record<Target, { worktreeId: string; instanceId: string; cliToolName: string }> = {
  R: { worktreeId: 'wt-1', instanceId: 'antigravity', cliToolName: 'antigravity' },
  O: { worktreeId: 'wt-1', instanceId: 'antigravity-2', cliToolName: 'antigravity' },
};

/** The refusal of each instance says whose it is, so a refusal shown elsewhere is seen by its text. */
const MESSAGE: Record<Target, string> = {
  R: 'Refused by default for antigravity (4680 read timing, R).',
  O: 'Refused by default for antigravity (4680 read timing, O).',
};
const viewOf = (target: Target) => ({
  message: MESSAGE[target],
  links: { terms: 'https://antigravity.google/terms', faq: 'https://antigravity.google/docs/faq' },
});

function refusalIn(container: HTMLElement): ShownRefusal {
  const message = container.querySelector(`[data-testid="${NOTICE}-message"]`)?.textContent ?? null;
  if (message === null) return null;
  if (message === MESSAGE.R) return 'R';
  if (message === MESSAGE.O) return 'O';
  return `unknown refusal: ${message}`;
}

/**
 * The deferred answer of R's request, recorded so the row can settle it at the
 * moment it means ("between" a read and the answer, or after both).
 */
function deferred() {
  const held: Array<{ resolve: () => void; reject: (e: unknown) => void }> = [];
  const onToggle = vi.fn<(p: AutoYesToggleParams) => Promise<void>>(() => {
    return new Promise<void>((resolve, reject) => {
      held.push({ resolve, reject });
    });
  });
  return {
    onToggle,
    heldCount: () => held.length,
    settle(refusal: boolean): void {
      const [d] = held.splice(0, 1);
      if (!d) throw new Error('4680: no held answer of R to settle');
      if (refusal) d.reject(new ToolPolicyRefusalError(viewOf('R')));
      else d.resolve();
    },
  };
}

/**
 * What one row's harness observes: the oracle's `Observed`, plus the harness's own
 * positive control — how many requests it started, and how many it left unsettled
 * (0 while no request begins after the row's answer).
 */
interface HarnessObservation extends Observed {
  toggleCalls: number;
  stillHeld: number;
}

async function runRow(row: ReadTimingRow): Promise<HarnessObservation> {
  const d = deferred();
  // `R`'s entry is the one the shown instance's own `enabled` prop agrees with;
  // `O`'s is what the parent says about the instance it does not show.
  const readToken: Record<Target, object> = { R: {}, O: {} };
  // The shown instance's own state, from the parent (the ON/OFF the toggle shows).
  let shownEnabled = false;
  /** Every instance's entry as one render hands them (`instanceAutoYes`). */
  const entry = (target: Target): AutoYesInstanceState => ({ cliToolId: 'antigravity', enabled: false, expiresAt: null, readToken: readToken[target] });
  const states = () => ({ instanceAutoYes: { [PROPS.R.instanceId]: entry('R'), [PROPS.O.instanceId]: entry('O') } });

  const el = (shown: Target) => (
    <AutoYesToggle enabled={shownEnabled} expiresAt={null} onToggle={d.onToggle} {...PROPS[shown]} {...states()} />
  );
  const { container, rerender } = render(el('R'));
  const sw = (): HTMLButtonElement => {
    const button = container.querySelector<HTMLButtonElement>('[role="switch"]');
    if (!button) throw new Error('4680: no switch');
    return button;
  };
  const show = (target: Target): void => rerender(el(target));

  // A read the parent makes: it hands a NEW token for that instance (and the
  // same token for every other one). It is a render of whichever target is shown.
  const read = (target: Target): void => {
    readToken[target] = {};
  };

  let shown: Target = 'R';
  // 1. The read that happened before the request (if the row has one).
  if (row.readAt === 'before-request') {
    read(row.readOf);
    show(shown);
  }

  // 2. The request: R's switch, and the dialog's agreement.
  const wasOn = sw().getAttribute('aria-checked') === 'true';
  fireEvent.click(sw());
  // The dialog is portalled into `document.body`, not into the toggle's container.
  if (!wasOn) fireEvent.click(document.querySelector<HTMLElement>('[data-testid="confirm-button"]')!);
  // The confirm closes the dialog and starts the request; nothing is held yet on
  // screen for a target that is not R.
  await act(async () => {
    await Promise.resolve();
  });

  // 3. The display the answer arrives on.
  if (row.shownAtAnswer !== shown) {
    shown = row.shownAtAnswer;
    show(shown);
  }
  const disabledBeforeAnswer = sw().disabled;

  // 4. The read between the request and the answer (if the row has one).
  if (row.readAt === 'between') {
    read(row.readOf);
    show(shown);
  }

  // 5. The answer.
  expect(d.heldCount()).toBe(1);
  await act(async () => {
    d.settle(row.answer === 'refusal');
  });
  const shownAtAnswer = refusalIn(container);

  // 6. The read after the answer (if the row has one).
  if (row.readAt === 'after-answer') {
    read(row.readOf);
    show(shown);
  }

  // 7. The return to R (away-and-back), or staying where the answer left us.
  if (row.back === 'away-and-back') {
    shownEnabled = false;
    const other: Target = shown === 'R' ? 'O' : 'R';
    if (other !== shown) {
      shown = other;
      show(shown);
    }
    shown = 'R';
    show(shown);
  }

  await act(async () => {
    await Promise.resolve();
  });
  return {
    shownRefusal: refusalIn(container),
    shownAtAnswer,
    disabledBeforeAnswer,
    disabled: sw().disabled,
    checked: sw().getAttribute('aria-checked') === 'true',
    // Positive control of the harness itself: R's request started exactly once.
    // `stillHeld` is what the row forgot to settle — the row only ever asks after
    // its answer landed (the last `splice` is its own), so it reads 0 unless a
    // request started after that answer; it is not "every answer was settled".
    toggleCalls: d.onToggle.mock.calls.length,
    stillHeld: d.heldCount(),
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const answers: readonly Answer[] = ['refusal', 'success'];
const readAts: readonly ReadAt[] = ['none', 'before-request', 'between', 'after-answer'];
const targets: readonly Target[] = ['R', 'O'];
const backs: readonly Back[] = ['stay', 'away-and-back'];

defineTableTest<Observed>({
  name: 'AutoYesToggle (#4680 P2-1): a read before the refusal does not bring it back',
  axes: {
    answer: { values: answers, neutral: 'refusal' },
    readAt: {
      values: readAts,
      neutral: 'after-answer',
      // A read before the request and one between the request and its answer are
      // both "before the refusal" (iii drops the refusal for both). They are NOT
      // the same answer as `after-answer`: only a read after the answer keeps the
      // refusal, so `before-request` and `between` drop it (and that is exactly
      // what the mouth's discrimination check reads — X1 and X5 fail here).
    },
    readOf: {
      values: targets,
      neutral: 'R',
    },
    shownAtAnswer: { values: targets, neutral: 'R' },
    back: { values: backs, neutral: 'away-and-back' },
  },
  oracle: expectedObservation,
  run: async (row: TableRow) => {
    // The table's observation is the oracle's `Observed`; the harness control
    // fields (`toggleCalls`, `stillHeld`) are asserted in its own `it`.
    const observed = await runRow(row as unknown as ReadTimingRow);
    return {
      shownRefusal: observed.shownRefusal,
      shownAtAnswer: observed.shownAtAnswer,
      disabledBeforeAnswer: observed.disabledBeforeAnswer,
      disabled: observed.disabled,
      checked: observed.checked,
    };
  },
});

describe('AutoYesToggle (#4680 P2-1): the harness is not blind', () => {
  it('the request starts once and nothing stays held; a refusal shows, a success does not', async () => {
    const observed = await runRow({
      answer: 'refusal', readAt: 'none', readOf: 'R', shownAtAnswer: 'R', back: 'stay',
    });
    // Positive control of the injected request: one call, and the held answer was
    // settled (nothing left holding the switch).
    expect(observed.toggleCalls).toBe(1);
    expect(observed.stillHeld).toBe(0);
    // Positive control of the refusal: it is on screen after the answer.
    expect(observed.shownAtAnswer).toBe('R');
    cleanup();
    const ok = await runRow({ answer: 'success', readAt: 'none', readOf: 'R', shownAtAnswer: 'R', back: 'stay' });
    expect(ok.toggleCalls).toBe(1);
    expect(ok.stillHeld).toBe(0);
    expect(ok.shownAtAnswer).toBeNull();
  });

  it('the refusal names the instance by its text (positive control of refusalIn)', () => {
    const { container } = render(
      <div>
        <span data-testid={`${NOTICE}-message`}>{MESSAGE.O}</span>
      </div>,
    );
    expect(refusalIn(container)).toBe('O');
  });
});

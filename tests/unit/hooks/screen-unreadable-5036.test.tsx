/**
 * The one rule for the mark on a screen tmux did not answer for (Issue #5036).
 *
 * The hook alone, over every order of two requests: what each is answered with,
 * which answer arrives first, and where the change of target falls. The caller
 * here does what the two callers of the product do: it applies a 200 only for the
 * newest request of the current target, and passes a 503 on only while the target
 * it asked about is still the current one.
 *
 * @vitest-environment jsdom
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
  isUnreadableResponse,
  useScreenUnreadable,
  type ScreenAsk,
  type ScreenUnreadable,
} from '@/hooks/useScreenUnreadable';
import { walkTree } from '../../helpers/tolerant-walk';

const START = new Date('2027-01-01T10:21:33.000Z').getTime();

type Status = 200 | 503 | 500;
type Name = 'a' | 'b';
type Event =
  | { kind: 'ask'; name: Name }
  | { kind: 'answer'; name: Name; status: Status }
  | { kind: 'reset' };

const STATUSES: readonly Status[] = [200, 503, 500];
/** Where among `ask a, ask b, answer, answer` the target changes. */
const RESETS = [null, 0, 1, 2, 3, 4] as const;

interface Row {
  title: string;
  events: Event[];
}

const ROWS: Row[] = STATUSES.flatMap((a) =>
  STATUSES.flatMap((b) =>
    (['a', 'b'] as const).flatMap((first) =>
      RESETS.map((at) => {
        const answers: Event[] = [
          { kind: 'answer', name: 'a', status: a },
          { kind: 'answer', name: 'b', status: b },
        ];
        if (first === 'b') answers.reverse();
        const events: Event[] = [{ kind: 'ask', name: 'a' }, { kind: 'ask', name: 'b' }, ...answers];
        if (at !== null) events.splice(at, 0, { kind: 'reset' });
        const where = at === null ? 'no change of target' : `target changed at step ${at}`;
        return { title: `a ${a}, b ${b}, ${first} first, ${where}`, events };
      }),
    ),
  ),
);

/** What the rule says, read off the events so far. A screen was read at START. */
function expected(events: readonly Event[]): ScreenUnreadable | null {
  let mark: ScreenUnreadable | null = null;
  let lastReadAt: number | null = START;
  const askedAt = new Map<Name, number>();
  const appliedSteps: number[] = [];
  events.forEach((event, step) => {
    if (event.kind === 'ask') {
      askedAt.set(event.name, step);
      return;
    }
    if (event.kind === 'reset') {
      mark = null;
      lastReadAt = null;
      return;
    }
    const asked = askedAt.get(event.name)!;
    const sinceAsked = events.slice(asked + 1, step);
    const changed = sinceAsked.some((e) => e.kind === 'reset');
    const askedLater = [...askedAt.values()].some((other) => other > asked);
    const laterAnswered = sinceAsked.some((e) => e.kind === 'answer' && askedAt.get(e.name)! > asked);
    const readSince = appliedSteps.some((applied) => applied > asked);
    if (event.status === 200 && !changed && !askedLater) {
      mark = null;
      lastReadAt = START + step * 1_000;
      appliedSteps.push(step);
    }
    if (event.status === 503 && !changed && !laterAnswered && !readSince) {
      mark = mark ?? { lastReadAt };
    }
  });
  return mark;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.useRealTimers();
});

function mount() {
  const view = renderHook(() => useScreenUnreadable());
  const tracker = () => view.result.current;
  const asks = new Map<Name, { ask: ScreenAsk; generation: number }>();
  let generation = 0;
  let newest: Name = 'a';
  const run = (event: Event): void => {
    act(() => {
      if (event.kind === 'reset') {
        generation += 1;
        tracker().reset();
        return;
      }
      if (event.kind === 'ask') {
        newest = event.name;
        asks.set(event.name, { ask: tracker().ask(), generation });
        return;
      }
      const sent = asks.get(event.name)!;
      const sameTarget = sent.generation === generation;
      tracker().answered(sent.ask);
      if (event.status === 200 && sameTarget && newest === event.name) tracker().applied();
      if (event.status === 503 && sameTarget) tracker().unreadable(sent.ask);
    });
  };
  act(() => tracker().applied());
  return { ...view, tracker, run };
}

describe('A10: every order of two requests (Issue #5036)', () => {
  it('A10: the table holds every combination', () => {
    expect(ROWS).toHaveLength(3 * 3 * 2 * 6);
    expect(new Set(ROWS.map((row) => row.title)).size).toBe(ROWS.length);
  });

  it.each(ROWS)('A10: $title', ({ events }) => {
    const pane = mount();

    events.forEach((event, step) => {
      vi.setSystemTime(START + step * 1_000);
      pane.run(event);
      expect(pane.tracker().screenUnreadable).toStrictEqual(expected(events.slice(0, step + 1)));
    });
  });

  it('A10: a second 503 keeps the same object, and no function changes its identity', () => {
    const pane = mount();
    const before = pane.tracker();
    const markOnce = (): ScreenUnreadable | null => {
      act(() => {
        const ask = pane.tracker().ask();
        pane.tracker().answered(ask);
        pane.tracker().unreadable(ask);
      });
      return pane.tracker().screenUnreadable;
    };

    const first = markOnce();
    const second = markOnce();

    expect(first).toStrictEqual({ lastReadAt: START });
    expect(second).toBe(first);
    for (const name of ['ask', 'answered', 'applied', 'unreadable', 'writeOff', 'reset'] as const) {
      expect(pane.tracker()[name]).toBe(before[name]);
    }
  });

  it('A10: after writeOff an earlier 503 does not mark, a later one does, and a mark stays', () => {
    const pane = mount();
    const tracker = () => pane.tracker();
    const earlier = tracker().ask();
    act(() => tracker().writeOff());
    act(() => {
      tracker().answered(earlier);
      tracker().unreadable(earlier);
    });
    expect(tracker().screenUnreadable).toBeNull();

    act(() => {
      const later = tracker().ask();
      tracker().answered(later);
      tracker().unreadable(later);
    });
    act(() => tracker().writeOff());

    expect(tracker().screenUnreadable).toStrictEqual({ lastReadAt: START });
  });

  it.each([
    ['a 503 with the code', 503, { code: 'session_state_unreadable' }, true],
    ['a 503 with another code', 503, { code: 'something_else' }, false],
    ['a 503 whose body is not JSON', 503, undefined, false],
    ['a 500 with the code', 500, { code: 'session_state_unreadable' }, false],
  ])('A10: %s is read as unreadable: %o', async (_name, status, body, answer) => {
    const response = {
      status,
      json: async () => {
        if (body === undefined) throw new SyntaxError('not JSON');
        return body;
      },
    } as unknown as Response;

    await expect(isUnreadableResponse(response)).resolves.toBe(answer);
  });
});

// -----------------------------------------------------------------------------
// A11: the rule is written once
// -----------------------------------------------------------------------------

const RULE_FILE = 'useScreenUnreadable.ts';
/** The code of the 503, and the counts it is judged by. */
const RULE = /session_state_unreadable|SESSION_STATE_UNREADABLE_CODE|appliedCountRef|answeredRequestId|answeredIdRef|appliedAtAsk/;

/** The files of the client under `directory` that hold a part of the rule. */
function holdingTheRule(directory: string): string[] {
  const holding: string[] = [];
  walkTree(directory, (full, name, stat) => {
    if (stat.isDirectory() || !/\.tsx?$/.test(name)) return;
    if (RULE.test(readFileSync(full, 'utf-8'))) holding.push(relative(directory, full));
  });
  return holding.sort();
}

describe('A11: the rule is in one place (Issue #5036)', () => {
  let scratch: string | null = null;

  afterEach(() => {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    scratch = null;
  });

  it('A11: among the hooks and the components only the shared hook holds it', () => {
    expect(holdingTheRule(join(process.cwd(), 'src/hooks'))).toStrictEqual([RULE_FILE]);
    expect(holdingTheRule(join(process.cwd(), 'src/components'))).toStrictEqual([]);
  });

  it('A11: the two readers call it', () => {
    for (const file of ['useTerminalPanePolling.ts', 'useWorktreeDetailController.ts']) {
      const text = readFileSync(join(process.cwd(), 'src/hooks', file), 'utf-8');
      expect(text).toContain('useScreenUnreadable()');
      expect(text).toContain('isUnreadableResponse(response)');
    }
  });

  it('A11 (対照): a copy written into another file is found', () => {
    scratch = mkdtempSync(join(tmpdir(), 'screen-unreadable-5036-'));
    writeFileSync(join(scratch, 'copy.ts'), "if (body.code === 'session_state_unreadable') mark();\n");

    expect(holdingTheRule(scratch)).toStrictEqual(['copy.ts']);
  });
});

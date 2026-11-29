/**
 * Issue #4481 (K8-I3): the instance shown and the owner of the Auto-Yes toggle's
 * refusal and in-flight mark are always the same.
 *
 * The toggle stays mounted while its parent switches the instance in place (the
 * phone tab, a split's dropdown, a Sessions tile), so the refusal and the
 * in-flight mark are kept per target (worktree, instance, agent):
 *   - an answer goes to the target that asked, whatever is shown when it arrives;
 *   - what is shown is the shown target's own refusal and in-flight mark;
 *   - coming back to a target shows its refusal again (human decision 11-29 (a));
 *   - a change of a target's ON/OFF drops that target's refusal (#4436 / #4456).
 *
 * The table is the product of the axes below (T1). The expected trace comes from
 * a reference model written from those invariants alone (T2): it never calls the
 * component or any of its helpers.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AutoYesToggle, type AutoYesToggleParams } from '@/components/worktree/AutoYesToggle';
import { ToolPolicyRefusalError } from '@/lib/tool-policy/refusal-view';

const view = {
  message: 'Refused by default for antigravity (4481 owner).',
  links: { terms: 'https://antigravity.google/terms', faq: 'https://antigravity.google/docs/faq' },
};
const NOTICE = 'auto-yes-tool-policy-refusal';
const FAR = Date.now() + 3_600_000;

// ---------------------------------------------------------------------------
// Axes (T1, T6: who asked / what is shown when the answer arrives / what kind of answer are separate axes)
// ---------------------------------------------------------------------------

type Target = 'A' | 'B';
/** The instance that asks. One value: the model is symmetric in A and B (B asking is A asking with names swapped). */
const REQUESTERS = ['A'] as const satisfies readonly Target[];
type Answer = 'refusal' | 'success' | 'otherError' | 'none';
const ANSWERS = ['refusal', 'success', 'otherError', 'none'] as const satisfies readonly Answer[];
/** The target shown when the answer arrives (for `none`: the target shown while it is held). */
const ARRIVED_ON = ['A', 'B'] as const satisfies readonly Target[];
type After = 'stay' | 'A>B' | 'B>A' | 'A>B>A';
const AFTERS = ['stay', 'A>B', 'B>A', 'A>B>A'] as const satisfies readonly After[];
/** ON then OFF of one target by another path (CLI, API, another tab), before or after the answer. */
type Flip = 'none' | 'A-before' | 'A-after' | 'B-before' | 'B-after';
const FLIPS = ['none', 'A-before', 'A-after', 'B-before', 'B-after'] as const satisfies readonly Flip[];
/** How B differs from A: another instance of the same agent, another worktree, another agent. */
type BKind = 'instance' | 'worktree' | 'tool';
const BKINDS = ['instance', 'worktree', 'tool'] as const satisfies readonly BKind[];

interface Row {
  requester: Target;
  answer: Answer;
  arrivedOn: Target;
  after: After;
  flip: Flip;
  bKind: BKind;
}
const AXES = ['requester', 'answer', 'arrivedOn', 'after', 'flip', 'bKind'] as const satisfies readonly (keyof Row)[];

const AFTER_SEQ: Record<After, readonly Target[]> = {
  stay: [],
  'A>B': ['A', 'B'],
  'B>A': ['B', 'A'],
  'A>B>A': ['A', 'B', 'A'],
};

/** The targets shown from the answer on (the one shown when it arrives, then the sequence). */
function shownFromAnswer(r: Row): Target[] {
  return [r.arrivedOn, ...AFTER_SEQ[r.after]];
}
/** The targets shown between the request and the answer. */
function shownBeforeAnswer(r: Row): Target[] {
  return r.arrivedOn === 'A' ? ['A'] : ['A', 'B'];
}

const EXCLUSIONS: ReadonlyArray<{ reason: string; when: (r: Row) => boolean }> = [
  {
    reason:
      'B-before needs B shown while the answer is held: the toggle sees only the shown target\'s state, so a flip of B ' +
      'while A is shown is not observable by it (out of scope: the owner of the state would have to leave the component)',
    when: (r) => r.flip === 'B-before' && !shownBeforeAnswer(r).includes('B'),
  },
  {
    reason: 'X-after needs X shown at or after the answer, for the same reason (a flip of an unseen target is not observable)',
    when: (r) =>
      (r.flip === 'A-after' && !shownFromAnswer(r).includes('A')) ||
      (r.flip === 'B-after' && !shownFromAnswer(r).includes('B')),
  },
];

function product(): Row[] {
  const rows: Row[] = [];
  for (const requester of REQUESTERS)
    for (const answer of ANSWERS)
      for (const arrivedOn of ARRIVED_ON)
        for (const after of AFTERS)
          for (const flip of FLIPS)
            for (const bKind of BKINDS) rows.push({ requester, answer, arrivedOn, after, flip, bKind });
  return rows;
}
const ALL = product();
const ROWS = ALL.filter((r) => !EXCLUSIONS.some((e) => e.when(r)));
const rowName = (r: Row): string =>
  `req=${r.requester} answer=${r.answer} arrivedOn=${r.arrivedOn} after=${r.after} flip=${r.flip} B=${r.bKind}`;

// ---------------------------------------------------------------------------
// The script of one row: the events in the order they happen
// ---------------------------------------------------------------------------

type Event =
  | { type: 'show'; t: Target }
  | { type: 'request' } // the requester clicks the switch and agrees in the dialog
  | { type: 'answer' } // the held answer of the request settles
  | { type: 'set'; t: Target; enabled: boolean } // the server's state of t changes (another path or the success)
  | { type: 'observe'; label: string };

function script(r: Row): Event[] {
  const ev: Event[] = [];
  const flipTarget: Target | null = r.flip === 'none' ? null : (r.flip[0] as Target);
  const flipBefore = r.flip.endsWith('-before');
  let flipped = false;
  let shown: Target = 'A';
  const maybeFlip = (phaseBefore: boolean): void => {
    if (flipped || flipTarget === null || flipTarget !== shown || flipBefore !== phaseBefore) return;
    flipped = true;
    ev.push({ type: 'set', t: flipTarget, enabled: true }, { type: 'observe', label: `${flipTarget}-on` });
    ev.push({ type: 'set', t: flipTarget, enabled: false }, { type: 'observe', label: `${flipTarget}-off` });
  };
  const show = (t: Target, label: string, phaseBefore: boolean): void => {
    shown = t;
    ev.push({ type: 'show', t }, { type: 'observe', label });
    maybeFlip(phaseBefore);
  };

  ev.push({ type: 'show', t: 'A' }, { type: 'observe', label: 'start' });
  ev.push({ type: 'request' }, { type: 'observe', label: 'requested' });
  maybeFlip(true);
  if (r.arrivedOn === 'B') show('B', 'held-on-B', true);
  if (r.answer !== 'none') {
    ev.push({ type: 'answer' });
    // The parent's state follows a success (the next poll / the POST's own answer).
    if (r.answer === 'success') ev.push({ type: 'set', t: 'A', enabled: true });
  }
  ev.push({ type: 'observe', label: 'answered' });
  maybeFlip(false);
  AFTER_SEQ[r.after].forEach((t, i) => show(t, `after-${i}-${t}`, false));
  return ev;
}

interface Obs {
  label: string;
  shown: Target;
  notice: string | null;
  disabled: boolean;
  checked: boolean;
}

// ---------------------------------------------------------------------------
// T2: the reference model, from the invariants only
// ---------------------------------------------------------------------------

function reference(r: Row): Obs[] {
  interface M {
    enabled: boolean;
    pending: boolean;
    refusal: boolean;
    epoch: number; // bumped by every change of this target's ON/OFF (#4436)
    askedIn: number;
  }
  const m: Record<Target, M> = {
    A: { enabled: false, pending: false, refusal: false, epoch: 0, askedIn: -1 },
    B: { enabled: false, pending: false, refusal: false, epoch: 0, askedIn: -1 },
  };
  let shown: Target = 'A';
  const out: Obs[] = [];
  for (const e of script(r)) {
    switch (e.type) {
      case 'show':
        shown = e.t;
        break;
      case 'request': {
        const q = m[r.requester];
        q.pending = true;
        q.refusal = false; // a new attempt replaces the last refusal
        q.askedIn = q.epoch;
        break;
      }
      case 'answer': {
        const q = m[r.requester];
        q.pending = false;
        // The answer belongs to the target that asked; kept only if its ON/OFF did not change since.
        if (r.answer === 'refusal' && q.epoch === q.askedIn) q.refusal = true;
        break;
      }
      case 'set': {
        const q = m[e.t];
        if (q.enabled !== e.enabled) {
          q.enabled = e.enabled;
          q.epoch += 1;
          q.refusal = false;
        }
        break;
      }
      case 'observe': {
        const q = m[shown];
        out.push({
          label: e.label,
          shown,
          // A refusal is shown only for the shown target, only while it is OFF.
          notice: q.refusal && !q.enabled ? view.message : null,
          // Only the shown target's own request holds its switch.
          disabled: q.pending,
          checked: q.enabled,
        });
        break;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The harness: the same script against the real component
// ---------------------------------------------------------------------------

interface TargetProps {
  worktreeId: string;
  instanceId: string;
  cliToolName: string;
}
const A_PROPS: TargetProps = { worktreeId: 'wt-1', instanceId: 'antigravity', cliToolName: 'antigravity' };
const B_PROPS: Record<BKind, TargetProps> = {
  instance: { worktreeId: 'wt-1', instanceId: 'antigravity-2', cliToolName: 'antigravity' },
  worktree: { worktreeId: 'wt-2', instanceId: 'antigravity', cliToolName: 'antigravity' },
  tool: { worktreeId: 'wt-1', instanceId: 'antigravity', cliToolName: 'claude' },
};

interface Call {
  from: Target;
  params: AutoYesToggleParams;
}
interface Settled {
  from: Target;
  kind: Answer;
  shownAt: Target;
}

/** T4: the deferred answers. Each call and each settle is recorded with what was shown at the time. */
function makeDeferreds(holdAnswers: boolean) {
  const calls: Call[] = [];
  const settled: Settled[] = [];
  const pending: Array<{ from: Target; resolve: () => void; reject: (e: unknown) => void }> = [];
  const forTarget = (from: Target) =>
    vi.fn<(p: AutoYesToggleParams) => Promise<void>>((params) => {
      calls.push({ from, params });
      return new Promise<void>((resolve, reject) => {
        pending.push({ from, resolve, reject });
      });
    });
  return {
    calls,
    settled,
    holdAnswers,
    onToggle: { A: forTarget('A'), B: forTarget('B') },
    settle(kind: Answer, shownAt: Target): void {
      const d = pending.shift();
      if (!d) throw new Error('no held answer to settle');
      settled.push({ from: d.from, kind, shownAt });
      if (kind === 'success') d.resolve();
      else if (kind === 'refusal') d.reject(new ToolPolicyRefusalError(view));
      else d.reject(new Error('network down (4481)'));
    },
    pendingCount: () => pending.length,
  };
}

function observe(label: string, shown: Target): Obs {
  const sw = screen.getByRole('switch');
  return {
    label,
    shown,
    notice: screen.queryByTestId(`${NOTICE}-message`)?.textContent ?? null,
    disabled: (sw as HTMLButtonElement).disabled,
    checked: sw.getAttribute('aria-checked') === 'true',
  };
}

interface RunOptions {
  /** V8-style self check: settle the answer at once, ignoring the row's `arrivedOn`. */
  settleImmediately?: boolean;
}

async function runRow(r: Row, opts: RunOptions = {}) {
  const d = makeDeferreds(!opts.settleImmediately);
  const server: Record<Target, boolean> = { A: false, B: false };
  const props: Record<Target, TargetProps> = { A: A_PROPS, B: B_PROPS[r.bKind] };
  let shown: Target = 'A';
  const el = (t: Target) => (
    <AutoYesToggle
      enabled={server[t]}
      expiresAt={server[t] ? FAR : null}
      onToggle={d.onToggle[t]}
      {...props[t]}
    />
  );
  const { rerender } = render(el('A'));
  const out: Obs[] = [];
  for (const e of script(r)) {
    switch (e.type) {
      case 'show':
        shown = e.t;
        rerender(el(shown));
        break;
      case 'request':
        fireEvent.click(screen.getByRole('switch'));
        fireEvent.click(screen.getByText('autoYes.agreeAndEnable'));
        if (opts.settleImmediately && r.answer !== 'none') {
          await act(async () => {
            d.settle(r.answer, shown);
          });
        }
        break;
      case 'answer':
        if (!opts.settleImmediately) {
          await act(async () => {
            d.settle(r.answer, shown);
          });
        }
        break;
      case 'set':
        server[e.t] = e.enabled;
        rerender(el(shown));
        break;
      case 'observe':
        out.push(observe(e.label, shown));
        break;
    }
  }
  return { out, d };
}

const errorSpy = { current: null as ReturnType<typeof vi.spyOn> | null };
beforeEach(() => {
  errorSpy.current = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  errorSpy.current?.mockRestore();
});

/** T5: the table is not blind — its traces are not all the same. */
function assertVaried(traces: readonly string[]): void {
  if (new Set(traces).size < 2) throw new Error(`blind table: all ${traces.length} traces are the same`);
}

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

describe('AutoYesToggle (#4481): the shown target owns its refusal and in-flight mark — the table', () => {
  it('the table is the product of the axes minus the declared exclusions, with unique names (T1)', () => {
    const product = REQUESTERS.length * ANSWERS.length * ARRIVED_ON.length * AFTERS.length * FLIPS.length * BKINDS.length;
    expect(ALL).toHaveLength(product);
    const excluded = ALL.filter((r) => EXCLUSIONS.some((e) => e.when(r))).length;
    expect(product).toBe(480);
    expect(excluded).toBe(72);
    expect(ROWS).toHaveLength(product - excluded);
    expect(new Set(ROWS.map(rowName)).size).toBe(ROWS.length);
    // Every exclusion removes something and carries a reason.
    for (const e of EXCLUSIONS) {
      expect(e.reason.length).toBeGreaterThan(20);
      expect(ALL.some(e.when)).toBe(true);
    }
  });

  it('each value of each axis changes the expected trace (T3); bKind is declared the same and is (T3)', () => {
    const exp = new Map(ROWS.map((r) => [rowName(r), JSON.stringify(reference(r))]));
    for (const axis of AXES) {
      const values = [...new Set(ALL.map((r) => r[axis]))];
      if (axis === 'requester') {
        // Declared: one value, by the symmetry of A and B (see REQUESTERS).
        expect(values).toEqual(['A']);
        continue;
      }
      if (axis === 'bKind') {
        // Declared the same: within this table the three ways B differs from A are one "another target".
        for (const r of ROWS) {
          for (const v of values) {
            const twin = rowName({ ...r, bKind: v as BKind });
            expect(exp.get(twin), twin).toBe(exp.get(rowName(r)));
          }
        }
        continue;
      }
      for (const v of values) {
        const changes = ROWS.some(
          (r) =>
            r[axis] === v &&
            values.some((w) => {
              if (w === v) return false;
              const twin = exp.get(rowName({ ...r, [axis]: w } as Row));
              return twin !== undefined && twin !== exp.get(rowName(r));
            }),
        );
        expect(changes, `${axis}=${String(v)} changes no answer`).toBe(true);
      }
    }
  });

  it('the blind-table check fails on a table whose traces are all the same (T5 positive control)', () => {
    const one = JSON.stringify(reference(ROWS[0]));
    expect(() => assertVaried(ROWS.map(() => one))).toThrow(/blind table/);
    expect(() => assertVaried(ROWS.map((r) => JSON.stringify(reference(r))))).not.toThrow();
  });

  const observed: string[] = [];

  it.each(ROWS.map((r) => [rowName(r), r] as const))('%s', async (_name, r) => {
    const { out, d } = await runRow(r);
    observed.push(JSON.stringify(out));
    expect(out).toEqual(reference(r));
    // T4: the deferred was hit, by the target that asked, and settled while the row's `arrivedOn` was shown.
    expect(d.calls).toHaveLength(1);
    expect(d.calls[0].from).toBe(r.requester);
    expect(d.calls[0].params.enabled).toBe(true);
    if (r.answer === 'none') {
      expect(d.settled).toEqual([]);
      expect(d.pendingCount()).toBe(1);
    } else {
      expect(d.settled).toEqual([{ from: r.requester, kind: r.answer, shownAt: r.arrivedOn }]);
      expect(d.pendingCount()).toBe(0);
    }
    // A failure that is not a refusal is logged, never shown.
    const logged = (errorSpy.current?.mock.calls ?? []).filter((c: unknown[]) => String(c[0]).includes('[AutoYesToggle]'));
    expect(logged).toHaveLength(r.answer === 'otherError' ? 1 : 0);
  });

  it('the observed traces are not all the same (T5)', () => {
    expect(observed).toHaveLength(ROWS.length);
    assertVaried(observed);
  });
});

describe('AutoYesToggle (#4481): the harness controls when the answer arrives (T4 positive control)', () => {
  it('settled at once instead of while B is shown: the trace differs from the reference', async () => {
    const r: Row = { requester: 'A', answer: 'refusal', arrivedOn: 'B', after: 'stay', flip: 'none', bKind: 'instance' };
    const { out, d } = await runRow(r, { settleImmediately: true });
    expect(d.settled).toEqual([{ from: 'A', kind: 'refusal', shownAt: 'A' }]);
    expect(out).not.toEqual(reference(r));
  });
});

// ---------------------------------------------------------------------------
// Named cases (the invariants of the brief, one by one) and N0 controls
// ---------------------------------------------------------------------------

function row(p: Partial<Row>): Row {
  return { requester: 'A', answer: 'refusal', arrivedOn: 'A', after: 'stay', flip: 'none', bKind: 'instance', ...p };
}
const last = (o: Obs[]): Obs => o[o.length - 1];

describe('AutoYesToggle (#4481): K8-I3 named cases', () => {
  it('A turned ON, B shown before the answer: B\'s switch can be pressed', async () => {
    const { out } = await runRow(row({ answer: 'none', arrivedOn: 'B' }));
    const heldOnB = out.find((o) => o.label === 'held-on-B');
    expect(heldOnB).toMatchObject({ shown: 'B', disabled: false, checked: false, notice: null });
    // ...and A's own switch is still held when shown again.
    cleanup();
    const { out: back } = await runRow(row({ answer: 'none', arrivedOn: 'B', after: 'B>A' }));
    expect(last(back)).toMatchObject({ shown: 'A', disabled: true });
  });

  it('A refused, then B, then back to A: A\'s refusal is shown again', async () => {
    const { out } = await runRow(row({ after: 'A>B>A' }));
    expect(out.map((o) => [o.label, o.shown, o.notice])).toEqual([
      ['start', 'A', null],
      ['requested', 'A', null],
      ['answered', 'A', view.message],
      ['after-0-A', 'A', view.message],
      ['after-1-B', 'B', null],
      ['after-2-A', 'A', view.message],
    ]);
  });

  it('A\'s refusal arrives while B is shown: not on B, shown when back on A', async () => {
    const { out } = await runRow(row({ arrivedOn: 'B', after: 'B>A' }));
    expect(out.find((o) => o.label === 'answered')).toMatchObject({ shown: 'B', notice: null, disabled: false });
    expect(last(out)).toMatchObject({ shown: 'A', notice: view.message, disabled: false, checked: false });
  });

  it('back on A, a new attempt on A drops the old refusal as before', async () => {
    const { out } = await runRow(row({ after: 'A>B>A' }));
    expect(last(out).notice).toBe(view.message);
    fireEvent.click(screen.getByRole('switch'));
    expect(screen.queryByTestId(NOTICE)).toBeNull();
  });

  it('#4436: A turned ON and OFF by another path after the refusal: the old refusal does not come back, also via B', async () => {
    const { out } = await runRow(row({ flip: 'A-after', after: 'A>B>A' }));
    const labels = out.map((o) => o.label);
    expect(out[labels.indexOf('answered')].notice).toBe(view.message); // positive control: it was shown
    const sinceOff = out.slice(labels.indexOf('A-off'));
    expect(sinceOff.map((o) => o.shown)).toEqual(['A', 'A', 'B', 'A']);
    expect(sinceOff.every((o) => o.notice === null)).toBe(true);
  });

  it('#959: refused after a local expiry on A, B visited, the poll catches up on A: the refusal stays', async () => {
    const onA = vi.fn<(p: AutoYesToggleParams) => Promise<void>>().mockRejectedValue(new ToolPolicyRefusalError(view));
    const onB = vi.fn<(p: AutoYesToggleParams) => Promise<void>>(() => Promise.resolve());
    const a = (enabled: boolean, expiresAt: number | null) => (
      <AutoYesToggle enabled={enabled} expiresAt={expiresAt} onToggle={onA} {...A_PROPS} />
    );
    const b = <AutoYesToggle enabled={false} expiresAt={null} onToggle={onB} {...B_PROPS.instance} />;
    const past = Date.now() - 1000;
    const { rerender } = render(a(true, past));
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(screen.getByText('autoYes.agreeAndEnable'));
    await screen.findByTestId(NOTICE);
    rerender(b);
    expect(screen.queryByTestId(NOTICE)).toBeNull();
    rerender(a(true, past));
    rerender(a(false, null)); // the poll catches up with the local expiry
    expect(screen.getByTestId(`${NOTICE}-message`).textContent).toBe(view.message);
  });
});

describe('AutoYesToggle (#4481): N0 — the control rounds have their positive controls', () => {
  it('not switched: the refusal is shown as before (positive control of the no-switch round)', async () => {
    const { out } = await runRow(row({}));
    expect(last(out)).toMatchObject({ shown: 'A', notice: view.message, disabled: false, checked: false });
  });

  it('no answer yet: no refusal, the asking switch is held (control) — and the same row with a refusal shows it', async () => {
    const { out } = await runRow(row({ answer: 'none' }));
    expect(last(out)).toMatchObject({ notice: null, disabled: true });
    cleanup();
    const { out: refused } = await runRow(row({ answer: 'refusal' }));
    expect(last(refused)).toMatchObject({ notice: view.message, disabled: false });
  });

  it('a failure that is not a refusal: nothing shown, logged — and a refusal in the same place is shown', async () => {
    const { out } = await runRow(row({ answer: 'otherError', after: 'A>B>A' }));
    expect(out.every((o) => o.notice === null)).toBe(true);
    cleanup();
    const { out: refused } = await runRow(row({ answer: 'refusal', after: 'A>B>A' }));
    expect(last(refused).notice).toBe(view.message);
  });

  it('antigravity stays OFF after its refusal, on every visit (the switch is never shown ON by a refused enabling)', async () => {
    const { out } = await runRow(row({ arrivedOn: 'B', after: 'B>A' }));
    expect(out.every((o) => o.checked === false)).toBe(true);
    cleanup();
    // Positive control: a success on the same target does show ON.
    const { out: ok } = await runRow(row({ answer: 'success', arrivedOn: 'B', after: 'B>A' }));
    expect(last(ok)).toMatchObject({ shown: 'A', checked: true });
  });
});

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
 *   - a change of a target's ON/OFF drops that target's refusal (#4436 / #4456),
 *     also a change made while another target is shown, once the toggle is told
 *     of it (r1: the parent's per-instance states, `instanceAutoYes`).
 *
 * The table is the product of the axes below (T1). The expected trace comes from
 * a reference model written from those invariants alone (T2): it never calls the
 * component or any of its helpers.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { AutoYesToggle, type AutoYesToggleParams } from '@/components/worktree/AutoYesToggle';
import { ToolPolicyRefusalError } from '@/lib/tool-policy/refusal-view';

const NOTICE = 'auto-yes-tool-policy-refusal';
const FAR = Date.now() + 3_600_000;

type Target = 'A' | 'B';
/** The refusal of each target says whose it is (r1): an answer in the wrong row is seen by its text. */
const MESSAGE: Record<Target, string> = {
  A: 'Refused by default for antigravity (4481 owner, A).',
  B: 'Refused by default for antigravity (4481 owner, B).',
};
const viewOf = (t: Target) => ({
  message: MESSAGE[t],
  links: { terms: 'https://antigravity.google/terms', faq: 'https://antigravity.google/docs/faq' },
});

// ---------------------------------------------------------------------------
// Axes (T1). R is the target that makes the main request, O the other one.
// T6: who asks (requester), what is shown when the answer arrives (before), and
// the kind of answer (answer) are separate axes.
// ---------------------------------------------------------------------------

/** The target that asks. The toggle is always mounted on A first, so B asking is not A asking (T8). */
const REQUESTERS = ['A', 'B'] as const satisfies readonly Target[];
type Kind = 'ON' | 'OFF';
/** ON: the confirm dialog's enabling. OFF: the switch of a target shown ON (the `displayEnabled` branch). */
const KINDS = ['ON', 'OFF'] as const satisfies readonly Kind[];
type Answer = 'refusal' | 'success' | 'otherError' | 'none';
const ANSWERS = ['refusal', 'success', 'otherError', 'none'] as const satisfies readonly Answer[];
type Before = 'R' | 'R>O' | 'R>O>R';
/** What is shown between the request and its answer; the answer arrives on the last of it. */
const BEFORES = ['R', 'R>O', 'R>O>R'] as const satisfies readonly Before[];
type After = 'stay' | 'R' | 'O>R';
/** What is shown after the answer. */
const AFTERS = ['stay', 'R', 'O>R'] as const satisfies readonly After[];
type Flip = 'none' | 'R-before' | 'R-after' | 'O-before' | 'O-after';
/**
 * ON then OFF of one target by another path (CLI, API, another tab), just before
 * or just after the answer — on whichever target is shown then, so also on a
 * target the toggle does not show (r1).
 */
const FLIPS = ['none', 'R-before', 'R-after', 'O-before', 'O-after'] as const satisfies readonly Flip[];
type Rel = 'instance-given' | 'instance-absent' | 'worktree-given' | 'tool-given';
/**
 * How B differs from A, and whether the parent hands the toggle the states of
 * its worktree's instances (`instanceAutoYes`). Only another instance of the
 * same worktree is in that map; another worktree's or another agent's state is
 * not (each parent hands the instances of the worktree it shows).
 */
const RELS = ['instance-given', 'instance-absent', 'worktree-given', 'tool-given'] as const satisfies readonly Rel[];
type Prior = 'none' | 'R-refused' | 'O-refused' | 'O-held';
/** What happened before the main request: an earlier refusal of R or of O, or a request of O still held. */
const PRIORS = ['none', 'R-refused', 'O-refused', 'O-held'] as const satisfies readonly Prior[];

interface Row {
  requester: Target;
  kind: Kind;
  answer: Answer;
  before: Before;
  after: After;
  flip: Flip;
  rel: Rel;
  prior: Prior;
}
const AXES = ['requester', 'kind', 'answer', 'before', 'after', 'flip', 'rel', 'prior'] as const satisfies readonly (keyof Row)[];

const EXCLUSIONS: ReadonlyArray<{ reason: string; when: (r: Row) => boolean }> = [
  {
    reason:
      'outside this issue: the OFF branch has no answer handling (only `.finally`), so a rejected OFF is an ' +
      'unhandled rejection in the product as it is (reported as a finding, not changed here)',
    when: (r) => r.kind === 'OFF' && (r.answer === 'refusal' || r.answer === 'otherError'),
  },
  {
    reason:
      'the same observations as prior=none: an OFF request needs R shown ON, and turning R ON drops the ' +
      'refusal R had (#4436), so the row is the prior=none row with one more ON step',
    when: (r) => r.kind === 'OFF' && r.prior === 'R-refused',
  },
];

function product(): Row[] {
  const rows: Row[] = [];
  for (const requester of REQUESTERS)
    for (const kind of KINDS)
      for (const answer of ANSWERS)
        for (const before of BEFORES)
          for (const after of AFTERS)
            for (const flip of FLIPS)
              for (const rel of RELS)
                for (const prior of PRIORS) rows.push({ requester, kind, answer, before, after, flip, rel, prior });
  return rows;
}
const ALL = product();
const ROWS = ALL.filter((r) => !EXCLUSIONS.some((e) => e.when(r)));
const rowName = (r: Row): string =>
  `req=${r.requester} ${r.kind} answer=${r.answer} before=${r.before} after=${r.after} flip=${r.flip} ${r.rel} prior=${r.prior}`;

// ---------------------------------------------------------------------------
// The script of one row: the events in the order they happen
// ---------------------------------------------------------------------------

type Event =
  | { type: 'show'; t: Target }
  | { type: 'request'; t: Target; main: boolean } // t's switch is pressed (and, for ON, the dialog agreed)
  | { type: 'answer'; t: Target; kind: Answer; main: boolean } // the held answer of t's request settles
  | { type: 'set'; t: Target; enabled: boolean } // the server's state of t changes
  | { type: 'observe'; label: string };

const other = (t: Target): Target => (t === 'A' ? 'B' : 'A');

function script(r: Row): Event[] {
  const R = r.requester;
  const O = other(R);
  const ev: Event[] = [];
  let shown: Target = 'A';
  const show = (t: Target, label: string): void => {
    shown = t;
    ev.push({ type: 'show', t }, { type: 'observe', label });
  };
  const flip = (t: Target, label: string): void => {
    ev.push({ type: 'set', t, enabled: true }, { type: 'observe', label: `${label}-on` });
    ev.push({ type: 'set', t, enabled: false }, { type: 'observe', label: `${label}-off` });
  };
  const rel = (t: Target): 'R' | 'O' => (t === R ? 'R' : 'O');

  // The mount is on A; 'pre-' steps only reach the first target the row needs.
  ev.push({ type: 'observe', label: 'pre-mount' });
  const first = r.prior.startsWith('O-') ? O : R;
  if (first !== shown) show(first, 'pre-show');

  if (r.prior === 'R-refused') {
    ev.push({ type: 'request', t: R, main: false }, { type: 'answer', t: R, kind: 'refusal', main: false });
    ev.push({ type: 'observe', label: 'prior-answered' });
  } else if (r.prior === 'O-refused' || r.prior === 'O-held') {
    ev.push({ type: 'request', t: O, main: false });
    if (r.prior === 'O-refused') ev.push({ type: 'answer', t: O, kind: 'refusal', main: false });
    ev.push({ type: 'observe', label: 'prior-answered' });
    show(R, 'prior-back-to-R');
  }

  ev.push({ type: 'request', t: R, main: true }, { type: 'observe', label: 'requested' });
  const beforeSeq: Target[] = r.before === 'R' ? [] : r.before === 'R>O' ? [O] : [O, R];
  beforeSeq.forEach((t, i) => show(t, `before-${i}-${rel(t)}`));
  if (r.flip === 'R-before') flip(R, 'flip-R');
  if (r.flip === 'O-before') flip(O, 'flip-O');
  if (r.answer !== 'none') {
    ev.push({ type: 'answer', t: R, kind: r.answer, main: true });
    // The parent's state follows a success (the next poll / the POST's own answer).
    if (r.answer === 'success') ev.push({ type: 'set', t: R, enabled: r.kind === 'ON' });
  }
  ev.push({ type: 'observe', label: `answered-on-${rel(shown)}` });
  if (r.flip === 'R-after') flip(R, 'flip-R');
  if (r.flip === 'O-after') flip(O, 'flip-O');
  const afterSeq: Target[] = r.after === 'stay' ? [] : r.after === 'R' ? [R] : [O, R];
  afterSeq.forEach((t, i) => show(t, `after-${i}-${rel(t)}`));
  return ev;
}

interface Obs {
  label: string;
  shown: Target;
  notice: string | null;
  disabled: boolean;
  checked: boolean;
}

const initialEnabled = (r: Row, t: Target): boolean => r.kind === 'OFF' && t === r.requester;

// ---------------------------------------------------------------------------
// T2: the reference model, from the invariants only
// ---------------------------------------------------------------------------

function reference(r: Row): Obs[] {
  interface M {
    enabled: boolean; // the server's state
    known: boolean | undefined; // the state the toggle was last told of for this target
    pending: boolean;
    refusal: string | null;
    epoch: number; // moves on every change of this target's ON/OFF the toggle is told of (#4436)
    askedIn: number;
  }
  const fresh = (t: Target): M => ({
    enabled: initialEnabled(r, t),
    known: undefined,
    pending: false,
    refusal: null,
    epoch: 0,
    askedIn: -1,
  });
  const m: Record<Target, M> = { A: fresh('A'), B: fresh('B') };
  let shown: Target = 'A';
  // The toggle is told of a target's state when it shows it, or (r1) through the
  // parent's per-instance states — which hold only the instances of the shown worktree.
  const told = (t: Target): boolean => t === shown || r.rel === 'instance-given';
  const tell = (t: Target): void => {
    const q = m[t];
    if (q.known === undefined) q.known = q.enabled;
    else if (q.known !== q.enabled) {
      q.known = q.enabled;
      q.epoch += 1;
      q.refusal = null;
    }
  };
  const tellAll = (): void => (['A', 'B'] as const).forEach((t) => told(t) && tell(t));
  tellAll();
  const out: Obs[] = [];
  for (const e of script(r)) {
    switch (e.type) {
      case 'show':
        shown = e.t;
        tellAll();
        break;
      case 'request': {
        const q = m[e.t];
        q.pending = true;
        if (!q.enabled) {
          q.refusal = null; // a new enabling replaces the last refusal of this target only
          q.askedIn = q.epoch;
        }
        break;
      }
      case 'answer': {
        const q = m[e.t];
        q.pending = false;
        // The answer belongs to the target that asked; kept only if its ON/OFF did not change since.
        if (e.kind === 'refusal' && q.epoch === q.askedIn) q.refusal = MESSAGE[e.t];
        break;
      }
      case 'set':
        m[e.t].enabled = e.enabled;
        if (told(e.t)) tell(e.t);
        break;
      case 'observe': {
        const q = m[shown];
        out.push({
          label: e.label,
          shown,
          // A refusal is shown only for the shown target, only while it is OFF.
          notice: q.refusal !== null && !q.enabled ? q.refusal : null,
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
const B_PROPS: Record<Rel, TargetProps> = {
  'instance-given': { worktreeId: 'wt-1', instanceId: 'antigravity-2', cliToolName: 'antigravity' },
  'instance-absent': { worktreeId: 'wt-1', instanceId: 'antigravity-2', cliToolName: 'antigravity' },
  'worktree-given': { worktreeId: 'wt-2', instanceId: 'antigravity', cliToolName: 'antigravity' },
  'tool-given': { worktreeId: 'wt-1', instanceId: 'antigravity', cliToolName: 'claude' },
};

/** r1: the per-instance states the parent hands (the shape the product takes in step 2). */
interface InstanceAutoYes {
  cliToolId: string;
  enabled: boolean;
  expiresAt: number | null;
}
type StateProps = { instanceAutoYes?: Readonly<Record<string, InstanceAutoYes>> };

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
function makeDeferreds() {
  const calls: Call[] = [];
  const settled: Settled[] = [];
  const held: Array<{ from: Target; resolve: () => void; reject: (e: unknown) => void }> = [];
  const forTarget = (from: Target) =>
    vi.fn<(p: AutoYesToggleParams) => Promise<void>>((params) => {
      calls.push({ from, params });
      return new Promise<void>((resolve, reject) => {
        held.push({ from, resolve, reject });
      });
    });
  return {
    calls,
    settled,
    onToggle: { A: forTarget('A'), B: forTarget('B') },
    settle(from: Target, kind: Answer, shownAt: Target): void {
      const i = held.findIndex((h) => h.from === from);
      if (i < 0) throw new Error(`no held answer of ${from} to settle`);
      const [d] = held.splice(i, 1);
      settled.push({ from, kind, shownAt });
      if (kind === 'success') d.resolve();
      else if (kind === 'refusal') d.reject(new ToolPolicyRefusalError(viewOf(from)));
      else d.reject(new Error('network down (4481)'));
    },
    heldCount: () => held.length,
  };
}

interface RunOptions {
  /** T4 self check: settle the main answer at the request, ignoring the row's `before`. */
  settleAtRequest?: boolean;
}

async function runRow(r: Row, opts: RunOptions = {}) {
  const d = makeDeferreds();
  const server: Record<Target, boolean> = { A: initialEnabled(r, 'A'), B: initialEnabled(r, 'B') };
  const props: Record<Target, TargetProps> = { A: A_PROPS, B: B_PROPS[r.rel] };
  let shown: Target = 'A';
  const entry = (t: Target): InstanceAutoYes => ({
    cliToolId: props[t].cliToolName,
    enabled: server[t],
    expiresAt: server[t] ? FAR : null,
  });
  const stateProps = (t: Target): StateProps => {
    if (r.rel === 'instance-absent') return {};
    if (r.rel === 'instance-given') {
      return { instanceAutoYes: { [props.A.instanceId]: entry('A'), [props.B.instanceId]: entry('B') } };
    }
    return { instanceAutoYes: { [props[t].instanceId]: entry(t) } };
  };
  const el = (t: Target) => (
    <AutoYesToggle
      enabled={server[t]}
      expiresAt={server[t] ? FAR : null}
      onToggle={d.onToggle[t]}
      {...props[t]}
      {...stateProps(t)}
    />
  );
  const { rerender, container } = render(el('A'));
  const sw = (): HTMLButtonElement => {
    const s = container.querySelector<HTMLButtonElement>('[role="switch"]');
    if (!s) throw new Error('no switch');
    return s;
  };
  const out: Obs[] = [];
  for (const e of script(r)) {
    switch (e.type) {
      case 'show':
        shown = e.t;
        rerender(el(shown));
        break;
      case 'request': {
        if (e.t !== shown) throw new Error('a request on a target not shown');
        const wasOn = sw().getAttribute('aria-checked') === 'true';
        fireEvent.click(sw());
        if (!wasOn) {
          const confirm = document.querySelector<HTMLElement>('[data-testid="confirm-button"]');
          if (!confirm) throw new Error('no confirm dialog');
          fireEvent.click(confirm);
        }
        if (e.main && opts.settleAtRequest && r.answer !== 'none') {
          await act(async () => {
            d.settle(e.t, r.answer, shown);
          });
        }
        break;
      }
      case 'answer':
        if (!(e.main && opts.settleAtRequest)) {
          await act(async () => {
            d.settle(e.t, e.kind, shown);
          });
        }
        break;
      case 'set':
        server[e.t] = e.enabled;
        rerender(el(shown));
        break;
      case 'observe':
        out.push({
          label: e.label,
          shown,
          notice: container.querySelector(`[data-testid="${NOTICE}-message"]`)?.textContent ?? null,
          disabled: sw().disabled,
          checked: sw().getAttribute('aria-checked') === 'true',
        });
        break;
    }
  }
  return { out, d };
}

/** T4: the calls and settles a row must produce. */
function expectedCalls(r: Row): { calls: Array<{ from: Target; enabled: boolean }>; settled: Settled[] } {
  const R = r.requester;
  const O = other(R);
  const calls: Array<{ from: Target; enabled: boolean }> = [];
  const settled: Settled[] = [];
  if (r.prior === 'R-refused') {
    calls.push({ from: R, enabled: true });
    settled.push({ from: R, kind: 'refusal', shownAt: R });
  } else if (r.prior !== 'none') {
    calls.push({ from: O, enabled: true });
    if (r.prior === 'O-refused') settled.push({ from: O, kind: 'refusal', shownAt: O });
  }
  calls.push({ from: R, enabled: r.kind === 'ON' });
  const arrivedOn = r.before === 'R>O' ? O : R;
  if (r.answer !== 'none') settled.push({ from: R, kind: r.answer, shownAt: arrivedOn });
  return { calls, settled };
}

/** T8: a trace in terms of R and O, without the steps that only reach the first target. */
function normalized(r: Row, out: readonly Obs[]): string {
  const R = r.requester;
  return JSON.stringify(
    out
      .filter((o) => !o.label.startsWith('pre-'))
      .map((o) => ({
        ...o,
        shown: o.shown === R ? 'R' : 'O',
        notice: o.notice === null ? null : o.notice === MESSAGE[R] ? 'msg-R' : o.notice === MESSAGE[other(R)] ? 'msg-O' : o.notice,
      })),
  );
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

/** rel values declared the same (T3): none of them tells the toggle of the other target's state. */
const UNTOLD_RELS = ['instance-absent', 'worktree-given', 'tool-given'] as const satisfies readonly Rel[];

describe('AutoYesToggle (#4481): the shown target owns its refusal and in-flight mark — the table', () => {
  it('the table is the product of the axes minus the declared exclusions, with unique names (T1)', () => {
    const size =
      REQUESTERS.length * KINDS.length * ANSWERS.length * BEFORES.length * AFTERS.length * FLIPS.length * RELS.length * PRIORS.length;
    expect(ALL).toHaveLength(size);
    expect(size).toBe(11520);
    const counts = EXCLUSIONS.map((e) => ALL.filter(e.when).length);
    expect(counts).toEqual([2880, 1440]);
    const both = ALL.filter((r) => EXCLUSIONS.every((e) => e.when(r))).length;
    expect(both).toBe(720); // OFF x R-refused x (refusal | otherError) is in both
    const excluded = ALL.filter((r) => EXCLUSIONS.some((e) => e.when(r))).length;
    expect(excluded).toBe(2880 + 1440 - 720);
    expect(ROWS).toHaveLength(size - excluded);
    expect(new Set(ROWS.map(rowName)).size).toBe(ROWS.length);
    for (const e of EXCLUSIONS) expect(e.reason.length).toBeGreaterThan(20);
  });

  it('each value of each axis changes the expected trace (T3), except the values declared the same', () => {
    const exp = new Map(ROWS.map((r) => [rowName(r), JSON.stringify(reference(r))]));
    for (const axis of AXES) {
      // requester: declared the same up to the names (T8, asserted on the product below).
      if (axis === 'requester') continue;
      const values = [...new Set(ALL.map((r) => r[axis]))];
      for (const v of values) {
        const changes = ROWS.some(
          (r) =>
            r[axis] === v &&
            values.some((w) => {
              if (w === v) return false;
              if (axis === 'rel' && (UNTOLD_RELS as readonly string[]).includes(String(v)) && (UNTOLD_RELS as readonly string[]).includes(String(w))) return false;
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

  const observed = new Map<string, readonly Obs[]>();

  it.each(ROWS.map((r) => [rowName(r), r] as const))('%s', async (_name, r) => {
    const { out, d } = await runRow(r);
    observed.set(rowName(r), out);
    expect(out).toEqual(reference(r));
    // T4: the deferreds were hit by the targets that asked, and settled while the row's targets were shown.
    const exp = expectedCalls(r);
    expect(d.calls.map((c) => ({ from: c.from, enabled: c.params.enabled }))).toEqual(exp.calls);
    expect(d.settled).toEqual(exp.settled);
    expect(d.heldCount()).toBe(exp.calls.length - exp.settled.length);
    // A failure that is not a refusal is logged, never shown.
    const logged = (errorSpy.current?.mock.calls ?? []).filter((c: unknown[]) => String(c[0]).includes('[AutoYesToggle]'));
    expect(logged).toHaveLength(r.answer === 'otherError' ? 1 : 0);
  });

  it('the observed traces are not all the same (T5)', () => {
    expect(observed.size).toBe(ROWS.length);
    assertVaried([...observed.values()].map((o) => JSON.stringify(o)));
  });

  it('T8: B asking is A asking with the names swapped — on the product\'s observations', () => {
    expect(observed.size).toBe(ROWS.length);
    let pairs = 0;
    for (const r of ROWS) {
      if (r.requester !== 'A') continue;
      const twin = { ...r, requester: 'B' as const };
      const a = observed.get(rowName(r));
      const b = observed.get(rowName(twin));
      expect(a && b, rowName(r)).toBeTruthy();
      expect(normalized(twin, b!), rowName(twin)).toBe(normalized(r, a!));
      pairs += 1;
    }
    expect(pairs).toBe(ROWS.length / 2);
    // Positive control: the normalization keeps who is shown, so a swap is seen.
    const r0 = ROWS.find((r) => r.requester === 'A' && r.prior === 'none' && r.before === 'R>O')!;
    expect(normalized({ ...r0, requester: 'B' }, observed.get(rowName(r0))!)).not.toBe(normalized(r0, observed.get(rowName(r0))!));
  });

  it('T8: a second request of R (prior=R-refused) goes on as a first one (prior=none) from the request on', () => {
    const suffix = (r: Row): string => {
      const o = observed.get(rowName(r))!;
      return normalized(r, o.slice(o.findIndex((x) => x.label === 'requested')));
    };
    let pairs = 0;
    for (const r of ROWS) {
      if (r.prior !== 'R-refused') continue;
      expect(suffix(r), rowName(r)).toBe(suffix({ ...r, prior: 'none' }));
      pairs += 1;
    }
    expect(pairs).toBeGreaterThan(0);
    // Positive control: before the request the two differ (R's earlier refusal is shown).
    const r = ROWS.find((x) => x.prior === 'R-refused')!;
    expect(observed.get(rowName(r))!.find((o) => o.label === 'prior-answered')!.notice).toBe(MESSAGE[r.requester]);
  });

  it('T3: the rel values declared the same give the same observations on the product, and instance-given does not', () => {
    let groups = 0;
    let differs = 0;
    for (const r of ROWS) {
      if (r.rel !== 'instance-absent') continue;
      const base = JSON.stringify(observed.get(rowName(r)));
      for (const v of UNTOLD_RELS) expect(JSON.stringify(observed.get(rowName({ ...r, rel: v }))), `${rowName(r)} vs ${v}`).toBe(base);
      if (JSON.stringify(observed.get(rowName({ ...r, rel: 'instance-given' }))) !== base) differs += 1;
      groups += 1;
    }
    expect(groups).toBe(ROWS.length / RELS.length);
    expect(differs).toBeGreaterThan(0);
  });
});

describe('AutoYesToggle (#4481): the harness controls when the answer arrives (T4 positive control)', () => {
  it('settled at the request instead of while O is shown: the trace differs from the reference', async () => {
    const r: Row = {
      requester: 'A', kind: 'ON', answer: 'refusal', before: 'R>O', after: 'stay', flip: 'none', rel: 'instance-absent', prior: 'none',
    };
    const { out, d } = await runRow(r, { settleAtRequest: true });
    expect(d.settled).toEqual([{ from: 'A', kind: 'refusal', shownAt: 'A' }]);
    expect(out).not.toEqual(reference(r));
  });
});

// ---------------------------------------------------------------------------
// Named cases (the invariants of the brief, one by one) and N0 controls
// ---------------------------------------------------------------------------

function row(p: Partial<Row>): Row {
  return {
    requester: 'A', kind: 'ON', answer: 'refusal', before: 'R', after: 'stay', flip: 'none', rel: 'instance-absent', prior: 'none', ...p,
  };
}
const last = (o: Obs[]): Obs => o[o.length - 1];
const at = (o: Obs[], label: string): Obs => {
  const x = o.find((y) => y.label === label);
  if (!x) throw new Error(`no step ${label}`);
  return x;
};

describe('AutoYesToggle (#4481): K8-I3 named cases', () => {
  it('A turned ON, B shown before the answer: B\'s switch can be pressed; back on A it is still held', async () => {
    const { out } = await runRow(row({ answer: 'none', before: 'R>O>R' }));
    expect(at(out, 'before-0-O')).toMatchObject({ shown: 'B', disabled: false, checked: false, notice: null });
    expect(at(out, 'before-1-R')).toMatchObject({ shown: 'A', disabled: true });
  });

  it('A turned OFF, B shown before the answer: B\'s switch can be pressed', async () => {
    const { out } = await runRow(row({ kind: 'OFF', answer: 'none', before: 'R>O' }));
    expect(at(out, 'before-0-O')).toMatchObject({ shown: 'B', disabled: false });
  });

  it('A refused, then B, then back to A: A\'s refusal is shown again', async () => {
    const { out } = await runRow(row({ after: 'O>R' }));
    expect(out.filter((o) => !o.label.startsWith('pre-')).map((o) => [o.label, o.shown, o.notice])).toEqual([
      ['requested', 'A', null],
      ['answered-on-R', 'A', MESSAGE.A],
      ['after-0-O', 'B', null],
      ['after-1-R', 'A', MESSAGE.A],
    ]);
  });

  it('A\'s refusal arrives while B is shown: not on B, shown when back on A', async () => {
    const { out } = await runRow(row({ before: 'R>O', after: 'R' }));
    expect(at(out, 'answered-on-O')).toMatchObject({ shown: 'B', notice: null, disabled: false });
    expect(last(out)).toMatchObject({ shown: 'A', notice: MESSAGE.A, disabled: false, checked: false });
  });

  it('B asks (the toggle was mounted on A): B\'s refusal is B\'s, A shows none', async () => {
    const { out } = await runRow(row({ requester: 'B', after: 'O>R' }));
    expect(at(out, 'answered-on-R')).toMatchObject({ shown: 'B', notice: MESSAGE.B });
    expect(at(out, 'after-0-O')).toMatchObject({ shown: 'A', notice: null });
  });

  it('A refused, then B asks and is answered: A\'s refusal is still A\'s', async () => {
    const { out } = await runRow(row({ requester: 'B', prior: 'O-refused', answer: 'success', after: 'O>R' }));
    expect(at(out, 'after-0-O')).toMatchObject({ shown: 'A', notice: MESSAGE.A });
  });

  it('A held, B asks and is answered: A\'s switch is still held', async () => {
    const { out } = await runRow(row({ requester: 'B', prior: 'O-held', answer: 'success', after: 'O>R' }));
    expect(at(out, 'after-0-O')).toMatchObject({ shown: 'A', disabled: true });
  });

  it('A refused, B turned OFF: A\'s refusal is still A\'s', async () => {
    const { out } = await runRow(row({ requester: 'B', kind: 'OFF', prior: 'O-refused', answer: 'success', after: 'O>R' }));
    expect(at(out, 'after-0-O')).toMatchObject({ shown: 'A', notice: MESSAGE.A });
  });

  it('the answer arrives after A→B→A while it was held: still A\'s refusal', async () => {
    const { out } = await runRow(row({ before: 'R>O>R' }));
    expect(at(out, 'answered-on-R')).toMatchObject({ shown: 'A', notice: MESSAGE.A });
  });

  it('back on A, a new attempt on A drops the old refusal as before', async () => {
    const { out } = await runRow(row({ after: 'O>R' }));
    expect(last(out).notice).toBe(MESSAGE.A);
    const sw = document.querySelector<HTMLButtonElement>('[role="switch"]')!;
    fireEvent.click(sw);
    expect(document.querySelector(`[data-testid="${NOTICE}"]`)).toBeNull();
  });

  it('#4436: A turned ON and OFF by another path while A is shown: the old refusal does not come back, also via B', async () => {
    const { out } = await runRow(row({ flip: 'R-after', after: 'O>R' }));
    expect(at(out, 'answered-on-R').notice).toBe(MESSAGE.A); // positive control: it was shown
    const labels = out.map((o) => o.label);
    const sinceOff = out.slice(labels.indexOf('flip-R-off'));
    expect(sinceOff.map((o) => o.shown)).toEqual(['A', 'B', 'A']);
    expect(sinceOff.every((o) => o.notice === null)).toBe(true);
  });

  it('#4436 (r1): A turned ON and OFF by another path while B is shown, the parent tells the toggle: back on A, no old refusal', async () => {
    const { out } = await runRow(row({ before: 'R>O', flip: 'R-after', after: 'R', rel: 'instance-given' }));
    expect(at(out, 'flip-R-off')).toMatchObject({ shown: 'B', notice: null });
    expect(last(out)).toMatchObject({ shown: 'A', notice: null, checked: false });
  });

  it('control: the same without the parent\'s states — the toggle cannot see it and shows A\'s refusal (as it is)', async () => {
    const { out } = await runRow(row({ before: 'R>O', flip: 'R-after', after: 'R', rel: 'instance-absent' }));
    expect(last(out)).toMatchObject({ shown: 'A', notice: MESSAGE.A });
  });

  it('#959: refused after a local expiry on A, B visited, the poll catches up on A: the refusal stays', async () => {
    const onA = vi.fn<(p: AutoYesToggleParams) => Promise<void>>().mockRejectedValue(new ToolPolicyRefusalError(viewOf('A')));
    const onB = vi.fn<(p: AutoYesToggleParams) => Promise<void>>(() => Promise.resolve());
    const past = Date.now() - 1000;
    const states = (aOn: boolean, aExp: number | null): StateProps => ({
      instanceAutoYes: {
        antigravity: { cliToolId: 'antigravity', enabled: aOn, expiresAt: aExp },
        'antigravity-2': { cliToolId: 'antigravity', enabled: false, expiresAt: null },
      },
    });
    const a = (enabled: boolean, expiresAt: number | null) => (
      <AutoYesToggle enabled={enabled} expiresAt={expiresAt} onToggle={onA} {...A_PROPS} {...states(enabled, expiresAt)} />
    );
    const b = (aOn: boolean, aExp: number | null) => (
      <AutoYesToggle enabled={false} expiresAt={null} onToggle={onB} {...B_PROPS['instance-given']} {...states(aOn, aExp)} />
    );
    const { rerender, container, findByTestId } = render(a(true, past));
    const sw = () => container.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(sw().getAttribute('aria-checked')).toBe('false');
    fireEvent.click(sw());
    fireEvent.click(document.querySelector<HTMLElement>('[data-testid="confirm-button"]')!);
    await findByTestId(NOTICE);
    rerender(b(true, past));
    expect(container.querySelector(`[data-testid="${NOTICE}"]`)).toBeNull();
    rerender(b(false, null)); // the poll catches up with A's expiry while B is shown
    rerender(a(false, null));
    expect(container.querySelector(`[data-testid="${NOTICE}-message"]`)?.textContent).toBe(MESSAGE.A);
  });
});

describe('AutoYesToggle (#4481): N0 — the control rounds have their positive controls', () => {
  it('not switched: the refusal is shown as before (positive control of the no-switch round)', async () => {
    const { out } = await runRow(row({}));
    expect(last(out)).toMatchObject({ shown: 'A', notice: MESSAGE.A, disabled: false, checked: false });
  });

  it('no answer yet: no refusal, the asking switch is held (control) — and the same row with a refusal shows it', async () => {
    const { out } = await runRow(row({ answer: 'none' }));
    expect(last(out)).toMatchObject({ notice: null, disabled: true });
    cleanup();
    const { out: refused } = await runRow(row({ answer: 'refusal' }));
    expect(last(refused)).toMatchObject({ notice: MESSAGE.A, disabled: false });
  });

  it('a failure that is not a refusal: nothing shown, logged — and a refusal in the same place is shown', async () => {
    const { out } = await runRow(row({ answer: 'otherError', after: 'O>R' }));
    expect(out.every((o) => o.notice === null)).toBe(true);
    cleanup();
    const { out: refused } = await runRow(row({ answer: 'refusal', after: 'O>R' }));
    expect(last(refused).notice).toBe(MESSAGE.A);
  });

  it('antigravity stays OFF after its refusal, on every visit — and a success on the same target does show ON', async () => {
    const { out } = await runRow(row({ before: 'R>O', after: 'R' }));
    expect(out.every((o) => o.checked === false)).toBe(true);
    cleanup();
    const { out: ok } = await runRow(row({ answer: 'success', before: 'R>O', after: 'R' }));
    expect(last(ok)).toMatchObject({ shown: 'A', checked: true });
  });
});

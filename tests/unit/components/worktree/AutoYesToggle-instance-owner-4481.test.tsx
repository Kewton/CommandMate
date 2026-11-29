/**
 * Issue #4481 (K8-I3): the instance shown and the owner of the Auto-Yes toggle's
 * refusal and in-flight mark are always the same.
 *
 * The toggle stays mounted while its parent switches the instance in place (the
 * phone tab, a split's dropdown, a Sessions tile), so the refusal and the
 * in-flight mark are kept per target (worktree, instance, agent):
 *   - an answer goes to the target that asked, whatever is shown when it arrives;
 *   - what is shown is the shown target's own refusal and in-flight mark;
 *   - a change of a target's ON/OFF drops that target's refusal (#4436 / #4456),
 *     also a change made while another target is shown, once the toggle is told
 *     of it (r1: the parent's per-instance states, `instanceAutoYes`);
 *   - coming back to a target shows its refusal again only when the parent read
 *     that target's state after the refusal (human answer (iii) 11-29 17:25:
 *     "when it is not known, drop it"). A read is told by the entry's
 *     `readToken` changing; a parent that hands no states tells nothing, so the
 *     refusal is dropped on coming back (as on develop).
 *
 * Two tables, each the product of its axes (T1). The expected trace comes from a
 * reference model written from those invariants alone (T2): it never calls the
 * component or any of its helpers.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { AutoYesToggle, type AutoYesInstanceState, type AutoYesToggleParams } from '@/components/worktree/AutoYesToggle';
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
type After = 'stay' | 'O>R';
/** What is shown after the answer (from wherever the answer left the screen). */
const AFTERS = ['stay', 'O>R'] as const satisfies readonly After[];
type Flip = 'none' | 'R-before' | 'R-after' | 'O-before' | 'O-after';
/**
 * ON then OFF of one target by another path (CLI, API, another tab), just before
 * or just after the answer — on whichever target is shown then, so also on a
 * target the toggle does not show (r1). Each step is a read by the parent.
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
type Reread = 'none' | 'R' | 'O';
/**
 * r2: right after the answer, the parent reads one target's state again, which
 * finds it unchanged (a poll, the 12 s whole-worktree read, a tile list read).
 * A read that finds ON→OFF is a flip (above).
 */
const REREADS = ['none', 'R', 'O'] as const satisfies readonly Reread[];
type ShownEntry = 'agree' | 'stale';
/**
 * r2 (table 2): the shown target's own entry in `instanceAutoYes` agrees with
 * the `enabled` the toggle is given, or is stale (SessionTile: `enabled` comes
 * from the hook's override, the map from the tile's row). The shown target's
 * ON/OFF is its `enabled` (`displayEnabled`); its entry is not read for it.
 */
const SHOWN_ENTRIES = ['agree', 'stale'] as const satisfies readonly ShownEntry[];

interface Row {
  requester: Target;
  kind: Kind;
  answer: Answer;
  before: Before;
  after: After;
  flip: Flip;
  rel: Rel;
  prior: Prior;
  reread: Reread;
  shownEntry: ShownEntry;
}
const AXES = ['requester', 'kind', 'answer', 'before', 'after', 'flip', 'rel', 'prior', 'reread'] as const satisfies readonly (keyof Row)[];

/** Table 1: every axis but `shownEntry` (agree), no exclusion (T10). */
function table1(): Row[] {
  const rows: Row[] = [];
  for (const requester of REQUESTERS)
    for (const kind of KINDS)
      for (const answer of ANSWERS)
        for (const before of BEFORES)
          for (const after of AFTERS)
            for (const flip of FLIPS)
              for (const rel of RELS)
                for (const prior of PRIORS)
                  for (const reread of REREADS)
                    rows.push({ requester, kind, answer, before, after, flip, rel, prior, reread, shownEntry: 'agree' });
  return rows;
}
/**
 * Table 2: the stale shown entry (SHOWN_ENTRIES[1]), crossed with the axes that
 * move what is shown and read. Fixed, with the reason: flip=none and prior=none
 * (table 1 crosses them; a flip is a read that also changes ON/OFF, which drops
 * the refusal in both forms), before ∈ {R, R>O} and reread ∈ {none, R} (the
 * answer on either target, and the read that decides a return).
 */
const T2_BEFORES = ['R', 'R>O'] as const satisfies readonly Before[];
const T2_REREADS = ['none', 'R'] as const satisfies readonly Reread[];
function table2(): Row[] {
  const rows: Row[] = [];
  for (const requester of REQUESTERS)
    for (const kind of KINDS)
      for (const answer of ANSWERS)
        for (const before of T2_BEFORES)
          for (const after of AFTERS)
            for (const rel of RELS)
              for (const reread of T2_REREADS)
                rows.push({ requester, kind, answer, before, after, flip: 'none', rel, prior: 'none', reread, shownEntry: SHOWN_ENTRIES[1] });
  return rows;
}
const ROWS1 = table1();
const ROWS2 = table2();
const rowName = (r: Row): string =>
  `req=${r.requester} ${r.kind} answer=${r.answer} before=${r.before} after=${r.after} flip=${r.flip} ${r.rel} prior=${r.prior} reread=${r.reread}${r.shownEntry === 'stale' ? ' shown-entry=stale' : ''}`;

// ---------------------------------------------------------------------------
// The script of one row: the events in the order they happen
// ---------------------------------------------------------------------------

type Event =
  | { type: 'show'; t: Target }
  | { type: 'request'; t: Target; main: boolean } // t's switch is pressed (and, for ON, the dialog agreed)
  | { type: 'answer'; t: Target; kind: Answer; main: boolean } // the held answer of t's request settles
  | { type: 'set'; t: Target; enabled: boolean } // the parent reads t's state and finds it changed
  | { type: 'reread'; t: Target } // the parent reads t's state and finds it unchanged
  | { type: 'observe'; label: string };

const other = (t: Target): Target => (t === 'A' ? 'B' : 'A');

/** The OFF request needs R shown ON; after a prior refusal R is ON only once another path turned it ON. */
const initialEnabled = (r: Row, t: Target): boolean => r.kind === 'OFF' && t === r.requester && r.prior !== 'R-refused';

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
    if (r.kind === 'OFF') {
      // The second request of R is an OFF (T8): another path turns R ON first.
      ev.push({ type: 'set', t: R, enabled: true }, { type: 'observe', label: 'prior-R-on' });
    }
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
  if (r.reread !== 'none') {
    ev.push({ type: 'reread', t: r.reread === 'R' ? R : O }, { type: 'observe', label: `reread-${r.reread}` });
  }
  if (r.flip === 'R-after') flip(R, 'flip-R');
  if (r.flip === 'O-after') flip(O, 'flip-O');
  const afterSeq: Target[] = r.after === 'stay' ? [] : [O, R];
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

// ---------------------------------------------------------------------------
// T2: the reference model, from the invariants only
// ---------------------------------------------------------------------------

function reference(r: Row): { obs: Obs[]; escaped: number } {
  interface M {
    enabled: boolean; // the server's state
    known: boolean | undefined; // the ON/OFF the toggle was last told of for this target
    seenRead: number | undefined; // the parent's read of this target the toggle was last told of
    pending: boolean;
    pendingKind: Kind | null;
    refusal: string | null;
    refusalRead: number | undefined; // the read the toggle knew when the refusal arrived
    epoch: number; // moves on every change of this target's ON/OFF the toggle is told of (#4436)
    askedIn: number;
  }
  const fresh = (t: Target): M => ({
    enabled: initialEnabled(r, t),
    known: undefined,
    seenRead: undefined,
    pending: false,
    pendingKind: null,
    refusal: null,
    refusalRead: undefined,
    epoch: 0,
    askedIn: -1,
  });
  const m: Record<Target, M> = { A: fresh('A'), B: fresh('B') };
  const reads: Record<Target, number> = { A: 1, B: 1 };
  const hasMap = r.rel !== 'instance-absent';
  let shown: Target = 'A';
  let escaped = 0;
  // The toggle is told of a target's ON/OFF when it shows it, or (r1) through the
  // parent's per-instance states — which hold only the instances of the shown
  // worktree. It is told of a read only through those states.
  const toldState = (t: Target): boolean => t === shown || r.rel === 'instance-given';
  const toldRead = (t: Target): boolean => hasMap && (t === shown || r.rel === 'instance-given');
  const tell = (t: Target): void => {
    const q = m[t];
    if (toldRead(t)) q.seenRead = reads[t];
    if (!toldState(t)) return;
    if (q.known === undefined) q.known = q.enabled;
    else if (q.known !== q.enabled) {
      q.known = q.enabled;
      q.epoch += 1;
      q.refusal = null;
    }
  };
  const tellAll = (): void => (['A', 'B'] as const).forEach(tell);
  tellAll();
  const out: Obs[] = [];
  for (const e of script(r)) {
    switch (e.type) {
      case 'show': {
        const from = shown;
        shown = e.t;
        tellAll();
        const q = m[e.t];
        // (iii): coming back, a refusal stays only if the parent read the target since it.
        if (from !== e.t && q.refusal !== null && q.seenRead === q.refusalRead) q.refusal = null;
        break;
      }
      case 'request': {
        const q = m[e.t];
        q.pending = true;
        q.pendingKind = q.enabled ? 'OFF' : 'ON';
        if (!q.enabled) {
          q.refusal = null; // a new enabling replaces the last refusal of this target only
          q.askedIn = q.epoch;
        }
        break;
      }
      case 'answer': {
        const q = m[e.t];
        const kind = q.pendingKind;
        q.pending = false;
        q.pendingKind = null;
        if (kind === 'OFF') {
          // T10, as it is: a rejected OFF shows nothing, logs nothing, and escapes as a rejection.
          if (e.kind === 'refusal' || e.kind === 'otherError') escaped += 1;
          break;
        }
        // The answer belongs to the target that asked; kept only if its ON/OFF did not change since.
        if (e.kind === 'refusal' && q.epoch === q.askedIn) {
          q.refusal = MESSAGE[e.t];
          q.refusalRead = q.seenRead;
        }
        break;
      }
      case 'set':
        m[e.t].enabled = e.enabled;
        reads[e.t] += 1;
        tellAll();
        break;
      case 'reread':
        reads[e.t] += 1;
        tellAll();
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
  return { obs: out, escaped };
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

/**
 * r1/r2: the per-instance states the parent hands (`instanceAutoYes`). `readToken`
 * (r2) is a new object each time the parent reads that instance's state.
 */
type InstanceAutoYes = AutoYesInstanceState & { readToken?: object };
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

/**
 * T4: the deferred answers. Each call and each settle is recorded with what was
 * shown at the time. T10: the promise handed out reports a rejection that
 * escapes the product's own `.finally` (the OFF branch), instead of leaving it
 * unhandled.
 */
function makeDeferreds() {
  const calls: Call[] = [];
  const settled: Settled[] = [];
  const escaped: unknown[] = [];
  const held: Array<{ from: Target; resolve: () => void; reject: (e: unknown) => void }> = [];
  const forTarget = (from: Target) =>
    vi.fn<(p: AutoYesToggleParams) => Promise<void>>((params) => {
      calls.push({ from, params });
      const p = new Promise<void>((resolve, reject) => {
        held.push({ from, resolve, reject });
      });
      const ownFinally = p.finally.bind(p);
      p.finally = (cb?: (() => void) | null) => {
        const q = ownFinally(cb);
        q.catch((err: unknown) => {
          escaped.push(err);
        });
        return q;
      };
      return p;
    });
  return {
    calls,
    settled,
    escaped,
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
  const readToken: Record<Target, object> = { A: {}, B: {} };
  const props: Record<Target, TargetProps> = { A: A_PROPS, B: B_PROPS[r.rel] };
  let shown: Target = 'A';
  const entry = (t: Target, stale: boolean): InstanceAutoYes => {
    const on = stale ? !server[t] : server[t];
    return { cliToolId: props[t].cliToolName, enabled: on, expiresAt: on ? FAR : null, readToken: readToken[t] };
  };
  const stateProps = (t: Target): StateProps => {
    const stale = (x: Target): boolean => r.shownEntry === 'stale' && x === t;
    if (r.rel === 'instance-absent') return {};
    if (r.rel === 'instance-given') {
      return { instanceAutoYes: { [props.A.instanceId]: entry('A', stale('A')), [props.B.instanceId]: entry('B', stale('B')) } };
    }
    return { instanceAutoYes: { [props[t].instanceId]: entry(t, stale(t)) } };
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
        readToken[e.t] = {};
        rerender(el(shown));
        break;
      case 'reread':
        readToken[e.t] = {};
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
  // Let a rejection that escapes reach its observer.
  await act(async () => {
    await Promise.resolve();
  });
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

async function checkRow(r: Row, observed: Map<string, readonly Obs[]>): Promise<void> {
  const { out, d } = await runRow(r);
  observed.set(rowName(r), out);
  const ref = reference(r);
  expect(out).toEqual(ref.obs);
  // T4: the deferreds were hit by the targets that asked, and settled while the row's targets were shown.
  const exp = expectedCalls(r);
  expect(d.calls.map((c) => ({ from: c.from, enabled: c.params.enabled }))).toEqual(exp.calls);
  expect(d.settled).toEqual(exp.settled);
  expect(d.heldCount()).toBe(exp.calls.length - exp.settled.length);
  // T10: a rejected OFF escapes as it does today; nothing else escapes.
  expect(d.escaped).toHaveLength(ref.escaped);
  // A failure of an enabling that is not a refusal is logged, never shown; a rejected OFF is not logged.
  const logged = (errorSpy.current?.mock.calls ?? []).filter((c: unknown[]) => String(c[0]).includes('[AutoYesToggle]'));
  expect(logged).toHaveLength(r.kind === 'ON' && r.answer === 'otherError' ? 1 : 0);
}

// ---------------------------------------------------------------------------
// Table 1
// ---------------------------------------------------------------------------

/** rel values declared the same (T3): the parent hands only the shown worktree-and-agent's entry. */
const SHOWN_ONLY_RELS = ['worktree-given', 'tool-given'] as const satisfies readonly Rel[];

const observed1 = new Map<string, readonly Obs[]>();
const observed2 = new Map<string, readonly Obs[]>();

describe('AutoYesToggle (#4481): table 1 — the shown target owns its refusal and in-flight mark', () => {
  it('table 1 is the product of its axes, with no exclusion and unique names (T1, T10)', () => {
    const size =
      REQUESTERS.length * KINDS.length * ANSWERS.length * BEFORES.length * AFTERS.length *
      FLIPS.length * RELS.length * PRIORS.length * REREADS.length;
    expect(size).toBe(23040);
    expect(ROWS1).toHaveLength(size);
    expect(new Set(ROWS1.map(rowName)).size).toBe(ROWS1.length);
  });

  it('each value of each axis changes the expected trace (T3), except the values declared the same', () => {
    const exp = new Map(ROWS1.map((r) => [rowName(r), JSON.stringify(reference(r))]));
    const sameRel = (v: unknown, w: unknown): boolean =>
      (SHOWN_ONLY_RELS as readonly unknown[]).includes(v) && (SHOWN_ONLY_RELS as readonly unknown[]).includes(w);
    for (const axis of AXES) {
      // requester: declared the same up to the names (T8, asserted on the product below).
      if (axis === 'requester') continue;
      const values = [...new Set(ROWS1.map((r) => r[axis]))];
      for (const v of values) {
        const changes = ROWS1.some(
          (r) =>
            r[axis] === v &&
            values.some((w) => {
              if (w === v || (axis === 'rel' && sameRel(v, w))) return false;
              const twin = exp.get(rowName({ ...r, [axis]: w } as Row));
              return twin !== undefined && twin !== exp.get(rowName(r));
            }),
        );
        expect(changes, `${axis}=${String(v)} changes no answer`).toBe(true);
      }
    }
  });

  it('the blind-table check fails on a table whose traces are all the same (T5 positive control)', () => {
    const one = JSON.stringify(reference(ROWS1[0]));
    expect(() => assertVaried(ROWS1.map(() => one))).toThrow(/blind table/);
    expect(() => assertVaried(ROWS1.map((r) => JSON.stringify(reference(r))))).not.toThrow();
  });

  it.each(ROWS1.map((r) => [rowName(r), r] as const))('%s', async (_name, r) => {
    await checkRow(r, observed1);
  });

  it('the observed traces are not all the same (T5)', () => {
    expect(observed1.size).toBe(ROWS1.length);
    assertVaried([...observed1.values()].map((o) => JSON.stringify(o)));
  });

  it('T8: B asking is A asking with the names swapped — on the product\'s observations', () => {
    expect(observed1.size).toBe(ROWS1.length);
    let pairs = 0;
    for (const r of ROWS1) {
      if (r.requester !== 'A') continue;
      const twin = { ...r, requester: 'B' as const };
      const a = observed1.get(rowName(r));
      const b = observed1.get(rowName(twin));
      expect(a && b, rowName(r)).toBeTruthy();
      expect(normalized(twin, b!), rowName(twin)).toBe(normalized(r, a!));
      pairs += 1;
    }
    expect(pairs).toBe(ROWS1.length / 2);
    // Positive control: the normalization keeps who is shown, so a swap is seen.
    const r0 = ROWS1.find((r) => r.requester === 'A' && r.prior === 'none' && r.before === 'R>O')!;
    expect(normalized({ ...r0, requester: 'B' }, observed1.get(rowName(r0))!)).not.toBe(normalized(r0, observed1.get(rowName(r0))!));
  });

  it('T8: a second request of R (prior=R-refused, ON and OFF) goes on as a first one (prior=none) from the request on', () => {
    const suffix = (r: Row): string => {
      const o = observed1.get(rowName(r))!;
      return normalized(r, o.slice(o.findIndex((x) => x.label === 'requested')));
    };
    const pairs: Record<Kind, number> = { ON: 0, OFF: 0 };
    for (const r of ROWS1) {
      if (r.prior !== 'R-refused') continue;
      expect(suffix(r), rowName(r)).toBe(suffix({ ...r, prior: 'none' }));
      pairs[r.kind] += 1;
    }
    expect(pairs.ON).toBeGreaterThan(0);
    expect(pairs.OFF).toBeGreaterThan(0);
    // Positive control: before the request the two differ (R's earlier refusal is shown, then dropped by ON for OFF).
    for (const kind of KINDS) {
      const r = ROWS1.find((x) => x.prior === 'R-refused' && x.kind === kind)!;
      expect(observed1.get(rowName(r))!.find((o) => o.label === 'prior-answered')!.notice).toBe(MESSAGE[r.requester]);
    }
    const off = ROWS1.find((x) => x.prior === 'R-refused' && x.kind === 'OFF')!;
    expect(observed1.get(rowName(off))!.find((o) => o.label === 'prior-R-on')).toMatchObject({ notice: null, checked: true });
  });

  it('T3: the rel values declared the same give the same observations on the product, and the others do not', () => {
    let groups = 0;
    const differs: Record<'instance-given' | 'instance-absent', number> = { 'instance-given': 0, 'instance-absent': 0 };
    for (const r of ROWS1) {
      if (r.rel !== 'worktree-given') continue;
      const base = JSON.stringify(observed1.get(rowName(r)));
      expect(JSON.stringify(observed1.get(rowName({ ...r, rel: 'tool-given' }))), rowName(r)).toBe(base);
      for (const v of ['instance-given', 'instance-absent'] as const) {
        if (JSON.stringify(observed1.get(rowName({ ...r, rel: v }))) !== base) differs[v] += 1;
      }
      groups += 1;
    }
    expect(groups).toBe(ROWS1.length / RELS.length);
    expect(differs['instance-given']).toBeGreaterThan(0);
    expect(differs['instance-absent']).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Table 2 (r2): the shown target's own entry disagrees with its `enabled`
// ---------------------------------------------------------------------------

describe('AutoYesToggle (#4481): table 2 — the shown target reads its ON/OFF from `enabled`, not from its entry', () => {
  it('table 2 is the product of its axes, with unique names (T1)', () => {
    const size =
      REQUESTERS.length * KINDS.length * ANSWERS.length * T2_BEFORES.length * AFTERS.length * RELS.length * T2_REREADS.length;
    expect(size).toBe(512);
    expect(ROWS2).toHaveLength(size);
    expect(new Set(ROWS2.map(rowName)).size).toBe(ROWS2.length);
    // Every row of table 2 has its agreeing twin in table 1.
    const names1 = new Set(ROWS1.map(rowName));
    for (const r of ROWS2) expect(names1.has(rowName({ ...r, shownEntry: 'agree' })), rowName(r)).toBe(true);
  });

  it.each(ROWS2.map((r) => [rowName(r), r] as const))('%s', async (_name, r) => {
    await checkRow(r, observed2);
  });

  it('T3: a stale shown entry is declared the same as an agreeing one — the product\'s observations are the same', () => {
    expect(observed2.size).toBe(ROWS2.length);
    for (const r of ROWS2) {
      const twin = observed1.get(rowName({ ...r, shownEntry: 'agree' }));
      expect(twin, rowName(r)).toBeDefined();
      expect(JSON.stringify(observed2.get(rowName(r))), rowName(r)).toBe(JSON.stringify(twin));
    }
  });
});

describe('AutoYesToggle (#4481): the harness controls when the answer arrives (T4 positive control)', () => {
  it('settled at the request instead of while O is shown: the trace differs from the reference', async () => {
    const r = row({ before: 'R>O' });
    const { out, d } = await runRow(r, { settleAtRequest: true });
    expect(d.settled).toEqual([{ from: 'A', kind: 'refusal', shownAt: 'A' }]);
    expect(out).not.toEqual(reference(r).obs);
  });

  it('a rejected OFF is seen by the harness (T10 positive control): without the observer it would be unhandled', async () => {
    const { d } = await runRow(row({ kind: 'OFF', answer: 'refusal' }));
    expect(d.escaped).toHaveLength(1);
    expect(d.escaped[0]).toBeInstanceOf(ToolPolicyRefusalError);
    cleanup();
    const { d: ok } = await runRow(row({ kind: 'OFF', answer: 'success' }));
    expect(ok.escaped).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Named cases (the invariants of the brief, one by one) and N0 controls
// ---------------------------------------------------------------------------

function row(p: Partial<Row>): Row {
  return {
    requester: 'A', kind: 'ON', answer: 'refusal', before: 'R', after: 'stay', flip: 'none',
    rel: 'instance-absent', prior: 'none', reread: 'none', shownEntry: 'agree', ...p,
  };
}
const last = (o: Obs[]): Obs => o[o.length - 1];
const at = (o: Obs[], label: string): Obs => {
  const x = o.find((y) => y.label === label);
  if (!x) throw new Error(`no step ${label}`);
  return x;
};
const GIVEN = { rel: 'instance-given' } as const;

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

  it('(iii) A refused, the parent read A again, then B and back to A: A\'s refusal is shown again', async () => {
    const { out } = await runRow(row({ ...GIVEN, reread: 'R', after: 'O>R' }));
    expect(out.filter((o) => !o.label.startsWith('pre-')).map((o) => [o.label, o.shown, o.notice])).toEqual([
      ['requested', 'A', null],
      ['answered-on-R', 'A', MESSAGE.A],
      ['reread-R', 'A', MESSAGE.A],
      ['after-0-O', 'B', null],
      ['after-1-R', 'A', MESSAGE.A],
    ]);
  });

  it('(iii) A refused, not read again, then B and back to A: dropped — also when B was read', async () => {
    for (const reread of ['none', 'O'] as const) {
      const { out } = await runRow(row({ ...GIVEN, reread, after: 'O>R' }));
      expect(at(out, 'answered-on-R').notice).toBe(MESSAGE.A); // positive control: it was shown
      expect(last(out), reread).toMatchObject({ shown: 'A', notice: null });
      cleanup();
    }
  });

  it('(iii) a parent that hands no states: back on A the refusal is dropped (develop\'s form), even after a read', async () => {
    const { out } = await runRow(row({ rel: 'instance-absent', reread: 'R', after: 'O>R' }));
    expect(at(out, 'answered-on-R').notice).toBe(MESSAGE.A);
    expect(last(out)).toMatchObject({ shown: 'A', notice: null });
  });

  it('A\'s refusal arrives while B is shown: not on B; back on A after a read of A, shown', async () => {
    const { out } = await runRow(row({ ...GIVEN, before: 'R>O', reread: 'R', after: 'O>R' }));
    expect(at(out, 'answered-on-O')).toMatchObject({ shown: 'B', notice: null, disabled: false });
    expect(last(out)).toMatchObject({ shown: 'A', notice: MESSAGE.A, disabled: false, checked: false });
  });

  it('B asks (the toggle was mounted on A): B\'s refusal is B\'s, A shows none', async () => {
    const { out } = await runRow(row({ requester: 'B', after: 'O>R' }));
    expect(at(out, 'answered-on-R')).toMatchObject({ shown: 'B', notice: MESSAGE.B });
    expect(at(out, 'after-0-O')).toMatchObject({ shown: 'A', notice: null });
  });

  it('A refused, then B asks and is answered, A read again: A\'s refusal is still A\'s', async () => {
    const { out } = await runRow(row({ ...GIVEN, requester: 'B', prior: 'O-refused', answer: 'success', reread: 'O', after: 'O>R' }));
    expect(at(out, 'after-0-O')).toMatchObject({ shown: 'A', notice: MESSAGE.A });
  });

  it('A held, B asks and is answered: A\'s switch is still held', async () => {
    const { out } = await runRow(row({ requester: 'B', prior: 'O-held', answer: 'success', after: 'O>R' }));
    expect(at(out, 'after-0-O')).toMatchObject({ shown: 'A', disabled: true });
  });

  it('A refused, B turned OFF, A read again: A\'s refusal is still A\'s', async () => {
    const { out } = await runRow(row({ ...GIVEN, requester: 'B', kind: 'OFF', prior: 'O-refused', answer: 'success', reread: 'O', after: 'O>R' }));
    expect(at(out, 'after-0-O')).toMatchObject({ shown: 'A', notice: MESSAGE.A });
  });

  it('T10: A\'s OFF rejected (refusal or another failure): nothing shown, A\'s switch is released, B is untouched', async () => {
    for (const answer of ['refusal', 'otherError'] as const) {
      const { out, d } = await runRow(row({ kind: 'OFF', answer, before: 'R>O', after: 'O>R' }));
      expect(out.every((o) => o.notice === null), answer).toBe(true);
      expect(last(out), answer).toMatchObject({ shown: 'A', disabled: false, checked: true });
      expect(at(out, 'answered-on-O'), answer).toMatchObject({ shown: 'B', disabled: false });
      expect(d.escaped, answer).toHaveLength(1);
      cleanup();
    }
  });

  it('the answer arrives after A→B→A while it was held: still A\'s refusal', async () => {
    const { out } = await runRow(row({ before: 'R>O>R' }));
    expect(at(out, 'answered-on-R')).toMatchObject({ shown: 'A', notice: MESSAGE.A });
  });

  it('back on A, a new attempt on A drops the old refusal as before', async () => {
    const { out } = await runRow(row({ ...GIVEN, reread: 'R', after: 'O>R' }));
    expect(last(out).notice).toBe(MESSAGE.A);
    const sw = document.querySelector<HTMLButtonElement>('[role="switch"]')!;
    fireEvent.click(sw);
    expect(document.querySelector(`[data-testid="${NOTICE}"]`)).toBeNull();
  });

  it('#4436: A turned ON and OFF by another path while A is shown: the old refusal does not come back, also via B', async () => {
    const { out } = await runRow(row({ ...GIVEN, flip: 'R-after', after: 'O>R' }));
    expect(at(out, 'answered-on-R').notice).toBe(MESSAGE.A); // positive control: it was shown
    const labels = out.map((o) => o.label);
    const sinceOff = out.slice(labels.indexOf('flip-R-off'));
    expect(sinceOff.map((o) => o.shown)).toEqual(['A', 'B', 'A']);
    expect(sinceOff.every((o) => o.notice === null)).toBe(true);
  });

  it('#4436 (r1): A turned ON and OFF by another path while B is shown, the parent tells the toggle: back on A, no old refusal', async () => {
    const { out } = await runRow(row({ ...GIVEN, before: 'R>O', flip: 'R-after', after: 'O>R' }));
    expect(at(out, 'flip-R-off')).toMatchObject({ shown: 'B', notice: null });
    expect(last(out)).toMatchObject({ shown: 'A', notice: null, checked: false });
  });

  it('#959: refused after a local expiry on A, B visited, A read again and the poll catches up on A: the refusal stays', async () => {
    const onA = vi.fn<(p: AutoYesToggleParams) => Promise<void>>().mockRejectedValue(new ToolPolicyRefusalError(viewOf('A')));
    const onB = vi.fn<(p: AutoYesToggleParams) => Promise<void>>(() => Promise.resolve());
    const past = Date.now() - 1000;
    const TOKEN_B = {};
    const states = (aOn: boolean, aExp: number | null, token: object): StateProps => ({
      instanceAutoYes: {
        antigravity: { cliToolId: 'antigravity', enabled: aOn, expiresAt: aExp, readToken: token },
        'antigravity-2': { cliToolId: 'antigravity', enabled: false, expiresAt: null, readToken: TOKEN_B },
      },
    });
    const t1 = {};
    const t2 = {};
    const a = (enabled: boolean, expiresAt: number | null, token: object) => (
      <AutoYesToggle enabled={enabled} expiresAt={expiresAt} onToggle={onA} {...A_PROPS} {...states(enabled, expiresAt, token)} />
    );
    const b = (aOn: boolean, aExp: number | null, token: object) => (
      <AutoYesToggle enabled={false} expiresAt={null} onToggle={onB} {...B_PROPS['instance-given']} {...states(aOn, aExp, token)} />
    );
    const { rerender, container, findByTestId } = render(a(true, past, t1));
    const sw = () => container.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(sw().getAttribute('aria-checked')).toBe('false');
    fireEvent.click(sw());
    fireEvent.click(document.querySelector<HTMLElement>('[data-testid="confirm-button"]')!);
    await findByTestId(NOTICE);
    rerender(b(true, past, t1));
    expect(container.querySelector(`[data-testid="${NOTICE}"]`)).toBeNull();
    rerender(b(false, null, t2)); // the poll catches up with A's expiry while B is shown: a read of A
    rerender(a(false, null, t2));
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
    const { out } = await runRow(row({ ...GIVEN, answer: 'otherError', reread: 'R', after: 'O>R' }));
    expect(out.every((o) => o.notice === null)).toBe(true);
    cleanup();
    const { out: refused } = await runRow(row({ ...GIVEN, answer: 'refusal', reread: 'R', after: 'O>R' }));
    expect(last(refused).notice).toBe(MESSAGE.A);
  });

  it('antigravity stays OFF after its refusal, on every visit — and a success on the same target does show ON', async () => {
    const { out } = await runRow(row({ ...GIVEN, before: 'R>O', reread: 'R', after: 'O>R' }));
    expect(out.every((o) => o.checked === false)).toBe(true);
    cleanup();
    const { out: ok } = await runRow(row({ ...GIVEN, answer: 'success', before: 'R>O', after: 'O>R' }));
    expect(last(ok)).toMatchObject({ shown: 'A', checked: true });
  });
});

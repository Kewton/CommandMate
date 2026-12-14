/**
 * Issue #4833: the shared part of the AutoYesToggle instance-owner tests (#4481).
 *
 * The axes, the two tables, the reference model, the harness and the row check were
 * moved here unchanged from `AutoYesToggle-instance-owner-4481.test.tsx`, so that the
 * rows can run in 12 files (one per answer × reread) instead of one file that holds a
 * CI shard for 10 minutes. The invariants are described in that file.
 *
 * Not a `*.test.*` file: vitest does not run it. `registerSlice()` registers the rows of
 * one file, and takes the answer and the reread from the name of that file only.
 */

import { basename } from 'node:path';
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { AutoYesToggle, type AutoYesInstanceState, type AutoYesToggleParams } from '@/components/worktree/AutoYesToggle';
import { ToolPolicyRefusalError } from '@/lib/tool-policy/refusal-view';

export const NOTICE = 'auto-yes-tool-policy-refusal';
const FAR = Date.now() + 3_600_000;

type Target = 'A' | 'B';
/** The refusal of each target says whose it is (r1): an answer in the wrong row is seen by its text. */
export const MESSAGE: Record<Target, string> = {
  A: 'Refused by default for antigravity (4481 owner, A).',
  B: 'Refused by default for antigravity (4481 owner, B).',
};
export const viewOf = (t: Target) => ({
  message: MESSAGE[t],
  links: { terms: 'https://antigravity.google/terms', faq: 'https://antigravity.google/docs/faq' },
});

// ---------------------------------------------------------------------------
// Axes (T1). R is the target that makes the main request, O the other one.
// T6: who asks (requester), what is shown when the answer arrives (before), and
// the kind of answer (answer) are separate axes.
// ---------------------------------------------------------------------------

/** The target that asks. The toggle is always mounted on A first, so B asking is not A asking (T8). */
export const REQUESTERS = ['A', 'B'] as const satisfies readonly Target[];
type Kind = 'ON' | 'OFF';
/** ON: the confirm dialog's enabling. OFF: the switch of a target shown ON (the `displayEnabled` branch). */
export const KINDS = ['ON', 'OFF'] as const satisfies readonly Kind[];
type Answer = 'refusal' | 'success' | 'otherError' | 'none';
export const ANSWERS = ['refusal', 'success', 'otherError', 'none'] as const satisfies readonly Answer[];
type Before = 'R' | 'R>O' | 'R>O>R';
/** What is shown between the request and its answer; the answer arrives on the last of it. */
export const BEFORES = ['R', 'R>O', 'R>O>R'] as const satisfies readonly Before[];
type After = 'stay' | 'O>R';
/** What is shown after the answer (from wherever the answer left the screen). */
export const AFTERS = ['stay', 'O>R'] as const satisfies readonly After[];
type Flip = 'none' | 'R-before' | 'R-after' | 'O-before' | 'O-after';
/**
 * ON then OFF of one target by another path (CLI, API, another tab), just before
 * or just after the answer — on whichever target is shown then, so also on a
 * target the toggle does not show (r1). Each step is a read by the parent.
 */
export const FLIPS = ['none', 'R-before', 'R-after', 'O-before', 'O-after'] as const satisfies readonly Flip[];
export type Rel = 'instance-given' | 'instance-absent' | 'worktree-given' | 'tool-given';
/**
 * How B differs from A, and whether the parent hands the toggle the states of
 * its worktree's instances (`instanceAutoYes`). Only another instance of the
 * same worktree is in that map; another worktree's or another agent's state is
 * not (each parent hands the instances of the worktree it shows).
 */
export const RELS = ['instance-given', 'instance-absent', 'worktree-given', 'tool-given'] as const satisfies readonly Rel[];
type Prior = 'none' | 'R-refused' | 'O-refused' | 'O-held';
/** What happened before the main request: an earlier refusal of R or of O, or a request of O still held. */
export const PRIORS = ['none', 'R-refused', 'O-refused', 'O-held'] as const satisfies readonly Prior[];
type Reread = 'none' | 'R' | 'O';
/**
 * r2: right after the answer, the parent reads one target's state again, which
 * finds it unchanged (a poll, the 12 s whole-worktree read, a tile list read).
 * A read that finds ON→OFF is a flip (above).
 */
export const REREADS = ['none', 'R', 'O'] as const satisfies readonly Reread[];
type ShownEntry = 'agree' | 'stale';
/**
 * r2 (table 2): the shown target's own entry in `instanceAutoYes` agrees with
 * the `enabled` the toggle is given, or is stale (SessionTile: `enabled` comes
 * from the hook's override, the map from the tile's row). The shown target's
 * ON/OFF is its `enabled` (`displayEnabled`); its entry is not read for it.
 */
const SHOWN_ENTRIES = ['agree', 'stale'] as const satisfies readonly ShownEntry[];

export interface Row {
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
export const AXES = ['requester', 'kind', 'answer', 'before', 'after', 'flip', 'rel', 'prior', 'reread'] as const satisfies readonly (keyof Row)[];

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
export const T2_BEFORES = ['R', 'R>O'] as const satisfies readonly Before[];
export const T2_REREADS = ['none', 'R'] as const satisfies readonly Reread[];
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
export const ROWS1 = table1();
export const ROWS2 = table2();
export const rowName = (r: Row): string =>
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

export interface Obs {
  label: string;
  shown: Target;
  notice: string | null;
  disabled: boolean;
  checked: boolean;
}

// ---------------------------------------------------------------------------
// T2: the reference model, from the invariants only
// ---------------------------------------------------------------------------

export function reference(r: Row): { obs: Obs[]; escaped: number } {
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
export const A_PROPS: TargetProps = { worktreeId: 'wt-1', instanceId: 'antigravity', cliToolName: 'antigravity' };
export const B_PROPS: Record<Rel, TargetProps> = {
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
export type StateProps = { instanceAutoYes?: Readonly<Record<string, InstanceAutoYes>> };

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

export async function runRow(r: Row, opts: RunOptions = {}) {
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
export function installSpies(): void {
  beforeEach(() => {
    errorSpy.current = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    errorSpy.current?.mockRestore();
  });
}

/** T5: the table is not blind — its traces are not all the same. */
export function assertVaried(traces: readonly string[]): void {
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

export function row(p: Partial<Row>): Row {
  return {
    requester: 'A', kind: 'ON', answer: 'refusal', before: 'R', after: 'stay', flip: 'none',
    rel: 'instance-absent', prior: 'none', reread: 'none', shownEntry: 'agree', ...p,
  };
}
export const last = (o: Obs[]): Obs => o[o.length - 1];
export const at = (o: Obs[], label: string): Obs => {
  const x = o.find((y) => y.label === label);
  if (!x) throw new Error(`no step ${label}`);
  return x;
};

// ---------------------------------------------------------------------------
// The slices (#4833): one test file per (answer, reread)
// ---------------------------------------------------------------------------

/**
 * `tmux` に意味は無い。vitest は path のハッシュで shard を決めるので、散る語を選んだ。
 * 変えるなら割り振りを計算し直す（#4833）。
 */
export const SLICE_PREFIX = 'AutoYesToggle-instance-owner-4481-tmux-answer-';
const SLICE_NAME = /^AutoYesToggle-instance-owner-4481-tmux-answer-([A-Za-z]+)-reread-([A-Za-z]+)\.test\.tsx$/;

interface Slice {
  answer: Answer;
  reread: Reread;
}

/** The slice a file name states. Throws on a name of another form or a value that is not on its axis. */
function sliceOf(fileName: string): Slice {
  const m = SLICE_NAME.exec(fileName);
  if (!m) throw new Error(`not a slice file name: ${fileName}`);
  const answer = ANSWERS.find((a) => a === m[1]);
  const reread = REREADS.find((x) => x === m[2]);
  if (answer === undefined) throw new Error(`${fileName}: answer=${m[1]} is not a value of the axis`);
  if (reread === undefined) throw new Error(`${fileName}: reread=${m[2]} is not a value of the axis`);
  return { answer, reread };
}

/** The rows of one slice, in the order of the table. Table 2 has no row with reread=O. */
function rowsOf(table: 1 | 2, answer: Answer, reread: Reread): Row[] {
  return (table === 1 ? ROWS1 : ROWS2).filter((r) => r.answer === answer && r.reread === reread);
}

/** The problems of a list of slice file names; empty when the files hold every row of both tables exactly once. */
export function checkPartition(fileNames: readonly string[]): string[] {
  const problems: string[] = [];
  const count = ANSWERS.length * REREADS.length;
  if (fileNames.length !== count) problems.push(`${fileNames.length} slice files, not ${count}`);
  const slices: Slice[] = [];
  for (const f of fileNames) {
    try {
      slices.push(sliceOf(f));
    } catch (e) {
      problems.push((e as Error).message);
    }
  }
  for (const answer of ANSWERS) {
    for (const reread of REREADS) {
      const n = slices.filter((s) => s.answer === answer && s.reread === reread).length;
      if (n !== 1) problems.push(`answer=${answer} reread=${reread} is in ${n} files`);
    }
  }
  for (const [table, rows] of [[1, ROWS1], [2, ROWS2]] as const) {
    const held = new Map<string, number>();
    for (const s of slices) {
      const own = rowsOf(table, s.answer, s.reread);
      if (table === 1 && own.length !== ROWS1.length / count) {
        problems.push(`answer=${s.answer} reread=${s.reread} holds ${own.length} rows of table 1, not ${ROWS1.length / count}`);
      }
      for (const r of own) held.set(rowName(r), (held.get(rowName(r)) ?? 0) + 1);
    }
    const names = new Set(rows.map(rowName));
    const missing = [...names].filter((n) => !held.has(n)).length;
    const repeated = [...held.values()].filter((n) => n > 1).length;
    const foreign = [...held.keys()].filter((n) => !names.has(n)).length;
    if (missing + repeated + foreign > 0) {
      problems.push(`table ${table}: ${missing} rows in no file, ${repeated} in more than one, ${foreign} not of the table`);
    }
  }
  return problems;
}

/** All a slice file may hold besides its docblock: the values come from its name, so none is written in it. */
const SLICE_BODY = [
  "import { installSpies, registerSlice } from './AutoYesToggle-instance-owner-4481.shared';",
  'installSpies();',
  'registerSlice();',
];

/** The problems of the source of one slice file. */
export function checkSliceSource(source: string): string[] {
  const problems: string[] = [];
  const docblock = /^\/\*\*[\s\S]*?\*\//.exec(source)?.[0] ?? '';
  if (!/^ \* @vitest-environment jsdom$/m.test(docblock)) problems.push('no jsdom docblock');
  const body = source.slice(docblock.length).split('\n').filter((l) => l.trim() !== '');
  if (body.join('\n') !== SLICE_BODY.join('\n')) problems.push(`the body is not the import, installSpies() and one registerSlice(): ${body.join(' ')}`);
  return problems;
}

/**
 * Registers the rows of the calling test file and the checks that read their
 * observations, under the names they had in the single file. Each check runs on
 * the rows of this file; the axes it compares (requester, prior, rel, shownEntry)
 * are not the ones the files are cut by, so every compared pair is in one file.
 */
export function registerSlice(): void {
  const { answer, reread } = sliceOf(basename(expect.getState().testPath ?? ''));
  const rows1 = rowsOf(1, answer, reread);
  const rows2 = rowsOf(2, answer, reread);
  const observed1 = new Map<string, readonly Obs[]>();
  const observed2 = new Map<string, readonly Obs[]>();

  describe('AutoYesToggle (#4481): table 1 — the shown target owns its refusal and in-flight mark', () => {
    it.each(rows1.map((r) => [rowName(r), r] as const))('%s', async (_name, r) => {
      await checkRow(r, observed1);
    });

    it('the observed traces are not all the same (T5)', () => {
      // The rows that ran are the rows of the table, read without `rowsOf` (#4833): a row dropped from rows1 is seen.
      expect([...observed1.keys()].sort()).toEqual(ROWS1.filter((r) => r.answer === answer && r.reread === reread).map(rowName).sort());
      expect(observed1.size).toBe(rows1.length);
      assertVaried([...observed1.values()].map((o) => JSON.stringify(o)));
    });

    it('T8: B asking is A asking with the names swapped — on the product\'s observations', () => {
      expect(observed1.size).toBe(rows1.length);
      let pairs = 0;
      for (const r of rows1) {
        if (r.requester !== 'A') continue;
        const twin = { ...r, requester: 'B' as const };
        const a = observed1.get(rowName(r));
        const b = observed1.get(rowName(twin));
        expect(a && b, rowName(r)).toBeTruthy();
        expect(normalized(twin, b!), rowName(twin)).toBe(normalized(r, a!));
        pairs += 1;
      }
      expect(pairs).toBe(rows1.length / 2);
      // Positive control: the normalization keeps who is shown, so a swap is seen.
      const r0 = rows1.find((r) => r.requester === 'A' && r.prior === 'none' && r.before === 'R>O')!;
      expect(normalized({ ...r0, requester: 'B' }, observed1.get(rowName(r0))!)).not.toBe(normalized(r0, observed1.get(rowName(r0))!));
    });

    it('T8: a second request of R (prior=R-refused, ON and OFF) goes on as a first one (prior=none) from the request on', () => {
      const suffix = (r: Row): string => {
        const o = observed1.get(rowName(r))!;
        return normalized(r, o.slice(o.findIndex((x) => x.label === 'requested')));
      };
      const pairs: Record<Kind, number> = { ON: 0, OFF: 0 };
      for (const r of rows1) {
        if (r.prior !== 'R-refused') continue;
        expect(suffix(r), rowName(r)).toBe(suffix({ ...r, prior: 'none' }));
        pairs[r.kind] += 1;
      }
      expect(pairs.ON).toBeGreaterThan(0);
      expect(pairs.OFF).toBeGreaterThan(0);
      // Positive control: before the request the two differ (R's earlier refusal is shown, then dropped by ON for OFF).
      for (const kind of KINDS) {
        const r = rows1.find((x) => x.prior === 'R-refused' && x.kind === kind)!;
        expect(observed1.get(rowName(r))!.find((o) => o.label === 'prior-answered')!.notice).toBe(MESSAGE[r.requester]);
      }
      const off = rows1.find((x) => x.prior === 'R-refused' && x.kind === 'OFF')!;
      expect(observed1.get(rowName(off))!.find((o) => o.label === 'prior-R-on')).toMatchObject({ notice: null, checked: true });
    });

    it('T3: the rel values declared the same give the same observations on the product, and the others do not', () => {
      let groups = 0;
      const differs: Record<'instance-given' | 'instance-absent', number> = { 'instance-given': 0, 'instance-absent': 0 };
      for (const r of rows1) {
        if (r.rel !== 'worktree-given') continue;
        const base = JSON.stringify(observed1.get(rowName(r)));
        expect(JSON.stringify(observed1.get(rowName({ ...r, rel: 'tool-given' }))), rowName(r)).toBe(base);
        for (const v of ['instance-given', 'instance-absent'] as const) {
          if (JSON.stringify(observed1.get(rowName({ ...r, rel: v }))) !== base) differs[v] += 1;
        }
        groups += 1;
      }
      expect(groups).toBe(rows1.length / RELS.length);
      expect(differs['instance-given']).toBeGreaterThan(0);
      expect(differs['instance-absent']).toBeGreaterThan(0);
    });
  });

  // reread=O is not on the axis of table 2, so its checks are not registered. Read from the
  // axis, not from rows2: rows2 losing all its rows must fail the check, not remove it.
  if ((T2_REREADS as readonly Reread[]).includes(reread)) {
    describe('AutoYesToggle (#4481): table 2 — the shown target reads its ON/OFF from `enabled`, not from its entry', () => {
      it.each(rows2.map((r) => [rowName(r), r] as const))('%s', async (_name, r) => {
        await checkRow(r, observed2);
      });

      it('T3: a stale shown entry is declared the same as an agreeing one — the product\'s observations are the same', () => {
        // As in T5 of table 1: a row dropped from rows2 is seen.
        expect([...observed2.keys()].sort()).toEqual(ROWS2.filter((r) => r.answer === answer && r.reread === reread).map(rowName).sort());
        expect(observed2.size).toBe(rows2.length);
        for (const r of rows2) {
          const twin = observed1.get(rowName({ ...r, shownEntry: 'agree' }));
          expect(twin, rowName(r)).toBeDefined();
          expect(JSON.stringify(observed2.get(rowName(r))), rowName(r)).toBe(JSON.stringify(twin));
        }
      });
    });
  }
}

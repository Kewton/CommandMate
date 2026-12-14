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
 * The rows run in 12 files, `AutoYesToggle-instance-owner-4481-tmux-answer-<A>-reread-<R>.test.tsx`
 * (#4833); the tables, the model and the harness are in the `.shared.tsx` file. Here:
 * the checks of the tables themselves, the named cases, and the check that the 12
 * files hold every row exactly once.
 *
 * @vitest-environment jsdom
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { AutoYesToggle, type AutoYesToggleParams } from '@/components/worktree/AutoYesToggle';
import { ToolPolicyRefusalError } from '@/lib/tool-policy/refusal-view';
import {
  A_PROPS, AFTERS, ANSWERS, AXES, B_PROPS, BEFORES, FLIPS, KINDS, MESSAGE, NOTICE, PRIORS, RELS, REQUESTERS, REREADS,
  ROWS1, ROWS2, SLICE_PREFIX, T2_BEFORES, T2_REREADS, assertVaried, at, checkPartition, checkSliceSource, installSpies,
  last, reference, row, rowName, runRow, viewOf,
  type Rel, type Row, type StateProps,
} from './AutoYesToggle-instance-owner-4481.shared';

installSpies();

// ---------------------------------------------------------------------------
// Table 1
// ---------------------------------------------------------------------------

/** rel values declared the same (T3): the parent hands only the shown worktree-and-agent's entry. */
const SHOWN_ONLY_RELS = ['worktree-given', 'tool-given'] as const satisfies readonly Rel[];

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
});

describe('AutoYesToggle (#4833): the rows of the tables are split over 12 files', () => {
  it('the 12 slice files cover every row of both tables exactly once, and each takes its values from its file name', () => {
    const files = readdirSync(__dirname).filter((f) => f.startsWith(SLICE_PREFIX));
    expect(checkPartition(files)).toEqual([]);
    for (const f of files) expect(checkSliceSource(readFileSync(join(__dirname, f), 'utf8')), f).toEqual([]);

    // Positive controls: lists of names that do not hold every row once, and sources with a value written in them.
    const name = (answer: string, reread: string): string => `${SLICE_PREFIX}${answer}-reread-${reread}.test.tsx`;
    const good = ANSWERS.flatMap((a) => REREADS.map((r) => name(a, r)));
    expect(checkPartition(good)).toEqual([]);
    const bad: Record<string, string[]> = {
      'one value twice, another missing': good.map((f) => (f === name('none', 'O') ? name('none', 'R') : f)),
      'a value that is not on the axis': good.map((f) => (f === name('refusal', 'R') ? name('refused', 'R') : f)),
      'a name of another form': good.map((f) => (f === name('refusal', 'R') ? `${SLICE_PREFIX}refusal.test.tsx` : f)),
      'a 13th file': [...good, name('success', 'O')],
      'a file missing': good.slice(1),
      'no file': [],
    };
    for (const [label, names] of Object.entries(bad)) expect(checkPartition(names), label).not.toEqual([]);

    const source = readFileSync(join(__dirname, good[0]), 'utf8');
    const edits: Record<string, string> = {
      'a value written in the call': source.replace('registerSlice();', "registerSlice('refusal', 'none');"),
      'two calls': `${source}registerSlice();\n`,
      'no call': source.replace('registerSlice();', ''),
      'no jsdom': source.replace('@vitest-environment jsdom', ''),
    };
    for (const [label, text] of Object.entries(edits)) expect(checkSliceSource(text), label).not.toEqual([]);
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

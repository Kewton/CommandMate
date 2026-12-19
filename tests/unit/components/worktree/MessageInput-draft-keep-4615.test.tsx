/**
 * Issue #4615 手順 1 (P1-5): a draft whose text could not be read when the composer switched to it is never
 * written over or removed without the person doing anything (不変条件 (a)). Fixed by 878cb282f (#4657 — the
 * one value: the road does not write over a value it cannot read, and the waiting save reads the store again
 * first); this file only pins it against a regression.
 *
 * Rows: the read of B {throws once, twice, always} × A's draft {empty, a text} × how B is stored {its one
 * value, the key of before} × the person {nothing, typed and then emptied it}. Each row looks at, 600 ms on
 * (past the 500 ms save): B's stored draft as a whole, what the composer showed at the switch (B's text, or
 * nothing with the "could not read" notice — never A's text, never an empty composer without the notice),
 * and what it shows when the person comes back to B once the store reads.
 * Positive controls (c): B reads — its text is shown; the person empties a draft that was shown — it goes.
 *
 * Scope (g): one tab. Another tab writing between this tab's read and write (localStorage has no
 * transaction) is out of scope.
 *
 * @vitest-environment jsdom
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, screen, act, cleanup } from '@testing-library/react';
import { MessageInput } from '@/components/worktree/MessageInput';
import { mockCommandGroups, getTextarea } from '@tests/helpers/message-input-test-utils';
import { getDraftValueKey, getInstanceDraftKey, readDraft } from '@/lib/drafts/message-draft';
import { installStoreFaults, rawStore, draftValue } from '@tests/helpers/draft-store-fault-4604';

vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('ja');
});
const { sendMessageMock, fetchStartPreviewMock } = vi.hoisted(() => ({ sendMessageMock: vi.fn(), fetchStartPreviewMock: vi.fn() }));
vi.mock('@/lib/api-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api-client')>();
  return { ...actual, worktreeApi: { ...actual.worktreeApi, sendMessage: sendMessageMock, uploadImageFile: vi.fn() } };
});
vi.mock('@/lib/handoff/screen-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff/screen-client')>();
  return { ...actual, fetchStartPreview: fetchStartPreviewMock };
});
vi.mock('@/hooks/useSlashCommands', () => ({
  useSlashCommands: vi.fn(() => ({
    groups: mockCommandGroups,
    filteredGroups: mockCommandGroups,
    allCommands: mockCommandGroups.flatMap((g) => g.commands),
    loading: false,
    error: null,
    isCatalogStale: false,
  })),
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }));

const WT = 'wt-4615-keep';
const A = 'claude-2';
const B = 'claude-3';
const KEY_A = getInstanceDraftKey(WT, A);
const KEY_B = getInstanceDraftKey(WT, B);
const VALUE_B = getDraftValueKey(KEY_B);
const B_TEXT = 'b text';
const UNREADABLE = 'message-input-draft-unreadable';

function Composer({ instance }: { instance: string }) {
  return <MessageInput worktreeId={WT} cliToolId="claude" instanceId={instance} draftScope="instance" isSessionRunning onMessageSent={vi.fn()} />;
}

async function settle(ms = 10) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

/** B's draft as the lib reads it past every fault (the real `getItem`): the whole logical value. */
function storedB() {
  const raw = rawStore();
  const read = readDraft(KEY_B, { storage: { getItem: raw.get, setItem: raw.set, removeItem: raw.remove } });
  return { text: read.text, textKnown: read.textKnown, marks: read.marks, sendMark: read.sendMark, sendEntries: read.sendEntries };
}

const B_KEPT = { text: B_TEXT, textKnown: true, marks: { kind: 'absent' }, sendMark: null, sendEntries: [] };
const B_GONE = { text: '', textKnown: true, marks: { kind: 'absent' }, sendMark: null, sendEntries: [] };

type Times = 1 | 2 | 'always';
type Store = 'value' | 'legacy';
type Person = 'none' | 'typedThenEmptied';

beforeEach(() => {
  window.localStorage.clear();
  sendMessageMock.mockReset();
  fetchStartPreviewMock.mockReset();
  fetchStartPreviewMock.mockResolvedValue({ ok: true, show: false, attended: false });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

async function runRow(times: Times, aText: string, store: Store, person: Person) {
  if (store === 'legacy') window.localStorage.setItem(KEY_B, B_TEXT);
  else window.localStorage.setItem(VALUE_B, draftValue({ text: B_TEXT }));
  if (aText) window.localStorage.setItem(getDraftValueKey(KEY_A), draftValue({ text: aText }));
  const rawBefore = rawStore().get(store === 'legacy' ? KEY_B : VALUE_B);

  const view = render(<Composer instance={A} />);
  await settle();
  expect(getTextarea().value).toBe(aText);

  const readKey = store === 'legacy' ? KEY_B : VALUE_B;
  const faults = installStoreFaults([
    { method: 'getItem', key: (key) => key === readKey, when: times === 'always' ? 'always' : { times } },
  ]);
  view.rerender(<Composer instance={B} />);
  await settle();
  const shownAtSwitch = getTextarea().value;
  const noticeAtSwitch = screen.queryByTestId(UNREADABLE) !== null;

  if (person === 'typedThenEmptied') {
    fireEvent.change(getTextarea(), { target: { value: 'x' } });
    fireEvent.change(getTextarea(), { target: { value: '' } });
  }
  await settle(600);
  const thrown = faults.thrown.getItem;
  faults.restore();
  const stored = storedB();
  const rawValue = rawStore().get(VALUE_B);
  const rawLegacy = rawStore().get(KEY_B);

  // Come back to B once the store reads.
  view.rerender(<Composer instance={A} />);
  await settle();
  view.rerender(<Composer instance={B} />);
  await settle();
  const shownOnReturn = getTextarea().value;
  const noticeOnReturn = screen.queryByTestId(UNREADABLE) !== null;

  return { rawBefore, shownAtSwitch, noticeAtSwitch, thrown, stored, rawValue, rawLegacy, shownOnReturn, noticeOnReturn };
}

describe('[#4615 手順 1] a draft that could not be read at the switch is never written over or removed without the person', () => {
  for (const store of ['value', 'legacy'] as Store[]) {
    for (const times of [1, 2, 'always'] as Times[]) {
      for (const aText of ['', 'a text']) {
        for (const person of ['none', 'typedThenEmptied'] as Person[]) {
          it(`store=${store} read throws ${times} | A="${aText}" | person=${person}`, async () => {
            const r = await runRow(times, aText, store, person);
            // The fault fired as the row names it (always: the restore's reads and the save's read again too).
            // These counts are the number of reads in this implementation (the restore reads B twice: the fold of
            // the keys of before, then the value), not a contract of their own.
            if (times === 'always') expect(r.thrown).toBeGreaterThanOrEqual(3);
            else expect(r.thrown).toBe(times);
            // At the switch: B's text, or nothing with the notice — never A's text, never a silent empty.
            // Throwing once is taken by the restore's first read (the fold of the keys of before), so its second
            // read reads B: that row never enters the "could not read" state (a readable control).
            expect(r.shownAtSwitch).toBe(times === 1 ? B_TEXT : '');
            expect(r.noticeAtSwitch).toBe(times !== 1);
            // (c) The person emptied a draft that was shown to them: it goes (as before). Otherwise (a): B's
            // stored draft is what it was — the whole value.
            const emptiedShown = person === 'typedThenEmptied' && r.shownAtSwitch === B_TEXT;
            if (emptiedShown) {
              expect(r.stored).toEqual(B_GONE);
              expect(r.shownOnReturn).toBe('');
            } else {
              expect(r.stored).toEqual(B_KEPT);
              if (store === 'value') {
                expect(r.rawValue).toBe(r.rawBefore);
                expect(r.rawLegacy).toBeNull();
              } else {
                // The key of before, untouched — or folded into the one value with nothing else in it.
                expect(
                  (r.rawLegacy === B_TEXT && r.rawValue === null) ||
                    (r.rawLegacy === null && r.rawValue === draftValue({ text: B_TEXT })),
                ).toBe(true);
              }
              expect(r.shownOnReturn).toBe(B_TEXT);
            }
            expect(r.noticeOnReturn).toBe(false);
          });
        }
      }
    }
  }

  // The road's own refusal (message-draft `writeRetarget`): a text typed into a draft that never read is not
  // written over the stored one it did not show (the rows above are held by the composer as well).
  it('typed into a draft that never reads: the typed text is not written over the stored one', async () => {
    window.localStorage.setItem(VALUE_B, draftValue({ text: B_TEXT }));
    const view = render(<Composer instance={A} />);
    await settle();
    const faults = installStoreFaults([{ method: 'getItem', key: (key) => key === VALUE_B, when: 'always' }]);
    view.rerender(<Composer instance={B} />);
    await settle();
    expect(getTextarea().value).toBe('');
    expect(screen.queryByTestId(UNREADABLE)).not.toBeNull();
    fireEvent.change(getTextarea(), { target: { value: 'x' } });
    await settle(600);
    faults.restore();
    expect(rawStore().get(VALUE_B)).toBe(draftValue({ text: B_TEXT }));
    expect(storedB()).toEqual(B_KEPT);
  });

  it('positive control (c): B reads at the switch — its text is shown and stays stored', async () => {
    window.localStorage.setItem(VALUE_B, draftValue({ text: B_TEXT }));
    window.localStorage.setItem(getDraftValueKey(KEY_A), draftValue({ text: 'a text' }));
    const view = render(<Composer instance={A} />);
    await settle();
    view.rerender(<Composer instance={B} />);
    await settle();
    expect(getTextarea().value).toBe(B_TEXT);
    expect(screen.queryByTestId(UNREADABLE)).toBeNull();
    await settle(600);
    expect(rawStore().get(VALUE_B)).toBe(draftValue({ text: B_TEXT }));
    expect(storedB()).toEqual(B_KEPT);
  });

  it('positive control (c): no fault — the person empties the shown draft, and it goes after 500 ms', async () => {
    window.localStorage.setItem(VALUE_B, draftValue({ text: B_TEXT }));
    window.localStorage.setItem(getDraftValueKey(KEY_A), draftValue({ text: 'a text' }));
    const view = render(<Composer instance={A} />);
    await settle();
    view.rerender(<Composer instance={B} />);
    await settle();
    expect(getTextarea().value).toBe(B_TEXT);
    fireEvent.change(getTextarea(), { target: { value: 'x' } });
    fireEvent.change(getTextarea(), { target: { value: '' } });
    await settle(600);
    expect(storedB()).toEqual(B_GONE);
  });
});

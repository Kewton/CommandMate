/**
 * Issue #4877: a draft's replacement write (W1 debounced save, W2 the instance switch's immediate save,
 * W7 the optimistic send's clean-up) overwrites a text another tab wrote into the store without telling
 * this page (no `storage` event).
 *
 * The table's generation sources (high-risk table rule):
 * - `src/lib/drafts/message-draft.ts` `writeRetarget`'s replacement ops: `save` (with a text) and `sent`.
 * - `src/components/worktree/MessageInput.tsx`'s call points of `saveHeldDraft(`, `releaseSentTags(` and
 *   `clearStoredDraft(`. The count is read from the source (comments stripped): current counts are
 *   saveHeldDraft 4, releaseSentTags 2, clearStoredDraft 2. A new call point turns the static test red.
 *
 * Rows: road {W1 no change, W1 change, W2 no change, W2 change, W7} × other tab {none, non-empty O written
 * raw with no event, the same O with a `storage` event, emptied (release), mark only with the same text,
 * unreadable} × the text the composer last saw {non-empty S, ''}. Another tab's write is made with
 * `rawStore().set` (the store alone, no `StorageEvent`), never through `writeRetarget` and never through a
 * second composer sharing this module. For W7 × unreadable the write lands inside `onOptimisticSend`: an
 * unreadable store before the send makes the send's own gate ask first, so it would never reach W7.
 *
 * Expectations come from the invariants:
 * - INV-1: W1/W2/W7 never silently erase or replace a non-empty readable stored text this page does not
 *   know. W1 does not write and shows the band until chosen; W2 appends this composer's typed text after
 *   O (one time); W7 does not write `sent`, and shows O in the composer after clearing.
 * - INV-2/INV-4: same-page states (no other tab, mark-only with the same text, release to empty, unreadable)
 *   keep today's behaviour.
 * - INV-3: an emptied store (release) is not a collision — this tab writes as usual.
 * - INV-6: the same other-tab write with and without a `storage` event gives the same judgment and value.
 * - INV-8: two W2 additions do not stack O twice.
 *
 * Fake timers advance the 500 ms debounce; no real-time waits.
 *
 * @vitest-environment jsdom
 */
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, act, cleanup, screen } from '@testing-library/react';
import { MessageInput } from '@/components/worktree/MessageInput';
import {
  appendDraftText,
  getDraftValueKey,
  getInstanceDraftKey,
  newRetargetTag,
} from '@/lib/drafts/message-draft';
import {
  draftValue,
  installStoreFaults,
  rawDraft,
  rawStore,
  stripComments,
  type StoreFaults,
} from '@tests/helpers/draft-store-fault-4604';
import { mockCommandGroups, getTextarea } from '@tests/helpers/message-input-test-utils';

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

const I1 = 'inst-a';
const I2 = 'inst-b';
const S_TEXT = 'SEENWORD';
const O_TEXT = 'OTHERWORD';
const C_TEXT = 'TYPEDWORD';
const C_TEXT_2 = 'TYPEDSECOND';
const BAND = 'message-input-draft-conflict';
const BAND_LOAD = 'message-input-draft-conflict-load';
const BAND_OVERWRITE = 'message-input-draft-conflict-overwrite';

type Road = 'W1same' | 'W1change' | 'W2same' | 'W2change' | 'W7';
type OtherTab = 'none' | 'raw' | 'event' | 'release' | 'mark' | 'unreadable';
const ROADS: Road[] = ['W1same', 'W1change', 'W2same', 'W2change', 'W7'];
const OTHERS: OtherTab[] = ['none', 'raw', 'event', 'release', 'mark', 'unreadable'];
const SEEN: string[] = [S_TEXT, ''];

let seq = 0;
const freshWorktree = (): string => `wt-4877-${++seq}`;

function Composer({ wt, instance, onOptimisticSend }: { wt: string; instance: string; onOptimisticSend: () => void }) {
  return (
    <MessageInput
      worktreeId={wt}
      cliToolId="claude"
      instanceId={instance}
      draftScope="instance"
      isSessionRunning
      onOptimisticSend={onOptimisticSend}
      onMessageSent={vi.fn()}
    />
  );
}

async function flushEffects() {
  await act(async () => {
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function flushAsync() {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);
    });
  }
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function seed(key: string, text: string) {
  if (text !== '') rawStore().set(getDraftValueKey(key), draftValue({ text }));
}

/** Another tab's write, through the store alone (no `writeRetarget`, no composer). */
function applyOtherTab(action: OtherTab, key: string, seen: string): StoreFaults | null {
  const valueKey = getDraftValueKey(key);
  if (action === 'raw') {
    rawStore().set(valueKey, draftValue({ text: O_TEXT }));
  } else if (action === 'event') {
    const newValue = draftValue({ text: O_TEXT });
    const oldValue = rawStore().get(valueKey);
    rawStore().set(valueKey, newValue);
    window.dispatchEvent(new StorageEvent('storage', { key: valueKey, oldValue, newValue, storageArea: window.localStorage }));
  } else if (action === 'release') {
    rawStore().remove(valueKey);
  } else if (action === 'mark') {
    rawStore().set(
      valueKey,
      draftValue({ text: seen, tags: [newRetargetTag({ instanceId: I1, cliToolId: 'claude' })] }),
    );
  } else if (action === 'unreadable') {
    rawStore().set(valueKey, draftValue({ text: O_TEXT }));
    return installStoreFaults([{ method: 'getItem', key: (k) => k === valueKey }]);
  }
  return null;
}

interface RowResult {
  stored: string;
  raw: string | null;
  band: boolean;
  shown: string;
  sent: number;
}

async function runRow(road: Road, other: OtherTab, seen: string): Promise<RowResult> {
  const wt = freshWorktree();
  const key1 = getInstanceDraftKey(wt, I1);
  seed(key1, seen);
  const optimisticSend = vi.fn();
  const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={optimisticSend} />);
  await flushEffects();
  expect(getTextarea().value).toBe(seen);

  const lateUnreadable = road === 'W7' && other === 'unreadable';
  let faults: StoreFaults | null = null;
  const late: { faults: StoreFaults | null } = { faults: null };
  if (lateUnreadable) {
    optimisticSend.mockImplementation(() => {
      late.faults = applyOtherTab(other, key1, seen);
    });
  } else {
    await act(async () => {
      faults = applyOtherTab(other, key1, seen);
    });
    await flushEffects();
  }

  if (road === 'W1same') {
    await advance(500);
  } else if (road === 'W1change') {
    fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    await advance(500);
  } else if (road === 'W2same') {
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={optimisticSend} />);
    await flushEffects();
  } else if (road === 'W2change') {
    fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={optimisticSend} />);
    await flushEffects();
  } else {
    if (seen === '') fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    await act(async () => {
      fireEvent.submit(getTextarea().closest('form')!);
    });
    await flushAsync();
  }

  (faults as unknown as StoreFaults | null)?.restore();
  (late.faults as unknown as StoreFaults | null)?.restore();
  const result: RowResult = {
    stored: rawDraft(key1).text,
    raw: rawStore().get(getDraftValueKey(key1)),
    band: screen.queryByTestId(BAND) !== null,
    shown: getTextarea().value,
    sent: optimisticSend.mock.calls.length,
  };
  view.unmount();
  return result;
}

function expectedRow(road: Road, other: OtherTab, seen: string): { stored: string; band: boolean; shown?: string } {
  const conflict = other === 'raw' || other === 'event';
  if (road === 'W1same') {
    if (other === 'none' || other === 'mark') return { stored: seen, band: false, shown: seen };
    if (other === 'raw' || other === 'event' || other === 'unreadable') return { stored: O_TEXT, band: false, shown: seen };
    return { stored: '', band: false, shown: seen };
  }
  if (road === 'W1change') {
    if (conflict) return { stored: O_TEXT, band: true, shown: C_TEXT };
    return { stored: C_TEXT, band: false, shown: C_TEXT };
  }
  if (road === 'W2same') {
    if (conflict) return { stored: appendDraftText(O_TEXT, seen), band: false };
    if (other === 'unreadable' && seen === '') return { stored: O_TEXT, band: false };
    return { stored: seen, band: false };
  }
  if (road === 'W2change') {
    if (conflict) return { stored: appendDraftText(O_TEXT, C_TEXT), band: false };
    return { stored: C_TEXT, band: false };
  }
  // W7: the optimistic send clears the composer; a collision leaves O stored and shows O.
  if (conflict) return { stored: O_TEXT, band: false, shown: O_TEXT };
  if (other === 'unreadable') return { stored: O_TEXT, band: false, shown: '' };
  return { stored: '', band: false, shown: '' };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  window.localStorage.clear();
  sendMessageMock.mockReset();
  fetchStartPreviewMock.mockReset();
  fetchStartPreviewMock.mockResolvedValue({ ok: true, show: false, attended: false });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  window.localStorage.clear();
});

describe('[#4877 表] replacement writes against another tab (axes: road × other tab × seen text)', () => {
  for (const road of ROADS) {
    for (const other of OTHERS) {
      for (const seen of SEEN) {
        it(`${road} | other=${other} | seen=${seen === '' ? "''" : 'non-empty'}`, async () => {
          const r = await runRow(road, other, seen);
          const e = expectedRow(road, other, seen);
          expect({ stored: r.stored, band: r.band }).toEqual({ stored: e.stored, band: e.band });
          if (e.shown !== undefined) expect(r.shown).toBe(e.shown);
          if (road === 'W7') expect(r.sent).toBe(1);
        });
      }
    }
  }
});

describe('[#4877 表の生成元] the table sources are pinned in the source', () => {
  const ROOT = path.resolve(__dirname, '../../../..');
  const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

  // Count method: comments are stripped (stripComments), then each identifier is counted as
  // `\b<name>\s*\(` — the definition has `= useCallback(` between the name and `(`, so only call points
  // are counted. A new call point (a new write path) turns this red and extends the table.
  it('MessageInput.tsx call points', () => {
    const src = stripComments(read('src/components/worktree/MessageInput.tsx'));
    const count = (name: string): number => (src.match(new RegExp(`\\b${name}\\s*\\(`, 'g')) ?? []).length;
    expect({
      saveHeldDraft: count('saveHeldDraft'),
      releaseSentTags: count('releaseSentTags'),
      clearStoredDraft: count('clearStoredDraft'),
    }).toEqual({ saveHeldDraft: 4, releaseSentTags: 2, clearStoredDraft: 2 });
  });

  // The text expression of writeRetarget: the ops that replace a draft's text are save (with a text;
  // a null text keeps prev.text) and sent (''). append/moveIn add after the text read in the same call;
  // moveOut is the move's source side.
  it('message-draft.ts writeRetarget replacement ops', () => {
    const src = read('src/lib/drafts/message-draft.ts');
    const start = src.indexOf('export function writeRetarget');
    expect(start).toBeGreaterThanOrEqual(0);
    const body = src.slice(start);
    const block = body.match(/(?:const|let) text =([\s\S]*?)const prevSendMarks/);
    expect(block).not.toBeNull();
    const kinds = [...block![1].matchAll(/op\.kind === '([a-zA-Z]+)'/g)].map((m) => m[1]!);
    const replacement = [...new Set(kinds.filter((k) => k !== 'append' && k !== 'moveIn' && k !== 'moveOut'))];
    expect(replacement).toEqual(['sent', 'save']);
  });
});

describe('[#4877 見た] a restore that showed the stored text does not falsely conflict', () => {
  it('after the restore shows another tab\'s text, editing it saves without a conflict (seen advances known)', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    seed(key, S_TEXT);
    const first = render(<Composer wt={wt} instance={I1} onOptimisticSend={vi.fn()} />);
    await flushEffects();
    fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    await advance(500);
    expect(rawDraft(key).text).toBe(C_TEXT);
    first.unmount();
    // Another tab wrote O while no composer was mounted; the next restore reads and shows O.
    rawStore().set(getDraftValueKey(key), draftValue({ text: O_TEXT }));
    const second = render(<Composer wt={wt} instance={I1} onOptimisticSend={vi.fn()} />);
    await flushEffects();
    expect(getTextarea().value).toBe(O_TEXT);
    fireEvent.change(getTextarea(), { target: { value: C_TEXT_2 } });
    await advance(500);
    expect(screen.queryByTestId(BAND)).toBeNull();
    expect(rawDraft(key).text).toBe(C_TEXT_2);
    second.unmount();
  });
});

describe('[#4877 帯] W1 collision: no write while the band is up, and the two choices', () => {
  async function setUpConflict() {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    seed(key, S_TEXT);
    const optimisticSend = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={optimisticSend} />);
    await flushEffects();
    expect(getTextarea().value).toBe(S_TEXT);
    rawStore().set(getDraftValueKey(key), draftValue({ text: O_TEXT }));
    await flushEffects();
    fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    await advance(500);
    return { wt, key, optimisticSend, view };
  }

  it('the band appears on a collision and W1 keeps not writing that key until chosen', async () => {
    const { key, view } = await setUpConflict();
    expect(screen.queryByTestId(BAND)).not.toBeNull();
    expect(rawDraft(key).text).toBe(O_TEXT);
    // More typing and another 500 ms passes while the band is still up: that key's W1 does not write.
    fireEvent.change(getTextarea(), { target: { value: C_TEXT_2 } });
    await advance(500);
    expect(rawDraft(key).text).toBe(O_TEXT);
    expect(rawStore().get(getDraftValueKey(key))).toBe(draftValue({ text: O_TEXT }));
    expect(screen.queryByTestId(BAND)).not.toBeNull();
    view.unmount();
  });

  it('choice load: the composer takes O, known = O, and the stored value is unchanged', async () => {
    const { key, view } = await setUpConflict();
    expect(screen.queryByTestId(BAND)).not.toBeNull();
    fireEvent.click(screen.getByTestId(BAND_LOAD));
    await flushEffects();
    expect(getTextarea().value).toBe(O_TEXT);
    expect(rawStore().get(getDraftValueKey(key))).toBe(draftValue({ text: O_TEXT }));
    expect(screen.queryByTestId(BAND)).toBeNull();
    // After choosing, editing saves normally.
    fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    await advance(500);
    expect(rawDraft(key).text).toBe(C_TEXT);
    view.unmount();
  });

  it('choice overwrite: writes this input without the guard, known = the written text, band gone', async () => {
    const { key, view } = await setUpConflict();
    expect(screen.queryByTestId(BAND)).not.toBeNull();
    fireEvent.click(screen.getByTestId(BAND_OVERWRITE));
    await flushEffects();
    expect(getTextarea().value).toBe(C_TEXT);
    expect(rawDraft(key).text).toBe(C_TEXT);
    expect(rawStore().get(getDraftValueKey(key))).toBe(draftValue({ text: C_TEXT }));
    expect(screen.queryByTestId(BAND)).toBeNull();
    // After choosing, editing saves normally.
    fireEvent.change(getTextarea(), { target: { value: C_TEXT_2 } });
    await advance(500);
    expect(rawDraft(key).text).toBe(C_TEXT_2);
    view.unmount();
  });
});

describe('[#4877 INV-6] the same other-tab write with and without a storage event', () => {
  for (const road of ROADS) {
    for (const seen of SEEN) {
      it(`${road} | seen=${seen === '' ? "''" : 'non-empty'}`, async () => {
        const raw = await runRow(road, 'raw', seen);
        const event = await runRow(road, 'event', seen);
        expect({
          stored: event.stored,
          raw: event.raw,
          band: event.band,
          shown: event.shown,
          sent: event.sent,
        }).toEqual({
          stored: raw.stored,
          raw: raw.raw,
          band: raw.band,
          shown: raw.shown,
          sent: raw.sent,
        });
      });
    }
  }
});

describe('[#4877 INV-8] W2 additions do not stack O twice', () => {
  it('a second collision on the restored text keeps O once', async () => {
    const wt = freshWorktree();
    const key1 = getInstanceDraftKey(wt, I1);
    seed(key1, S_TEXT);
    const optimisticSend = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={optimisticSend} />);
    await flushEffects();
    rawStore().set(getDraftValueKey(key1), draftValue({ text: O_TEXT }));
    await flushEffects();
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={optimisticSend} />);
    await flushEffects();
    expect(rawDraft(key1).text).toBe(appendDraftText(O_TEXT, S_TEXT));
    // Back to i1: the composer shows O followed by S. Another tab writes O again; the switch writes
    // this composer's restored text — O must not be stacked a second time.
    view.rerender(<Composer wt={wt} instance={I1} onOptimisticSend={optimisticSend} />);
    await flushEffects();
    expect(getTextarea().value).toBe(appendDraftText(O_TEXT, S_TEXT));
    rawStore().set(getDraftValueKey(key1), draftValue({ text: O_TEXT }));
    await flushEffects();
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={optimisticSend} />);
    await flushEffects();
    const stored = rawDraft(key1).text;
    expect(stored).toBe(appendDraftText(O_TEXT, S_TEXT));
    expect(stored.split(O_TEXT).length - 1).toBe(1);
    view.unmount();
  });

  it('two W2 collisions keep O once', async () => {
    const wt = freshWorktree();
    const key1 = getInstanceDraftKey(wt, I1);
    seed(key1, S_TEXT);
    const optimisticSend = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={optimisticSend} />);
    await flushEffects();
    expect(getTextarea().value).toBe(S_TEXT);
    // First collision: the switch appends the seen text after O.
    rawStore().set(getDraftValueKey(key1), draftValue({ text: O_TEXT }));
    await flushEffects();
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={optimisticSend} />);
    await flushEffects();
    expect(rawDraft(key1).text).toBe(appendDraftText(O_TEXT, S_TEXT));
    // Back to i1: the composer reads O followed by S. The person replaces the input; another tab writes O again.
    view.rerender(<Composer wt={wt} instance={I1} onOptimisticSend={optimisticSend} />);
    await flushEffects();
    expect(getTextarea().value).toBe(appendDraftText(O_TEXT, S_TEXT));
    fireEvent.change(getTextarea(), { target: { value: C_TEXT_2 } });
    rawStore().set(getDraftValueKey(key1), draftValue({ text: O_TEXT }));
    await flushEffects();
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={optimisticSend} />);
    await flushEffects();
    const stored = rawDraft(key1).text;
    expect(stored).toBe(appendDraftText(O_TEXT, C_TEXT_2));
    expect(stored.split(O_TEXT).length - 1).toBe(1);
    view.unmount();
  });
});

describe('[#4877 W7] the collision leaves O, its tag mark and its #4503 mark in the store', () => {
  it('the stored value after the optimistic send is the same whole value the other tab wrote', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    seed(key, S_TEXT);
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={vi.fn()} />);
    await flushEffects();
    expect(getTextarea().value).toBe(S_TEXT);
    const tag = newRetargetTag({ instanceId: I1, cliToolId: 'claude' });
    const otherValue = draftValue({ text: O_TEXT, tags: [tag], sendMark: { text: 'asked text', target: 'asked-target' } });
    rawStore().set(getDraftValueKey(key), otherValue);
    await flushEffects();
    await act(async () => {
      fireEvent.submit(getTextarea().closest('form')!);
    });
    await flushAsync();
    expect(rawStore().get(getDraftValueKey(key))).toBe(otherValue);
    expect(rawDraft(key)).toMatchObject({
      text: O_TEXT,
      marks: { kind: 'list', tags: [tag] },
      sendMark: { text: 'asked text', target: 'asked-target' },
    });
    expect(getTextarea().value).toBe(O_TEXT);
    view.unmount();
  });
});

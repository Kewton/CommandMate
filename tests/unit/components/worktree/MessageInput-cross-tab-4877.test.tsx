/**
 * Issue #4877: a draft's replacement write (W1 debounced save, W2 the instance switch's immediate save,
 * W7 the optimistic send's clean-up) overwrites a text another tab wrote into the store without telling
 * this page (no `storage` event).
 *
 * The table's generation sources (high-risk table rule):
 * - `src/lib/drafts/message-draft.ts` `writeRetarget`'s replacement ops: `save` (with a text) and `sent`.
 * - `src/components/worktree/MessageInput.tsx`'s call points of `saveHeldDraft(`, `releaseSentTags(` and
 *   `clearStoredDraft(`. The count is read from the source (comments stripped): current counts are
 *   saveHeldDraft 6, releaseSentTags 2, clearStoredDraft 2, writeDraftSave 0, writeDraftText 0.
 *   A new call point turns the static test red.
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
import { render, fireEvent, act, cleanup, screen, within } from '@testing-library/react';
import { MessageInput } from '@/components/worktree/MessageInput';
import { SessionTile } from '@/components/sessions/SessionTile';
import { ToastProvider } from '@/components/common/Toast';
import { ApiError } from '@/lib/api-client';
import {
  appendDraftText,
  appendToStoredDraft,
  getDraftValueKey,
  getInstanceDraftKey,
  newRetargetTag,
  returnRetargetedText,
  sendUnknownMarkTarget,
  writeSendUnknownMark,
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
import type { Worktree } from '@/types/models';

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
vi.mock('next/navigation', () => ({
  usePathname: () => '/sessions',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: { children: React.ReactNode; href: string; [key: string]: unknown }) =>
    React.createElement('a', { href, ...props }, children),
}));
vi.mock('@/components/worktree/TerminalDisplay', () => ({
  TerminalDisplay: () => React.createElement('div', { 'data-testid': 'terminal-display' }),
}));
vi.mock('@/hooks/useTerminalPanePolling', () => ({
  useTerminalPanePolling: () => ({
    terminal: {
      output: '', realtimeSnippet: '', isRunning: true, isThinking: false, sessionStatus: 'ready',
      isSelectionListActive: false, isPagerActive: false, isDismissablePanelActive: false,
      isUnclassifiedActive: false, composerText: '', agentMode: 'unknown', startingSince: null,
      attaching: false, autoScroll: true,
    },
    prompt: { visible: false, data: null, messageId: null, answering: false },
    agentSession: { session: null, context: null },
    setAutoScroll: vi.fn(), setPromptAnswering: vi.fn(), clearPrompt: vi.fn(), refresh: vi.fn(),
  }),
}));
vi.mock('@/hooks/useSplitMessages', () => ({
  useSplitMessages: () => ({ messages: [], isLoading: false, refresh: vi.fn() }),
}));
vi.mock('@/components/providers/WorktreesCacheProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/providers/WorktreesCacheProvider')>();
  return { ...actual, useOptionalWorktreesCacheContext: () => null };
});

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

/**
 * The expectation source for the generation rows (#4877 INV-12), in two stages:
 * 1. The generations the send confirmation saw are released first — origin/develop
 *    9a76138abfc44dcd88e1598fe25bc069b47456d0 src/components/worktree/MessageInput.tsx:867-876
 *    (releaseSentTags): they go into releasedUnknownRef and a held one among them is let go. W7 is a
 *    collision after the send, so the sent marks are let go even when the store write conflicts (PM
 *    decision 12-20; r6 applied holdMarks alone to a road develop does not have).
 * 2. The held marks then follow develop's holdMarks — origin/develop
 *    src/components/worktree/MessageInput.tsx:685-696: a generation already held for the same key stays
 *    (before released is looked at, :692 `if (heldUnknownOf(key) !== null) return;`); otherwise the saved
 *    generation is taken unless released. Every expectation of the r6 table is derived from this function.
 */
function expectedHeldByDevelopRule(
  saved: string | null,
  held: string | null,
  released: ReadonlySet<string>,
  sentSeen: readonly string[] = [],
): string | null {
  const releasedAfterSend = new Set(released);
  for (const generation of sentSeen) releasedAfterSend.add(generation);
  const heldAfterSend = held !== null && sentSeen.includes(held) ? null : held;
  if (heldAfterSend !== null) return heldAfterSend;
  if (saved !== null && !releasedAfterSend.has(saved)) return saved;
  return null;
}

let seq = 0;
const freshWorktree = (): string => `wt-4877-${++seq}`;

function Composer({ wt, instance, onOptimisticSend, paneUnknownMarks }: { wt: string; instance: string; onOptimisticSend?: () => void; paneUnknownMarks?: boolean }) {
  return (
    <MessageInput
      worktreeId={wt}
      cliToolId="claude"
      instanceId={instance}
      draftScope="instance"
      isSessionRunning
      onOptimisticSend={onOptimisticSend}
      onMessageSent={vi.fn()}
      paneUnknownMarks={paneUnknownMarks}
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
    if (conflict) return { stored: O_TEXT, band: false };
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
  // are counted. Issue #4877 r3: the one write entry is `saveHeldDraft` (the old wrapper names are gone);
  // its call points include the band's flush (6). A new call point turns this red and extends the table.
  it('MessageInput.tsx call points', () => {
    const src = stripComments(read('src/components/worktree/MessageInput.tsx'));
    const count = (name: string): number => (src.match(new RegExp(`\\b${name}\\s*\\(`, 'g')) ?? []).length;
    expect({
      saveHeldDraft: count('saveHeldDraft'),
      releaseSentTags: count('releaseSentTags'),
      clearStoredDraft: count('clearStoredDraft'),
      writeDraftSave: count('writeDraftSave'),
      writeDraftText: count('writeDraftText'),
    }).toEqual({ saveHeldDraft: 6, releaseSentTags: 2, clearStoredDraft: 2, writeDraftSave: 0, writeDraftText: 0 });
  });

  // Issue #4877 r3 INV-10: a counting test is not hidden behind a helper or a wrapper — no function
  // whose body only assigns to a ref it was given, and no function whose body only forwards to a write
  // entry (the write entry itself is `saveHeldDraft`, whose body does the work).
  it('no helper or wrapper hides a ref assignment or a write entry (INV-10)', () => {
    const files = [
      stripComments(read('src/components/worktree/MessageInput.tsx')),
      stripComments(read('src/lib/drafts/message-draft.ts')),
    ];
    const writeEntries = ['writeDraftSave', 'writeDraftText', 'saveHeldDraft', 'writeRetarget'];
    const paramsOf = (params: string): string[] =>
      params
        .split(',')
        .map((p) => p.trim())
        .filter((p) => p !== '')
        .map((p) => p.replace(/^\.\.\./, '').split(/[:=]/)[0]!.trim());
    const refOnly: string[] = [];
    const forwarders: string[] = [];
    for (const src of files) {
      for (const m of src.matchAll(/function\s+(\w+)\s*(?:<[^>]*>)?\s*\(([^)]*)\)[^{]*\{([^{}]*)\}/g)) {
        const body = m[3]!.replace(/\s+/g, ' ').trim();
        const assign = /^([A-Za-z_$][\w$]*)\.current\s*=\s*[^;]+;?$/.exec(body);
        if (assign && paramsOf(m[2]!).includes(assign[1]!)) refOnly.push(`${m[1]}: ${body}`);
        const ret = new RegExp(`^return\\s+(${writeEntries.join('|')})\\s*\\(`).exec(body);
        if (ret) forwarders.push(`${m[1]} -> ${ret[1]}`);
      }
      for (const m of src.matchAll(/(?:const|let)\s+(\w+)\s*=\s*useCallback\(\s*(?:<[^>]*>)?\s*\(([^)]*)\)[^=]*=>\s*(?:\{\s*return\s+([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*;?\s*\}|([A-Za-z_$][\w$]*)\s*\()/g)) {
        const called = m[3] ?? m[4];
        if (called && writeEntries.includes(called)) forwarders.push(`${m[1]} -> ${called}`);
      }
      for (const m of src.matchAll(/(?:const|let)\s+(\w+)\s*=\s*(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*=>\s*(?:\{\s*return\s+([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*;?\s*\}|([A-Za-z_$][\w$]*)\s*\()/g)) {
        const called = m[4] ?? m[5];
        if (called && writeEntries.includes(called)) forwarders.push(`${m[1]} -> ${called}`);
      }
      for (const m of src.matchAll(/(?:const|let)\s+(\w+)\s*=\s*(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*=>\s*\{([^{}]*)\}/g)) {
        const params = paramsOf(m[2] ?? m[3] ?? '');
        const body = m[4]!.replace(/\s+/g, ' ').trim();
        const assign = /^([A-Za-z_$][\w$]*)\.current\s*=\s*[^;]+;?$/.exec(body);
        if (assign && params.includes(assign[1]!)) refOnly.push(`${m[1]}: ${body}`);
      }
    }
    expect({ refOnly, forwarders }).toEqual({ refOnly: [], forwarders: [] });
  });

  // Issue #4877 r2 INV-4': knownText is assigned only inside adoptKnownDraftText; its callers and their
  // reasons are pinned (a new call site or reason turns this red).
  it('knownText is assigned only in adoptKnownDraftText, and callers/reasons are pinned', () => {
    const md = stripComments(read('src/lib/drafts/message-draft.ts'));
    const mi = stripComments(read('src/components/worktree/MessageInput.tsx'));
    const fnStart = md.indexOf('function adoptKnownDraftText');
    expect(fnStart).toBeGreaterThanOrEqual(0);
    const brace = md.indexOf('{', fnStart);
    let depth = 0;
    let fnEnd = -1;
    for (let i = brace; i < md.length; i += 1) {
      if (md[i] === '{') depth += 1;
      else if (md[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          fnEnd = i;
          break;
        }
      }
    }
    expect(fnEnd).toBeGreaterThan(brace);
    const writes = [...md.matchAll(/knownText\.(?:set|delete)\s*\(/g)].map((m) => m.index ?? -1);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((at) => at > brace && at < fnEnd)).toBe(true);
    expect(mi.match(/knownText\.(?:set|delete)\s*\(/g) ?? []).toEqual([]);
    const reasons = (src: string): string[] => {
      const found: string[] = [];
      const name = 'adoptKnownDraftText';
      for (let at = src.indexOf(name); at >= 0; at = src.indexOf(name, at + name.length)) {
        const before = src.slice(Math.max(0, at - 12), at);
        if (/function\s+$/.test(before)) continue;
        const open = src.indexOf('(', at + name.length);
        if (open < 0) continue;
        let level = 0;
        let close = -1;
        for (let i = open; i < src.length; i += 1) {
          if (src[i] === '(') level += 1;
          else if (src[i] === ')') {
            level -= 1;
            if (level === 0) {
              close = i;
              break;
            }
          }
        }
        if (close < 0) continue;
        const call = src.slice(open + 1, close);
        const match = call.match(/'([^']*)'\s*$/);
        if (match) found.push(match[1]!);
      }
      return found.sort();
    };
    expect(reasons(md)).toEqual(['append', 'write']);
    expect(reasons(mi)).toEqual(['load', 'recover', 'restore', 'show']);
  });

  // Issue #4877 r3 (4604 +1): the two new mark-alignment points are only inside alignHeldMarks; the
  // counts outside it stay 6 and 4, and no other count (including knownText's assignment) exceeds +1.
  it('the two new mark points are only in alignHeldMarks and the other memory counts stay', () => {
    const mi = stripComments(read('src/components/worktree/MessageInput.tsx'));
    const md = stripComments(read('src/lib/drafts/message-draft.ts'));
    const start = mi.indexOf('const alignHeldMarks = useCallback(');
    expect(start).toBeGreaterThanOrEqual(0);
    const brace = mi.indexOf('{', start);
    let depth = 0;
    let end = -1;
    for (let i = brace; i < mi.length; i += 1) {
      if (mi[i] === '{') depth += 1;
      else if (mi[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    expect(end).toBeGreaterThan(brace);
    const block = mi.slice(start, end);
    for (const [name, outside] of [
      ['retargetTagsRef', 6],
      ['retargetUnknownRef', 4],
    ] as const) {
      const re = new RegExp(`\\b${name}\\.current\\s*=(?![=>])`, 'g');
      const inBlock = (block.match(re) ?? []).length;
      const total = (mi.match(re) ?? []).length;
      expect({ name, inBlock, outside: total - inBlock }).toEqual({ name, inBlock: 1, outside });
    }
    expect((mi.match(/\breleasedUnknownRef\.current\.(?:set|delete|clear)\(/g) ?? []).length).toBe(1);
    expect((md.match(/knownText\.(?:set|delete)\s*\(/g) ?? []).length).toBe(1);
    expect({
      unstorableSet: (md.match(/\bunstorable\.set\(/g) ?? []).length,
      unstorableDelete: (md.match(/\bunstorable\.delete\(/g) ?? []).length,
    }).toEqual({ unstorableSet: 2, unstorableDelete: 2 });
  });

  // Issue #4877 r5 INV-11 / r6 P3: the released-generation judgment lives in one function only; the
  // read that adds to the released records is counted apart. The judgment read is counted whether it
  // calls .has inline or takes the set into a variable first; any read outside keepUnknownGeneration
  // (other than the release record's add in releaseSentTags) turns this red.
  it('INV-11: the released generation judgment is only in keepUnknownGeneration, called by holdMarks and alignHeldMarks', () => {
    const mi = stripComments(read('src/components/worktree/MessageInput.tsx'));
    const blockOf = (marker: string): { start: number; end: number; body: string } => {
      const at = mi.indexOf(marker);
      if (at < 0) return { start: -1, end: -1, body: '' };
      const arrow = mi.indexOf('=> {', at);
      const brace = arrow >= 0 ? arrow + 3 : mi.indexOf('{', at);
      let depth = 0;
      for (let i = brace; i < mi.length; i += 1) {
        if (mi[i] === '{') depth += 1;
        else if (mi[i] === '}') {
          depth -= 1;
          if (depth === 0) return { start: at, end: i + 1, body: mi.slice(at, i + 1) };
        }
      }
      return { start: at, end: mi.length, body: mi.slice(at) };
    };
    const keep = blockOf('const keepUnknownGeneration = useCallback(');
    const release = blockOf('const releaseSentTags = useCallback(');
    expect(keep.body).not.toBe('');
    expect(release.body).not.toBe('');
    const readAt = [...mi.matchAll(/releasedUnknownRef\.current\.get\(/g)].map((m) => m.index ?? -1);
    const inBlock = (b: { start: number; end: number }, at: number) => at >= b.start && at < b.end;
    const keepReads = readAt.filter((at) => inBlock(keep, at));
    const releaseReads = readAt.filter((at) => inBlock(release, at));
    // The judgment (inline .has, or a set taken into a variable first) is only in keepUnknownGeneration.
    expect(keepReads.length).toBe(1);
    expect(keep.body).toMatch(/\.has\s*\(/);
    // The one read outside it is the release record's add, not a judgment.
    expect(releaseReads.length).toBe(1);
    expect(release.body).toMatch(/\.add\s*\(/);
    expect(release.body).toMatch(/releasedUnknownRef\.current\.set\(/);
    expect(keepReads.length + releaseReads.length).toBe(readAt.length);
    for (const m of mi.matchAll(/const\s+(\w+)\s*=\s*releasedUnknownRef\.current\.get\(/g)) {
      const name = m[1]!;
      for (const use of mi.matchAll(new RegExp(`\\b${name}\\??\\.has\\s*\\(`, 'g'))) {
        expect(inBlock(keep, use.index ?? -1)).toBe(true);
      }
    }
    expect(blockOf('const holdMarks = useCallback(').body).toContain('keepUnknownGeneration(');
    expect(blockOf('const alignHeldMarks = useCallback(').body).toContain('keepUnknownGeneration(');
  });

  // The text expression of writeRetarget: the ops that replace a draft's text are save (with a text;
  // a null text keeps prev.text) and sent (''). append/moveIn add after the text read in the same call;
  // moveOut is the move's source side.
  it('message-draft.ts writeRetarget replacement ops', () => {
    const src = read('src/lib/drafts/message-draft.ts');
    const start = src.indexOf('export function writeRetarget');
    expect(start).toBeGreaterThanOrEqual(0);
    const body = src.slice(start);
    // Issue #4877 r3 (codex P3-7): the range runs to the end of the branch that decides the text (past
    // prevSendMarks, through the conflict's text assignment), up to sendMark.
    const block = body.match(/(?:const|let) text =([\s\S]*?)const sendMark =/);
    expect(block).not.toBeNull();
    expect(block![1]).toContain('const prevSendMarks');
    expect(block![1]).toMatch(/const prevSendMarks[\s\S]*\btext\s*=/);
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
    expect(rawDraft(key1).text).toBe(O_TEXT);
    // Back to i1: the composer shows O. Another tab writes O again; the switch writes this composer's
    // restored text — O must not be stacked a second time.
    view.rerender(<Composer wt={wt} instance={I1} onOptimisticSend={optimisticSend} />);
    await flushEffects();
    expect(getTextarea().value).toBe(O_TEXT);
    rawStore().set(getDraftValueKey(key1), draftValue({ text: O_TEXT }));
    await flushEffects();
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={optimisticSend} />);
    await flushEffects();
    const stored = rawDraft(key1).text;
    expect(stored).toBe(O_TEXT);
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
    // First collision: the switch appends this composer's added text after O.
    rawStore().set(getDraftValueKey(key1), draftValue({ text: O_TEXT }));
    await flushEffects();
    fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={optimisticSend} />);
    await flushEffects();
    expect(rawDraft(key1).text).toBe(appendDraftText(O_TEXT, C_TEXT));
    // Back to i1: the composer reads O followed by C. The person replaces the input; another tab writes O again.
    view.rerender(<Composer wt={wt} instance={I1} onOptimisticSend={optimisticSend} />);
    await flushEffects();
    expect(getTextarea().value).toBe(appendDraftText(O_TEXT, C_TEXT));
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

function fenceNotSent(wt: string): ApiError {
  return new ApiError('The send target changed', 409, {
    error: 'The send target changed',
    code: 'SEND_TARGET_CHANGED',
    reason: 'dispatch-changed',
    target: { worktreeId: wt, instanceId: I1, cliToolId: 'claude' },
    current: null,
    requestId: 'r-4877',
    sendOutcome: 'not_sent',
  });
}

type X1Pre = 'control' | 'add' | 'release' | 'append' | 'fence';
type X1Road = 'W1' | 'W2' | 'W7';

async function runX1(pre: X1Pre, road: X1Road) {
  const wt = freshWorktree();
  const key = getInstanceDraftKey(wt, I1);
  const valueKey = getDraftValueKey(key);
  seed(key, S_TEXT);
  const send = vi.fn();
  const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={pre === 'fence' ? undefined : send} />);
  await flushEffects();
  expect(getTextarea().value).toBe(S_TEXT);
  const entry = { text: 'PANESEND', target: sendUnknownMarkTarget(wt, I1), via: 'pane' as const };

  if (pre === 'release') {
    await act(async () => {
      writeSendUnknownMark(key, { add: entry });
    });
    await flushEffects();
    const parsed = JSON.parse(rawStore().get(valueKey)!) as { text: string };
    parsed.text = O_TEXT;
    rawStore().set(valueKey, JSON.stringify(parsed));
    await flushEffects();
    await act(async () => {
      writeSendUnknownMark(key, { release: entry });
    });
    await flushEffects();
  } else if (pre === 'fence') {
    rawStore().set(valueKey, draftValue({ text: O_TEXT }));
    await flushEffects();
    sendMessageMock.mockRejectedValueOnce(fenceNotSent(wt));
    await act(async () => {
      fireEvent.submit(getTextarea().closest('form')!);
    });
    await flushAsync();
    expect(rawDraft(key).marks.kind).toBe('list');
  } else {
    rawStore().set(valueKey, draftValue({ text: O_TEXT }));
    await flushEffects();
    if (pre === 'add') {
      await act(async () => {
        writeSendUnknownMark(key, { add: entry });
      });
      await flushEffects();
    } else if (pre === 'append') {
      await act(async () => {
        appendToStoredDraft(key, 'APPENDED');
      });
      await flushEffects();
    }
  }

  if (road === 'W1') {
    const before = getTextarea().value;
    fireEvent.change(getTextarea(), { target: { value: `${before}+TYPED` } });
    await advance(500);
  } else if (road === 'W2') {
    fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={pre === 'fence' ? undefined : send} />);
    await flushEffects();
  } else {
    if (pre === 'fence') view.rerender(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await act(async () => {
      fireEvent.submit(getTextarea().closest('form')!);
    });
    await flushAsync();
    expect(send).toHaveBeenCalledTimes(1);
  }

  const result = {
    stored: rawDraft(key).text,
    band: screen.queryByTestId(BAND) !== null,
    shown: getTextarea().value,
  };
  view.unmount();
  return result;
}

describe('[#4877 r2 X1] a page write between the other tab\'s O and W1/W2/W7', () => {
  const prefixes: X1Pre[] = ['control', 'add', 'release', 'append', 'fence'];
  for (const pre of prefixes) {
    const roads: X1Road[] = pre === 'control' ? ['W1', 'W7'] : ['W1', 'W2', 'W7'];
    for (const road of roads) {
      it(`prefix=${pre} | road=${road}`, async () => {
        const r = await runX1(pre, road);
        const base = pre === 'append' ? appendDraftText(O_TEXT, 'APPENDED') : O_TEXT;
        const seenBase = pre === 'append' ? appendDraftText(S_TEXT, 'APPENDED') : S_TEXT;
        if (road === 'W1') {
          expect({ stored: r.stored, band: r.band, shown: r.shown }).toEqual({
            stored: base,
            band: true,
            shown: `${seenBase}+TYPED`,
          });
        } else if (road === 'W2') {
          expect({ stored: r.stored, band: r.band }).toEqual({
            stored: appendDraftText(base, C_TEXT),
            band: false,
          });
        } else {
          expect({ stored: r.stored, band: r.band, shown: r.shown }).toEqual({
            stored: base,
            band: false,
            shown: base,
          });
        }
      });
    }
  }
});

describe('[#4877 r2 X2] operations after the band', () => {
  async function setUpBand() {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    seed(key, S_TEXT);
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    expect(getTextarea().value).toBe(S_TEXT);
    fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    await act(async () => {
      rawStore().set(getDraftValueKey(key), draftValue({ text: O_TEXT }));
    });
    await flushEffects();
    await advance(500);
    expect(screen.queryByTestId(BAND)).not.toBeNull();
    expect(rawDraft(key).text).toBe(O_TEXT);
    return { wt, key, send, view };
  }

  it('(a) switch A→B→A without typing: O\\n\\nC is stored and shown on return', async () => {
    const { wt, key, send, view } = await setUpBand();
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={send} />);
    await flushEffects();
    view.rerender(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    expect(rawDraft(key).text).toBe(appendDraftText(O_TEXT, C_TEXT));
    expect(getTextarea().value).toBe(appendDraftText(O_TEXT, C_TEXT));
    view.unmount();
  });

  it('(a2) type C2 while the band is up, wait 500 ms, then A→B→A: O\\n\\nC2', async () => {
    const { wt, key, send, view } = await setUpBand();
    const c2 = `${C_TEXT}2`;
    fireEvent.change(getTextarea(), { target: { value: c2 } });
    await advance(500);
    expect(rawDraft(key).text).toBe(O_TEXT);
    expect(screen.queryByTestId(BAND)).not.toBeNull();
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={send} />);
    await flushEffects();
    view.rerender(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    expect(rawDraft(key).text).toBe(appendDraftText(O_TEXT, c2));
    expect(getTextarea().value).toBe(appendDraftText(O_TEXT, c2));
    view.unmount();
  });

  it('(b) another tab restores S: W1 does not write and the band stays', async () => {
    const { key, view } = await setUpBand();
    rawStore().set(getDraftValueKey(key), draftValue({ text: S_TEXT }));
    await flushEffects();
    fireEvent.change(getTextarea(), { target: { value: C_TEXT_2 } });
    await advance(500);
    expect(rawDraft(key).text).toBe(S_TEXT);
    expect(screen.queryByTestId(BAND)).not.toBeNull();
    view.unmount();
  });

  it('(b) another tab changes the store to O3: W1 does not write and the band stays', async () => {
    const { key, view } = await setUpBand();
    const o3 = 'THIRDWORD';
    rawStore().set(getDraftValueKey(key), draftValue({ text: o3 }));
    await flushEffects();
    fireEvent.change(getTextarea(), { target: { value: C_TEXT_2 } });
    await advance(500);
    expect(rawDraft(key).text).toBe(o3);
    expect(screen.queryByTestId(BAND)).not.toBeNull();
    view.unmount();
  });

  it('(b) another tab empties the store (INV-3 × INV-9): the band closes and W1 writes C2', async () => {
    const { key, view } = await setUpBand();
    rawStore().remove(getDraftValueKey(key));
    await flushEffects();
    fireEvent.change(getTextarea(), { target: { value: C_TEXT_2 } });
    await advance(500);
    expect(rawDraft(key).text).toBe(C_TEXT_2);
    expect(screen.queryByTestId(BAND)).toBeNull();
    view.unmount();
  });

  it('(c) another tab changes the store to O2, then load shows O2 (not the old O)', async () => {
    const { key, view } = await setUpBand();
    const o2 = 'SECONDOTHER';
    rawStore().set(getDraftValueKey(key), draftValue({ text: o2 }));
    await flushEffects();
    fireEvent.click(screen.getByTestId(BAND_LOAD));
    await flushEffects();
    expect(getTextarea().value).toBe(o2);
    expect(rawDraft(key).text).toBe(o2);
    expect(screen.queryByTestId(BAND)).toBeNull();
    view.unmount();
  });

  it('(d) sending from a band: C goes to onOptimisticSend, O stays whole, band closes, input shows O', async () => {
    const { key, send, view } = await setUpBand();
    await act(async () => {
      fireEvent.submit(getTextarea().closest('form')!);
    });
    await flushAsync();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toBe(C_TEXT);
    expect(rawStore().get(getDraftValueKey(key))).toBe(draftValue({ text: O_TEXT }));
    expect(screen.queryByTestId(BAND)).toBeNull();
    expect(getTextarea().value).toBe(O_TEXT);
    view.unmount();
  });

  it('(e1) unmount while the band is up stores O\\n\\nC (same addition as W2)', async () => {
    const { key, view } = await setUpBand();
    await act(async () => {
      view.unmount();
    });
    await flushEffects();
    expect(rawDraft(key).text).toBe(appendDraftText(O_TEXT, C_TEXT));
  });

  it('(e2) pagehide while the band is up stores O\\n\\nC (same addition as W2)', async () => {
    const { key, view } = await setUpBand();
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });
    await flushEffects();
    expect(rawDraft(key).text).toBe(appendDraftText(O_TEXT, C_TEXT));
    view.unmount();
  });
});

describe('[#4877 r2 X4] a failed restore read, then W7 shows O, then 500 ms', () => {
  it('shows O and after 500 ms the stored text is O (not O\\n\\nO)', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    const valueKey = getDraftValueKey(key);
    seed(key, S_TEXT);
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    expect(getTextarea().value).toBe(S_TEXT);
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={send} />);
    await flushEffects();
    const faults = installStoreFaults([{ method: 'getItem', key: (k) => k === valueKey, when: 'always' }]);
    view.rerender(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    expect(getTextarea().value).toBe('');
    expect(screen.queryByTestId('message-input-draft-unreadable')).not.toBeNull();
    fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    rawStore().set(valueKey, draftValue({ text: O_TEXT }));
    faults.restore();
    await act(async () => {
      fireEvent.submit(getTextarea().closest('form')!);
    });
    await flushAsync();
    expect(getTextarea().value).toBe(O_TEXT);
    expect(screen.queryByTestId('message-input-draft-unreadable')).toBeNull();
    await advance(500);
    expect(rawDraft(key).text).toBe(O_TEXT);
    expect(getTextarea().value).toBe(O_TEXT);
    view.unmount();
  });
});

describe('[#4877 r2 X5] forward match with known (INV-8\')', () => {
  // table-change: 理由: #4877 INV-8' (i)（PM の決め）。r2 の X5 の期待はリーダーの誤り
  it('O="build", C="build-cache" (known is S): W2 stores build-cache (O remains as characters)', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    seed(key, S_TEXT);
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    rawStore().set(getDraftValueKey(key), draftValue({ text: 'build' }));
    await flushEffects();
    fireEvent.change(getTextarea(), { target: { value: 'build-cache' } });
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={send} />);
    await flushEffects();
    expect(rawDraft(key).text).toBe('build-cache');
    view.unmount();
  });

  it('an empty addition (op.text === known) leaves O as it is', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    seed(key, S_TEXT);
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    rawStore().set(getDraftValueKey(key), draftValue({ text: O_TEXT }));
    await flushEffects();
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={send} />);
    await flushEffects();
    expect(rawDraft(key).text).toBe(O_TEXT);
    view.unmount();
  });
});

describe('[#4877 r2 X6] H1: append after another tab\'s O, then type and switch (W2)', () => {
  it('stores O\\n\\nAPPENDED\\n\\nTYPEDWORD with APPENDED once', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    seed(key, S_TEXT);
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    rawStore().set(getDraftValueKey(key), draftValue({ text: O_TEXT }));
    await flushEffects();
    await act(async () => {
      appendToStoredDraft(key, 'APPENDED');
    });
    await flushEffects();
    expect(getTextarea().value).toBe(appendDraftText(S_TEXT, 'APPENDED'));
    expect(rawDraft(key).text).toBe(appendDraftText(O_TEXT, 'APPENDED'));
    fireEvent.change(getTextarea(), { target: { value: `${getTextarea().value}\n\n${C_TEXT}` } });
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={send} />);
    await flushEffects();
    const stored = rawDraft(key).text;
    expect(stored).toBe(appendDraftText(appendDraftText(O_TEXT, 'APPENDED'), C_TEXT));
    expect(stored.split('APPENDED').length - 1).toBe(1);
    view.unmount();
  });
});

describe('[#4877 r2 W7 marks] marks held by the input match O after the collision', () => {
  it('after the collision W7 and the next W1, O\'s tag and #4503 mark stay and the input shows O\'s mark', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    seed(key, S_TEXT);
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={vi.fn()} />);
    await flushEffects();
    expect(getTextarea().value).toBe(S_TEXT);
    const tag = newRetargetTag({ instanceId: I1, cliToolId: 'claude' });
    const sendMark = { text: O_TEXT, target: sendUnknownMarkTarget(wt, I1) };
    const otherValue = draftValue({ text: O_TEXT, tags: [tag], sendMark });
    rawStore().set(getDraftValueKey(key), otherValue);
    await flushEffects();
    await act(async () => {
      fireEvent.submit(getTextarea().closest('form')!);
    });
    await flushAsync();
    expect(rawStore().get(getDraftValueKey(key))).toBe(otherValue);
    expect(getTextarea().value).toBe(O_TEXT);
    expect(screen.queryByTestId('message-input-send-unknown')).not.toBeNull();
    // The next W1 (500 ms after O is shown): no write, the same whole value stays.
    await advance(500);
    expect(rawStore().get(getDraftValueKey(key))).toBe(otherValue);
    expect(screen.queryByTestId('message-input-send-unknown')).not.toBeNull();
    // A W1 that saves an edit keeps O's marks.
    fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    await advance(500);
    expect(rawDraft(key)).toMatchObject({
      text: C_TEXT,
      marks: { kind: 'list', tags: [tag] },
      sendMark,
    });
    view.unmount();
  });
});

describe('[#4877 r2 X3] the other tab\'s own road (two module worlds)', () => {
  it('S → B W1 → A W2 → B W2: S once, a, b, b2 once each', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    seed(key, S_TEXT);
    const sendA = vi.fn();
    const a = render(<Composer wt={wt} instance={I1} onOptimisticSend={sendA} />);
    await flushEffects();
    expect(getTextarea().value).toBe(S_TEXT);

    vi.resetModules();
    const React2 = await import('react');
    const RTL2 = await import('@testing-library/react');
    const MD2 = await import('@/lib/drafts/message-draft');
    const { MessageInput: MessageInput2 } = await import('@/components/worktree/MessageInput');
    expect(typeof MD2.writeRetarget).toBe('function');
    const props = (instance: string) => ({
      worktreeId: wt,
      cliToolId: 'claude' as const,
      instanceId: instance,
      draftScope: 'instance' as const,
      isSessionRunning: true,
      onOptimisticSend: vi.fn(),
      onMessageSent: vi.fn(),
    });
    const b = RTL2.render(React2.createElement(MessageInput2, props(I1)));
    const taA = () => a.container.querySelector('[data-testid="message-input-textarea"]') as HTMLTextAreaElement;
    const taB = () => b.container.querySelector('[data-testid="message-input-textarea"]') as HTMLTextAreaElement;
    await RTL2.act(async () => {
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(taA().value).toBe(S_TEXT);
    expect(taB().value).toBe(S_TEXT);

    RTL2.fireEvent.change(taB(), { target: { value: `${S_TEXT} b` } });
    await RTL2.act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(rawDraft(key).text).toBe(`${S_TEXT} b`);

    fireEvent.change(taA(), { target: { value: `${S_TEXT} a` } });
    a.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={sendA} />);
    await flushEffects();

    RTL2.fireEvent.change(taB(), { target: { value: `${S_TEXT} b b2` } });
    await RTL2.act(async () => {
      b.rerender(React2.createElement(MessageInput2, props(I2)));
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);
    });
    const stored = rawDraft(key).text;
    expect(stored).toBe(`${S_TEXT} b\n\na\n\nb2`);
    expect(stored.match(new RegExp(S_TEXT, 'g'))?.length ?? 0).toBe(1);
    expect(stored.match(/\ba\b/g)?.length ?? 0).toBe(1);
    expect(stored.match(/\bb\b/g)?.length ?? 0).toBe(1);
    expect(stored.match(/\bb2\b/g)?.length ?? 0).toBe(1);
    a.unmount();
    b.unmount();
  });
});

function dispatchPageHide(persisted = true) {
  const event = new Event('pagehide');
  Object.defineProperty(event, 'persisted', { value: persisted });
  window.dispatchEvent(event);
}

function draftValueWithPane(text: string, target: string, entryText = 'PANESEND'): string {
  return JSON.stringify({
    v: 1,
    text,
    tags: [],
    unknown: null,
    sendMark: [{ text: entryText, target, via: 'pane' }],
  });
}

function tileWorktree(wt: string, roster: Record<string, 'claude' | 'codex'>): Worktree {
  return {
    id: wt,
    name: 'feature/test',
    path: '/path/to/wt',
    repositoryPath: '/path/to/repo',
    repositoryName: 'MyRepo',
    agentInstances: Object.entries(roster).map(([id, cliTool], order) => ({ id, cliTool, alias: '', order })),
    isWaitingForResponse: false,
    sessionStatusByInstance: Object.fromEntries(
      Object.keys(roster).map((id) => [id, { isRunning: true, isWaitingForResponse: false, isProcessing: false }]),
    ),
  } as Worktree;
}

describe('[#4877 r3 Y] pagehide alignment and the remaining fixes', () => {
  async function setUpBand() {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    seed(key, S_TEXT);
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    expect(getTextarea().value).toBe(S_TEXT);
    fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    await act(async () => {
      rawStore().set(getDraftValueKey(key), draftValue({ text: O_TEXT }));
    });
    await flushEffects();
    await advance(500);
    expect(screen.queryByTestId(BAND)).not.toBeNull();
    expect(rawDraft(key).text).toBe(O_TEXT);
    return { wt, key, send, view };
  }

  it('Y1: band → pagehide(persisted) → render → type C\' → switch keeps O', async () => {
    const { wt, key, send, view } = await setUpBand();
    await act(async () => {
      dispatchPageHide(true);
    });
    await flushEffects();
    view.rerender(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    expect(screen.queryByTestId(BAND)).toBeNull();
    expect(getTextarea().value).toBe(appendDraftText(O_TEXT, C_TEXT));
    const prime = 'TYPEDPRIME';
    fireEvent.change(getTextarea(), { target: { value: `${getTextarea().value}\n\n${prime}` } });
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={send} />);
    await flushEffects();
    const stored = rawDraft(key).text;
    expect(stored).toBe(appendDraftText(appendDraftText(O_TEXT, C_TEXT), prime));
    expect(stored.split(O_TEXT).length - 1).toBe(1);
    view.unmount();
  });

  it('Y2: band → type C2 → pagehide before 500 ms → advance 500 ms keeps O\\n\\nC2', async () => {
    const { key, view } = await setUpBand();
    fireEvent.change(getTextarea(), { target: { value: C_TEXT_2 } });
    await act(async () => {
      dispatchPageHide(true);
    });
    await flushEffects();
    await advance(500);
    expect(rawDraft(key).text).toBe(appendDraftText(O_TEXT, C_TEXT_2));
    expect(getTextarea().value).toBe(appendDraftText(O_TEXT, C_TEXT_2));
    expect(screen.queryByTestId(BAND)).toBeNull();
    view.unmount();
  });

  it('Y3: after Y2, rerender with other props and unmount keeps O and C2', async () => {
    const { wt, key, view } = await setUpBand();
    fireEvent.change(getTextarea(), { target: { value: C_TEXT_2 } });
    await act(async () => {
      dispatchPageHide(true);
    });
    await flushEffects();
    await advance(500);
    view.rerender(<Composer wt={wt} instance={I1} onOptimisticSend={vi.fn()} />);
    await flushEffects();
    await act(async () => {
      view.unmount();
    });
    await flushEffects();
    expect(rawDraft(key).text).toBe(appendDraftText(O_TEXT, C_TEXT_2));
  });

  it('Y4-i: typed contains the current stored O → typed is written as is, O once', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    const base = appendDraftText(O_TEXT, C_TEXT);
    seed(key, base);
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    expect(getTextarea().value).toBe(base);
    const typed = `補足\n\n${O_TEXT}\n\n${C_TEXT}`;
    fireEvent.change(getTextarea(), { target: { value: typed } });
    rawStore().set(getDraftValueKey(key), draftValue({ text: O_TEXT }));
    await flushEffects();
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={send} />);
    await flushEffects();
    const stored = rawDraft(key).text;
    expect(stored).toBe(typed);
    expect(stored.split(O_TEXT).length - 1).toBe(1);
    view.unmount();
  });

  it('Y4-ii: typed starts with known at a boundary → only the difference is added', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    seed(key, S_TEXT);
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    fireEvent.change(getTextarea(), { target: { value: `${S_TEXT} c` } });
    rawStore().set(getDraftValueKey(key), draftValue({ text: O_TEXT }));
    await flushEffects();
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={send} />);
    await flushEffects();
    expect(rawDraft(key).text).toBe(appendDraftText(O_TEXT, 'c'));
    view.unmount();
  });

  it('Y4-iii-a: mid-word (build → build-cache, stored deploy) → deploy\\n\\nbuild-cache', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    seed(key, 'build');
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    fireEvent.change(getTextarea(), { target: { value: 'build-cache' } });
    rawStore().set(getDraftValueKey(key), draftValue({ text: 'deploy' }));
    await flushEffects();
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={send} />);
    await flushEffects();
    expect(rawDraft(key).text).toBe(appendDraftText('deploy', 'build-cache'));
    view.unmount();
  });

  it('Y4-iii-b: edited middle (not starting with known, not containing stored) → whole typed', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    seed(key, S_TEXT);
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    const typed = `edited-${S_TEXT}`;
    fireEvent.change(getTextarea(), { target: { value: typed } });
    rawStore().set(getDraftValueKey(key), draftValue({ text: O_TEXT }));
    await flushEffects();
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={send} />);
    await flushEffects();
    expect(rawDraft(key).text).toBe(appendDraftText(O_TEXT, typed));
    view.unmount();
  });

  it('Y5: three repeated prefix edits and collisions do not keep growing, O once', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    const base = appendDraftText(O_TEXT, C_TEXT);
    seed(key, base);
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    const prefixes = ['p1\n\n', 'p2\n\n', 'p3\n\n'];
    let lengthAfter2 = 0;
    for (let i = 0; i < 3; i += 1) {
      rawStore().set(getDraftValueKey(key), draftValue({ text: O_TEXT }));
      await flushEffects();
      const prefix = prefixes[i]!;
      fireEvent.change(getTextarea(), { target: { value: `${prefix}${getTextarea().value}` } });
      view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={send} />);
      await flushEffects();
      const stored = rawDraft(key).text;
      if (i === 0) expect(stored.split(O_TEXT).length - 1).toBe(1);
      if (i === 1) lengthAfter2 = stored.length;
      if (i === 2) {
        expect(stored.length).toBeLessThanOrEqual(lengthAfter2 + prefix.length);
        expect(stored.split(O_TEXT).length - 1).toBe(1);
      }
      if (i < 2) {
        view.rerender(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
        await flushEffects();
      }
    }
    view.unmount();
  });

  it('Y5-a: prepend "nodeploy\\n\\n" at the head for 3 collisions (O=deploy) does not keep growing', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    const o = 'deploy';
    const base = appendDraftText(o, C_TEXT);
    seed(key, base);
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    const prefix = 'nodeploy\n\n';
    let lengthAfter2 = 0;
    for (let i = 0; i < 3; i += 1) {
      rawStore().set(getDraftValueKey(key), draftValue({ text: o }));
      await flushEffects();
      fireEvent.change(getTextarea(), { target: { value: `${prefix}${getTextarea().value}` } });
      view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={send} />);
      await flushEffects();
      const stored = rawDraft(key).text;
      if (i === 1) lengthAfter2 = stored.length;
      if (i === 2) expect(stored.length).toBeLessThanOrEqual(lengthAfter2 + prefix.length);
      if (i < 2) {
        view.rerender(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
        await flushEffects();
      }
    }
    const stored = rawDraft(key).text;
    expect(stored).toBe(`${prefix}${prefix}${prefix}${base}`);
    expect(stored.split('\n').filter((line) => line === o).length).toBe(1);
    view.unmount();
  });

  it('Y5-b: append "\\n\\nnodeploy" at the tail for 3 collisions (O=deploy) does not keep growing', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    const o = 'deploy';
    seed(key, C_TEXT);
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    const suffix = '\n\nnodeploy';
    let lengthAfter2 = 0;
    for (let i = 0; i < 3; i += 1) {
      rawStore().set(getDraftValueKey(key), draftValue({ text: o }));
      await flushEffects();
      fireEvent.change(getTextarea(), { target: { value: `${getTextarea().value}${suffix}` } });
      view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={send} />);
      await flushEffects();
      const stored = rawDraft(key).text;
      if (i === 1) lengthAfter2 = stored.length;
      if (i === 2) expect(stored.length).toBeLessThanOrEqual(lengthAfter2 + suffix.length);
      if (i < 2) {
        view.rerender(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
        await flushEffects();
      }
    }
    const stored = rawDraft(key).text;
    expect(stored).toBe(`${C_TEXT}${suffix}${suffix}${suffix}`);
    expect(stored.split('\n').filter((line) => line === o).length).toBe(0);
    view.unmount();
  });

  it('Y5-c: O inside the middle of typed ("nodeploy") for 3 collisions does not keep growing', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    const o = 'deploy';
    seed(key, `HEAD\n\nTAIL`);
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    let lengthAfter2 = 0;
    const added = '\n\nnodeploy';
    for (let i = 0; i < 3; i += 1) {
      rawStore().set(getDraftValueKey(key), draftValue({ text: o }));
      await flushEffects();
      const current = getTextarea().value;
      const at = current.lastIndexOf('\n\nTAIL');
      const next = `${current.slice(0, at)}${added}${current.slice(at)}`;
      fireEvent.change(getTextarea(), { target: { value: next } });
      view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={send} />);
      await flushEffects();
      const stored = rawDraft(key).text;
      if (i === 1) lengthAfter2 = stored.length;
      if (i === 2) expect(stored.length).toBeLessThanOrEqual(lengthAfter2 + added.length);
      if (i < 2) {
        view.rerender(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
        await flushEffects();
      }
    }
    const stored = rawDraft(key).text;
    expect(stored).toBe(`HEAD${added}${added}${added}\n\nTAIL`);
    expect(stored.split('\n').filter((line) => line === o).length).toBe(0);
    view.unmount();
  });

  it('prev.text empty: (i) does not apply — INV-3 writes the typed text into the empty store', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    seed(key, S_TEXT);
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    rawStore().set(getDraftValueKey(key), draftValue({ text: '' }));
    await flushEffects();
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={send} />);
    await flushEffects();
    expect(rawDraft(key).text).toBe(C_TEXT);
    view.unmount();
  });

  it('Y6: H2 with the input back to S closes the band, stores S, and a reload restores S', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    seed(key, S_TEXT);
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    rawStore().set(getDraftValueKey(key), draftValue({ text: O_TEXT }));
    await flushEffects();
    await advance(500);
    expect(screen.queryByTestId(BAND)).not.toBeNull();
    rawStore().remove(getDraftValueKey(key));
    await flushEffects();
    fireEvent.change(getTextarea(), { target: { value: S_TEXT } });
    await advance(500);
    expect(screen.queryByTestId(BAND)).toBeNull();
    expect(rawDraft(key).text).toBe(S_TEXT);
    view.unmount();
    const reloaded = render(<Composer wt={wt} instance={I1} onOptimisticSend={vi.fn()} />);
    await flushEffects();
    expect(getTextarea().value).toBe(S_TEXT);
    reloaded.unmount();
  });

  it('Y7a: W2 with nothing added is not a write failure — no warning, onPreviousDraftSaved true', async () => {
    const wt = freshWorktree();
    const key1 = getInstanceDraftKey(wt, I1);
    const key2 = getInstanceDraftKey(wt, I2);
    seed(key1, S_TEXT);
    const send = vi.fn();
    const showToast = vi.fn();
    const onPrev = vi.fn();
    const view = render(
      <MessageInput
        worktreeId={wt}
        cliToolId="claude"
        instanceId={I1}
        draftScope="instance"
        isSessionRunning
        onOptimisticSend={send}
        showToast={showToast}
        onPreviousDraftSaved={onPrev}
      />,
    );
    await flushEffects();
    rawStore().set(getDraftValueKey(key1), draftValue({ text: O_TEXT }));
    await flushEffects();
    view.rerender(
      <MessageInput
        worktreeId={wt}
        cliToolId="claude"
        instanceId={I2}
        draftScope="instance"
        isSessionRunning
        onOptimisticSend={send}
        showToast={showToast}
        onPreviousDraftSaved={onPrev}
      />,
    );
    await flushEffects();
    expect(showToast).not.toHaveBeenCalled();
    expect(onPrev).toHaveBeenCalledWith(key1, true);
    expect(rawDraft(key1).text).toBe(O_TEXT);
    expect(rawDraft(key2).text).toBe('');
    view.unmount();
  });

  it('Y7b: roster auto-switch moves O to the fallback instance', async () => {
    const wt = freshWorktree();
    const keyX = getInstanceDraftKey(wt, I1);
    const keyY = getInstanceDraftKey(wt, I2);
    seed(keyX, S_TEXT);
    const tree = (roster: Record<string, 'claude' | 'codex'>, shown?: string) => (
      <ToastProvider>
        <SessionTile
          worktree={tileWorktree(wt, roster)}
          enabled
          connectivity={{ offline: false, reachable: true }}
          instanceIds={shown ? [shown] : undefined}
        />
      </ToastProvider>
    );
    const view = render(tree({ [I1]: 'claude', [I2]: 'claude' }, I1));
    await flushEffects();
    const ta = () => within(screen.getByTestId(`session-tile-composer-${wt}`)).getByTestId('message-input-textarea') as HTMLTextAreaElement;
    expect(ta().value).toBe(S_TEXT);
    rawStore().set(getDraftValueKey(keyX), draftValue({ text: O_TEXT }));
    await flushEffects();
    view.rerender(tree({ [I2]: 'claude' }));
    await flushEffects();
    expect(rawDraft(keyX).text).toBe('');
    expect(rawDraft(keyY).text).toBe(O_TEXT);
    view.unmount();
  });

  it('Y8a: W7 adopting O reflects its pane entries from the same read', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    seed(key, S_TEXT);
    const otherValue = draftValueWithPane(O_TEXT, sendUnknownMarkTarget(wt, I1), 'PANESEND');
    const send = vi.fn(() => {
      rawStore().set(getDraftValueKey(key), otherValue);
    });
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} paneUnknownMarks />);
    await flushEffects();
    await act(async () => {
      fireEvent.submit(getTextarea().closest('form')!);
    });
    await flushAsync();
    expect(getTextarea().value).toBe(O_TEXT);
    expect(rawStore().get(getDraftValueKey(key))).toBe(otherValue);
    expect(screen.queryByTestId('message-input-send-unknown-text')?.textContent ?? '').toContain('PANESEND');
    view.unmount();
  });

  it('Y8b: load adopting O reflects its pane entries from the same read', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    seed(key, S_TEXT);
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} paneUnknownMarks />);
    await flushEffects();
    fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    rawStore().set(getDraftValueKey(key), draftValue({ text: O_TEXT }));
    await flushEffects();
    await advance(500);
    expect(screen.queryByTestId(BAND)).not.toBeNull();
    const o2 = 'SECONDOTHER';
    rawStore().set(getDraftValueKey(key), draftValueWithPane(o2, sendUnknownMarkTarget(wt, I1), 'PANESEND'));
    await flushEffects();
    fireEvent.click(screen.getByTestId(BAND_LOAD));
    await flushEffects();
    expect(getTextarea().value).toBe(o2);
    expect(screen.queryByTestId('message-input-send-unknown-text')?.textContent ?? '').toContain('PANESEND');
    view.unmount();
  });
});

describe('[#4877 r4 Z] released unknown generation and the boundary at a trailing newline', () => {
  it('Z1: a released unknown generation G is not restored after pagehide and the next W1', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    const valueKey = getDraftValueKey(key);
    const G = 'g-released-z1';
    rawStore().set(valueKey, draftValue({ text: S_TEXT, unknown: G }));
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    expect(getTextarea().value).toBe(S_TEXT);
    // A confirmed send releases generation G.
    await act(async () => {
      fireEvent.submit(getTextarea().closest('form')!);
    });
    await flushAsync();
    fireEvent.click(screen.getByTestId('message-input-retarget-confirm-yes'));
    await flushAsync();
    expect(send).toHaveBeenCalledTimes(1);
    expect(rawDraft(key).text).toBe('');
    // Another tab saves O with the old generation G.
    rawStore().set(valueKey, draftValue({ text: O_TEXT, unknown: G }));
    await flushEffects();
    fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    await advance(500);
    expect(screen.queryByTestId(BAND)).not.toBeNull();
    // pagehide appends O\n\nC (the store keeps G at this point).
    await act(async () => {
      dispatchPageHide(true);
    });
    await flushEffects();
    expect(rawDraft(key).text).toBe(appendDraftText(O_TEXT, C_TEXT));
    // Another tab removes G from the store.
    rawStore().set(valueKey, draftValue({ text: appendDraftText(O_TEXT, C_TEXT) }));
    await flushEffects();
    // A types; the next W1 must not write G back.
    fireEvent.change(getTextarea(), { target: { value: `${getTextarea().value}\n\nEXTRA` } });
    await advance(500);
    const stored = rawDraft(key);
    expect(stored.text).toBe(appendDraftText(appendDraftText(O_TEXT, C_TEXT), 'EXTRA'));
    expect(stored.marks.kind).not.toBe('unknown');
    expect(rawStore().get(valueKey)).not.toContain(G);
    view.unmount();
  });

  it('Z2: known ends with a newline (S\\n), typed S\\nc → O\\n\\nc', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    const known = `${S_TEXT}\n`;
    seed(key, known);
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    expect(getTextarea().value).toBe(known);
    fireEvent.change(getTextarea(), { target: { value: `${known}c` } });
    rawStore().set(getDraftValueKey(key), draftValue({ text: O_TEXT }));
    await flushEffects();
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={send} />);
    await flushEffects();
    expect(rawDraft(key).text).toBe(appendDraftText(O_TEXT, 'c'));
    view.unmount();
  });
});

describe('[#4877 r5 Z1b and generation combinations]', () => {
  const G = 'g-one-r5';
  const G2 = 'g-two-r5';

  async function confirmSend(send: ReturnType<typeof vi.fn>, expected: number) {
    await act(async () => {
      fireEvent.submit(getTextarea().closest('form')!);
    });
    await flushAsync();
    const yes = screen.queryByTestId('message-input-retarget-confirm-yes');
    expect(yes).not.toBeNull();
    fireEvent.click(yes!);
    await flushAsync();
    expect(send).toHaveBeenCalledTimes(expected);
  }

  it('Z1b: released G is not restored and unreleased G2 remains for the next save and send confirmation', async () => {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    const valueKey = getDraftValueKey(key);
    rawStore().set(valueKey, draftValue({ text: S_TEXT, unknown: G }));
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    expect(getTextarea().value).toBe(S_TEXT);
    // 1-2: confirmed send releases G.
    await confirmSend(send, 1);
    expect(rawDraft(key).text).toBe('');
    // 3: another tab writes an empty text with the unreleased G2, with a storage event.
    const oldValue = rawStore().get(valueKey);
    const newValue = draftValue({ text: '', unknown: G2 });
    rawStore().set(valueKey, newValue);
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: valueKey, oldValue, newValue, storageArea: window.localStorage }));
    });
    await flushEffects();
    // 4: B writes O with the old G (no event).
    rawStore().set(valueKey, draftValue({ text: O_TEXT, unknown: G }));
    await flushEffects();
    // 5: type C → 500 ms → band.
    fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    await advance(500);
    expect(screen.queryByTestId(BAND)).not.toBeNull();
    // 6: pagehide appends O\n\nC.
    await act(async () => {
      dispatchPageHide(true);
    });
    await flushEffects();
    // 7: B removes G from the store.
    rawStore().set(valueKey, draftValue({ text: appendDraftText(O_TEXT, C_TEXT) }));
    await flushEffects();
    // 8: A adds EXTRA → 500 ms (W1).
    fireEvent.change(getTextarea(), { target: { value: `${getTextarea().value}\n\nEXTRA` } });
    await advance(500);
    const raw = rawStore().get(valueKey);
    expect(raw).toContain(G2);
    expect(raw).not.toContain(G);
    // 9: the send asks (G2 remains for the confirmation), and is not handed over yet.
    await act(async () => {
      fireEvent.submit(getTextarea().closest('form')!);
    });
    await flushEffects();
    expect(screen.queryByTestId('message-input-retarget-confirm')).not.toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  type GenCombo = 'G-released' | 'both-unreleased' | 'both-released';
  type GenRoad = 'pagehide' | 'W7' | 'load';

  async function runCombo(combo: GenCombo, road: GenRoad) {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    const valueKey = getDraftValueKey(key);
    const send = vi.fn();
    let view: ReturnType<typeof render>;
    if (combo === 'both-unreleased') {
      seed(key, S_TEXT);
      view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
      await flushEffects();
    } else {
      rawStore().set(valueKey, draftValue({ text: S_TEXT, unknown: G }));
      view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
      await flushEffects();
      await confirmSend(send, 1);
      if (combo === 'both-released') {
        rawStore().set(valueKey, draftValue({ text: '', unknown: G2 }));
        fireEvent.change(getTextarea(), { target: { value: S_TEXT } });
        await confirmSend(send, 2);
      }
    }
    if (combo !== 'both-released') {
      const oldValue = rawStore().get(valueKey);
      const newValue = draftValue({ text: '', unknown: G2 });
      rawStore().set(valueKey, newValue);
      await act(async () => {
        window.dispatchEvent(new StorageEvent('storage', { key: valueKey, oldValue, newValue, storageArea: window.localStorage }));
      });
      await flushEffects();
    }
    if (road === 'W7') {
      rawStore().set(valueKey, draftValue({ text: S_TEXT }));
      await flushEffects();
      if (getTextarea().value !== S_TEXT) fireEvent.change(getTextarea(), { target: { value: S_TEXT } });
      const before = send.mock.calls.length;
      send.mockImplementationOnce(() => {
        rawStore().set(valueKey, draftValue({ text: O_TEXT, unknown: G }));
      });
      await act(async () => {
        fireEvent.submit(getTextarea().closest('form')!);
      });
      await flushAsync();
      const retargetYes = screen.queryByTestId('message-input-retarget-confirm-yes');
      if (retargetYes) {
        fireEvent.click(retargetYes);
        await flushAsync();
      }
      expect(send).toHaveBeenCalledTimes(before + 1);
    } else {
      rawStore().set(valueKey, draftValue({ text: O_TEXT, unknown: G }));
      await flushEffects();
      fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
      await advance(500);
      expect(screen.queryByTestId(BAND)).not.toBeNull();
      if (road === 'pagehide') {
        await act(async () => {
          dispatchPageHide(true);
        });
        await flushEffects();
      } else {
        const o2 = 'SECONDOTHER';
        rawStore().set(valueKey, draftValue({ text: o2, unknown: G }));
        await flushEffects();
        fireEvent.click(screen.getByTestId(BAND_LOAD));
        await flushEffects();
      }
    }
    const afterRoadText = rawDraft(key).text;
    expect(getTextarea().value).toBe(afterRoadText);
    rawStore().set(valueKey, draftValue({ text: afterRoadText }));
    await flushEffects();
    fireEvent.change(getTextarea(), { target: { value: `${afterRoadText}\n\nEXTRA` } });
    await advance(500);
    const result = {
      text: rawDraft(key).text,
      marks: rawDraft(key).marks,
      raw: rawStore().get(valueKey),
    };
    view.unmount();
    return result;
  }

  for (const combo of ['G-released', 'both-unreleased', 'both-released'] as const) {
    for (const road of ['pagehide', 'W7', 'load'] as const) {
      it(`${combo} × ${road}: released generations do not return, unreleased ones remain`, async () => {
        const r = await runCombo(combo, road);
        const released =
          combo === 'G-released' ? new Set([G]) : combo === 'both-released' ? new Set([G, G2]) : new Set<string>();
        const held = combo === 'both-released' ? null : G2;
        // table-change: 理由: develop の holdMarks の規則に合わせる（#4877 INV-12、PM の決め 12-20）
        // table-change: 理由: r6 の依頼の段で、develop に無い道へ holdMarks だけを当てた L1 の誤り（PM の決め 12-20）
        const expectedHeld = expectedHeldByDevelopRule(G, held, released, road === 'W7' && held !== null ? [held] : []);
        if (expectedHeld === null) {
          expect(r.marks).toEqual({ kind: 'absent' });
        } else {
          expect(r.marks).toEqual({ kind: 'unknown', generation: expectedHeld, tags: [] });
        }
        if (combo === 'G-released') {
          expect(r.raw).not.toContain(G);
        } else if (combo === 'both-released') {
          expect(r.raw).not.toContain(G);
          expect(r.raw).not.toContain(G2);
        }
      });
    }
  }
});

describe('[#4877 r6 INV-12] develop holdMarks rule: saved G × held G2 × road (pagehide/W7/load/send)', () => {
  const G = 'g-saved-r6';
  const G2 = 'g-held-r6';
  type SavedState = 'released' | 'unreleased' | 'none';
  type HeldState = 'present' | 'none';
  type GenRoad = 'pagehide' | 'W7' | 'load' | 'send';

  const savedGenOf = (saved: SavedState): string | null => (saved === 'none' ? null : G);
  const releasedOf = (saved: SavedState): Set<string> => (saved === 'released' ? new Set([G]) : new Set<string>());
  const expectedMarks = (expectedHeld: string | null) =>
    expectedHeld === null ? { kind: 'absent' } : { kind: 'unknown', generation: expectedHeld, tags: [] };

  async function confirmSend(send: ReturnType<typeof vi.fn>, expected: number) {
    await act(async () => {
      fireEvent.submit(getTextarea().closest('form')!);
    });
    await flushAsync();
    const yes = screen.queryByTestId('message-input-retarget-confirm-yes');
    expect(yes).not.toBeNull();
    fireEvent.click(yes!);
    await flushAsync();
    expect(send).toHaveBeenCalledTimes(expected);
  }

  async function prepare(saved: SavedState, held: HeldState) {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    const valueKey = getDraftValueKey(key);
    const send = vi.fn();
    let view: ReturnType<typeof render>;
    if (saved === 'released') {
      rawStore().set(valueKey, draftValue({ text: S_TEXT, unknown: G }));
      view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
      await flushEffects();
      expect(getTextarea().value).toBe(S_TEXT);
      await confirmSend(send, 1);
      expect(rawDraft(key).text).toBe('');
    } else {
      seed(key, S_TEXT);
      view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
      await flushEffects();
      expect(getTextarea().value).toBe(S_TEXT);
    }
    if (held === 'present') {
      const oldValue = rawStore().get(valueKey);
      const newValue = draftValue({ text: S_TEXT, unknown: G2 });
      rawStore().set(valueKey, newValue);
      await act(async () => {
        window.dispatchEvent(new StorageEvent('storage', { key: valueKey, oldValue, newValue, storageArea: window.localStorage }));
      });
      await flushEffects();
    }
    return { wt, key, valueKey, send, view };
  }

  async function writeOtherTab(valueKey: string, saved: SavedState, text: string) {
    const savedGen = savedGenOf(saved);
    rawStore().set(valueKey, draftValue({ text, ...(savedGen === null ? {} : { unknown: savedGen }) }));
    await flushEffects();
  }

  async function observeHeldAfterRoad(key: string, valueKey: string) {
    const afterRoadText = rawDraft(key).text;
    expect(getTextarea().value).toBe(afterRoadText);
    rawStore().set(valueKey, draftValue({ text: afterRoadText }));
    await flushEffects();
    fireEvent.change(getTextarea(), { target: { value: `${afterRoadText}\n\nEXTRA` } });
    await advance(500);
    return rawDraft(key).marks;
  }

  // The question's seen generations are checked by what its yes covers: rewrite the store's unknown to
  // probeGen (a generation the question should have seen), then answer yes. The next check sees probeGen
  // (and the held one); only a question whose seen holds it lets the send through without asking again.
  async function confirmQuestionCovers(
    key: string,
    valueKey: string,
    probeGen: string,
    send: ReturnType<typeof vi.fn>,
    sentBefore: number,
  ) {
    rawStore().set(valueKey, draftValue({ text: rawDraft(key).text, unknown: probeGen }));
    await flushEffects();
    const yes = screen.queryByTestId('message-input-retarget-confirm-yes');
    expect(yes).not.toBeNull();
    fireEvent.click(yes!);
    await flushAsync();
    expect(screen.queryByTestId('message-input-retarget-confirm')).toBeNull();
    expect(send).toHaveBeenCalledTimes(sentBefore + 1);
  }

  async function runTableRoad(saved: SavedState, held: HeldState, road: GenRoad) {
    const { key, valueKey, send, view } = await prepare(saved, held);
    const savedGen = savedGenOf(saved);
    const heldGen = held === 'present' ? G2 : null;
    const sentSeen = road === 'W7' && heldGen !== null ? [heldGen] : [];
    // table-change: 理由: r6 の依頼の段で、develop に無い道へ holdMarks だけを当てた L1 の誤り（PM の決め 12-20）
    const expectedHeld = expectedHeldByDevelopRule(savedGen, heldGen, releasedOf(saved), sentSeen);
    if (road === 'W7') {
      rawStore().set(valueKey, draftValue({ text: S_TEXT }));
      await flushEffects();
      if (getTextarea().value !== S_TEXT) fireEvent.change(getTextarea(), { target: { value: S_TEXT } });
      const before = send.mock.calls.length;
      send.mockImplementationOnce(() => {
        const sg = savedGenOf(saved);
        rawStore().set(valueKey, draftValue({ text: O_TEXT, ...(sg === null ? {} : { unknown: sg }) }));
      });
      await act(async () => {
        fireEvent.submit(getTextarea().closest('form')!);
      });
      await flushAsync();
      const retargetYes = screen.queryByTestId('message-input-retarget-confirm-yes');
      if (retargetYes) {
        fireEvent.click(retargetYes);
        await flushAsync();
      }
      expect(send).toHaveBeenCalledTimes(before + 1);
      const actual = await observeHeldAfterRoad(key, valueKey);
      view.unmount();
      expect(actual).toEqual(expectedMarks(expectedHeld));
      return;
    }
    await writeOtherTab(valueKey, saved, O_TEXT);
    fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    await advance(500);
    expect(screen.queryByTestId(BAND)).not.toBeNull();
    if (road === 'pagehide' || road === 'send') {
      await act(async () => {
        dispatchPageHide(true);
      });
      await flushEffects();
    } else {
      await writeOtherTab(valueKey, saved, 'SECONDOTHER');
      fireEvent.click(screen.getByTestId(BAND_LOAD));
      await flushEffects();
    }
    if (road === 'send') {
      // Step 6 of the send road: another tab lets its saved G go (same text, no unknown, no event), so
      // the confirmation sees only the generation this page holds after the alignment (the rule's result).
      rawStore().set(valueKey, draftValue({ text: rawDraft(key).text }));
      await flushEffects();
      const sentBefore = send.mock.calls.length;
      await act(async () => {
        fireEvent.submit(getTextarea().closest('form')!);
      });
      await flushAsync();
      if (expectedHeld === null) {
        expect(screen.queryByTestId('message-input-retarget-confirm')).toBeNull();
        expect(send).toHaveBeenCalledTimes(sentBefore + 1);
      } else {
        expect(screen.queryByTestId('message-input-retarget-confirm')).not.toBeNull();
        expect(send).toHaveBeenCalledTimes(sentBefore);
        await confirmQuestionCovers(key, valueKey, expectedHeld, send, sentBefore);
      }
      view.unmount();
      return;
    }
    const actual = await observeHeldAfterRoad(key, valueKey);
    view.unmount();
    expect(actual).toEqual(expectedMarks(expectedHeld));
  }

  for (const saved of ['released', 'unreleased', 'none'] as const) {
    for (const held of ['present', 'none'] as const) {
      for (const road of ['pagehide', 'W7', 'load', 'send'] as const) {
        it(`r6 table: saved=${saved} held=${held} road=${road}`, async () => {
          await runTableRoad(saved, held, road);
        });
      }
    }
  }

  type Repro4Road = 'pagehide' | 'load';

  async function runRepro4(road: Repro4Road) {
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    const valueKey = getDraftValueKey(key);
    seed(key, S_TEXT);
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    // Step 2: another tab writes S with G2 and a storage event → A holds G2.
    const oldValue = rawStore().get(valueKey);
    const newValue = draftValue({ text: S_TEXT, unknown: G2 });
    rawStore().set(valueKey, newValue);
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: valueKey, oldValue, newValue, storageArea: window.localStorage }));
    });
    await flushEffects();
    // Step 3: tab B writes O with an unreleased G (no event).
    rawStore().set(valueKey, draftValue({ text: O_TEXT, unknown: G }));
    await flushEffects();
    // Step 4: A types C → 500 ms → band.
    fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    await advance(500);
    expect(screen.queryByTestId(BAND)).not.toBeNull();
    // Step 5: pagehide, or the band's load.
    if (road === 'pagehide') {
      await act(async () => {
        dispatchPageHide(true);
      });
    } else {
      fireEvent.click(screen.getByTestId(BAND_LOAD));
    }
    await flushEffects();
    // Step 6: B lets its G go (same text, no unknown, no event).
    rawStore().set(valueKey, draftValue({ text: rawDraft(key).text }));
    await flushEffects();
    // Step 7: A adds \n\nEXTRA → 500 ms (W1); the held generation is G2 by develop's rule.
    const expectedHeld = expectedHeldByDevelopRule(G, G2, new Set());
    fireEvent.change(getTextarea(), { target: { value: `${getTextarea().value}\n\nEXTRA` } });
    await advance(500);
    expect(rawDraft(key).marks).toEqual(expectedMarks(expectedHeld));
    expect(rawStore().get(valueKey)).not.toContain(G);
    // Step 8: send; the confirmation sees G2, then yes sends once.
    const sentBefore = send.mock.calls.length;
    await act(async () => {
      fireEvent.submit(getTextarea().closest('form')!);
    });
    await flushAsync();
    expect(screen.queryByTestId('message-input-retarget-confirm')).not.toBeNull();
    expect(send).toHaveBeenCalledTimes(sentBefore);
    await confirmQuestionCovers(key, valueKey, expectedHeld!, send, sentBefore);
    view.unmount();
  }

  for (const road of ['pagehide', 'load'] as const) {
    it(`r6 repro4: ${road} (other tab write → type → ${road} → type → send)`, async () => {
      await runRepro4(road);
    });
  }

  // Issue #4877 r6b P3-B: the oracle now follows develop's order (held wins before released is looked at),
  // and the table gets the row where the held generation is released: saved=G, held=G2, released={G2}.
  // The product keeps the held G2 there too (guard row).
  it('r6 table (P3-B): saved=G held=G2 released={G2} road=pagehide keeps the held G2', async () => {
    const G = 'g-saved-r6b';
    const G2 = 'g-held-r6b';
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    const valueKey = getDraftValueKey(key);
    const send = vi.fn();
    // This page's own confirmed send releases G2 (releasedUnknownRef[key] gets G2).
    rawStore().set(valueKey, draftValue({ text: S_TEXT, unknown: G2 }));
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    await confirmSend(send, 1);
    expect(rawDraft(key).text).toBe('');
    // Switch away; another tab writes G2 back; switching back restores and holds G2 although it is released.
    view.rerender(<Composer wt={wt} instance={I2} onOptimisticSend={send} />);
    await flushEffects();
    rawStore().set(valueKey, draftValue({ text: S_TEXT, unknown: G2 }));
    await flushEffects();
    view.rerender(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    expect(getTextarea().value).toBe(S_TEXT);
    // Another tab writes O with an unreleased saved G (no event); A types C → band → pagehide.
    rawStore().set(valueKey, draftValue({ text: O_TEXT, unknown: G }));
    await flushEffects();
    fireEvent.change(getTextarea(), { target: { value: C_TEXT } });
    await advance(500);
    expect(screen.queryByTestId(BAND)).not.toBeNull();
    await act(async () => {
      dispatchPageHide(true);
    });
    await flushEffects();
    const actual = await observeHeldAfterRoad(key, valueKey);
    const raw = rawStore().get(valueKey);
    view.unmount();
    expect(actual).toEqual(expectedMarks(expectedHeldByDevelopRule(G, G2, new Set([G2]))));
    expect(raw).not.toContain(G);
  });

  // Issue #4877 r6b P3-A: after W7's collision, the sent C's tag and unknown generation must not stay in
  // the input or enter the stored O, and sending O must not ask about C.
  it('r6b P3-A: W7 collision drops the sent C tag and generation; the next W1 and sending O keep O clean', async () => {
    const G = 'g-sent-c-r6b';
    const wt = freshWorktree();
    const key = getInstanceDraftKey(wt, I1);
    const valueKey = getDraftValueKey(key);
    const tag = newRetargetTag({ instanceId: I2, cliToolId: 'claude' });
    // C starts under an "unknown" generation; the fence hands C back with its tag (the tag asks a question).
    rawStore().set(valueKey, draftValue({ text: '', unknown: G }));
    const send = vi.fn();
    const view = render(<Composer wt={wt} instance={I1} onOptimisticSend={send} />);
    await flushEffects();
    await act(async () => {
      expect(returnRetargetedText(key, { text: C_TEXT, tag })).toBe(true);
    });
    await flushEffects();
    expect(getTextarea().value).toBe(C_TEXT);
    expect(rawDraft(key).marks).toEqual({ kind: 'unknown', generation: G, tags: [tag] });
    // Sending C asks first (unknown + tag); on yes the optimistic send's W7 write collides with another tab's O.
    send.mockImplementationOnce(() => {
      rawStore().set(valueKey, draftValue({ text: O_TEXT }));
    });
    await act(async () => {
      fireEvent.submit(getTextarea().closest('form')!);
    });
    await flushAsync();
    const yes = screen.queryByTestId('message-input-retarget-confirm-yes');
    expect(yes).not.toBeNull();
    fireEvent.click(yes!);
    await flushAsync();
    expect(send).toHaveBeenCalledTimes(1);
    expect(getTextarea().value).toBe(O_TEXT);
    expect(rawDraft(key).text).toBe(O_TEXT);
    // The next W1 must not write C's tag or generation into O.
    await advance(500);
    // table-change: 理由: r6 の依頼の段で、develop に無い道へ holdMarks だけを当てた L1 の誤り（PM の決め 12-20）
    const expectedHeld = expectedHeldByDevelopRule(null, G, new Set(), [G]);
    expect(rawDraft(key).marks).toEqual(expectedMarks(expectedHeld));
    const raw = rawStore().get(valueKey);
    expect(raw).not.toContain(tag.id);
    expect(raw).not.toContain(G);
    // Sending O asks nothing about C (no retarget question, no unknown confirmation) and sends once.
    await act(async () => {
      fireEvent.submit(getTextarea().closest('form')!);
    });
    await flushAsync();
    expect(screen.queryByTestId('message-input-retarget-confirm')).toBeNull();
    expect(send).toHaveBeenCalledTimes(2);
    view.unmount();
  });
});

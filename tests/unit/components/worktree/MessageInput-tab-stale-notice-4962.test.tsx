/**
 * Issue #4962 T: the notices of a draft's "did it arrive?" pane entries in another tab — an event
 * from tab 1 (`release` / dismiss / send + arrival / add) must show in tab 2 the pane notices the
 * store holds, and a text visibly under a notice must be asked before sending even before the
 * storage event arrives. Written before the fix: red on d2d2eb7e9 for the rows marked red.
 *
 * Two tabs are two documents: the bridge `@tests/helpers/draft-ledger-4604.ts` delivers the other
 * tab's writes as `storage` events, and the in-page channels are wrapped with `perTab`.
 *
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, within, type RenderResult } from '@testing-library/react';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { MessageInput, type MessageInputProps } from '@/components/worktree/MessageInput';
import { mockCommandGroups } from '@tests/helpers/message-input-test-utils';
import {
  getDraftValueKey,
  getSplitDraftKey,
  readDraft,
  readPaneUnknownMarks,
  readSendUnknownMark,
  newRetargetTag,
  sendUnknownMarkTarget,
  writeRetarget,
  writeSendUnknownMark,
  type SendMarkChange,
  type SendUnknownEntry,
} from '@/lib/drafts/message-draft';
import { draftValue, rawStore, releasePageMarks, stripComments } from '@tests/helpers/draft-store-fault-4604';
import { installDraftLedger, type DraftLedger, type Tab } from '@tests/helpers/draft-ledger-4604';

vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('ja');
});
const { fetchStartPreviewMock } = vi.hoisted(() => ({ fetchStartPreviewMock: vi.fn() }));
vi.mock('@/lib/handoff/screen-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff/screen-client')>();
  return { ...actual, fetchStartPreview: fetchStartPreviewMock };
});
// Two tabs are two documents: the in-page channels reach the calling tab's composers only.
vi.mock('@/lib/drafts/message-draft', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/drafts/message-draft')>();
  const { perTab } = await import('@tests/helpers/draft-ledger-4604');
  return {
    ...actual,
    subscribeSendMark: perTab(actual.subscribeSendMark),
    subscribeDraftAppend: perTab(actual.subscribeDraftAppend),
    subscribeRetargetedText: perTab(actual.subscribeRetargetedText),
  };
});
vi.mock('@/hooks/useSlashCommands', () => ({
  useSlashCommands: vi.fn(() => ({
    groups: mockCommandGroups, filteredGroups: mockCommandGroups, allCommands: mockCommandGroups.flatMap((g) => g.commands),
    loading: false, error: null, isCatalogStale: false,
  })),
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }));

const WT = 'wt-4962-t';
const I1 = 'claude';
const I2 = 'claude-2';
const K = getSplitDraftKey(WT, 0);
const K_OTHER = getSplitDraftKey(WT, 1);
const T1 = sendUnknownMarkTarget(WT, I1);
const T2 = sendUnknownMarkTarget(WT, I2);
const A = 'ALPHA-TEXT-4962';
const B = 'BRAVO-TEXT-4962';
const C = 'CHARLIE-TEXT-4962';
const D = 'DELTA-TEXT-4962';
const E = 'ECHO-TEXT-4962';
const AW = 'AWAITED-TEXT-4962';
const OTHER = 'OTHER-DRAFT-TEXT-4962';
const KEY_A1 = `${'a4962'.repeat(6)}01`;
const KEY_A2 = `${'a4962'.repeat(6)}02`;
const KEY_B = `${'b4962'.repeat(6)}01`;
const KEY_C = `${'c4962'.repeat(6)}01`;
const KEY_D = `${'d4962'.repeat(6)}01`;
const KEY_E = `${'e4962'.repeat(6)}01`;
const A_KEYS = [KEY_A1, KEY_A2];
const ALL_TEXTS = [A, B, C, D, E, AW] as const;
const NOT_SHOWN = { ok: true, show: false, attended: false };

interface PostRecord {
  content: string;
  operationKey: string;
  instanceId: string | null;
}
let postsLog: PostRecord[] = [];
const posts = (): PostRecord[] => [...postsLog];
let unknownAnswerCount = 0;
let refuseValueWrites = false;
let postGate: Promise<void> | null = null;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function installFetch(): void {
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (/^\/api\/worktrees\/[^/]+\/send$/.test(url) && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { content?: unknown; operationKey?: unknown; instanceId?: unknown };
      const content = typeof body.content === 'string' ? body.content : '';
      const operationKey = typeof body.operationKey === 'string' ? body.operationKey : '';
      const instanceId = typeof body.instanceId === 'string' ? body.instanceId : null;
      postsLog.push({ content, operationKey, instanceId });
      if (postGate !== null) {
        const gate = postGate;
        postGate = null;
        await gate;
      }
      if (unknownAnswerCount > 0) {
        unknownAnswerCount -= 1;
        return jsonResponse(500, { error: 'submit could not be confirmed', sendOutcome: 'unknown' });
      }
      return jsonResponse(201, {
        id: `srv-4962-${postsLog.length}`, worktreeId: WT, role: 'user', content,
        timestamp: new Date().toISOString(), messageType: 'normal',
      });
    }
    return jsonResponse(200, {});
  });
  vi.stubGlobal('fetch', fetchMock);
}

let ledger: DraftLedger;

type OptimisticSend = NonNullable<MessageInputProps['onOptimisticSend']>;

interface BoxProps {
  instanceId: string;
  cliToolId?: MessageInputProps['cliToolId'];
  paneUnknownMarks?: boolean;
  onOptimisticSend?: OptimisticSend;
  onRender?: () => void;
}
type BoxOptions = Omit<Partial<BoxProps>, 'instanceId'>;

function Composer({ instanceId, cliToolId = 'claude', paneUnknownMarks = true, onOptimisticSend, onRender }: BoxProps) {
  const input = (
    <MessageInput
      worktreeId={WT}
      cliToolId={cliToolId}
      instanceId={instanceId}
      splitIndex={0}
      isSessionRunning
      onMessageSent={vi.fn()}
      paneUnknownMarks={paneUnknownMarks}
      onOptimisticSend={onOptimisticSend}
    />
  );
  return onRender ? <React.Profiler id="message-input-composer" onRender={onRender}>{input}</React.Profiler> : input;
}

interface TabView {
  name: Tab;
  view: RenderResult;
  props: BoxProps;
}
interface Pair {
  a: TabView;
  b: TabView;
}

const textarea = (tab: TabView) => within(tab.view.container).getByTestId('message-input-textarea') as HTMLTextAreaElement;
const confirmRow = (tab: TabView) => within(tab.view.container).queryByTestId('message-input-resend-confirm');
const notice = (tab: TabView) => within(tab.view.container).queryByTestId('message-input-send-unknown');

/** The texts of the pane notices shown in `tab`, identified by which placed text they carry. */
function shown(tab: TabView): string[] {
  return within(tab.view.container).queryAllByTestId('message-input-send-unknown-text').map((el) => {
    const body = el.textContent ?? '';
    return ALL_TEXTS.find((text) => body.includes(text)) ?? `?${body}`;
  });
}

/** The pane entries of `target` in the store now. */
function stored(target: string): string[] {
  return readPaneUnknownMarks(K)
    .filter((entry) => entry.target === target)
    .map((entry) => entry.text);
}

function paneEntry(text: string, target: string, keys: readonly string[]): SendUnknownEntry {
  return { text, target, via: 'pane', operationKeys: [...keys] };
}

function writeMark(tab: Tab, change: SendMarkChange): void {
  ledger.as(tab, () => act(() => {
    writeSendUnknownMark(K, change);
  }));
}

function mountTab(name: Tab, instanceId = I1, options: BoxOptions = {}): TabView {
  const props: BoxProps = { instanceId, ...options };
  const view = ledger.as(name, () => render(<Composer {...props} />));
  return { name, view, props };
}

function rerenderTab(tab: TabView, instanceId: string, options: BoxOptions = {}): void {
  tab.props = { ...tab.props, instanceId, ...options };
  ledger.as(tab.name, () => tab.view.rerender(<Composer {...tab.props} />));
}

function typeText(tab: TabView, value: string): void {
  ledger.as(tab.name, () => fireEvent.change(textarea(tab), { target: { value } }));
}

function enterKey(tab: TabView): void {
  ledger.as(tab.name, () => fireEvent.keyDown(textarea(tab), { key: 'Enter', code: 'Enter' }));
}

const BRIEF_CHECK_FAILED = 'session-start-brief-check-failed';

function briefCheckFailedShown(tab: TabView): boolean {
  return within(tab.view.container).queryByTestId(BRIEF_CHECK_FAILED) !== null;
}

function expectStopEvidence(tab: TabView, previewCallsBefore: number, sentIncrease: number): void {
  expect.soft(fetchStartPreviewMock.mock.calls.length).toBeGreaterThanOrEqual(previewCallsBefore + 1);
  expect.soft(briefCheckFailedShown(tab)).toBe(true);
  expect.soft(sentIncrease).toBe(0);
}

function pressNo(tab: TabView): boolean {
  const button = within(tab.view.container).queryByTestId('message-input-resend-confirm-no');
  if (button === null) return false;
  ledger.as(tab.name, () => {
    act(() => { fireEvent.click(button); });
  });
  return true;
}

async function settle(tab: Tab | null = null, ms = 20): Promise<void> {
  const prev = ledger.actor;
  ledger.actor = tab;
  try {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, ms));
    });
  } finally {
    ledger.actor = prev;
  }
}

function pressYes(tab: TabView): boolean {
  const button = within(tab.view.container).queryByTestId('message-input-resend-confirm-yes');
  if (button === null) return false;
  ledger.as(tab.name, () => {
    act(() => { fireEvent.click(button); });
  });
  return true;
}

function clickRemove(tab: TabView, text: string): boolean {
  const index = shown(tab).indexOf(text);
  if (index < 0) return false;
  const button = within(tab.view.container).queryAllByTestId('message-input-send-unknown-remove')[index] ?? null;
  if (button === null) return false;
  ledger.as(tab.name, () => {
    act(() => { fireEvent.click(button); });
  });
  return true;
}

/** The store's initial content: A and B for target 1, C for target 2, and one awaited mark (no `via`). */
function seedStandard(): void {
  writeMark('a', { add: paneEntry(A, T1, A_KEYS) });
  writeMark('a', { add: paneEntry(B, T1, [KEY_B]) });
  writeMark('a', { add: paneEntry(C, T2, [KEY_C]) });
  writeMark('a', { set: { text: AW, target: T1 } });
  ledger.dropQueue();
}

function seedPane(text: string, target: string, keys: readonly string[]): void {
  writeMark('a', { add: paneEntry(text, target, keys) });
  ledger.dropQueue();
}

type StateName = 'confirming' | 'typing' | 'other';
type EventName = 'arrived' | 'removed' | 'resent';

function arrangeStandard(state?: StateName): Pair {
  seedStandard();
  const a = mountTab('a', I1);
  const b = mountTab('b', state === 'other' ? I2 : I1);
  if (state === 'confirming') {
    typeText(b, A);
    enterKey(b);
  } else if (state === 'typing') {
    typeText(b, OTHER);
  }
  return { a, b };
}

async function performEvent(pair: Pair, event: EventName): Promise<boolean> {
  if (event === 'arrived') {
    writeMark('a', { release: paneEntry(A, T1, A_KEYS), known: A_KEYS });
    return true;
  }
  if (event === 'removed') return clickRemove(pair.a, A);
  typeText(pair.a, A);
  enterKey(pair.a);
  if (!pressYes(pair.a)) return false;
  await settle('a', 80);
  writeMark('a', { release: paneEntry(A, T1, A_KEYS), known: A_KEYS });
  return true;
}

function addD(): void {
  writeMark('a', { add: paneEntry(D, T1, [KEY_D]) });
}

function draftSnapshot(): unknown {
  const draft = readDraft(K);
  return {
    text: draft.text,
    textKnown: draft.textKnown,
    marks: draft.marks,
    sendMark: draft.sendMark,
    sendEntries: draft.sendEntries,
    raw: window.localStorage.getItem(getDraftValueKey(K)),
  };
}

beforeEach(() => {
  window.localStorage.clear();
  postsLog = [];
  unknownAnswerCount = 0;
  refuseValueWrites = false;
  postGate = null;
  installFetch();
  fetchStartPreviewMock.mockReset();
  fetchStartPreviewMock.mockResolvedValue(NOT_SHOWN);
  ledger = installDraftLedger({
    drafts: [K],
    tabs: ['a', 'b'],
    refuse: (key) => refuseValueWrites && key === getDraftValueKey(K),
  });
});

afterEach(() => {
  cleanup();
  ledger.dropSaves();
  ledger.dropQueue();
  ledger.restore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  releasePageMarks([K, K_OTHER]);
  window.localStorage.clear();
});

describe('[#4962 T1] an event in tab 1 reaches tab 2\'s notice display', () => {
  const events: EventName[] = ['arrived', 'removed', 'resent'];
  const states: StateName[] = ['confirming', 'typing', 'other'];
  const cases = events.flatMap((event) => states.map((state) => [event, state] as const));

  it.each(cases)('T1 %s × %s: tab 2 shows the pane notices the store holds', async (event, state) => {
    const pair = arrangeStandard(state);
    expect.soft(await performEvent(pair, event)).toBe(true);
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    if (state === 'other') {
      expect.soft(shown(pair.b)).toEqual(stored(T2));
      expect.soft(shown(pair.b)).toEqual([C]);
      rerenderTab(pair.b, I1);
      await settle('b', 10);
      expect.soft(shown(pair.b)).toEqual(stored(T1));
      expect.soft(stored(T1)).toEqual([B]);
    } else if (state === 'confirming') {
      expect.soft(confirmRow(pair.b)).not.toBeNull();
      expect.soft(shown(pair.b)).toEqual([B, A]);
      expect.soft(pressNo(pair.b)).toBe(true);
      await settle('b', 10);
      expect.soft(confirmRow(pair.b)).toBeNull();
      expect.soft(shown(pair.b)).toEqual(stored(T1));
      expect.soft(stored(T1)).toEqual([B]);
    } else {
      expect.soft(shown(pair.b)).toEqual(stored(T1));
      expect.soft(stored(T1)).toEqual([B]);
      expect.soft(textarea(pair.b).value).toBe(OTHER);
    }
  });
});

describe('[#4962 T2] an added pane notice reaches tab 2', () => {
  const states: StateName[] = ['confirming', 'typing', 'other'];
  it.each(states)('T2 added × %s: the added notice appears in tab 2', async (state) => {
    const pair = arrangeStandard(state);
    addD();
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    expect.soft(stored(T1)).toEqual([A, B, D]);
    if (state === 'other') {
      expect.soft(shown(pair.b)).toEqual([C]);
      rerenderTab(pair.b, I1);
      await settle('b', 10);
      expect.soft(shown(pair.b)).toEqual([A, B, D]);
    } else if (state === 'confirming') {
      expect.soft(confirmRow(pair.b)).not.toBeNull();
      expect.soft(shown(pair.b)).toEqual([A, B, D]);
    } else {
      expect.soft(shown(pair.b)).toEqual([A, B, D]);
      expect.soft(textarea(pair.b).value).toBe(OTHER);
    }
  });
});

describe('[#4962 T3] before the storage event, Enter of the stale notice text asks', () => {
  const events: EventName[] = ['arrived', 'removed', 'resent'];
  it.each(events)('T3 %s: before the storage event, Enter in tab 2 asks (POST 0); [Send again] sends once with a new key', async (event) => {
    const pair = arrangeStandard();
    expect.soft(await performEvent(pair, event)).toBe(true);
    // `before` is 0 for arrived/removed; for resent tab 1's own send is already 1.
    const before = posts().length;
    typeText(pair.b, A);
    enterKey(pair.b);
    await settle('b', 80);
    expect.soft(confirmRow(pair.b)).not.toBeNull();
    expect.soft(posts().length).toBe(before);
    expect.soft(textarea(pair.b).value).toBe(A);
    expect.soft(pressYes(pair.b)).toBe(true);
    await settle('b', 80);
    expect.soft(posts().length).toBe(before + 1);
    expect.soft(posts().at(-1)?.content).toBe(A);
    // tests/unit/hooks/usePendingMessages-operation-keys-4962.test.tsx:507-512 (F4): the confirmed
    // resend's own key is not the first send's key and has the key shape.
    // tests/unit/components/worktree/TerminalSplitPaneContent-send-unknown-4638.test.tsx:518: it differs from the earlier POST.
    const key = posts().at(-1)?.operationKey ?? '';
    const priorKeys = posts().slice(0, -1).map((post) => post.operationKey);
    expect.soft(key).not.toBe(KEY_A1);
    expect.soft(key).not.toBe(KEY_A2);
    expect.soft(priorKeys).not.toContain(key);
    expect.soft(key).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('[#4962 T4] an awaited mark removed by tab 1', () => {
  function arrangeAwaited(): Pair {
    writeMark('a', { set: { text: A, target: T1 } });
    ledger.dropQueue();
    const a = mountTab('a', I1);
    const b = mountTab('b', I1);
    typeText(b, A);
    return { a, b };
  }

  it('T4 awaited mark removed by tab 1: before the storage event, Enter in tab 2 asks (POST 0)', async () => {
    const pair = arrangeAwaited();
    expect.soft(notice(pair.b)).not.toBeNull();
    expect.soft(readSendUnknownMark(K)?.text).toBe(A);
    writeMark('a', { set: null });
    expect.soft(readSendUnknownMark(K)).toBeNull();
    expect.soft(ledger.writesOf(K, 0, 'a').length).toBeGreaterThan(0);
    enterKey(pair.b);
    await settle('b', 80);
    expect.soft(confirmRow(pair.b)).not.toBeNull();
    expect.soft(posts().length).toBe(0);
    expect.soft(textarea(pair.b).value).toBe(A);
  });

  it('T4b awaited mark removed by tab 1, then the event delivered: tab 2\'s mark display disappears', async () => {
    const pair = arrangeAwaited();
    expect.soft(notice(pair.b)).not.toBeNull();
    writeMark('a', { set: null });
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    expect.soft(notice(pair.b)).toBeNull();
    expect.soft(readDraft(K).sendEntries).toEqual([]);
  });
});

describe('[#4962 T4c] [Do not send] after an awaited mark removed by tab 1, before the event arrives', () => {
  it('T4c awaited mark removed by tab 1, Enter asks, [Do not send]: display matches the saved null mark; Enter sends A once', async () => {
    writeMark('a', { set: { text: A, target: T1 } });
    ledger.dropQueue();
    const b = mountTab('b', I1);
    typeText(b, A);
    expect.soft(notice(b)).not.toBeNull();
    writeMark('a', { set: null });
    ledger.dropQueue();
    expect.soft(readSendUnknownMark(K)).toBeNull();
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(true);
    expect.soft(posts().length).toBe(0);
    expect.soft(pressNo(b)).toBe(true);
    expect.soft(readSendUnknownMark(K)).toBeNull();
    expect.soft(notice(b)).toBeNull();
    expect.soft(posts().length).toBe(0);
    expect.soft(textarea(b).value).toBe(A);
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(false);
    expect.soft(posts().length).toBe(1);
    expect.soft(posts()[0]?.content).toBe(A);
  });
});

describe('[#4962 T5] tab 2 writes nothing for the event; draft text, marks and entries stay', () => {
  const states: StateName[] = ['confirming', 'typing', 'other'];
  const cases: Array<[EventName | 'added', StateName]> = [
    ...(['arrived', 'removed', 'resent'] as EventName[]).flatMap((event) => states.map((state) => [event, state] as [EventName, StateName])),
    ...states.map((state) => ['added', state] as [EventName | 'added', StateName]),
  ];

  it.each(cases)('T5 %s × %s: tab 2 writes nothing during deliver; the draft and its marks stay', async (event, state) => {
    const pair = arrangeStandard(state);
    if (event === 'added') {
      addD();
    } else {
      expect.soft(await performEvent(pair, event)).toBe(true);
    }
    const before = draftSnapshot();
    const from = ledger.writes.length;
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    expect.soft(ledger.writesOf(K, from, 'b')).toEqual([]);
    expect.soft(draftSnapshot()).toEqual(before);
    if (state === 'typing') expect.soft(textarea(pair.b).value).toBe(OTHER);
  });
});

describe('[#4962 T6] confirming resend × arrived', () => {
  it('T6 confirming resend × arrived: the question stays up, A stays visible; [Send again] sends once', async () => {
    const pair = arrangeStandard('confirming');
    await settle('b', 80);
    expect.soft(confirmRow(pair.b)).not.toBeNull();
    expect.soft(posts().length).toBe(0);
    writeMark('a', { release: paneEntry(A, T1, A_KEYS), known: A_KEYS });
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    expect.soft(confirmRow(pair.b)).not.toBeNull();
    expect.soft([...shown(pair.b)].sort()).toEqual([A, B].sort());
    expect.soft(pressYes(pair.b)).toBe(true);
    await settle('b', 80);
    expect.soft(posts().length).toBe(1);
    expect.soft(posts()[0]?.content).toBe(A);
  });
});

describe('[#4962 T6b] confirming resend × arrived, Enter again while the question is up', () => {
  it('T6b Enter again while the question is up: the question stays up and nothing is sent (POST 0); [Send again] sends once', async () => {
    const pair = arrangeStandard('confirming');
    await settle('b', 80);
    expect.soft(confirmRow(pair.b)).not.toBeNull();
    expect.soft(posts().length).toBe(0);
    writeMark('a', { release: paneEntry(A, T1, A_KEYS), known: A_KEYS });
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    expect.soft(confirmRow(pair.b)).not.toBeNull();
    expect.soft([...shown(pair.b)].sort()).toEqual([A, B].sort());
    enterKey(pair.b);
    await settle('b', 80);
    expect.soft(posts().length).toBe(0);
    expect.soft(confirmRow(pair.b)).not.toBeNull();
    expect.soft(textarea(pair.b).value).toBe(A);
    expect.soft(pressYes(pair.b)).toBe(true);
    await settle('b', 80);
    expect.soft(posts().length).toBe(1);
    expect.soft(posts()[0]?.content).toBe(A);
  });
});

describe('[#4962 T6c] confirming resend × awaited mark removed by tab 1, Enter again and [Do not send]', () => {
  it('T6c awaited mark removed while confirming: the question stays; Enter sends nothing (POST 0); [Do not send] clears the notice', async () => {
    writeMark('a', { set: { text: A, target: T1 } });
    ledger.dropQueue();
    mountTab('a', I1);
    const b = mountTab('b', I1);
    typeText(b, A);
    enterKey(b);
    await settle('b', 80);
    expect.soft(confirmRow(b)).not.toBeNull();
    expect.soft(notice(b)).not.toBeNull();
    expect.soft(posts().length).toBe(0);
    writeMark('a', { set: null });
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    expect.soft(confirmRow(b)).not.toBeNull();
    expect.soft(askShown(b)).toBe(true);
    enterKey(b);
    await settle('b', 80);
    expect.soft(posts().length).toBe(0);
    expect.soft(confirmRow(b)).not.toBeNull();
    expect.soft(textarea(b).value).toBe(A);
    expect.soft(pressNo(b)).toBe(true);
    await settle('b', 80);
    expect.soft(confirmRow(b)).toBeNull();
    expect.soft(notice(b)).toBeNull();
    expect.soft(readDraft(K).sendEntries).toEqual([]);
  });
});

describe('[#4962 T7] negative controls: a text without its own shown notice sends without asking', () => {
  it('T7 only another text B is shown, and E is neither stored nor shown: Enter sends without asking (1 POST)', async () => {
    seedPane(B, T1, [KEY_B]);
    mountTab('a', I1);
    const b = mountTab('b', I1);
    expect.soft(shown(b)).toEqual([B]);
    expect.soft(stored(T1)).toEqual([B]);
    typeText(b, E);
    enterKey(b);
    await settle('b', 80);
    expect.soft(confirmRow(b)).toBeNull();
    expect.soft(posts().length).toBe(1);
    expect.soft(posts()[0]?.content).toBe(E);
    expect.soft(stored(T1)).toEqual([B]);
  });
});

describe('[#4962 T7-target] a notice for target 1 is not asked while viewing target 2', () => {
  it.each([
    { label: 'stored', inStore: true },
    { label: 'not stored', inStore: false },
  ])('T7-target ($label): tab viewing target 2 sends A without asking (1 POST)', async ({ inStore }) => {
    seedPane(A, T1, A_KEYS);
    mountTab('a', I1);
    const b = mountTab('b', I2);
    if (!inStore) writeMark('a', { release: paneEntry(A, T1, A_KEYS), known: A_KEYS });
    expect.soft(stored(T1)).toEqual(inStore ? [A] : []);
    expect.soft(shown(b)).toEqual([]);
    typeText(b, A);
    enterKey(b);
    await settle('b', 80);
    expect.soft(confirmRow(b)).toBeNull();
    expect.soft(posts().length).toBe(1);
    expect.soft(posts()[0]?.content).toBe(A);
    expect.soft(posts()[0]?.instanceId).toBe(I2);
  });
});

describe('[#4962 T7b] same tab remove then Enter in one act', () => {
  it('T7b same tab, after [Checked, remove]: Enter sends without asking (1 POST)', async () => {
    seedPane(A, T1, A_KEYS);
    mountTab('a', I1);
    const b = mountTab('b', I1);
    typeText(b, A);
    expect.soft(shown(b)).toEqual([A]);
    const button = within(b.view.container).queryAllByTestId('message-input-send-unknown-remove')[0] ?? null;
    expect.soft(button).not.toBeNull();
    if (button === null) return;
    ledger.as('b', () => act(() => {
      fireEvent.click(button);
      fireEvent.keyDown(textarea(b), { key: 'Enter', code: 'Enter' });
    }));
    await settle('b', 80);
    expect.soft(confirmRow(b)).toBeNull();
    expect.soft(posts().length).toBe(1);
    expect.soft(posts()[0]?.content).toBe(A);
  });
});

describe('[#4962 T7c] same tab arrival then Enter in one act', () => {
  it('T7c same tab, after the notice is cleared on delivery: Enter sends without asking (1 POST)', async () => {
    seedPane(A, T1, A_KEYS);
    mountTab('a', I1);
    const b = mountTab('b', I1);
    typeText(b, A);
    expect.soft(shown(b)).toEqual([A]);
    ledger.as('b', () => act(() => {
      writeSendUnknownMark(K, { release: paneEntry(A, T1, A_KEYS), known: A_KEYS });
      fireEvent.keyDown(textarea(b), { key: 'Enter', code: 'Enter' });
    }));
    await settle('b', 80);
    expect.soft(confirmRow(b)).toBeNull();
    expect.soft(posts().length).toBe(1);
    expect.soft(posts()[0]?.content).toBe(A);
    expect.soft(stored(T1)).toEqual([]);
  });
});

describe('[#4962 T7d] the awaited mark ref moves with the display', () => {
  it('T7d awaited mark removed, delivered and Entered in one act: the notice was still drawn yet Enter sends without asking (1 POST)', async () => {
    writeMark('a', { set: { text: A, target: T1 } });
    ledger.dropQueue();
    mountTab('a', I1);
    const b = mountTab('b', I1);
    typeText(b, A);
    expect.soft(notice(b)).not.toBeNull();
    expect.soft(readSendUnknownMark(K)?.text).toBe(A);
    writeMark('a', { set: null });
    let deliveredCount = 0;
    let noticeBeforeEnter = false;
    await act(async () => {
      const delivered = await ledger.deliver();
      deliveredCount = delivered.delivered;
      noticeBeforeEnter = notice(b) !== null;
      enterKey(b);
    });
    await settle('b', 80);
    expect.soft(deliveredCount).toBeGreaterThan(0);
    expect.soft(noticeBeforeEnter).toBe(true);
    expect.soft(confirmRow(b)).toBeNull();
    expect.soft(posts().length).toBe(1);
    expect.soft(posts()[0]?.content).toBe(A);
  });
});

describe('[#4962 T8] value events: gone, unreadable and another draft', () => {
  it('T8-null newValue null: the only notice is removed in tab 1; after deliver tab 2 shows no pane notice', async () => {
    seedPane(A, T1, A_KEYS);
    const a = mountTab('a', I1);
    const b = mountTab('b', I1);
    expect.soft(shown(a)).toEqual([A]);
    expect.soft(shown(b)).toEqual([A]);
    expect.soft(clickRemove(a, A)).toBe(true);
    expect.soft(window.localStorage.getItem(getDraftValueKey(K))).toBeNull();
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    expect.soft(shown(b)).toEqual([]);
    expect.soft(notice(b)).toBeNull();
    expect.soft(readDraft(K).sendEntries).toEqual([]);
  });

  it('T8-junk unreadable value: tab 2 keeps the pane notice it showed', async () => {
    seedPane(B, T1, [KEY_B]);
    mountTab('a', I1);
    const b = mountTab('b', I1);
    const before = shown(b);
    expect.soft(before).toEqual([B]);
    ledger.as('a', () => act(() => {
      window.localStorage.setItem(getDraftValueKey(K), '{not-json-4962');
    }));
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    expect.soft(readDraft(K).marks.kind).toBe('junk');
    expect.soft(shown(b)).toEqual(before);
  });

  it('T8-other another draft\'s value event: tab 2\'s pane notice is unchanged', async () => {
    seedPane(A, T1, A_KEYS);
    seedPane(B, T1, [KEY_B]);
    mountTab('a', I1);
    const b = mountTab('b', I1);
    expect.soft(shown(b)).toEqual([A, B]);
    writeMark('a', { release: paneEntry(A, T1, A_KEYS), known: A_KEYS });
    ledger.dropQueue();
    expect.soft(stored(T1)).toEqual([B]);
    expect.soft(shown(b)).toEqual([A, B]);
    ledger.as('a', () => act(() => {
      writeSendUnknownMark(K_OTHER, { add: paneEntry(E, T1, [KEY_E]) });
    }));
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    expect.soft(shown(b)).toEqual([A, B]);
    expect.soft(stored(T1)).toEqual([B]);
  });
});

const ROOT = join(__dirname, '../../../..');
const readSource = (file: string): string => stripComments(readFileSync(join(ROOT, file), 'utf8'));

function arrowBody(source: string, marker: string): string | null {
  const start = source.indexOf(marker);
  if (start < 0) return null;
  const open = source.indexOf('{', source.indexOf('=>', start));
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  return null;
}

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) files.push(...sourceFiles(full));
    else if (/\.(?:ts|tsx|js|jsx)$/.test(name)) files.push(full);
  }
  return files;
}

function allKeysArrivedCallSites(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const file of sourceFiles(join(ROOT, 'src'))) {
    const source = stripComments(readFileSync(file, 'utf8')).replace(/\bfunction\s+allKeysArrived\s*\(/g, ' ');
    const count = (source.match(/\ballKeysArrived\s*\(/g) ?? []).length;
    if (count > 0) counts[relative(ROOT, file)] = count;
  }
  return counts;
}

describe('[#4962 T9] static: onStorage compares no operation keys; allKeysArrived call sites stay', () => {
  it('T9 static: onStorage calls no allKeysArrived( and compares no operation keys; the call sites of allKeysArrived( are unchanged', () => {
    const ui = readSource('src/components/worktree/MessageInput.tsx');
    const block = arrowBody(ui, 'const onStorage =');
    expect(block).not.toBeNull();
    expect(block ?? '').not.toContain('allKeysArrived(');
    expect(block ?? '').not.toContain('operationKeys');
    expect(allKeysArrivedCallSites()).toEqual({
      'src/lib/drafts/message-draft.ts': 1,
      'src/hooks/usePendingMessages.ts': 1,
    });
  });
});

describe('[#4962 T10] the judge\'s reproduction: three notices, one arrives', () => {
  function arrangeThree(): Pair {
    writeMark('a', { add: paneEntry(A, T1, [KEY_A1]) });
    writeMark('a', { add: paneEntry(B, T1, [KEY_B]) });
    writeMark('a', { add: paneEntry(D, T1, [KEY_D]) });
    ledger.dropQueue();
    return { a: mountTab('a', I1), b: mountTab('b', I1) };
  }

  it('T10a before the event reaches tab 2: Enter of the arrived text asks (POST 0)', async () => {
    const pair = arrangeThree();
    expect.soft(shown(pair.b)).toEqual([A, B, D]);
    writeMark('a', { release: paneEntry(B, T1, [KEY_B]), known: [KEY_B] });
    expect.soft(stored(T1)).toEqual([A, D]);
    typeText(pair.b, B);
    enterKey(pair.b);
    await settle('b', 80);
    expect.soft(confirmRow(pair.b)).not.toBeNull();
    expect.soft(posts().length).toBe(0);
    expect.soft(textarea(pair.b).value).toBe(B);
  });

  it('T10b after the event reaches tab 2: the notices are two, the arrived text is gone; Enter sends without asking (1 POST)', async () => {
    const pair = arrangeThree();
    writeMark('a', { release: paneEntry(B, T1, [KEY_B]), known: [KEY_B] });
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    expect.soft(shown(pair.b)).toEqual([A, D]);
    expect.soft(shown(pair.b)).not.toContain(B);
    typeText(pair.b, B);
    enterKey(pair.b);
    await settle('b', 80);
    expect.soft(confirmRow(pair.b)).toBeNull();
    expect.soft(posts().length).toBe(1);
    expect.soft(posts()[0]?.content).toBe(B);
  });
});

describe('[#4962 L1] a delayed event after tab 2 adds its own pane notice', () => {
  it('L1 tab 1 removes A, tab 2 adds D, then the delayed event arrives: tab 2 shows B and D', async () => {
    const pair = arrangeStandard();
    writeMark('a', { release: paneEntry(A, T1, A_KEYS), known: A_KEYS });
    writeMark('b', { add: paneEntry(D, T1, [KEY_D]) });
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    expect.soft(stored(T1)).toEqual([B, D]);
    expect.soft(shown(pair.b)).toEqual([B, D]);
  });
});

describe('[#4962 L2] a delayed event after tab 2 removes B', () => {
  it('L2 tab 1 adds D, tab 2 removes B, then the delayed event arrives: tab 2 shows A and D; B sends without asking (1 POST)', async () => {
    const pair = arrangeStandard();
    addD();
    expect.soft(clickRemove(pair.b, B)).toBe(true);
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    expect.soft(stored(T1)).toEqual([A, D]);
    expect.soft(shown(pair.b)).toEqual([A, D]);
    expect.soft(shown(pair.b)).not.toContain(B);
    typeText(pair.b, B);
    enterKey(pair.b);
    await settle('b', 80);
    expect.soft(confirmRow(pair.b)).toBeNull();
    expect.soft(posts().length).toBe(1);
    expect.soft(posts()[0]?.content).toBe(B);
  });
});

describe('[#4962 U1] an awaited mark that could not be stored stays visible and asks', () => {
  it('U1 a mark that could not be stored survives tab 1\'s event and asks before sending again (POST 0 more)', async () => {
    mountTab('a', I1);
    const b = mountTab('b', I1);
    refuseValueWrites = true;
    unknownAnswerCount = 1;
    typeText(b, AW);
    enterKey(b);
    await settle('b', 80);
    expect.soft(posts().length).toBe(1);
    expect.soft(notice(b)).not.toBeNull();
    expect.soft(readSendUnknownMark(K)).toBeNull();
    expect.soft(textarea(b).value).toBe(AW);
    refuseValueWrites = false;
    writeMark('a', { add: paneEntry(D, T2, [KEY_D]) });
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    expect.soft(readSendUnknownMark(K)).toBeNull();
    expect.soft(shown(b)).toEqual([]);
    expect.soft(notice(b)).not.toBeNull();
    enterKey(b);
    await settle('b', 80);
    expect.soft(confirmRow(b)).not.toBeNull();
    expect.soft(posts().length).toBe(1);
    expect.soft(textarea(b).value).toBe(AW);
  });
});

describe('[#4962 U2] another text\'s awaited mark written by tab 1 does not replace the visible one', () => {
  it('U2 tab 1 writes another text\'s awaited mark: tab 2\'s own mark stays and asks (POST 0 more)', async () => {
    mountTab('a', I1);
    const b = mountTab('b', I1);
    refuseValueWrites = true;
    unknownAnswerCount = 1;
    typeText(b, AW);
    enterKey(b);
    await settle('b', 80);
    expect.soft(posts().length).toBe(1);
    expect.soft(notice(b)).not.toBeNull();
    expect.soft(readSendUnknownMark(K)).toBeNull();
    refuseValueWrites = false;
    writeMark('a', { set: { text: B, target: T1 } });
    expect.soft(readSendUnknownMark(K)?.text).toBe(B);
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    expect.soft(readSendUnknownMark(K)?.text).toBe(B);
    expect.soft(shown(b)).toEqual([]);
    expect.soft(notice(b)).not.toBeNull();
    enterKey(b);
    await settle('b', 80);
    expect.soft(confirmRow(b)).not.toBeNull();
    expect.soft(posts().length).toBe(1);
    expect.soft(textarea(b).value).toBe(AW);
  });
});

type QKind = 'own' | 'split' | 'awaited';
type GroupShape = '待' | '渡';
type GroupEvent =
  | 'none' | 'b-arrives' | 'b-stops' | 'b-unknown' | 'to-chat'
  | 'other-tab' | 'no' | 'target-back' | 'edit-back' | 'remove';
type Expectation = '問' | '送' | '—';

const Q_KINDS: readonly QKind[] = ['own', 'split', 'awaited'];
const GROUP_SHAPES: readonly GroupShape[] = ['待', '渡'];
const GROUP_EVENTS: readonly GroupEvent[] = [
  'none', 'b-arrives', 'b-stops', 'b-unknown', 'to-chat',
  'other-tab', 'no', 'target-back', 'edit-back', 'remove',
];
const EXPECTED_TABLE: Record<GroupEvent, Record<QKind, Expectation>> = {
  none: { own: '問', split: '問', awaited: '問' },
  'b-arrives': { own: '問', split: '問', awaited: '送' },
  'b-stops': { own: '問', split: '問', awaited: '問' },
  'b-unknown': { own: '問', split: '問', awaited: '送' },
  'to-chat': { own: '送', split: '送', awaited: '問' },
  'other-tab': { own: '問', split: '問', awaited: '問' },
  no: { own: '問', split: '問', awaited: '問' },
  'target-back': { own: '問', split: '問', awaited: '問' },
  'edit-back': { own: '問', split: '問', awaited: '問' },
  remove: { own: '送', split: '—', awaited: '—' },
};

function isExcludedGroup(q: QKind, shape: GroupShape, event: GroupEvent): boolean {
  if (event === 'b-unknown' && shape === '渡') return true;
  return event === 'remove' && (q === 'split' || q === 'awaited');
}

interface Group {
  q: QKind;
  shape: GroupShape;
  event: GroupEvent;
  name: string;
  expected: '問' | '送';
}
const ALL_GROUPS = Q_KINDS.flatMap((q) => GROUP_SHAPES.flatMap((shape) => GROUP_EVENTS.map((event) => ({
  q, shape, event, name: `${q} × ${shape} × ${event}`, expected: EXPECTED_TABLE[event][q],
}))));
const EXCLUDED_NAMES = ALL_GROUPS.filter((g) => isExcludedGroup(g.q, g.shape, g.event)).map((g) => g.name);
const GROUPS: Group[] = ALL_GROUPS.flatMap((g) => (
  isExcludedGroup(g.q, g.shape, g.event) || g.expected === '—'
    ? []
    : [{ q: g.q, shape: g.shape, event: g.event, name: g.name, expected: g.expected }]
));

let currentShape: GroupShape = '待';
let optimisticLog: Array<{ content: string; cliToolId: string; instanceId?: string }> = [];

function recordOptimisticSend(content: string, options: Parameters<OptimisticSend>[1]): void {
  optimisticLog.push({
    content,
    cliToolId: options.cliToolId,
    ...(options.instanceId !== undefined ? { instanceId: options.instanceId } : {}),
  });
}

function sentCount(): number {
  return currentShape === '待' ? posts().length : optimisticLog.length;
}

function sentRecords(): Array<{ content: string; target: string }> {
  if (currentShape === '待') {
    return posts().map((post) => ({
      content: post.content,
      target: sendUnknownMarkTarget(WT, post.instanceId ?? 'claude'),
    }));
  }
  return optimisticLog.map((sent) => ({
    content: sent.content,
    target: sendUnknownMarkTarget(WT, sent.instanceId ?? sent.cliToolId),
  }));
}

function writeMarkOther(tab: Tab, change: SendMarkChange): void {
  ledger.as(tab, () => act(() => {
    writeSendUnknownMark(K_OTHER, change);
  }));
}

function storedOther(target: string): string[] {
  return readPaneUnknownMarks(K_OTHER)
    .filter((entry) => entry.target === target)
    .map((entry) => entry.text);
}

function askShown(tab: TabView): boolean {
  const q = within(tab.view.container);
  return (
    q.queryByTestId('message-input-send-unknown') !== null &&
    q.queryByTestId('message-input-resend-confirm') !== null &&
    q.queryByTestId('message-input-resend-confirm-yes') !== null &&
    q.queryByTestId('message-input-resend-confirm-no') !== null
  );
}

function noticeShowsA(tab: TabView): boolean {
  if (shown(tab).includes(A)) return true;
  const q = within(tab.view.container);
  const field = q.queryByTestId('message-input-textarea');
  const value = field instanceof HTMLTextAreaElement ? field.value : null;
  return (
    value === A &&
    q.queryByTestId('message-input-send-unknown') !== null &&
    shown(tab).length === 0
  );
}

function seedQuestion(q: QKind): void {
  if (q === 'own') {
    seedPane(A, T1, A_KEYS);
    return;
  }
  if (q === 'split') {
    writeMarkOther('a', { add: paneEntry(A, T1, A_KEYS) });
    ledger.dropQueue();
    return;
  }
  writeMark('a', { set: { text: A, target: T1 } });
  ledger.dropQueue();
}

interface GroupRecord {
  name: string;
  noticeShowsA: boolean;
  askShown: boolean;
  sentIncrease: number;
}
const groupRecords: GroupRecord[] = [];

async function applyBSendEvent(tab: TabView, q: QKind, event: GroupEvent): Promise<void> {
  if (event === 'b-arrives') {
    typeText(tab, B);
    enterKey(tab);
    await settle('b', 80);
    expect.soft(sentCount()).toBe(1);
    expect.soft(sentRecords()[0]?.content).toBe(B);
    return;
  }
  if (event === 'b-stops') {
    fetchStartPreviewMock.mockResolvedValueOnce(null);
    typeText(tab, B);
    const previewCallsBefore = fetchStartPreviewMock.mock.calls.length;
    enterKey(tab);
    await settle('b', 80);
    expectStopEvidence(tab, previewCallsBefore, sentCount());
    return;
  }
  unknownAnswerCount = 1;
  typeText(tab, B);
  enterKey(tab);
  await settle('b', 80);
  expect.soft(sentCount()).toBe(1);
  expect.soft(sentRecords()[0]?.content).toBe(B);
  expect.soft(readSendUnknownMark(K)).toEqual({ text: B, target: T1 });
  if (q === 'awaited') {
    expect.soft(readDraft(K).sendEntries).toEqual([{ text: B, target: T1 }]);
  }
}

async function applyOtherEvent(tab: TabView, q: QKind, event: GroupEvent): Promise<void> {
  if (event === 'to-chat') {
    rerenderTab(tab, I1, { paneUnknownMarks: false });
    expect.soft(shown(tab)).toEqual([]);
    return;
  }
  if (event === 'other-tab') {
    if (q === 'own') {
      writeMark('a', { dismiss: paneEntry(A, T1, A_KEYS) });
      const delivered = await ledger.deliver();
      expect.soft(delivered.delivered).toBeGreaterThan(0);
      expect.soft(stored(T1)).toEqual([]);
      return;
    }
    if (q === 'split') {
      writeMarkOther('a', { dismiss: paneEntry(A, T1, A_KEYS) });
      await ledger.deliver();
      expect.soft(storedOther(T1)).toEqual([]);
      return;
    }
    writeMark('a', { set: null });
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    expect.soft(readSendUnknownMark(K)).toBeNull();
    return;
  }
  if (event === 'no') {
    expect.soft(pressNo(tab)).toBe(true);
    expect.soft(askShown(tab)).toBe(false);
    return;
  }
  if (event === 'target-back') {
    rerenderTab(tab, I2);
    expect.soft(askShown(tab)).toBe(false);
    rerenderTab(tab, I1);
    return;
  }
  if (event === 'edit-back') {
    typeText(tab, B);
    expect.soft(sentCount()).toBe(0);
    typeText(tab, A);
    return;
  }
  if (event === 'remove') {
    expect.soft(clickRemove(tab, A)).toBe(true);
    expect.soft(stored(T1)).toEqual([]);
  }
}

async function applyGroupEvent(tab: TabView, group: Group): Promise<void> {
  if (group.event === 'b-arrives' || group.event === 'b-stops' || group.event === 'b-unknown') {
    await applyBSendEvent(tab, group.q, group.event);
    return;
  }
  await applyOtherEvent(tab, group.q, group.event);
}

describe('[#4962 T11] 問いを開いたまま起きる事の組（Q × 形 × 起きる事）', () => {
  beforeAll(() => {
    groupRecords.length = 0;
  });

  it('T11-groups: 3 軸の直積 60 組から 7 組を除いた 53 組と、除いた 7 組の名', () => {
    const expectedExcluded = [
      'awaited × 待 × remove',
      'awaited × 渡 × b-unknown',
      'awaited × 渡 × remove',
      'own × 渡 × b-unknown',
      'split × 待 × remove',
      'split × 渡 × b-unknown',
      'split × 渡 × remove',
    ];
    expect.soft(ALL_GROUPS.length).toBe(60);
    expect.soft(GROUPS.length).toBe(53);
    expect.soft(EXCLUDED_NAMES.length).toBe(7);
    expect.soft([...EXCLUDED_NAMES].sort()).toEqual(expectedExcluded);
    expect.soft(ALL_GROUPS.every((g) => typeof EXPECTED_TABLE[g.event][g.q] === 'string')).toBe(true);
  });

  it.each(GROUPS.map((group) => [group.name, group] as const))(
    'T11 %s: 起きた事の後の A の Enter は表のとおり（問 = 見えて送信 0、送 = 見えず A 1 回）',
    async (_name, group) => {
      currentShape = group.shape;
      optimisticLog = [];
      seedQuestion(group.q);
      const options: BoxOptions = group.shape === '渡' ? { onOptimisticSend: recordOptimisticSend } : {};
      const tab = mountTab('b', I1, options);
      typeText(tab, A);
      enterKey(tab);
      await settle('b', 80);
      expect.soft(askShown(tab)).toBe(true);
      expect.soft(sentCount()).toBe(0);
      await applyGroupEvent(tab, group);
      typeText(tab, A);
      const beforeNotice = noticeShowsA(tab);
      const beforeCount = sentCount();
      enterKey(tab);
      await settle('b', 80);
      const sentIncrease = sentCount() - beforeCount;
      const askAfter = askShown(tab);
      if (group.expected === '問') {
        expect.soft(askAfter).toBe(true);
        expect.soft(sentIncrease).toBe(0);
        expect.soft(pressYes(tab)).toBe(true);
        await settle('b', 80);
        const aSends = sentRecords().filter((sent) => sent.content === A);
        expect.soft(aSends.length).toBe(1);
        expect.soft(aSends[0]?.target).toBe(T1);
        expect.soft(askShown(tab)).toBe(false);
      } else {
        expect.soft(askAfter).toBe(false);
        expect.soft(sentIncrease).toBe(1);
        expect.soft(sentRecords().at(-1)?.content).toBe(A);
      }
      groupRecords.push({ name: group.name, noticeShowsA: beforeNotice, askShown: askAfter, sentIncrease });
    },
  );

  it('T11-summary: 控え 53 組、「見えずに送信 0」「直前に見えていて送信 1 以上」「問いが見えていて送信 1 以上」が 0 組', () => {
    expect.soft(groupRecords.length).toBe(53);
    expect.soft(groupRecords.filter((r) => !r.askShown && r.sentIncrease === 0).map((r) => r.name)).toEqual([]);
    expect.soft(groupRecords.filter((r) => r.noticeShowsA && r.sentIncrease >= 1).map((r) => r.name)).toEqual([]);
    expect.soft(groupRecords.filter((r) => r.askShown && r.sentIncrease >= 1).map((r) => r.name)).toEqual([]);
  });
});

describe('[#4962 H3] awaited A visible, B stops, then A asks again', () => {
  it('H3 awaited A visible → B Enter stops → A Enter asks (POST 0) → [Send again] sends A once', async () => {
    writeMark('a', { set: { text: A, target: T1 } });
    ledger.dropQueue();
    const b = mountTab('b', I1);
    typeText(b, A);
    expect.soft(noticeShowsA(b)).toBe(true);
    fetchStartPreviewMock.mockResolvedValueOnce(null);
    typeText(b, B);
    const previewBefore = fetchStartPreviewMock.mock.calls.length;
    const sentBeforeB = posts().length;
    enterKey(b);
    await settle('b', 80);
    expectStopEvidence(b, previewBefore, posts().length - sentBeforeB);
    typeText(b, A);
    const sentBeforeA = posts().length;
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(true);
    expect.soft(posts().length).toBe(sentBeforeA);
    expect.soft(pressYes(b)).toBe(true);
    await settle('b', 80);
    expect.soft(posts().filter((post) => post.content === A).length).toBe(1);
    expect.soft(askShown(b)).toBe(false);
  });
});

describe('[#4962 H5] awaited mark written by tab 1 before the event asks', () => {
  it('H5 tab 2 input A with no notice, tab 1 writes awaited A without deliver → Enter asks visible (POST 0)', async () => {
    const b = mountTab('b', I1);
    typeText(b, A);
    expect.soft(notice(b)).toBeNull();
    writeMark('a', { set: { text: A, target: T1 } });
    ledger.dropQueue();
    expect.soft(readSendUnknownMark(K)?.text).toBe(A);
    expect.soft(notice(b)).toBeNull();
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(true);
    expect.soft(posts().length).toBe(0);
  });
});

describe('[#4962 H5b] changing the text away and back hides the question and shows the notice', () => {
  it('H5b H5 shape → Enter asks (POST 0) → C → A (no [Do not send], no Enter): notice shown, no question, POST 0', async () => {
    const b = mountTab('b', I1);
    typeText(b, A);
    expect.soft(notice(b)).toBeNull();
    writeMark('a', { set: { text: A, target: T1 } });
    ledger.dropQueue();
    expect.soft(readSendUnknownMark(K)?.text).toBe(A);
    expect.soft(notice(b)).toBeNull();
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(true);
    expect.soft(posts().length).toBe(0);
    typeText(b, C);
    expect.soft(askShown(b)).toBe(false);
    typeText(b, A);
    expect.soft(notice(b)).not.toBeNull();
    expect.soft(askShown(b)).toBe(false);
    expect.soft(posts().length).toBe(0);
  });
});

describe('[#4962 H6] an answer unknown after the composer is rebuilt', () => {
  it('H6 A sent, composer rebuilt while waiting, unknown arrives and mark stored → Enter asks visible (POST not increased)', async () => {
    mountTab('a', I1);
    const b = mountTab('b', I1);
    typeText(b, A);
    ledger.as('b', () => act(() => { ledger.fireSaves('b'); }));
    ledger.dropQueue();
    expect.soft(readDraft(K).text).toBe(A);
    const gate: { release: () => void } = { release: () => undefined };
    postGate = new Promise<void>((resolve) => { gate.release = () => resolve(); });
    unknownAnswerCount = 1;
    enterKey(b);
    await settle('b', 20);
    expect.soft(posts().length).toBe(1);
    b.view.unmount();
    const rebuilt = mountTab('b', I1);
    await settle('b', 20);
    expect.soft(textarea(rebuilt).value).toBe(A);
    expect.soft(readSendUnknownMark(K)).toBeNull();
    gate.release();
    await settle('b', 80);
    expect.soft(readSendUnknownMark(K)?.text).toBe(A);
    const before = posts().length;
    enterKey(rebuilt);
    await settle('b', 80);
    expect.soft(askShown(rebuilt)).toBe(true);
    expect.soft(posts().length).toBe(before);
    expect.soft(textarea(rebuilt).value).toBe(A);
  });
});

describe('[#4962 H7] own unsaved AW visible while store holds awaited B', () => {
  it('H7 own unstoreable AW visible, store awaited B → B Enter asks visible and sends nothing more', async () => {
    mountTab('a', I1);
    const b = mountTab('b', I1);
    refuseValueWrites = true;
    unknownAnswerCount = 1;
    typeText(b, AW);
    enterKey(b);
    await settle('b', 80);
    expect.soft(posts().length).toBe(1);
    expect.soft(notice(b)).not.toBeNull();
    expect.soft(readSendUnknownMark(K)).toBeNull();
    expect.soft(textarea(b).value).toBe(AW);
    refuseValueWrites = false;
    writeMark('a', { set: { text: B, target: T1 } });
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    expect.soft(readSendUnknownMark(K)?.text).toBe(B);
    expect.soft(notice(b)).not.toBeNull();
    typeText(b, B);
    const before = posts().length;
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(true);
    expect.soft(posts().length).toBe(before);
    expect.soft(textarea(b).value).toBe(B);
  });
});

describe('[#4962 H8] question open, another tab clears mark and writes O, then load', () => {
  it('H8 awaited A question → tab 1 clears mark and writes O → edit shows band → load → A Enter: no question, A is sent once', async () => {
    writeMark('a', { set: { text: A, target: T1 } });
    ledger.dropQueue();
    const b = mountTab('b', I1);
    typeText(b, A);
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(true);
    expect.soft(posts().length).toBe(0);
    rawStore().set(getDraftValueKey(K), draftValue({ text: OTHER }));
    typeText(b, C);
    ledger.as('b', () => act(() => { ledger.fireSaves('b'); }));
    expect.soft(within(b.view.container).queryByTestId('message-input-draft-conflict')).not.toBeNull();
    expect.soft(readDraft(K).text).toBe(OTHER);
    const load = within(b.view.container).queryByTestId('message-input-draft-conflict-load');
    expect.soft(load).not.toBeNull();
    if (load !== null) ledger.as('b', () => act(() => { fireEvent.click(load); }));
    expect.soft(within(b.view.container).queryByTestId('message-input-draft-conflict')).toBeNull();
    expect.soft(textarea(b).value).toBe(OTHER);
    const before = posts().length;
    typeText(b, A);
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(false);
    expect.soft(posts().length).toBe(before + 1);
    expect.soft(posts().at(-1)?.content).toBe(A);
  });
});

describe('[#4962 E1] editing the text while own/split question is open', () => {
  it.each(['own', 'split'] as const)('E1 %s: change to C hides the two question buttons; own notice stays; A Enter asks again (POST 0)', async (kind) => {
    seedQuestion(kind);
    const b = mountTab('b', I1);
    typeText(b, A);
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(true);
    expect.soft(posts().length).toBe(0);
    typeText(b, C);
    await settle('b', 20);
    const q = within(b.view.container);
    expect.soft(q.queryByTestId('message-input-resend-confirm-yes')).toBeNull();
    expect.soft(q.queryByTestId('message-input-resend-confirm-no')).toBeNull();
    expect.soft(askShown(b)).toBe(false);
    if (kind === 'own') expect.soft(notice(b)).not.toBeNull();
    typeText(b, A);
    const before = posts().length;
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(true);
    expect.soft(posts().length).toBe(before);
  });
});

describe('[#4962 W1] resending after changing the text to C', () => {
  it('W1 own question → change to C → press [Send again] if present → C is sent 0 times', async () => {
    seedQuestion('own');
    const b = mountTab('b', I1);
    typeText(b, A);
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(true);
    expect.soft(posts().length).toBe(0);
    typeText(b, C);
    await settle('b', 20);
    const yes = within(b.view.container).queryByTestId('message-input-resend-confirm-yes');
    expect.soft(yes).toBeNull();
    if (yes !== null) ledger.as('b', () => act(() => { fireEvent.click(yes); }));
    await settle('b', 80);
    expect.soft(posts().filter((post) => post.content === C).length).toBe(0);
  });
});

describe('[#4962 R1] switching to chat while an own question is open', () => {
  it('R1 own question → chat → A Enter sends A once → back to terminal: no question, notice A visible', async () => {
    seedQuestion('own');
    const b = mountTab('b', I1);
    typeText(b, A);
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(true);
    expect.soft(posts().length).toBe(0);
    rerenderTab(b, I1, { paneUnknownMarks: false });
    await settle('b', 20);
    const before = posts().length;
    enterKey(b);
    await settle('b', 80);
    expect.soft(posts().slice(before).filter((post) => post.content === A).length).toBe(1);
    rerenderTab(b, I1, { paneUnknownMarks: true });
    await settle('b', 20);
    expect.soft(askShown(b)).toBe(false);
    expect.soft(notice(b)).not.toBeNull();
    expect.soft(shown(b)).toContain(A);
  });
});

describe('[#4962 S2] leftover yes after the same instance tool changes', () => {
  it('S2 pane mark + tag → resend question → retarget question → tool only matches original → A Enter asks visible (POST 0)', async () => {
    writeMark('a', { add: paneEntry(A, T1, A_KEYS) });
    ledger.as('a', () => act(() => {
      writeRetarget(K, { kind: 'add', tags: [newRetargetTag({ instanceId: I1, cliToolId: 'codex' })] });
    }));
    ledger.dropQueue();
    const b = mountTab('b', I1);
    typeText(b, A);
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(true);
    expect.soft(posts().length).toBe(0);
    expect.soft(pressYes(b)).toBe(true);
    await settle('b', 20);
    expect.soft(within(b.view.container).queryByTestId('message-input-retarget-confirm')).not.toBeNull();
    expect.soft(posts().length).toBe(0);
    rerenderTab(b, I1, { cliToolId: 'codex' });
    await settle('b', 20);
    expect.soft(textarea(b).value).toBe(A);
    expect.soft(posts().length).toBe(0);
    const before = posts().length;
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(true);
    expect.soft(posts().length).toBe(before);
  });
});

describe('[#4962 P31] own and another split hold A; tab 1 removes only own', () => {
  it('P31 A in K and split 1, tab 1 removes K A without deliver → Enter asks → [Send again] sends A once and the question is gone', async () => {
    writeMark('a', { add: paneEntry(A, T1, A_KEYS) });
    writeMarkOther('a', { add: paneEntry(A, T1, A_KEYS) });
    ledger.dropQueue();
    const b = mountTab('b', I1);
    writeMark('a', { dismiss: paneEntry(A, T1, A_KEYS) });
    ledger.dropQueue();
    expect.soft(stored(T1)).toEqual([]);
    expect.soft(storedOther(T1)).toEqual([A]);
    typeText(b, A);
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(true);
    expect.soft(posts().length).toBe(0);
    expect.soft(pressYes(b)).toBe(true);
    await settle('b', 80);
    expect.soft(posts().filter((post) => post.content === A).length).toBe(1);
    expect.soft(askShown(b)).toBe(false);
  });
});

describe('[#4962 L1b] awaited A in K and pane A in another split', () => {
  it('L1b awaited mark A (K) and split 1 pane A → Enter asks → [Send again] sends A once and the question is gone', async () => {
    writeMark('a', { set: { text: A, target: T1 } });
    writeMarkOther('a', { add: paneEntry(A, T1, A_KEYS) });
    ledger.dropQueue();
    const b = mountTab('b', I1);
    typeText(b, A);
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(true);
    expect.soft(posts().length).toBe(0);
    expect.soft(pressYes(b)).toBe(true);
    await settle('b', 80);
    expect.soft(posts().filter((post) => post.content === A).length).toBe(1);
    expect.soft(askShown(b)).toBe(false);
  });
});

describe('[#4962 P32] resend stops on failed preview, then Enter asks again', () => {
  it('P32 U2 shape → AW Enter asks → [Send again] stops by failed preview → Enter asks visible, POST not increased', async () => {
    mountTab('a', I1);
    const b = mountTab('b', I1);
    refuseValueWrites = true;
    unknownAnswerCount = 1;
    typeText(b, AW);
    enterKey(b);
    await settle('b', 80);
    expect.soft(posts().length).toBe(1);
    expect.soft(notice(b)).not.toBeNull();
    expect.soft(readSendUnknownMark(K)).toBeNull();
    refuseValueWrites = false;
    writeMark('a', { set: { text: B, target: T1 } });
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    expect.soft(readSendUnknownMark(K)?.text).toBe(B);
    expect.soft(notice(b)).not.toBeNull();
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(true);
    expect.soft(posts().length).toBe(1);
    fetchStartPreviewMock.mockResolvedValueOnce(null);
    const previewBefore = fetchStartPreviewMock.mock.calls.length;
    const sentBefore = posts().length;
    expect.soft(pressYes(b)).toBe(true);
    await settle('b', 80);
    expectStopEvidence(b, previewBefore, posts().length - sentBefore);
    expect.soft(askShown(b)).toBe(false);
    const before = posts().length;
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(true);
    expect.soft(posts().length).toBe(before);
  });
});

describe('[#4962 P34] unreadable store while B notice is visible', () => {
  it('P34 B notice visible → store unreadable (no event) → E Enter: B notice stays visible', async () => {
    seedPane(B, T1, [KEY_B]);
    ledger.dropQueue();
    const b = mountTab('b', I1);
    expect.soft(shown(b)).toEqual([B]);
    expect.soft(notice(b)).not.toBeNull();
    rawStore().set(getDraftValueKey(K), '{not-json-4962');
    typeText(b, E);
    enterKey(b);
    await settle('b', 80);
    expect.soft(within(b.view.container).queryByTestId('message-input-retarget-confirm')).not.toBeNull();
    expect.soft(posts().length).toBe(0);
    expect.soft(shown(b)).toEqual([B]);
    expect.soft(notice(b)).not.toBeNull();
  });
});

describe('[#4962 P35] a text-only save with the same notices does not redraw tab 2', () => {
  it('P35 same-notice text-only save: delivered ≥1, tab 2 renders +0; positive control adding D renders ≥1', async () => {
    seedStandard();
    let renders = 0;
    const a = mountTab('a', I1);
    const b = mountTab('b', I1, { onRender: () => { renders += 1; } });
    await settle('b', 20);
    typeText(a, OTHER);
    ledger.as('a', () => act(() => { ledger.fireSaves('a'); }));
    const before = renders;
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    expect.soft(readDraft(K).text).toBe(OTHER);
    expect.soft(stored(T1)).toEqual([A, B]);
    expect.soft(readSendUnknownMark(K)?.text).toBe(AW);
    expect.soft(renders - before).toBe(0);
    const beforeD = renders;
    writeMark('a', { add: paneEntry(D, T1, [KEY_D]) });
    const deliveredD = await ledger.deliver();
    expect.soft(deliveredD.delivered).toBeGreaterThan(0);
    expect.soft(stored(T1)).toEqual([A, B, D]);
    expect.soft(renders - beforeD).toBeGreaterThanOrEqual(1);
  });
});

describe('[#4962 P36] onOptimisticSend resendOf carries the asked item and its keys', () => {
  it('P36 T3 arrived: before the event Enter asks (optimistic 0) → [Send again] sends once with resendOf {K, A, T1, A_KEYS}', async () => {
    const sends: Array<{ content: string; options: Parameters<OptimisticSend>[1] }> = [];
    const send: OptimisticSend = (content, options) => { sends.push({ content, options }); };
    seedStandard();
    const b = mountTab('b', I1, { onOptimisticSend: send });
    writeMark('a', { release: paneEntry(A, T1, A_KEYS), known: A_KEYS });
    const before = sends.length;
    typeText(b, A);
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(true);
    expect.soft(sends.length).toBe(before);
    expect.soft(posts().length).toBe(0);
    expect.soft(pressYes(b)).toBe(true);
    await settle('b', 80);
    expect.soft(sends.length).toBe(1);
    expect.soft(sends[0]?.content).toBe(A);
    expect.soft(sends[0]?.options.resendOf).toEqual({ key: K, text: A, target: T1, operationKeys: A_KEYS });
    expect.soft(posts().length).toBe(0);
  });

  it('P36 T6b arrived while confirming: Enter again keeps the question (optimistic 0); [Send again] sends once with resendOf {K, A, T1, A_KEYS}', async () => {
    const sends: Array<{ content: string; options: Parameters<OptimisticSend>[1] }> = [];
    const send: OptimisticSend = (content, options) => { sends.push({ content, options }); };
    seedStandard();
    const b = mountTab('b', I1, { onOptimisticSend: send });
    typeText(b, A);
    enterKey(b);
    await settle('b', 80);
    expect.soft(askShown(b)).toBe(true);
    expect.soft(sends.length).toBe(0);
    writeMark('a', { release: paneEntry(A, T1, A_KEYS), known: A_KEYS });
    const delivered = await ledger.deliver();
    expect.soft(delivered.delivered).toBeGreaterThan(0);
    expect.soft(askShown(b)).toBe(true);
    enterKey(b);
    await settle('b', 80);
    expect.soft(sends.length).toBe(0);
    expect.soft(askShown(b)).toBe(true);
    expect.soft(pressYes(b)).toBe(true);
    await settle('b', 80);
    expect.soft(sends.length).toBe(1);
    expect.soft(sends[0]?.content).toBe(A);
    expect.soft(sends[0]?.options.resendOf).toEqual({ key: K, text: A, target: T1, operationKeys: A_KEYS });
    expect.soft(posts().length).toBe(0);
  });
});

describe('[#4962 ST1] static: syncNoticesFromStore compares no keys', () => {
  it('ST1 static: syncNoticesFromStore body has no allKeysArrived( and no operationKeys', () => {
    const ui = readSource('src/components/worktree/MessageInput.tsx');
    const block = arrowBody(ui, 'const syncNoticesFromStore =');
    expect.soft(block).not.toBeNull();
    expect.soft(block ?? '').not.toContain('allKeysArrived(');
    expect.soft(block ?? '').not.toContain('operationKeys');
  });
});

describe('[#4962 ST2] static: holdsUnconfirmedResend returns only through ask', () => {
  it('ST2 static: holdsUnconfirmedResend has 0 return true outside ask and at least one return ask(', () => {
    const ui = readSource('src/components/worktree/MessageInput.tsx');
    const block = arrowBody(ui, 'const holdsUnconfirmedResend =');
    expect.soft(block).not.toBeNull();
    const askBlock = arrowBody(block ?? '', 'const ask =');
    expect.soft(askBlock).not.toBeNull();
    const outsideAsk = (block ?? '').replace(askBlock ?? '', '');
    const returns = outsideAsk.match(/\breturn\b[^;]*;/g) ?? [];
    const unexpected = returns.filter((statement) => statement !== 'return false;' && !statement.startsWith('return ask('));
    expect.soft(returns.length).toBeGreaterThanOrEqual(1);
    expect.soft(unexpected).toEqual([]);
    const viaAsk = (block ?? '').match(/\breturn ask\(/g) ?? [];
    expect.soft(viaAsk.length).toBeGreaterThanOrEqual(1);
  });
});

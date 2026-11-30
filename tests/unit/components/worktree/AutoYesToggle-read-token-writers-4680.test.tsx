/**
 * Issue #4680 P2-2 / P2-3 (the #4481 review b left C1–C5 and C8 alive): each
 * writer of the read token replaces exactly the instances its read touched.
 *
 * #4481's props table proves that SOME render carries a map with a moved token;
 * it never pins whose entry moved, so "hand the whole map one token" (C1/C2),
 * "a fresh map every render" (C3/C4), "a copy per memo" (C8) and "the row itself
 * as the token" (C5) all survive. This table hands `AutoYesToggle` a recorder
 * instead of the component and observes the identity of ONE instance's entry
 * across one event of each writer:
 *
 *   - rerender   — a poll answer that does not touch the Auto-Yes map (the
 *                  frame's output only), so the parent re-renders without a read;
 *   - read-shown — a single-instance read of the instance the writer shows;
 *   - read-whole — the 12 s `GET /auto-yes` (Z1, Z2) / a new list row (Z3);
 *   - row-copy   — a copied row that is not a read (Z3; Z1/Z2 hold no row).
 *
 * `read-other` (a single write of the instance a writer does NOT show) sits on
 * the `event` axis but is excluded for every writer: the only way to make one is
 * to hold the 12 s whole GET and land a request's answer after a switch, and two
 * rebuilds of it stayed unstable (`lead-answer-4680-s1a.md` 3). C1/C2/C8 are
 * still caught on `read-shown × observed=other` (E6): there, "hand the whole map
 * one token" writes the other instance's entry too, and the row sees it.
 *
 * The writers are the three places in `src/**` that write a `readToken`
 * property: the phone composer (Z1), the PC split (Z2), a Sessions tile (Z3).
 * The expectation (`AutoYesToggle-read-token-writers-4680.oracle`) reads the
 * rule alone; the positive controls (the recorder drew after the event, it
 * mounted once) are asserted in the run, never by the oracle.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { buildTable, defineTableTest, type AxisSpec, type ExcludeSpec, type TableRow } from '@tests/helpers/table-test';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';
import type { AgentInstance } from '@/lib/cli-tools/types';
import type { Worktree } from '@/types/models';
import {
  tokenWritersOracle,
  type Observed,
  type TokenObservation,
  type WriterRow,
} from './AutoYesToggle-read-token-writers-4680.oracle';

beforeAll(() => installRadixJsdomPolyfills());

// ---------------------------------------------------------------------------
// The harness: each writer's parent, with its dependencies stubbed
// ---------------------------------------------------------------------------

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), replace: vi.fn(), prefetch: vi.fn(),
  }),
  usePathname: () => '/worktrees/wt-4680',
  useSearchParams: () => new URLSearchParams(),
}));

const viewport = vi.hoisted(() => ({ mobile: true }));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => viewport.mobile, MOBILE_BREAKPOINT: 768 }));

vi.mock('@/contexts/SidebarContext', () => ({
  useSidebarContext: () => ({
    isOpen: true, width: 288, isMobileDrawerOpen: false, toggle: vi.fn(), setWidth: vi.fn(),
    openMobileDrawer: vi.fn(), closeMobileDrawer: vi.fn(),
  }),
  SidebarProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/hooks/useSlashCommands', () => ({
  useSlashCommands: () => ({
    groups: [], filteredGroups: [], allCommands: [], loading: false, error: null,
    filter: '', setFilter: vi.fn(), refresh: vi.fn(), isCatalogStale: false,
  }),
}));

vi.mock('@/hooks/useFileTabs', () => ({
  useFileTabs: () => [
    { tabs: [], activeIndex: null },
    {
      dispatch: vi.fn(), openFile: vi.fn().mockReturnValue('opened'), closeTab: vi.fn(),
      activateTab: vi.fn(), onFileRenamed: vi.fn(), onFileDeleted: vi.fn(), moveToFront: vi.fn(),
    },
  ],
}));

vi.mock('@/components/error/ErrorBoundary', () => ({
  ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/components/worktree/TerminalDisplay', () => ({
  TerminalDisplay: () => (
    <div data-testid="terminal-display">
      <div role="log" />
    </div>
  ),
}));

vi.mock('@/components/worktree/HistoryPane', () => ({
  HistoryPane: () => <div data-testid="history-pane" />,
  splitHistorySlotId: (idx: number) => `split-history-slot-${idx}`,
}));

vi.mock('@/components/worktree/ChatTranscript', () => ({
  ChatTranscript: () => (
    <div data-testid="chat-transcript">
      <div data-testid="chat-transcript-scroll-container" />
    </div>
  ),
  CHAT_TRANSCRIPT_SCROLL_CONTAINER_TESTID: 'chat-transcript-scroll-container',
}));

vi.mock('@/components/worktree/NavigationButtons', () => ({
  NavigationButtons: () => <div data-testid="navigation-buttons" />,
}));

vi.mock('@/components/worktree/MessageInput', () => ({
  MessageInput: ({ autoYesSlot }: { autoYesSlot?: React.ReactNode }) => (
    <div data-testid="message-input">{autoYesSlot}</div>
  ),
}));

/** The recorder: every render's `instanceAutoYes`, and the mounts. */
interface Recorded {
  instanceId?: string;
  instanceAutoYes?: Record<string, { readToken?: object }>;
}
const recorder = vi.hoisted(() => ({ props: [] as Recorded[], mounts: 0 }));
vi.mock('@/components/worktree/AutoYesToggle', async () => {
  const ReactMod = await import('react');
  return {
    AutoYesToggle: (p: Recorded) => {
      recorder.props.push({ instanceId: p.instanceId, instanceAutoYes: p.instanceAutoYes });
      ReactMod.useEffect(() => {
        recorder.mounts += 1;
      }, []);
      return <div data-testid="auto-yes-recorder" data-instance-id={p.instanceId} />;
    },
  };
});

const { useTerminalPanePollingMock, useSplitMessagesMock } = vi.hoisted(() => ({
  useTerminalPanePollingMock: vi.fn(),
  useSplitMessagesMock: vi.fn(),
}));
vi.mock('@/hooks/useTerminalPanePolling', () => ({
  useTerminalPanePolling: useTerminalPanePollingMock,
  UNCLASSIFIED_CONFIRMATION_COUNT: 2,
  UNCLASSIFIED_CONFIRMATION_DELAY_MS: 500,
}));
vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: { children: React.ReactNode; href: string; [key: string]: unknown }) =>
    React.createElement('a', { href, ...props }, children),
}));
vi.mock('@/hooks/useSplitMessages', () => ({
  useSplitMessages: useSplitMessagesMock,
  SPLIT_MESSAGES_POLL_INTERVAL_MS: 5000,
}));

import { WorktreeDetailRefactored } from '@/components/worktree/WorktreeDetailRefactored';
import { AUTO_YES_CONTRACT_REFRESH_MS } from '@/hooks/useWorktreeDetailController';
import { SessionTile } from '@/components/sessions/SessionTile';

const WORKTREE_ID = 'wt-4680';
/** The two instances every parent hands: the one a writer shows, and the other. */
const INSTANCES: AgentInstance[] = [
  { id: 'claude', cliTool: 'claude', alias: 'Claude One', order: 0 },
  { id: 'claude-b', cliTool: 'claude', alias: 'Claude Two', order: 1 },
];
const SHOWN = 'claude';
const OTHER = 'claude-b';
const EXPIRES = Date.now() + 3_600_000;
const ONLINE = { offline: false, reachable: true };

/** The fake server's whole-worktree Auto-Yes state, per instance. */
let serverStates: Record<string, { enabled: boolean; expiresAt: number | null }>;
/** A frame output the poll answers with, so an answer can re-render without touching Auto-Yes. */
let frameOutput: string;
/** A poll answer that omits `autoYes` entirely (a re-render with no map write). */
let omitAutoYes: boolean;
/** While set, every poll answer omits `autoYes` (the row drives the map with the 12 s GET alone). */
let pollQuiet: boolean;

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: false,
    url: `http://localhost/api/worktrees/${WORKTREE_ID}`,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

function installFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      const u = String(url);
      if (u.includes('/current-output')) {
        // Issue #525: the PC poll carries no `instance` (the server resolves the
        // PRIMARY); the phone sends the instance it shows. Both write the map.
        const q = new URL(u, 'http://localhost').searchParams;
        const id = q.get('instance') ?? q.get('instanceId') ?? SHOWN;
        const st = serverStates[id] ?? { enabled: false, expiresAt: null };
        const body: Record<string, unknown> = {
          isRunning: true,
          fullOutput: frameOutput,
          realtimeSnippet: frameOutput,
          thinking: false,
          sessionStatus: 'ready',
          isSelectionListActive: false,
          isPagerActive: false,
          isUnclassifiedActive: false,
          isPromptWaiting: false,
          promptData: null,
        };
        if (!omitAutoYes && !pollQuiet) body.autoYes = { ...st, lastSuppression: null };
        return Promise.resolve(jsonResponse(body));
      }
      if (u.includes('/auto-yes')) {
        return Promise.resolve(jsonResponse({ instances: { ...serverStates } }));
      }
      if (u.includes('/messages')) return Promise.resolve(jsonResponse([]));
      if (u.includes('/tasks')) return Promise.resolve(jsonResponse({ tasks: [] }));
      if (u.includes('/verify/runs')) return Promise.resolve(jsonResponse({ runs: [] }));
      return Promise.resolve(
        jsonResponse({
          id: WORKTREE_ID,
          name: 'feature/4680',
          path: '/tmp/wt',
          repositoryPath: '/tmp/repo',
          repositoryName: 'CommandMate',
          selectedAgents: ['claude'],
          agentInstances: INSTANCES,
          sessionStatusByCli: { claude: { isRunning: true, isWaitingForResponse: false, isProcessing: false } },
        }),
      );
    }),
  );
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState({}, '', `/worktrees/${WORKTREE_ID}`);
  recorder.props = [];
  recorder.mounts = 0;
  serverStates = { claude: { enabled: false, expiresAt: null }, 'claude-b': { enabled: false, expiresAt: null } };
  frameOutput = 'row 1';
  omitAutoYes = false;
  pollQuiet = false;
  viewport.mobile = true;
  useTerminalPanePollingMock.mockReturnValue({
    terminal: {
      output: 'row 1', realtimeSnippet: 'row 1', isRunning: true, isThinking: false,
      sessionStatus: 'ready', isSelectionListActive: false, isPagerActive: false,
      isDismissablePanelActive: false, isUnclassifiedActive: false, composerText: '',
      attaching: false, autoScroll: true,
    },
    prompt: { visible: false, data: null, messageId: null, answering: false },
    agentSession: { session: null, context: null, diff: null },
    setAutoScroll: vi.fn(), setPromptAnswering: vi.fn(), clearPrompt: vi.fn(),
    refresh: vi.fn(() => Promise.resolve()),
  });
  useSplitMessagesMock.mockReturnValue({ messages: [], isLoading: false, refresh: vi.fn(() => Promise.resolve()) });
  installFetch();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState({}, '', '/');
});

async function settle(ms = 300): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** The token the LAST render carries for `instance`. */
function lastTokenOf(instance: string): object | undefined {
  return recorder.props.at(-1)?.instanceAutoYes?.[instance]?.readToken;
}

/**
 * The identity of an instance's token object before the event, and whether the
 * last render carries a different one. Each row reads only the instance it names.
 */
interface Snapshot {
  before: Record<Observed, object | undefined>;
  moved: (instance: Observed) => boolean;
}

function snapshotOf(nameOf: Record<Observed, string>): Snapshot {
  const snapshot: Snapshot = {
    before: { shown: lastTokenOf(nameOf.shown), other: lastTokenOf(nameOf.other) },
    moved: (instance) => lastTokenOf(nameOf[instance]) !== snapshot.before[instance],
  };
  return snapshot;
}

/** Z1/Z2: the phone composer and the PC split, both drawn from WorktreeDetailRefactored. */
async function runRefactored(row: WriterRow): Promise<TokenObservation> {
  // Z2 must show its two panes: the split layout is persisted per worktree.
  viewport.mobile = row.writer === 'Z1';
  if (row.writer === 'Z2') {
    window.localStorage.setItem(
      `commandmate:terminalSplits:${WORKTREE_ID}`,
      JSON.stringify({ splits: [{ cliToolId: 'claude', instanceId: SHOWN }, { cliToolId: 'claude', instanceId: OTHER }], widths: [1, 1] }),
    );
  }
  // Each row owns its switches: a previous row in the same `it` (a positive
  // control) leaves `omitAutoYes`/`pollQuiet` changed.
  omitAutoYes = false;
  pollQuiet = false;
  // The 12 s whole read runs only while an instance is armed; the row that drives
  // it starts with one armed in the fake server, so the interval runs from the
  // first render on. Every other row starts unarmed, so no 12 s read races it.
  if (row.event === 'read-whole') serverStates = { ...serverStates, [OTHER]: { enabled: true, expiresAt: EXPIRES } };
  // This row's event is the 12 s whole GET: hold every poll's map out so the GET
  // is the only writer between the baseline and the observation.
  pollQuiet = row.event === 'read-whole';

  const { unmount } = render(<WorktreeDetailRefactored worktreeId={WORKTREE_ID} />);
  // Drain the mount's reads (the whole GET on mount, the roster's re-seed, the
  // first poll) and, for the armed row, one 12 s tick, so the interval is pinned
  // to a known point before the baseline is taken.
  await settle();
  await screen.findAllByTestId('auto-yes-recorder');
  await settle(2_100);
  if (row.event === 'read-whole') await settle(AUTO_YES_CONTRACT_REFRESH_MS + 300);

  const mountsBefore = recorder.mounts;
  expect(mountsBefore, `${row.writer} mounted no recorder`).toBeGreaterThan(0);
  const snapshot = snapshotOf({ shown: SHOWN, other: OTHER });
  expect(snapshot.before.shown, `${row.writer}: no token before the event`).toBeTypeOf('object');

  const before = recorder.props.length;
  switch (row.event) {
    case 'rerender': {
      // A poll answer that changes only the frame's output: no map write.
      omitAutoYes = true;
      frameOutput = 'row 1 — a later frame';
      await settle(5_200);
      expect(recorder.props.length, `${row.writer}: the re-render never reached the recorder`).toBeGreaterThan(before);
      break;
    }
    case 'read-shown': {
      // The poll of the instance the writer shows (Z1: the phone sends the shown
      // instance; Z2: the PC poll, which the server resolves to the PRIMARY).
      await settle(2_100);
      expect(recorder.props.length, `${row.writer}: the poll never reached the recorder`).toBeGreaterThan(before);
      break;
    }
    case 'read-whole': {
      // The 12 s whole read replaces every entry; every poll is held quiet, so the
      // GET is the only map writer. Its next tick is the row's event.
      await settle(AUTO_YES_CONTRACT_REFRESH_MS + 300);
      expect(recorder.props.length, `${row.writer}: the whole read never reached the recorder`).toBeGreaterThan(before);
      break;
    }
    default:
      unmount();
      throw new Error(`${row.event} is not a Z1/Z2 event`);
  }
  const observation: TokenObservation = { moved: snapshot.moved(row.observed) };
  expect(recorder.mounts, `${row.writer}: the component was remade`).toBe(mountsBefore);
  unmount();
  return observation;
}

/** Z3: a Sessions tile, driven by `rerender` of its list row. */
function tileWorktree(autoYesByInstance: Record<string, { enabled: boolean; expiresAt: number | null }>): Worktree {
  return {
    id: 'wt-4680-tile',
    name: 'feature/tile',
    branch: 'feature/4680',
    path: '/path/to/wt',
    repositoryPath: '/path/to/repo',
    repositoryName: 'MyRepo',
    agentInstances: [
      { id: 'antigravity', cliTool: 'antigravity', alias: '', order: 0 },
      { id: 'antigravity-2', cliTool: 'antigravity', alias: '', order: 1 },
    ],
    autoYesByInstance,
  } as unknown as Worktree;
}

async function runTile(row: WriterRow): Promise<TokenObservation> {
  const SHOWN_T = 'antigravity';
  const OTHER_T = 'antigravity-2';
  const ROW = { [OTHER_T]: { enabled: true, expiresAt: EXPIRES } };
  const { rerender } = render(<SessionTile worktree={tileWorktree(ROW)} enabled connectivity={ONLINE} />);
  await settle();
  await screen.findByTestId('auto-yes-recorder');
  const mountsBefore = recorder.mounts;
  const snapshot = snapshotOf({ shown: SHOWN_T, other: OTHER_T });
  expect(snapshot.before.shown, 'Z3: no token before the event').toBeTypeOf('object');
  const before = recorder.props.length;
  switch (row.event) {
    case 'rerender': {
      // `connectivity` is not the map: the tile re-renders, the list is not read.
      rerender(<SessionTile worktree={tileWorktree(ROW)} enabled connectivity={{ offline: false, reachable: false }} />);
      await settle();
      break;
    }
    case 'read-whole': {
      // A new list row (a new `autoYesByInstance`) is the tile's read.
      rerender(<SessionTile worktree={tileWorktree({ [SHOWN_T]: { enabled: true, expiresAt: EXPIRES } })} enabled connectivity={ONLINE} />);
      await settle();
      break;
    }
    case 'row-copy': {
      // A copied row keeps the map object by reference: not a read (#3863).
      const row = tileWorktree(ROW);
      rerender(<SessionTile worktree={{ ...row }} enabled connectivity={ONLINE} />);
      await settle();
      break;
    }
    default:
      throw new Error(`${row.event} is not a Z3 event`);
  }
  expect(recorder.props.length, `${row.writer}: the event never reached the recorder`).toBeGreaterThan(before);
  // The tile hands the SAME token to every instance, so both names observe one object.
  const observation: TokenObservation = { moved: snapshot.moved(row.observed) };
  expect(recorder.mounts, 'Z3: the tile remounted').toBe(mountsBefore);
  return observation;
}

// ---------------------------------------------------------------------------
// The table: writer × event × observed
// ---------------------------------------------------------------------------

const AXES: Record<'writer' | 'event' | 'observed', AxisSpec> = {
  writer: {
      values: ['Z1', 'Z2', 'Z3'] as const,
      neutral: 'Z1',
      // E1: the invariant holds for every writer (the rule never names one). Z2
      // and Z3 are the values C1/C2/C4 and C5 land on, but on this table's axes
      // (which reader reads which entry) they give the same answer as Z1.
      alike: [
        { value: 'Z2', reason: '不変条件は作り手によらない。この値は C1・C2・C4 の当たる所' },
        { value: 'Z3', reason: '不変条件は作り手によらない。この値は C5 の当たる所' },
      ],
    },
    event: {
      values: ['rerender', 'read-shown', 'read-other', 'read-whole', 'row-copy'] as const,
      neutral: 'read-whole',
      alike: [
        {
          value: 'rerender',
          reason: 'reads の無い描き直しはマップを書かない（動かない）。C3・C4 を落とす行',
        },
        {
          value: 'row-copy',
          reason: '写した行は autoYesByInstance の同じ object を保つので読みではない（動かない）。C5 を落とす行',
        },
        {
          value: 'read-other',
          reason:
            'C1・C2・C8 は read-shown × observed=other で落ちる（E6）。1 件だけ別の instance を読む道は一式の GET を' +
            '保留にして作るしかなく、2 回作り直しても観測が揺れたので除外に回した（lead-answer-4680-s1a.md 3）',
        },
      ],
    },
    observed: { values: ['shown', 'other'] as const, neutral: 'shown' },
};

const EXCLUDE: readonly ExcludeSpec[] = [
    {
      when: (r) => (r.writer === 'Z1' || r.writer === 'Z2') && r.event === 'row-copy',
      reason: 'Z1・Z2 は一覧の行を持たない',
    },
    {
      when: (r) => r.writer === 'Z3' && (r.event === 'read-shown' || r.event === 'read-other'),
      reason: 'タイルの印は一覧の読みだけで動く（useSessionTileAutoYes の注）。1 件の読みの口は印に届かない',
    },
    {
      // The leader's fallback (lead-answer-4680-s1a.md 3): 2 回で安定しなければ除外＋alike。
      when: (r) => r.event === 'read-other',
      reason: '一式の読みを伴わずに別の instance の entry だけを替える道は、保留の GET でしか作れず不安定',
    },
];

defineTableTest<TokenObservation>({
  name: 'AutoYesToggle (#4680 P2-2/P2-3): each writer replaces exactly the instances its read touched',
  axes: AXES,
  exclude: EXCLUDE,
  oracle: tokenWritersOracle,
  run: (row: TableRow) => {
    const r = row as unknown as WriterRow;
    return r.writer === 'Z3' ? runTile(r) : runRefactored(r);
  },
});

describe('AutoYesToggle (#4680 P2-2/P2-3): the harness is not blind', () => {
  it('each event is one the harness injected (positive control)', async () => {
    const rerender = await runRefactored({ writer: 'Z1', event: 'rerender', observed: 'shown' });
    // A re-render with no read does not move the token.
    expect(rerender.moved).toBe(false);
    cleanup();
    const read = await runRefactored({ writer: 'Z1', event: 'read-shown', observed: 'shown' });
    expect(read.moved).toBe(true);
  });

  it('Z3: a list read moves the tile\'s token, a copied row keeps it (positive control)', async () => {
    const read = await runTile({ writer: 'Z3', event: 'read-whole', observed: 'shown' });
    expect(read.moved).toBe(true);
    cleanup();
    const copy = await runTile({ writer: 'Z3', event: 'row-copy', observed: 'shown' });
    expect(copy.moved).toBe(false);
  });

  it('the built table keeps 18 rows, and its 12 exclusions fall into the three reasons', () => {
    // The table B spec's OWN axes and exclusions (the same constants the mouth is
    // given): 3 writers × 5 events × 2 observed = 30 rows, 30 − 12 = 18 kept.
    // This builds the table instead of repeating its arithmetic.
    const built = buildTable<TokenObservation>({
      name: 'count',
      axes: AXES,
      exclude: EXCLUDE,
      oracle: tokenWritersOracle,
      run: (row) => tokenWritersOracle(row),
    });
    expect(built.total).toBe(30);
    expect(built.rows).toHaveLength(18);
    expect(built.names).toHaveLength(18);
    expect(built.excluded).toBe(12);

    // Every excluded row is dropped by the FIRST reason that covers it: Z1/Z2 ×
    // row-copy (2 × 2 = 4), Z3 × read-shown/read-other (1 × 2 × 2 = 4, so Z3's
    // read-other counts here) and Z1/Z2 × read-other (2 × 2 = 4).
    const product: TableRow[] = [];
    for (const writer of AXES.writer.values)
      for (const event of AXES.event.values)
        for (const observed of AXES.observed.values) product.push({ writer, event, observed });
    const byReason = new Map<string, TableRow[]>();
    for (const row of product) {
      const hit = EXCLUDE.find((exclusion) => exclusion.when(row));
      if (hit === undefined) continue;
      byReason.set(hit.reason, [...(byReason.get(hit.reason) ?? []), row]);
    }
    expect(byReason.size).toBe(3);
    expect([...byReason.values()].map((rows) => rows.length)).toEqual([4, 4, 4]);
    expect(byReason.get('Z1・Z2 は一覧の行を持たない')).toHaveLength(4);
    expect(byReason.get('タイルの印は一覧の読みだけで動く（useSessionTileAutoYes の注）。1 件の読みの口は印に届かない')).toHaveLength(4);
    expect(byReason.get('一式の読みを伴わずに別の instance の entry だけを替える道は、保留の GET でしか作れず不安定')).toHaveLength(4);
  });
});

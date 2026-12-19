/**
 * Unit tests for the server-side realtime broadcasters (Issue #1120).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/ws-server', () => ({
  broadcast: vi.fn(),
  hasRoomSubscribers: vi.fn(() => true),
}));
vi.mock('@/lib/db/db-instance', () => ({ getDbInstance: vi.fn(() => ({})) }));
vi.mock('@/lib/cli-tools/manager', () => ({
  CLIToolManager: {
    getInstance: () => ({
      getTool: (cliToolId: string) => ({
        getSessionName: (worktreeId: string, instanceId?: string) =>
          `mcbd-${cliToolId}-${worktreeId}-${instanceId ?? cliToolId}`,
      }),
    }),
  },
}));
vi.mock('@/lib/tmux/tmux-capture-cache', () => ({ invalidateCache: vi.fn() }));
// Issue #3334: the push asks whether the session is this server's before it
// reads it. These cases are about what is pushed for one that is; the refusal
// is covered by tests/unit/guards/session-ownership-ws-relay-3334.test.ts.
vi.mock('@/lib/realtime/terminal-session-ownership', () => ({
  findTerminalSessionRefusal: vi.fn(async () => null),
}));
vi.mock('@/lib/session/current-output-builder', () => ({
  buildCurrentOutput: vi.fn(async () => ({
    isRunning: true,
    cliToolId: 'claude',
    sessionStatus: 'running',
    sessionStatusReason: 'thinking_indicator',
    content: '',
    fullOutput: 'terminal out',
    thinking: true,
    isPromptWaiting: false,
    promptData: null,
    isSelectionListActive: false,
    isPagerActive: false,
    isUnclassifiedActive: false,
    lineCount: 1,
  })),
}));

import { broadcast, hasRoomSubscribers } from '@/lib/ws-server';
import { buildCurrentOutput } from '@/lib/session/current-output-builder';
import {
  broadcastTerminalSnapshot,
  broadcastTerminalSnapshotAfterInteraction,
  broadcastSessionStatus,
  __resetTerminalBroadcastState,
} from '@/lib/realtime/terminal-broadcast';
import { getAgentEventSource } from '@/lib/hooks/sources/registry';

const mockBroadcast = vi.mocked(broadcast);
const mockHasSubscribers = vi.mocked(hasRoomSubscribers);

/** No hook has reported anything — the shape every payload carries (Issue #1722). */
const NO_STRUCTURED_EVENTS = {
  lastEventType: null,
  lastEventAt: null,
  lastEventDetail: null,
  // Issue #1926: the turn fields are derived from that same absent event, so
  // "nothing has reported anything" is four more nulls rather than a shape.
  turnId: null,
  openedAt: null,
  closedAt: null,
  closedBy: null,
  closedDetail: null,
  // Issue #1725: no dialog reported either.
  promptWaitingSince: null,
  promptWaitingSource: null,
  // Issue #1902: nothing on this session had a `tool_input` that needed
  // rewriting — the ordinary case for every tool but copilot.
  toolInputNormalization: null,
  // Issue #1898: additive on `StructuredEventsPayload`, null on every session
  // nothing has been adjudicated for.
  permissionDecision: null,
  // Issue #1924: the source block is present on every payload, reported or not —
  // it describes the source, not the session. Read from the registry rather than
  // transcribed, so this fixture cannot claim a capability set no source has.
  source: {
    cliToolId: 'claude',
    capabilities: getAgentEventSource('claude').capabilities,
    // Issue #2054: the same shape the builder publishes for a push source —
    // `hooks`, and neither of the two fields only a subscription can fill in.
    kind: 'hooks',
    probedActivity: null,
  },
} as const;

/** Nothing has reported a model or an effort either (Issue #1785). */
const NO_MODEL_INFO = { model: null, reasoningEffort: null } as const;

/** The dedup guard has suppressed no prompt for this session (Issue #1695). */
const NO_PROMPT_DEDUP = { promptDedup: { skippedCount: 0, lastSkippedAt: null } } as const;

/** No upstream API failure signature on the frame (Issue #1839). */
const NO_UPSTREAM_FAULT = { upstreamFault: null } as const;

/** No second column sharing rows with the transcript (Issue #2095). */
const NO_PANE_OBSTRUCTION = { paneObstruction: null } as const;

/** Nothing unsent in the composer (Issue #1879). */
const NO_COMPOSER_TEXT = { composerText: null, composerState: 'empty' } as const;

/**
 * The evidence trio Issue #1926 adds to every payload.
 *
 * `positive` because the fixture's verdict is `thinking_indicator` — a frame the
 * detector positively recognised — and the latch has nothing older to report on
 * a session this fixture invented one line ago.
 */
const POSITIVE_EVIDENCE = {
  statusEvidence: 'positive',
  lastKnownStatus: null,
  lastKnownStatusAt: null,
} as const;

/**
 * A live generating frame, as `buildCurrentOutput` publishes one.
 *
 * Named so a test can vary one field against a fixed rest — Issue #2240 needs
 * `sessionStatus` to move while `isRunning` / `thinking` / `fullOutput` stay put,
 * which is what makes "passed through" distinguishable from "re-derived".
 */
const BASE_PAYLOAD = {
  isRunning: true,
  cliToolId: 'claude',
  sessionName: 'mcbd-test-session',
  sessionStatus: 'running',
  sessionStatusReason: 'thinking_indicator',
  content: '',
  fullOutput: 'terminal out',
  thinking: true,
  isPromptWaiting: false,
  promptData: null,
  isSelectionListActive: false,
  isPagerActive: false,
  isUnclassifiedActive: false,
  lineCount: 1,
  lastStopEventAt: null,
  structuredEvents: NO_STRUCTURED_EVENTS,
  ...NO_MODEL_INFO,
  ...NO_PROMPT_DEDUP,
  ...NO_UPSTREAM_FAULT,
  ...NO_PANE_OBSTRUCTION,
  ...NO_COMPOSER_TEXT,
  ...POSITIVE_EVIDENCE,
} as const;

beforeEach(() => {
  vi.clearAllMocks();
  __resetTerminalBroadcastState();
  mockHasSubscribers.mockReturnValue(true);
  vi.mocked(buildCurrentOutput).mockResolvedValue({ ...BASE_PAYLOAD });
});

afterEach(() => vi.useRealTimers());

describe('broadcastTerminalSnapshot', () => {
  it('no-ops (no capture) when the room has no subscribers', async () => {
    mockHasSubscribers.mockReturnValue(false);
    await broadcastTerminalSnapshot('wt-1', 'claude');
    expect(mockBroadcast).not.toHaveBeenCalled();
  });

  it('broadcasts a monotonically-versioned terminal_snapshot', async () => {
    await broadcastTerminalSnapshot('wt-1', 'claude');
    await broadcastTerminalSnapshot('wt-1', 'claude');

    expect(mockBroadcast).toHaveBeenCalledTimes(2);
    expect(mockBroadcast.mock.calls[0][0]).toBe('wt-1');
    expect(mockBroadcast.mock.calls[0][1]).toMatchObject({
      type: 'terminal_snapshot',
      worktreeId: 'wt-1',
      cliToolId: 'claude',
      instanceId: 'claude',
      output: 'terminal out',
      isRunning: true,
      // Issue #2240: the frame carries the merged verdict too, not just the
      // session flag. `isRunning` says a healthy tmux session exists;
      // `sessionStatus` is the one the chat surface gates a turn on (#2238).
      sessionStatus: 'running',
      thinking: true,
      version: 1,
    });
    expect(mockBroadcast.mock.calls[1][1]).toMatchObject({ version: 2 });
  });

  it.each(['running', 'ready', 'waiting', 'idle'])(
    'passes the payload sessionStatus %s through unchanged (Issue #2240)',
    async (sessionStatus) => {
      // Verbatim, over the whole value domain — not derived from `isRunning` or
      // `thinking`, both of which are held fixed here precisely so a re-derived
      // verdict could not reproduce these four answers.
      vi.mocked(buildCurrentOutput).mockResolvedValue({
        ...BASE_PAYLOAD,
        sessionStatus,
        sessionStatusReason: 'fixture',
      });

      await broadcastTerminalSnapshot('wt-1', 'claude');

      expect(mockBroadcast.mock.calls[0][1]).toMatchObject({
        isRunning: true,
        thinking: true,
        sessionStatus,
      });
    },
  );

  it('publishes isDismissablePanelActive on the pushed frame (Issue #2369)', async () => {
    // The push is the path that actually feeds a live pane, so a flag the poll
    // carries and the push drops leaves the Esc card up to 15s late — or, on a
    // pane whose first frame arrives by push, absent entirely.
    vi.mocked(buildCurrentOutput).mockResolvedValue({
      ...BASE_PAYLOAD,
      sessionStatus: 'waiting',
      sessionStatusReason: 'command_code_dismissable_panel',
      isDismissablePanelActive: true,
    });

    await broadcastTerminalSnapshot('wt-1', 'claude');

    expect(mockBroadcast.mock.calls[0][1]).toMatchObject({
      isDismissablePanelActive: true,
      // Disjoint from the flag the arrow pad is drawn from.
      isSelectionListActive: false,
      isPagerActive: false,
    });
  });

  it('publishes an explicit false when the payload omits the field (Issue #2369)', async () => {
    await broadcastTerminalSnapshot('wt-1', 'claude');

    expect(mockBroadcast.mock.calls[0][1]).toMatchObject({ isDismissablePanelActive: false });
  });

  it('publishes promptAnswerable: false when the payload carries it (Issue #2887)', async () => {
    vi.mocked(buildCurrentOutput).mockResolvedValue({
      ...BASE_PAYLOAD,
      sessionStatus: 'waiting',
      sessionStatusReason: 'prompt_detected',
      promptAnswerable: false,
    });

    await broadcastTerminalSnapshot('wt-1', 'claude');

    expect(mockBroadcast.mock.calls[0][1]).toMatchObject({ promptAnswerable: false });
  });

  it('omits promptAnswerable from the wire when the payload has none (Issue #2887)', async () => {
    // BASE_PAYLOAD carries no promptAnswerable. A round trip through
    // JSON.stringify — what `broadcast` actually does to reach the socket — is
    // what proves the key is genuinely absent, not merely `undefined` on the
    // in-process object this mock captured.
    await broadcastTerminalSnapshot('wt-1', 'claude');

    const wire = JSON.parse(JSON.stringify(mockBroadcast.mock.calls[0][1]));
    expect(wire).not.toHaveProperty('promptAnswerable');
  });

  it('tracks versions independently per instance', async () => {
    await broadcastTerminalSnapshot('wt-1', 'claude');
    await broadcastTerminalSnapshot('wt-1', 'claude', 'claude-2');
    expect(mockBroadcast.mock.calls[0][1]).toMatchObject({ instanceId: 'claude', version: 1 });
    expect(mockBroadcast.mock.calls[1][1]).toMatchObject({ instanceId: 'claude-2', version: 1 });
  });
});

describe('broadcastTerminalSnapshotAfterInteraction', () => {
  it('pushes immediately, invalidates the target instance cache, and pushes one changed redraw', async () => {
    vi.useFakeTimers();
    vi.mocked(buildCurrentOutput)
      .mockResolvedValueOnce({
        isRunning: true,
        cliToolId: 'claude',
        sessionName: 'mcbd-test-session',
        sessionStatus: 'waiting',
        sessionStatusReason: 'prompt_detected',
        content: '',
        fullOutput: 'old frame',
        lineCount: 1,
        lastStopEventAt: null,
        structuredEvents: NO_STRUCTURED_EVENTS,
        ...NO_MODEL_INFO,
        ...NO_PROMPT_DEDUP,
        ...NO_UPSTREAM_FAULT,
        ...NO_PANE_OBSTRUCTION,
        ...NO_COMPOSER_TEXT,
    ...POSITIVE_EVIDENCE,
      })
      .mockResolvedValueOnce({
        isRunning: true,
        cliToolId: 'claude',
        sessionName: 'mcbd-test-session',
        sessionStatus: 'running',
        sessionStatusReason: 'thinking_indicator',
        content: '',
        fullOutput: 'redrawn frame',
        thinking: true,
        lineCount: 1,
        lastStopEventAt: null,
        structuredEvents: NO_STRUCTURED_EVENTS,
        ...NO_MODEL_INFO,
        ...NO_PROMPT_DEDUP,
        ...NO_UPSTREAM_FAULT,
        ...NO_PANE_OBSTRUCTION,
        ...NO_COMPOSER_TEXT,
    ...POSITIVE_EVIDENCE,
      });

    const pending = broadcastTerminalSnapshotAfterInteraction(
      'wt-1',
      'claude',
      'claude-2',
      [10],
    );
    await vi.advanceTimersByTimeAsync(10);
    await pending;

    expect(buildCurrentOutput).toHaveBeenCalledTimes(2);
    expect(buildCurrentOutput).toHaveBeenCalledWith(
      expect.anything(),
      'wt-1',
      'claude',
      'claude-2',
      undefined,
      { freshCapture: true },
    );
    expect(mockBroadcast).toHaveBeenCalledTimes(2);
    expect(mockBroadcast.mock.calls[0][1]).toMatchObject({
      instanceId: 'claude-2',
      output: 'old frame',
      sessionStatus: 'waiting',
      version: 1,
    });
    expect(mockBroadcast.mock.calls[1][1]).toMatchObject({
      instanceId: 'claude-2',
      output: 'redrawn frame',
      sessionStatus: 'running',
      version: 2,
    });
  });

  it('publishes a redraw whose only change is the verdict (Issue #2240)', async () => {
    // The interaction path suppresses an unchanged redraw by fingerprint, and
    // the fingerprint is what decides whether a frame counts as "changed". With
    // `sessionStatus` left out of it, answering a dialog — same screen, verdict
    // moving `waiting` -> `running` — would be swallowed, and the surface would
    // sit on the pre-answer verdict until the fallback poll. That is the field
    // back in the position this issue took it out of.
    vi.useFakeTimers();
    vi.mocked(buildCurrentOutput)
      .mockResolvedValueOnce({ ...BASE_PAYLOAD, sessionStatus: 'waiting', sessionStatusReason: 'prompt_detected' })
      .mockResolvedValueOnce({ ...BASE_PAYLOAD, sessionStatus: 'running', sessionStatusReason: 'thinking_indicator' });

    const pending = broadcastTerminalSnapshotAfterInteraction('wt-1', 'claude', undefined, [10]);
    await vi.advanceTimersByTimeAsync(10);
    await pending;

    expect(mockBroadcast).toHaveBeenCalledTimes(2);
    expect(mockBroadcast.mock.calls[0][1]).toMatchObject({ sessionStatus: 'waiting' });
    expect(mockBroadcast.mock.calls[1][1]).toMatchObject({ sessionStatus: 'running' });
  });

  it('redraws when only the dismiss-only flag changed (Issue #2369)', async () => {
    // The fingerprint decides whether the second push is emitted at all, and the
    // frame that CLOSES the panel differs from the one before it only in this
    // flag and the verdict — `fullOutput` is the fixture's, held fixed here
    // precisely so the flag is the only thing that could distinguish them.
    // Left out of the fingerprint, the Esc card outlives the panel it dismissed.
    vi.useFakeTimers();
    vi.mocked(buildCurrentOutput)
      .mockResolvedValueOnce({
        ...BASE_PAYLOAD,
        sessionStatus: 'waiting',
        sessionStatusReason: 'command_code_dismissable_panel',
        isDismissablePanelActive: true,
      })
      .mockResolvedValueOnce({
        ...BASE_PAYLOAD,
        sessionStatus: 'waiting',
        sessionStatusReason: 'command_code_dismissable_panel',
        isDismissablePanelActive: false,
      });

    const pending = broadcastTerminalSnapshotAfterInteraction('wt-1', 'claude', undefined, [10]);
    await vi.advanceTimersByTimeAsync(10);
    await pending;

    expect(mockBroadcast).toHaveBeenCalledTimes(2);
    expect(mockBroadcast.mock.calls[0][1]).toMatchObject({ isDismissablePanelActive: true });
    expect(mockBroadcast.mock.calls[1][1]).toMatchObject({ isDismissablePanelActive: false });
  });

  it('redraws when only promptAnswerable changed true -> false (Issue #2887)', async () => {
    // Same reasoning as the sessionStatus and isDismissablePanelActive cases
    // above: the fingerprint decides whether the second push is emitted, and a
    // dialog going from answerable to not (with the same screen) has to reach
    // the client without waiting for the fallback poll.
    vi.useFakeTimers();
    vi.mocked(buildCurrentOutput)
      .mockResolvedValueOnce({ ...BASE_PAYLOAD, sessionStatus: 'waiting', sessionStatusReason: 'prompt_detected', promptAnswerable: true })
      .mockResolvedValueOnce({ ...BASE_PAYLOAD, sessionStatus: 'waiting', sessionStatusReason: 'prompt_detected', promptAnswerable: false });

    const pending = broadcastTerminalSnapshotAfterInteraction('wt-1', 'claude', undefined, [10]);
    await vi.advanceTimersByTimeAsync(10);
    await pending;

    expect(mockBroadcast).toHaveBeenCalledTimes(2);
    expect(mockBroadcast.mock.calls[0][1]).toMatchObject({ promptAnswerable: true });
    expect(mockBroadcast.mock.calls[1][1]).toMatchObject({ promptAnswerable: false });
  });

  it('does not duplicate the initial snapshot when retry frames are unchanged', async () => {
    vi.useFakeTimers();
    const pending = broadcastTerminalSnapshotAfterInteraction('wt-1', 'claude', undefined, [5, 5]);
    await vi.advanceTimersByTimeAsync(10);
    await pending;

    expect(mockBroadcast).toHaveBeenCalledTimes(1);
  });
});

describe('broadcastSessionStatus', () => {
  it('broadcasts a running transition', () => {
    broadcastSessionStatus('wt-1', true, { cliTool: 'claude', instance: null });
    expect(mockBroadcast).toHaveBeenCalledWith(
      'wt-1',
      expect.objectContaining({
        type: 'session_status_changed',
        worktreeId: 'wt-1',
        isRunning: true,
        cliTool: 'claude',
        instance: null,
      }),
    );
  });
});

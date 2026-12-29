import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { WebSocket } from 'ws';
import { getTmuxControlModeMetrics, resetTmuxControlModeMetrics } from '@/lib/tmux/tmux-control-mode-metrics';
import { resolveSessionName } from '@/lib/cli-tools/session-name';

const mockGetWorktreeById = vi.fn();
const mockIsCliToolType = vi.fn();
const mockIsTmuxControlModeEnabled = vi.fn();
const mockSubscribe = vi.fn();
const mockSendInput = vi.fn();
const mockResize = vi.fn();
const mockGetSubscriberCount = vi.fn();
const mockCaptureSnapshot = vi.fn();

// Issue #2865: the subscribe path checks `#{session_path}` ownership; the real
// check runs over these two tmux reads, so no case reaches a real tmux server.
const mockHasSession = vi.fn();
const mockGetSessionWorkingDirectory = vi.fn();
vi.mock('@/lib/tmux/tmux', () => ({
  hasSession: (...args: unknown[]) => mockHasSession(...args),
  getSessionWorkingDirectory: (...args: unknown[]) => mockGetSessionWorkingDirectory(...args),
  // Issue #5027: the ownership check's one read, answered by the two fakes above.
  readSessionIdentity: async (name: string) =>
    (await mockHasSession(name))
      ? { state: 'present', sessionId: '$1', serverPid: 4242, path: await mockGetSessionWorkingDirectory(name) }
      : { state: 'absent' },
}));

vi.mock('@/lib/db/db-instance', () => ({
  getDbInstance: vi.fn(() => ({})),
}));

vi.mock('@/lib/db', () => ({
  getWorktreeById: (...args: unknown[]) => mockGetWorktreeById(...args),
}));

// Issue #1984: `deriveSessionSuffix` も同じモジュールに居り、`cli-tools/session-name`
// がそれを使う。isCliToolType だけを差し替える部分モックにすると、相手の別 export が
// undefined になって実経路が落ちるので、実体を残して 1 つだけ上書きする。
vi.mock('@/lib/cli-tools/types', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cli-tools/types')>();
  return {
    ...actual,
    isCliToolType: (...args: unknown[]) => mockIsCliToolType(...args),
  };
});

vi.mock('@/lib/tmux/tmux-control-mode-flags', () => ({
  isTmuxControlModeEnabled: (...args: unknown[]) => mockIsTmuxControlModeEnabled(...args),
}));

vi.mock('@/lib/tmux/control-mode-tmux-transport', () => ({
  getControlModeTmuxTransport: () => ({
    subscribe: (...args: unknown[]) => mockSubscribe(...args),
    sendInput: (...args: unknown[]) => mockSendInput(...args),
    resize: (...args: unknown[]) => mockResize(...args),
    getSubscriberCount: (...args: unknown[]) => mockGetSubscriberCount(...args),
    captureSnapshot: (...args: unknown[]) => mockCaptureSnapshot(...args),
  }),
}));

/**
 * Issue #1984: `ws-server` は `CLIToolManager.getInstance().getTool(id).getSessionName()`
 * をやめ、`cli-tools/session-name` の規則を直接引くようになった（manager 経由の
 * 静的 import がモジュールスコープの循環の一辺だったため）。したがって期待値は
 * テストが決めた任意の文字列ではなく、**実際の命名規則の出力**になる。
 * 規則そのものは tests/unit/cli-tools/base.test.ts と
 * tests/unit/cli-tools/session-name-1984.test.ts が固定する。
 */
const SESSION_NAME = resolveSessionName('codex', 'wt-1');

function createMockWebSocket(): { ws: WebSocket; sendMock: Mock } {
  const sendMock = vi.fn();
  const ws = {
    readyState: 1,
    send: sendMock,
  } as unknown as WebSocket;
  return { ws, sendMock };
}

describe('ws-server terminal handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetTmuxControlModeMetrics();
    mockGetWorktreeById.mockReturnValue({ id: 'wt-1', path: '/nonexistent-2865/wt-1' });
    mockHasSession.mockResolvedValue(true);
    mockGetSessionWorkingDirectory.mockResolvedValue('/nonexistent-2865/wt-1');
    mockIsCliToolType.mockReturnValue(true);
    mockIsTmuxControlModeEnabled.mockReturnValue(true);
    mockGetSubscriberCount.mockReturnValue(0);
    mockSubscribe.mockResolvedValue({
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    });
    mockSendInput.mockResolvedValue(undefined);
    mockResize.mockResolvedValue(undefined);
    mockCaptureSnapshot.mockResolvedValue('');
  });

  it('rejects subscribe from an unregistered websocket client', async () => {
    const { __internal } = await import('@/lib/ws-server');
    const { ws, sendMock } = createMockWebSocket();
    __internal.resetStateForTest();

    await __internal.handleTerminalSubscribe(ws, {
      type: 'terminal_subscribe',
      worktreeId: 'wt-1',
      cliToolId: 'codex',
    });

    expect(mockSubscribe).not.toHaveBeenCalled();
    expect(sendMock).toHaveBeenCalledWith(JSON.stringify({
      type: 'terminal_error',
      error: 'Unauthorized WebSocket client',
    }));
  });

  // Issue #2865
  it('does not subscribe to a same-named session another server created', async () => {
    const { __internal } = await import('@/lib/ws-server');
    const { ws, sendMock } = createMockWebSocket();
    __internal.resetStateForTest();
    __internal.registerClientForTest(ws);
    mockGetSessionWorkingDirectory.mockResolvedValue('/nonexistent-2865/other-server/wt-1');

    await __internal.handleTerminalSubscribe(ws, {
      type: 'terminal_subscribe',
      worktreeId: 'wt-1',
      cliToolId: 'codex',
    });

    expect(mockGetSessionWorkingDirectory).toHaveBeenCalledWith(SESSION_NAME);
    expect(mockSubscribe).not.toHaveBeenCalled();
    expect(sendMock).toHaveBeenCalledWith(JSON.stringify({
      type: 'terminal_error',
      error: 'Session belongs to another CommandMate server',
    }));
  });

  it('subscribes to its own session (control for the ownership check)', async () => {
    const { __internal } = await import('@/lib/ws-server');
    const { ws } = createMockWebSocket();
    __internal.resetStateForTest();
    __internal.registerClientForTest(ws);

    await __internal.handleTerminalSubscribe(ws, {
      type: 'terminal_subscribe',
      worktreeId: 'wt-1',
      cliToolId: 'codex',
    });

    expect(mockSubscribe).toHaveBeenCalledWith(SESSION_NAME, expect.any(Object));
  });

  it('rejects subscribe when session subscriber limit is reached', async () => {
    const { __internal } = await import('@/lib/ws-server');
    const { ws, sendMock } = createMockWebSocket();
    __internal.resetStateForTest();
    __internal.registerClientForTest(ws);
    mockGetSubscriberCount.mockReturnValue(4);

    await __internal.handleTerminalSubscribe(ws, {
      type: 'terminal_subscribe',
      worktreeId: 'wt-1',
      cliToolId: 'codex',
    });

    expect(mockSubscribe).not.toHaveBeenCalled();
    expect(sendMock).toHaveBeenCalledWith(JSON.stringify({
      type: 'terminal_error',
      error: 'Terminal subscriber limit reached',
    }));
  });

  it('rejects terminal input beyond the configured payload limit', async () => {
    const { __internal } = await import('@/lib/ws-server');
    const { ws, sendMock } = createMockWebSocket();
    __internal.resetStateForTest();
    __internal.registerClientForTest(ws);

    await __internal.handleTerminalSubscribe(ws, {
      type: 'terminal_subscribe',
      worktreeId: 'wt-1',
      cliToolId: 'codex',
    });

    await __internal.handleTerminalInput(ws, {
      type: 'terminal_input',
      data: 'x'.repeat(4097),
    });

    expect(mockSendInput).not.toHaveBeenCalled();
    expect(sendMock).toHaveBeenLastCalledWith(JSON.stringify({
      type: 'terminal_error',
      error: 'Invalid terminal input',
    }));
  });

  it('records first output latency only once per subscription', async () => {
    const { __internal } = await import('@/lib/ws-server');
    const { ws } = createMockWebSocket();
    __internal.resetStateForTest();
    __internal.registerClientForTest(ws);

    let onOutput: ((data: string) => void) | undefined;
    mockSubscribe.mockImplementation(async (
      _sessionName: string,
      handlers: { onOutput: (data: string) => void }
    ) => {
      onOutput = handlers.onOutput;
      return { unsubscribe: vi.fn().mockResolvedValue(undefined) };
    });

    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValueOnce(1000);
    nowSpy.mockReturnValueOnce(1035);

    await __internal.handleTerminalSubscribe(ws, {
      type: 'terminal_subscribe',
      worktreeId: 'wt-1',
      cliToolId: 'codex',
    });

    onOutput?.('first');
    onOutput?.('second');

    expect(getTmuxControlModeMetrics().firstOutputLatency).toEqual({
      count: 1,
      lastMs: 35,
      minMs: 35,
      maxMs: 35,
      avgMs: 35,
    });

    nowSpy.mockRestore();
  });

  // Issue #3334: every write awaits an ownership check, and the dispatcher does
  // not await one message before the next. Here the FIRST key's check is held
  // back until after the later ones have finished theirs.
  it('sends keys and resizes in the order they arrived even when their checks finish in reverse', async () => {
    const { __internal } = await import('@/lib/ws-server');
    const { ws } = createMockWebSocket();
    __internal.resetStateForTest();
    __internal.registerClientForTest(ws);
    await __internal.handleTerminalSubscribe(ws, {
      type: 'terminal_subscribe',
      worktreeId: 'wt-1',
      cliToolId: 'codex',
    });

    const reached: string[] = [];
    mockSendInput.mockImplementation(async (_session: string, data: string) => {
      reached.push(`input:${data}`);
    });
    mockResize.mockImplementation(async (_session: string, cols: number, rows: number) => {
      reached.push(`resize:${cols}x${rows}`);
    });
    let releaseFirstCheck: (value: boolean) => void = () => {};
    mockHasSession.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { releaseFirstCheck = resolve; })
    );

    // As the dispatcher does it: fire and forget, in arrival order.
    const pending = [
      __internal.handleTerminalInput(ws, { type: 'terminal_input', data: 'l' }),
      __internal.handleTerminalResize(ws, { type: 'terminal_resize', cols: 80, rows: 24 }),
      __internal.handleTerminalInput(ws, { type: 'terminal_input', data: 's' }),
      __internal.handleTerminalInput(ws, { type: 'terminal_input', data: '\r' }),
    ];
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Nothing may overtake the key whose check is still running.
    expect(reached).toEqual([]);

    releaseFirstCheck(true);
    await Promise.all(pending);

    expect(reached).toEqual(['input:l', 'resize:80x24', 'input:s', 'input:\r']);
  });

  it('rejects subscribe when worktree is not found', async () => {
    const { __internal } = await import('@/lib/ws-server');
    const { ws, sendMock } = createMockWebSocket();
    __internal.resetStateForTest();
    __internal.registerClientForTest(ws);
    mockGetWorktreeById.mockReturnValueOnce(null);

    await __internal.handleTerminalSubscribe(ws, {
      type: 'terminal_subscribe',
      worktreeId: 'missing-worktree',
      cliToolId: 'codex',
    });

    expect(mockSubscribe).not.toHaveBeenCalled();
    expect(sendMock).toHaveBeenCalledWith(JSON.stringify({
      type: 'terminal_error',
      error: 'Worktree not found',
    }));
  });

  it('cleans up terminal subscription on disconnect', async () => {
    const { __internal } = await import('@/lib/ws-server');
    const { ws } = createMockWebSocket();
    __internal.resetStateForTest();
    __internal.registerClientForTest(ws);

    const unsubscribeMock = vi.fn().mockResolvedValue(undefined);
    mockSubscribe.mockResolvedValueOnce({
      unsubscribe: unsubscribeMock,
    });

    await __internal.handleTerminalSubscribe(ws, {
      type: 'terminal_subscribe',
      worktreeId: 'wt-1',
      cliToolId: 'codex',
    });

    expect(__internal.getClientInfoForTest(ws)?.terminalSubscription).not.toBeNull();

    __internal.handleDisconnect(ws);

    expect(unsubscribeMock).toHaveBeenCalledTimes(1);
    expect(__internal.getClientInfoForTest(ws)).toBeUndefined();
  });

  it('falls back to snapshot output when the control stream emits an error', async () => {
    const { __internal } = await import('@/lib/ws-server');
    const { ws, sendMock } = createMockWebSocket();
    __internal.resetStateForTest();
    __internal.registerClientForTest(ws);

    let onError: ((error: Error) => void) | undefined;
    mockSubscribe.mockImplementation(async (
      _sessionName: string,
      handlers: { onError: (error: Error) => void }
    ) => {
      onError = handlers.onError;
      return { unsubscribe: vi.fn().mockResolvedValue(undefined) };
    });
    mockCaptureSnapshot.mockResolvedValueOnce('snapshot output');

    await __internal.handleTerminalSubscribe(ws, {
      type: 'terminal_subscribe',
      worktreeId: 'wt-1',
      cliToolId: 'codex',
    });

    onError?.(new Error('parser failed'));
    // Issue #3334: the fallback now re-checks ownership (two tmux reads) before
    // it captures, so two microtasks are no longer enough to reach the send.
    // Flushed with a macrotask; the expectations below are unchanged.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mockCaptureSnapshot).toHaveBeenCalledWith(SESSION_NAME, { startLine: -200 });
    expect(sendMock).toHaveBeenCalledWith(JSON.stringify({
      type: 'terminal_output',
      data: 'snapshot output',
      fallback: true,
    }));
    expect(sendMock).toHaveBeenCalledWith(JSON.stringify({
      type: 'terminal_error',
      error: 'parser failed',
      fallback: true,
    }));
  });
});

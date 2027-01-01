/**
 * What an opened pane shows while its reads keep failing (Issue #5023).
 *
 * The two hooks are replaced by their return values (`readFailing` among them)
 * and the screens around them are the real ones: the PC split (terminal and
 * chat surface, History column shown or not), the phone's terminal tab, and —
 * to hold that it does not change — a `/sessions` tile.
 *
 * The dictionary is the real one, so the words are the words on screen. The
 * terminal surface is read in Japanese and the chat surface in English.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react';
import type { ChatMessage } from '@/types/models';

const locale = vi.hoisted(() => ({ current: 'ja' }));
vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock(() => locale.current);
});

vi.mock('next/navigation', () => ({
  usePathname: () => '/worktrees/wt-5023',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));

const { paneMock, historyMock } = vi.hoisted(() => ({ paneMock: vi.fn(), historyMock: vi.fn() }));
vi.mock('@/hooks/useTerminalPanePolling', () => ({ useTerminalPanePolling: paneMock }));
vi.mock('@/hooks/useSplitMessages', () => ({ useSplitMessages: historyMock }));

vi.mock('@/hooks/useSlashCommands', () => ({
  useSlashCommands: () => ({
    groups: [], filteredGroups: [], allCommands: [], loading: false,
    error: null, filter: '', setFilter: vi.fn(), refresh: vi.fn(),
  }),
}));
const composer = vi.hoisted(() => ({ props: {} as Record<string, unknown> }));
vi.mock('@/components/worktree/MessageInput', () => ({
  MessageInput: (props: Record<string, unknown>) => {
    composer.props = props;
    return <div data-testid="message-input" />;
  },
}));
vi.mock('@/components/worktree/AutoYesToggle', () => ({ AutoYesToggle: () => null }));
vi.mock('@/components/roles/SplitRoleStatus', () => ({ SplitRoleStatus: () => null }));

import { TerminalSplitPaneContent } from '@/components/worktree/TerminalSplitPaneContent';
import { MobileTerminalTab } from '@/components/worktree/MobileTerminalTab';
import { SessionTile } from '@/components/sessions/SessionTile';
import { HistoryPane } from '@/components/worktree/HistoryPane';
import { ChatTranscript } from '@/components/worktree/ChatTranscript';
import {
  WorktreeChatSendProvider,
  useChatOptimisticSend,
  type ChatOptimisticSendFn,
} from '@/contexts/WorktreeChatSendContext';
import {
  getMobileSurfaceModeStorageKey,
  getSplitSurfaceModeStorageKey,
} from '@/config/surface-mode-config';
import { HISTORY_VISIBLE_STORAGE_KEY } from '@/hooks/useHistoryPaneState';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';
import type { Worktree } from '@/types/models';

const WORKTREE_ID = 'wt-5023';
const ROW_TEXT = 'saved row 5023';

const NOTICE = 'pane-read-retry-notice';
const UNREADABLE_NOTICE = 'terminal-unreadable-notice';

const WORDS = {
  ja: {
    screen: 'いまの画面を読み込めません。自動で試し直しています',
    history: '会話の履歴を読み込めません。自動で試し直しています',
    both: 'いまの画面と会話の履歴を読み込めません。自動で試し直しています',
    unreadable: 'tmux が答えないため、画面をまだ読めていません',
    loading: '読込中...',
    ended: 'セッションは終了しています。送信すると新しいセッションが起動します。',
    noHistory: 'メッセージはまだありません',
  },
  en: {
    screen: "Can't load the current screen. Retrying automatically.",
    history: "Can't load the conversation history. Retrying automatically.",
    both: "Can't load the current screen or the conversation history. Retrying automatically.",
  },
} as const;

/** The words of the built dictionaries for what this Issue does not add. */
function word(key: 'loading' | 'ended' | 'noHistory' | 'unreadable'): string {
  if (locale.current === 'ja') return WORDS.ja[key];
  const dictionary = {
    loading: ['worktree', 'terminal', 'loading'],
    ended: ['worktree', 'terminal', 'sessionEnded'],
    noHistory: ['worktree', 'history', 'empty'],
    unreadable: ['common', 'heldStatus', 'screenNeverRead'],
  } as const;
  const [namespace, section, name] = dictionary[key];
  return (EN[namespace] as Record<string, Record<string, string>>)[section][name];
}

import commonEn from '../../../../locales/en/common.json';
import worktreeEn from '../../../../locales/en/worktree.json';
const EN: Record<'common' | 'worktree', unknown> = { common: commonEn, worktree: worktreeEn };

// ---------------------------------------------------------------- the terminal

interface TerminalCase {
  name: string;
  attaching: boolean;
  isRunning: boolean;
  output: string;
  unreadable: boolean;
  failing: boolean;
}

const TERMINALS: TerminalCase[] = [
  { name: '読めた', attaching: false, isRunning: true, output: 'a screen', unreadable: false, failing: false },
  { name: '開いた直後に失敗', attaching: true, isRunning: false, output: '', unreadable: false, failing: true },
  { name: '前の画面を持って失敗', attaching: false, isRunning: true, output: 'a screen', unreadable: false, failing: true },
  { name: '503 の印', attaching: true, isRunning: false, output: '', unreadable: true, failing: false },
  { name: '503 の印＋失敗', attaching: true, isRunning: false, output: '', unreadable: true, failing: true },
];
const [READ] = TERMINALS;

// ---------------------------------------------------------------- the history

interface HistoryCase {
  name: string;
  isLoading: boolean;
  rows: boolean;
  failing: boolean;
}

const HISTORIES: HistoryCase[] = [
  { name: '読めた', isLoading: false, rows: true, failing: false },
  { name: '骨組みで失敗', isLoading: true, rows: false, failing: true },
  { name: '空で失敗', isLoading: false, rows: false, failing: true },
  { name: '行を持って失敗', isLoading: false, rows: true, failing: true },
];

const row: ChatMessage = {
  id: 'm1',
  worktreeId: WORKTREE_ID,
  role: 'user',
  content: ROW_TEXT,
  timestamp: new Date('2027-01-02T09:00:00.000Z'),
  messageType: 'normal',
  archived: false,
  cliToolId: 'claude',
};

function paneValue(terminal: TerminalCase, extra: Record<string, unknown> = {}) {
  return {
    terminal: {
      output: terminal.output,
      realtimeSnippet: terminal.output,
      isRunning: terminal.isRunning,
      isThinking: false,
      sessionStatus: terminal.isRunning ? 'ready' : '',
      isSelectionListActive: false,
      isPagerActive: false,
      isDismissablePanelActive: false,
      isUnclassifiedActive: false,
      composerText: '',
      agentMode: 'unknown',
      startingSince: null,
      attaching: terminal.attaching,
      autoScroll: true,
      ...extra,
    },
    prompt: { visible: false, data: null, messageId: null, answering: false },
    screenUnreadable: terminal.unreadable ? { lastReadAt: null } : null,
    readFailing: terminal.failing,
    agentSession: { session: null, context: null, diff: null },
    setAutoScroll: vi.fn(),
    setPromptAnswering: vi.fn(),
    clearPrompt: vi.fn(),
    refresh: vi.fn(() => Promise.resolve()),
  };
}

function showPane(terminal: TerminalCase, extra: Record<string, unknown> = {}): void {
  paneMock.mockReturnValue(paneValue(terminal, extra));
}

function historyValue(history: HistoryCase) {
  return {
    messages: history.rows ? [row] : [],
    isLoading: history.isLoading,
    readFailing: history.failing,
    refresh: vi.fn(() => Promise.resolve()),
  };
}

function showHistory(history: HistoryCase): void {
  historyMock.mockReturnValue(historyValue(history));
}

/**
 * A hook's return value that a case can change under a mounted screen, as the
 * real hook does: by state, so that the `memo`ised parts around it are drawn
 * again only for what changed. What is not named in the change stays the same
 * object.
 */
function live<T extends object>(
  mock: typeof paneMock,
  first: T,
): (change: Partial<T>) => void {
  const listeners = new Set<() => void>();
  let value = first;
  mock.mockImplementation(() => {
    const [, setVersion] = React.useState(0);
    React.useEffect(() => {
      const listener = () => setVersion((version) => version + 1);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }, []);
    return value;
  });
  return (change) => {
    value = { ...value, ...change };
    act(() => listeners.forEach((listener) => listener()));
  };
}

// ---------------------------------------------------------------- the screens

type Face = 'terminal' | 'chat';
const FACES: Face[] = ['terminal', 'chat'];
const COLUMNS = ['開', '閉'] as const;

function split(extra: { onRequestSessionEnd?: () => void } = {}) {
  return (
    <TerminalSplitPaneContent
      {...extra}
      worktreeId={WORKTREE_ID}
      splitIndex={0}
      cliToolId="claude"
      availableInstances={[{ id: 'claude', cliTool: 'claude', alias: 'claude', order: 0 }]}
      onInstanceChange={() => {}}
      onFocus={() => {}}
      autoYes={{ onToggle: async () => {} }}
    />
  );
}

function renderPc(face: Face, column: (typeof COLUMNS)[number]) {
  locale.current = face === 'terminal' ? 'ja' : 'en';
  window.localStorage.setItem(HISTORY_VISIBLE_STORAGE_KEY, column === '開' ? 'true' : 'false');
  window.localStorage.setItem(getSplitSurfaceModeStorageKey(WORKTREE_ID, 0), face);
  return render(split());
}

function phone() {
  return <MobileTerminalTab worktreeId={WORKTREE_ID} cliToolId="claude" />;
}

function renderPhone(face: Face) {
  locale.current = face === 'terminal' ? 'ja' : 'en';
  window.localStorage.setItem(getMobileSurfaceModeStorageKey(WORKTREE_ID), face);
  return render(phone());
}

// ---------------------------------------------------------------- what is seen

type RowKind = 'screen' | 'history' | 'both' | 'unreadable' | null;

/** At most one line: the #5036 one when its mark is up, else named for what fails. */
function lineFor(terminal: TerminalCase, historyFails: boolean): RowKind {
  if (terminal.unreadable) return 'unreadable';
  if (terminal.failing && historyFails) return 'both';
  if (terminal.failing) return 'screen';
  return historyFails ? 'history' : null;
}

function expectLine(kind: RowKind): void {
  const retry = screen.queryAllByTestId(NOTICE);
  const unreadable = screen.queryAllByTestId(UNREADABLE_NOTICE);
  expect(retry.length + unreadable.length).toBe(kind === null ? 0 : 1);
  if (kind === null) return;
  if (kind === 'unreadable') {
    expect(unreadable.map((el) => el.textContent)).toStrictEqual([word('unreadable')]);
    return;
  }
  const words = WORDS[locale.current as 'ja' | 'en'][kind];
  expect(retry.map((el) => el.textContent)).toStrictEqual([words]);
  expect(retry[0].getAttribute('role')).toBe('status');
}

interface Seen {
  attaching: number;
  loading: number;
  columnSkeleton: number;
  chatSkeleton: number;
  columnEmpty: number;
  chatEmpty: number;
  ended: number;
}

function seen(): Seen {
  return {
    attaching: screen.queryAllByTestId('terminal-attach-skeleton-0').length,
    loading: screen.queryAllByText(word('loading')).length,
    columnSkeleton: screen.queryAllByTestId('loading-indicator').length,
    chatSkeleton: screen.queryAllByTestId('chat-transcript-loading').length,
    // In English the two empty states have the same words: tell them apart by place.
    columnEmpty: screen
      .queryAllByText(word('noHistory'))
      .filter((el) => el.closest('[data-testid="chat-transcript-empty"]') === null).length,
    chatEmpty: screen.queryAllByTestId('chat-transcript-empty').length,
    ended: screen.queryAllByText(word('ended')).length,
  };
}

const NOTHING: Seen = {
  attaching: 0,
  loading: 0,
  columnSkeleton: 0,
  chatSkeleton: 0,
  columnEmpty: 0,
  chatEmpty: 0,
  ended: 0,
};

beforeAll(() => installRadixJsdomPolyfills());

beforeEach(() => {
  window.localStorage.clear();
  locale.current = 'ja';
  paneMock.mockReset();
  historyMock.mockReset();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  global.fetch = vi.fn(() =>
    Promise.resolve({ ok: true, json: async () => ({}) }),
  ) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

// ---------------------------------------------------------------- T6

const T6 = FACES.flatMap((face) =>
  COLUMNS.flatMap((column) =>
    TERMINALS.flatMap((terminal) =>
      HISTORIES.map((history) => ({
        title: `面 ${face} / 履歴の列 ${column} / 端末 ${terminal.name} / 会話 ${history.name}`,
        face,
        column,
        terminal,
        history,
      })),
    ),
  ),
);

describe('T6: PC の見せ方', () => {
  it('T6: 表は 80 行', () => {
    expect(T6).toHaveLength(80);
  });

  it.each(T6)('T6: $title', ({ face, column, terminal, history }) => {
    showPane(terminal);
    showHistory(history);

    renderPc(face, column);

    const historyShown = column === '開' || face === 'chat';
    expectLine(lineFor(terminal, history.failing && historyShown));
    expect(seen()).toStrictEqual({
      ...NOTHING,
      attaching: terminal.attaching && !terminal.failing ? 1 : 0,
      loading: face === 'terminal' && terminal.attaching && !terminal.failing ? 1 : 0,
    });
    // A row that is held stays on screen.
    expect(screen.queryAllByText(ROW_TEXT).length > 0).toBe(history.rows && historyShown);
  });
});

// ---------------------------------------------------------------- T7

const T7 = [
  ...TERMINALS.map((terminal) => ({
    title: `端末の面 / 端末 ${terminal.name}`,
    face: 'terminal' as Face,
    terminal,
    history: HISTORIES[3],
  })),
  ...TERMINALS.flatMap((terminal) =>
    HISTORIES.map((history) => ({
      title: `会話の面 / 端末 ${terminal.name} / 会話 ${history.name}`,
      face: 'chat' as Face,
      terminal,
      history,
    })),
  ),
];

describe('T7: スマホの見せ方', () => {
  it('T7: 表は 25 行', () => {
    expect(T7).toHaveLength(25);
  });

  it.each(T7)('T7: $title', ({ face, terminal, history }) => {
    showPane(terminal);
    showHistory(history);

    renderPhone(face);

    expectLine(lineFor(terminal, history.failing && face === 'chat'));
    expect(seen()).toStrictEqual(NOTHING);
    expect(screen.queryAllByText(ROW_TEXT).length > 0).toBe(history.rows && face === 'chat');
  });
});

// ---------------------------------------------------------------- T7b

describe('T7b: スマホで会話の面から端末の面へ替える', () => {
  it('T7b: 会話の印が出ている時に端末の面へ替えると、行が消える', () => {
    showPane(READ);
    showHistory(HISTORIES[1]);
    renderPhone('chat');
    expectLine('history');

    fireEvent.click(screen.getByTestId('mobile-surface-mode-terminal'));

    expect(screen.queryByTestId('mobile-chat-surface')).toBeNull();
    expectLine(null);
  });
});

// ---------------------------------------------------------------- T8

const NOT_YET = [
  {
    name: '開いた直後',
    terminal: { ...TERMINALS[1], failing: false },
    history: { ...HISTORIES[1], failing: false },
  },
  { name: '骨組み', terminal: READ, history: { ...HISTORIES[1], failing: false } },
  { name: '空', terminal: READ, history: { ...HISTORIES[2], failing: false } },
];

describe('T8: 失敗が 3 回に届かない時（今の表示と同じ）', () => {
  describe.each(NOT_YET)('T8: $name', ({ terminal, history }) => {
    const opening = terminal.attaching ? 1 : 0;
    const skeleton = history.isLoading ? 1 : 0;
    const empty = history.isLoading ? 0 : 1;

    it('PC の端末の面', () => {
      showPane(terminal);
      showHistory(history);

      renderPc('terminal', '開');

      expectLine(null);
      expect(seen()).toStrictEqual({
        ...NOTHING,
        attaching: opening,
        loading: opening,
        columnSkeleton: skeleton,
        columnEmpty: empty,
      });
    });

    it('PC の会話の面', () => {
      showPane(terminal);
      showHistory(history);

      renderPc('chat', '開');

      expectLine(null);
      expect(seen()).toStrictEqual({
        ...NOTHING,
        attaching: opening,
        columnSkeleton: skeleton,
        chatSkeleton: skeleton,
        columnEmpty: empty,
        chatEmpty: empty,
      });
    });

    it('スマホの端末の面', () => {
      showPane(terminal);
      showHistory(history);

      renderPhone('terminal');

      expectLine(null);
      expect(seen()).toStrictEqual(NOTHING);
    });

    it('スマホの会話の面', () => {
      showPane(terminal);
      showHistory(history);

      renderPhone('chat');

      expectLine(null);
      expect(seen()).toStrictEqual({ ...NOTHING, chatSkeleton: skeleton, chatEmpty: empty });
    });
  });
});

// ---------------------------------------------------------------- one more row

describe('行が #5036 の行に替わる時', () => {
  /** The last row follows the end of the box: jsdom has no layout, so heights are given. */
  function giveHeight(log: HTMLElement): void {
    Object.defineProperty(log, 'scrollHeight', { configurable: true, value: 900 });
    log.scrollTop = 0;
  }

  it('PC でもスマホでも、末尾を追っている端末は末尾へ合わせ直す', () => {
    const screenFails = TERMINALS[2];
    const becomesUnreadable = { ...TERMINALS[2], unreadable: true, failing: false };
    showHistory(HISTORIES[0]);

    for (const [renderAt, tree] of [
      [() => renderPc('terminal', '閉'), split],
      [() => renderPhone('terminal'), phone],
    ] as const) {
      showPane(screenFails);
      const view = renderAt();
      expectLine('screen');
      const log = view.container.querySelector<HTMLElement>('[role="log"]')!;
      giveHeight(log);

      // The same screen, so nothing but the change of line can move the box.
      showPane(becomesUnreadable);
      // A prop that differs: the phone's tab is `memo`ised, and the same props draw nothing.
      view.rerender(React.cloneElement(tree(), { branchName: 'main' }));

      expect(screen.queryAllByTestId(UNREADABLE_NOTICE)).toHaveLength(1);
      expect(log.scrollTop).toBe(900);
      view.unmount();
      window.localStorage.clear();
    }
  });
});

// ---------------------------------------------------------------- T10

describe('T10: 終わったセッションは、読めた行が「前のセッション」に折りたたまれる', () => {
  /** The pane read its screen and there is no session: `attaching` and `isRunning` both false. */
  const ended: TerminalCase = { ...READ, isRunning: false, output: '' };

  /**
   * A history the case can change under a mounted screen: the surfaces are
   * `memo`ised, so a new return value alone would not draw them again.
   */
  function liveHistory(first: HistoryCase): (next: HistoryCase) => void {
    const listeners = new Set<() => void>();
    const valueOf = (history: HistoryCase) => ({
      messages: history.rows ? [row] : [],
      isLoading: history.isLoading,
      readFailing: history.failing,
      refresh: vi.fn(() => Promise.resolve()),
    });
    let value = valueOf(first);
    historyMock.mockImplementation(() => {
      const [, setVersion] = React.useState(0);
      React.useEffect(() => {
        const listener = () => setVersion((version) => version + 1);
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      }, []);
      return value;
    });
    return (next) => {
      value = valueOf(next);
      act(() => listeners.forEach((listener) => listener()));
    };
  }

  it.each([
    ['PC の会話の面', () => renderPc('chat', '閉')],
    ['スマホの会話の面', () => renderPhone('chat')],
  ] as const)('T10: %s / 骨組みで失敗 → 読めた', (_name, renderAt) => {
    showPane(ended);
    const change = liveHistory(HISTORIES[1]);
    renderAt();
    expectLine('history');
    expect(screen.queryAllByTestId('chat-transcript-loading')).toHaveLength(0);

    change(HISTORIES[0]);

    expectLine(null);
    expect(screen.queryAllByTestId('chat-session-ended-banner')).toHaveLength(1);
    expect(screen.queryAllByTestId('chat-previous-session-toggle')).toHaveLength(1);
    expect(screen.queryAllByText(ROW_TEXT)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- T9

describe('T9: Sessions のタイルは印が在っても今の表示のまま', () => {
  const worktree = {
    id: WORKTREE_ID,
    name: 'feature/test',
    branch: 'feature/5023',
    path: '/path/to/wt',
    repositoryPath: '/path/to/repo',
    repositoryName: 'MyRepo',
    selectedAgents: ['claude'],
  } as unknown as Worktree;
  const opening = TERMINALS[1];
  const skeleton = HISTORIES[1];

  it('T9: 端末', () => {
    window.localStorage.setItem(`commandmate.sessions.tileSurfaceMode-${WORKTREE_ID}`, 'terminal');
    showPane(opening);
    showHistory(skeleton);

    render(<SessionTile worktree={worktree} enabled />);

    expectLine(null);
    expect(screen.queryAllByText(word('loading'))).toHaveLength(1);
    expect(screen.queryAllByTestId('loading-indicator')).toHaveLength(1);
  });

  it('T9: 会話', () => {
    showPane(opening);
    showHistory(skeleton);

    render(<SessionTile worktree={worktree} enabled />);

    expectLine(null);
    expect(screen.queryAllByTestId('chat-transcript-loading')).toHaveLength(1);
  });
});

// ============================================================================
// C1-C14: one case for each sentence the tables above do not hold
// ============================================================================

const [, OPENING, HELD_SCREEN, UNREAD] = TERMINALS;
const [, SKELETON, EMPTY, HELD_ROWS] = HISTORIES;
const READ_HISTORY = HISTORIES[0];
const NOT_FAILING = { failing: false } as const;
const UNREAD_MARK = { screenUnreadable: { lastReadAt: null } };

/** The four screens an opened pane has: PC and phone, terminal and chat surface. */
const SCREENS = [
  { name: 'PC の端末の面', face: 'terminal' as Face, pc: true, render: () => renderPc('terminal', '開') },
  { name: 'PC の会話の面', face: 'chat' as Face, pc: true, render: () => renderPc('chat', '閉') },
  { name: 'スマホの端末の面', face: 'terminal' as Face, pc: false, render: () => renderPhone('terminal') },
  { name: 'スマホの会話の面', face: 'chat' as Face, pc: false, render: () => renderPhone('chat') },
];

/** Where the one line sits, as the two screens place it. */
function expectPlace(pc: boolean, notice: HTMLElement): void {
  if (pc) {
    expect(screen.getByTestId('split-footer-0').firstElementChild).toBe(notice);
    return;
  }
  expect(screen.getByTestId('mobile-terminal-region').nextElementSibling).toBe(notice.parentElement);
}

describe('C1・C2: 置き場と見た目は #5036 の行と同じ', () => {
  it.each(SCREENS)('C1: $name / 行は #5036 の行と同じ所', ({ pc, render: renderAt }) => {
    showHistory(HELD_ROWS);

    showPane(HELD_SCREEN);
    const failing = renderAt();
    expectPlace(pc, screen.getByTestId(NOTICE));
    failing.unmount();

    showPane(UNREAD);
    renderAt();
    expectPlace(pc, screen.getByTestId(UNREADABLE_NOTICE));
  });

  it.each(SCREENS)('C2: $name / 見た目は #5036 の行と同じ', ({ pc, render: renderAt }) => {
    showHistory(HELD_ROWS);
    const look = (testId: string) => {
      const notice = screen.getByTestId(testId);
      return { line: notice.className, wrapper: pc ? '' : notice.parentElement!.className };
    };

    showPane(UNREAD);
    const unreadable = renderAt();
    const expected = look(UNREADABLE_NOTICE);
    unreadable.unmount();

    showPane(HELD_SCREEN);
    renderAt();
    expect(look(NOTICE)).toStrictEqual(expected);
  });
});

describe('C3: 端末だけの印では、会話の骨組みと「まだ無い」は今のまま', () => {
  const CASES = [
    { name: '会話 = 読込中で失敗前', history: { ...SKELETON, ...NOT_FAILING }, skeleton: 1, empty: 0 },
    { name: '会話 = 空で失敗前', history: { ...EMPTY, ...NOT_FAILING }, skeleton: 0, empty: 1 },
  ];

  describe.each(CASES)('C3: $name', ({ history, skeleton, empty }) => {
    beforeEach(() => {
      showPane(OPENING);
      showHistory(history);
    });

    it('PC の端末の面', () => {
      renderPc('terminal', '開');

      expectLine('screen');
      expect(seen()).toStrictEqual({ ...NOTHING, columnSkeleton: skeleton, columnEmpty: empty });
    });

    it('PC の会話の面', () => {
      renderPc('chat', '開');

      expectLine('screen');
      expect(seen()).toStrictEqual({
        ...NOTHING,
        columnSkeleton: skeleton,
        chatSkeleton: skeleton,
        columnEmpty: empty,
        chatEmpty: empty,
      });
    });

    it('スマホの会話の面', () => {
      renderPhone('chat');

      expectLine('screen');
      expect(seen()).toStrictEqual({ ...NOTHING, chatSkeleton: skeleton, chatEmpty: empty });
    });
  });
});

describe('C4: 描いた後で印が出た・消えた・替わった時', () => {
  const notYet = () => ({
    pane: live(paneMock, paneValue({ ...OPENING, ...NOT_FAILING })),
    history: live(historyMock, historyValue({ ...SKELETON, ...NOT_FAILING })),
  });

  it.each(['terminal', 'chat'] as Face[])('C4: PC / 面 %s', (face) => {
    const change = notYet();
    renderPc(face, '開');
    const terminalLoading = face === 'terminal' ? 1 : 0;
    const chatSkeleton = face === 'chat' ? 1 : 0;
    const before = { ...NOTHING, attaching: 1, loading: terminalLoading, columnSkeleton: 1, chatSkeleton };
    const now = (line: RowKind, over: Partial<Seen> = {}) => {
      expectLine(line);
      expect(seen()).toStrictEqual({ ...before, ...over });
    };
    now(null);

    change.pane({ readFailing: true });
    now('screen', { attaching: 0, loading: 0 });

    change.history({ readFailing: true });
    now('both', { attaching: 0, loading: 0, columnSkeleton: 0, chatSkeleton: 0 });

    change.pane({ readFailing: false });
    now('history', { columnSkeleton: 0, chatSkeleton: 0 });

    change.history({ readFailing: false });
    now(null);

    change.pane(UNREAD_MARK);
    now('unreadable');

    change.pane({ screenUnreadable: null });
    now(null);
  });

  it('C4: スマホの端末の面', () => {
    const change = notYet();
    renderPhone('terminal');
    const now = (line: RowKind) => {
      expectLine(line);
      expect(seen()).toStrictEqual(NOTHING);
    };
    now(null);

    change.pane({ readFailing: true });
    now('screen');

    change.pane({ readFailing: false });
    now(null);

    change.pane(UNREAD_MARK);
    now('unreadable');

    change.pane({ screenUnreadable: null });
    now(null);
  });

  it('C4: スマホの会話の面', () => {
    const change = notYet();
    renderPhone('chat');
    const now = (line: RowKind, chatSkeleton: number) => {
      expectLine(line);
      expect(seen()).toStrictEqual({ ...NOTHING, chatSkeleton });
    };
    now(null, 1);

    change.history({ readFailing: true });
    now('history', 0);

    change.pane({ readFailing: true });
    now('both', 0);

    change.history({ readFailing: false });
    now('screen', 1);

    change.pane({ readFailing: false });
    now(null, 1);

    change.pane(UNREAD_MARK);
    now('unreadable', 1);

    change.pane({ screenUnreadable: null });
    now(null, 1);
  });
});

describe('C5: 読込中の間は、末尾へ合わせない（今のまま）', () => {
  it('C5: 会話の印が出て行が描かれても、合わせるのは読込が終わってから', () => {
    const scrollTo = vi.spyOn(Element.prototype, 'scrollTo');
    const transcript = (isLoading: boolean) => (
      <ChatTranscript
        messages={[row]}
        worktreeId={WORKTREE_ID}
        cliToolId="claude"
        isLoading={isLoading}
        historyReadFailing
        onFilePathClick={() => {}}
      />
    );

    // A move to a row says how to scroll; the virtualizer's own move on mount
    // does not.
    const movesToARow = () =>
      scrollTo.mock.calls.filter(
        ([options]) => (options as unknown as ScrollToOptions).behavior !== undefined,
      );

    const view = render(transcript(true));
    expect(screen.queryAllByText(ROW_TEXT)).toHaveLength(1);
    expect(movesToARow()).toHaveLength(0);

    view.rerender(transcript(false));
    expect(movesToARow().length).toBeGreaterThan(0);
  });
});

describe('C6: 読込中のまま行を持っていれば、今のまま出す', () => {
  it.each([
    ['PC の履歴の列', () => renderPc('terminal', '開')],
    ['PC の会話の面', () => renderPc('chat', '閉')],
    ['スマホの会話の面', () => renderPhone('chat')],
  ] as const)('C6: %s', (_name, renderAt) => {
    showPane(HELD_SCREEN);
    showHistory({ ...SKELETON, rows: true });

    renderAt();

    expect(screen.queryAllByText(ROW_TEXT).length).toBeGreaterThan(0);
    expect(seen()).toStrictEqual(NOTHING);
  });
});

describe('C7: 送ったばかりの 1 行は、今のまま出す', () => {
  const SENT = 'just sent 5023';
  const TARGET = { cliToolId: 'claude' as const };

  /** The reply never comes: the row stays the one that was just sent. */
  beforeEach(() => {
    global.fetch = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    showPane(HELD_SCREEN);
    showHistory(SKELETON);
  });

  function send(through: ChatOptimisticSendFn): void {
    act(() => {
      through(SENT, TARGET);
    });
  }

  it.each([
    ['PC の履歴の列', () => renderPc('terminal', '開')],
    ['PC の会話の面', () => renderPc('chat', '閉')],
  ] as const)('C7: %s', (_name, renderAt) => {
    renderAt();
    expect(screen.queryAllByText(SENT)).toHaveLength(0);

    send(composer.props.onOptimisticSend as ChatOptimisticSendFn);

    expect(screen.queryAllByText(SENT).length).toBeGreaterThan(0);
    expectLine('both');
  });

  it('C7: スマホの会話の面', () => {
    let docked: ChatOptimisticSendFn | undefined;
    function Composer() {
      docked = useChatOptimisticSend(TARGET);
      return null;
    }
    locale.current = 'en';
    window.localStorage.setItem(getMobileSurfaceModeStorageKey(WORKTREE_ID), 'chat');
    render(
      <WorktreeChatSendProvider onInsertToComposer={() => {}}>
        <Composer />
        {phone()}
      </WorktreeChatSendProvider>,
    );
    expect(screen.queryAllByText(SENT)).toHaveLength(0);

    send(docked!);

    expect(screen.queryAllByText(SENT).length).toBeGreaterThan(0);
  });
});

describe('C8: 行を持っていて見える物が無い時は、今のまま「まだ無い」', () => {
  it('C8: 履歴の列（自分の行だけを出す時の、相手の 1 行）', () => {
    render(
      <HistoryPane
        messages={[{ ...row, role: 'assistant' }]}
        worktreeId={WORKTREE_ID}
        cliToolId="claude"
        onFilePathClick={() => {}}
        historyUserOnly
        historyReadFailing
      />,
    );

    expect(screen.queryAllByText(ROW_TEXT)).toHaveLength(0);
    expect(screen.queryAllByText(word('noHistory'))).toHaveLength(1);
  });

  it('C8: 会話の面（片付けた 1 行だけ）', () => {
    render(
      <ChatTranscript
        messages={[{ ...row, archived: true }]}
        worktreeId={WORKTREE_ID}
        cliToolId="claude"
        onFilePathClick={() => {}}
        historyReadFailing
      />,
    );

    expect(screen.queryAllByText(ROW_TEXT)).toHaveLength(0);
    expect(screen.queryAllByTestId('chat-transcript-empty')).toHaveLength(1);
  });
});

describe('C9: 前に読めた画面は、印が出ても今のまま', () => {
  it.each([
    ['PC の端末の面', () => renderPc('terminal', '開')],
    ['スマホの端末の面', () => renderPhone('terminal')],
  ] as const)('C9: %s', (_name, renderAt) => {
    const change = live(paneMock, paneValue({ ...HELD_SCREEN, ...NOT_FAILING }));
    showHistory(READ_HISTORY);
    const view = renderAt();
    const output = () => view.container.querySelector('[role="log"]')?.textContent ?? '';
    expect(output()).toContain('a screen');

    change({ readFailing: true });

    expectLine('screen');
    expect(output()).toContain('a screen');
  });
});

const QUESTION = { type: 'yes_no', question: 'Go 5023?', options: ['yes', 'no'], status: 'pending' };
const ASKING = { visible: true, data: QUESTION, messageId: null, answering: false };

describe('C10: 印が出ても、質問・ボタン・入力は変わらない', () => {
  const STATES: Array<{ name: string; change: Record<string, unknown> }> = [
    { name: '質問', change: { prompt: ASKING } },
    { name: '読めない質問', change: { prompt: { ...ASKING, data: null } } },
    { name: '選択一覧', change: { extra: { isSelectionListActive: true } } },
    { name: '読めない画面', change: { extra: { isUnclassifiedActive: true, sessionStatus: 'running' } } },
  ];

  /** What there is to read, press and type into. */
  function controls() {
    return {
      buttons: screen
        .queryAllByRole('button')
        .map((button) => [
          button.getAttribute('aria-label') ?? button.textContent,
          (button as HTMLButtonElement).disabled,
          button.getAttribute('aria-disabled'),
        ]),
      question: screen.queryAllByText(QUESTION.question).length,
      composer: screen.queryAllByTestId('message-input').length,
    };
  }

  describe.each(STATES)('C10: $name', ({ change }) => {
    it.each(SCREENS)('C10: $name', ({ render: renderAt }) => {
      const base = paneValue(HELD_SCREEN, change.extra as Record<string, unknown> | undefined);
      const first = {
        ...base,
        readFailing: false,
        ...(change.prompt ? { prompt: change.prompt as typeof base.prompt } : {}),
      };
      const pane = live(paneMock, first);
      const history = live(historyMock, historyValue({ ...HELD_ROWS, ...NOT_FAILING }));
      renderAt();
      const before = controls();

      pane({ readFailing: true });
      history({ readFailing: true });

      expect(screen.queryAllByTestId(NOTICE)).toHaveLength(1);
      expect(controls()).toStrictEqual(before);
    });
  });
});

describe('C11・C12・C13: 送る・答える・止めるは、印を読まない', () => {
  it.each(FACES)('C11: PC / 面 %s / 入力欄へ渡す物は同じ', (face) => {
    const pane = live(paneMock, paneValue({ ...HELD_SCREEN, ...NOT_FAILING }));
    const history = live(historyMock, historyValue({ ...HELD_ROWS, ...NOT_FAILING }));
    renderPc(face, '開');
    const mark = (readFailing: boolean) => {
      pane({ readFailing });
      history({ readFailing });
      expect(screen.queryAllByTestId(NOTICE)).toHaveLength(readFailing ? 1 : 0);
    };
    /** Values, and for an element what it was given: a function is only named. */
    const plain = (value: unknown): unknown => {
      if (typeof value === 'function') return 'function';
      if (React.isValidElement(value)) return plain(value.props);
      if (Array.isArray(value)) return value.map(plain);
      if (value === null || typeof value !== 'object') return value;
      return Object.fromEntries(Object.entries(value).map(([name, v]) => [name, plain(v)]));
    };
    // Once up and down first: the footer is drawn before the surface mode is
    // read back, and is not drawn again for that alone.
    mark(true);
    mark(false);
    const before = plain(composer.props);

    mark(true);

    expect(plain(composer.props)).toStrictEqual(before);
  });

  it.each(FACES)('C12: PC / 面 %s / 印が出ていても答えは送られる', async (face) => {
    const base = paneValue(HELD_SCREEN);
    paneMock.mockReturnValue({ ...base, prompt: ASKING });
    showHistory(HELD_ROWS);
    renderPc(face, '開');
    expect(screen.queryAllByTestId(NOTICE)).toHaveLength(1);

    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: /^(はい|Yes)/ })[0]);
    });

    const posted = vi.mocked(global.fetch).mock.calls.map(([url]) => String(url));
    expect(posted.filter((url) => url.endsWith('/prompt-response'))).toHaveLength(1);
  });

  it.each(FACES)('C13: PC / 面 %s / 印が出ていても終了は押せる', (face) => {
    const onRequestSessionEnd = vi.fn();
    showPane(HELD_SCREEN);
    showHistory(HELD_ROWS);
    locale.current = face === 'terminal' ? 'ja' : 'en';
    window.localStorage.setItem(getSplitSurfaceModeStorageKey(WORKTREE_ID, 0), face);
    render(split({ onRequestSessionEnd }));
    expect(screen.queryAllByTestId(NOTICE)).toHaveLength(1);

    fireEvent.click(screen.getByTestId('terminal-end-session-button-0'));

    expect(onRequestSessionEnd).toHaveBeenCalledTimes(1);
  });
});

describe('C14: 行が出る・消える・別の文や #5036 の行に替わる時も、末尾を追っていれば末尾へ合わせる', () => {
  type Step = {
    name: string;
    line: RowKind;
    pane?: Record<string, unknown>;
    history?: Record<string, unknown>;
  };
  const UNREAD_ON: Step = { name: '#5036 の行に替わる', line: 'unreadable', pane: UNREAD_MARK };
  const back = (line: RowKind): Step => ({
    name: '試し直しの行に戻る',
    line,
    pane: { screenUnreadable: null },
  });
  const SEQUENCES: Record<string, Step[]> = {
    'PC の端末の面': [
      { name: '出る', line: 'screen', pane: { readFailing: true } },
      { name: '別の文に替わる', line: 'both', history: { readFailing: true } },
      UNREAD_ON,
      back('both'),
      { name: '別の文に戻る', line: 'screen', history: { readFailing: false } },
      { name: '消える', line: null, pane: { readFailing: false } },
    ],
    'PC の会話の面': [
      { name: '出る', line: 'history', history: { readFailing: true } },
      { name: '別の文に替わる', line: 'both', pane: { readFailing: true } },
      UNREAD_ON,
      back('both'),
      { name: '別の文に戻る', line: 'history', pane: { readFailing: false } },
      { name: '消える', line: null, history: { readFailing: false } },
    ],
    'スマホの端末の面': [
      { name: '出る', line: 'screen', pane: { readFailing: true } },
      UNREAD_ON,
      back('screen'),
      { name: '消える', line: null, pane: { readFailing: false } },
    ],
    'スマホの会話の面': [
      { name: '出る', line: 'history', history: { readFailing: true } },
      { name: '別の文に替わる', line: 'both', pane: { readFailing: true } },
      UNREAD_ON,
      back('both'),
      { name: '別の文に戻る', line: 'history', pane: { readFailing: false } },
      { name: '消える', line: null, history: { readFailing: false } },
    ],
  };

  it.each(SCREENS)('C14: $name', ({ name, face, render: renderAt }) => {
    const pane = live(paneMock, paneValue({ ...HELD_SCREEN, ...NOT_FAILING }));
    const history = live(historyMock, historyValue({ ...HELD_ROWS, ...NOT_FAILING }));
    const view = renderAt();
    // jsdom has no layout: 900 tall, 300 of it on screen. The chat transcript is
    // followed when it is at its end, the terminal when it says it follows.
    const box =
      face === 'chat'
        ? screen.getByTestId('chat-transcript-scroll-container')
        : view.container.querySelector<HTMLElement>('[role="log"]')!;
    Object.defineProperty(box, 'scrollHeight', { configurable: true, value: 900 });
    Object.defineProperty(box, 'clientHeight', { configurable: true, value: 300 });

    for (const step of SEQUENCES[name]) {
      box.scrollTop = face === 'chat' ? 600 : 0;
      if (step.pane) pane(step.pane);
      if (step.history) history(step.history);
      expectLine(step.line);
      expect({ step: step.name, scrollTop: box.scrollTop }).toStrictEqual({
        step: step.name,
        scrollTop: 900,
      });
    }
  });
});

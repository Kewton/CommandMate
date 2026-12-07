/**
 * Issue #4714 item 4 (i4): an answer with no reply, or a 409 `SEND_OPERATION_IN_PROGRESS`, is read as
 * "it may have arrived — look at the screen first", not "failed — try again". The table is
 * `./prompt-answer-reader-no-reply-4714.oracle.ts` (one `it` per reader × reply).
 *
 * The four readers, driven through their own screens:
 *  - R7a `useWorktreeDetailController.handlePromptRespond` — the phone's sheet, a dialog read off the
 *    screen (`/prompt-response`), rendered through `WorktreeDetailRefactored`;
 *  - R7b `WorktreeDetailRefactored.handleMobilePromptRespond` — the phone's sheet, an approval named
 *    by id (`/respond`);
 *  - R7c `TerminalSplitPaneContent.handlePromptRespond` — the PC split's `PromptPanel`;
 *  - R7d `PlanReviewControls.post` — Command Code's plan review, a comment submitted.
 *
 * The page's gate (`fetchForHandoffPage`) is the real one, wrapped: when a row says the gate refuses,
 * it rejects with the real `HandoffPageOperationRefusedError` before `fetch` (nothing leaves).
 *
 * Also here: S8, the static read that every reader's `catch` reads "no reply" through the one shared
 * function (checked on the repository, and on controls written under `os.tmpdir()`), and S9, the
 * guards' URL rule seeing a trailing `/`.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react';
import ts from 'typescript';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  buildStructuredPromptData,
  STRUCTURED_DECISION_OPTIONS,
  type StructuredPromptFacts,
} from '@/lib/session/structured-prompt';
import type { AgentInstance } from '@/lib/cli-tools/types';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';
import { jsonReply } from '../prompt-response-outcome-3292/cases';
import { isSendUrlText, routePostSitesIn, scannedFiles } from '../lib/send-outcome/send-post-sites-k1';
import {
  NO_REPLY_FUNCTION,
  READ_REPLY_FILES,
  READERS,
  REPLIES,
  TABLE,
  TRAILING_SLASH_SITE,
  type Observed,
  type ReaderSpec,
  type ReplyKind,
} from './prompt-answer-reader-no-reply-4714.oracle';

beforeAll(() => installRadixJsdomPolyfills());

const { useTerminalPanePollingMock, useSplitMessagesMock, showToast, gate } = vi.hoisted(() => ({
  useTerminalPanePollingMock: vi.fn(),
  useSplitMessagesMock: vi.fn(),
  showToast: vi.fn(),
  gate: { refuses: false },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), replace: vi.fn(), prefetch: vi.fn(),
  }),
  usePathname: () => '/worktrees/wt-4714',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => true, MOBILE_BREAKPOINT: 768 }));
vi.mock('@/contexts/SidebarContext', () => ({
  useSidebarContext: () => ({
    isOpen: true, width: 288, isMobileDrawerOpen: false,
    toggle: vi.fn(), setWidth: vi.fn(), openMobileDrawer: vi.fn(), closeMobileDrawer: vi.fn(),
  }),
  SidebarProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/hooks/useSlashCommands', () => ({
  useSlashCommands: () => ({
    groups: [], filteredGroups: [], allCommands: [], loading: false,
    error: null, filter: '', setFilter: vi.fn(), refresh: vi.fn(), isCatalogStale: false,
  }),
}));
vi.mock('@/hooks/useFileTabs', () => ({
  useFileTabs: () => [
    { tabs: [], activeIndex: null },
    {
      dispatch: vi.fn(), openFile: vi.fn().mockReturnValue('opened'), closeTab: vi.fn(), activateTab: vi.fn(),
      onFileRenamed: vi.fn(), onFileDeleted: vi.fn(), moveToFront: vi.fn(),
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
// The split's panel hands back whatever it was given (as `prompt-response-outcome-3292/pc-split`);
// the phone's sheet is the real `MobilePromptSheet`, not this.
vi.mock('@/components/worktree/PromptPanel', () => ({
  PromptPanel: ({ visible, onRespond }: { visible: boolean; onRespond: (answer: string) => Promise<void> }) =>
    visible ? <button type="button" data-testid="prompt-panel" onClick={() => { void onRespond('1'); }} /> : null,
}));
vi.mock('@/hooks/useTerminalPanePolling', () => ({
  useTerminalPanePolling: (...args: unknown[]) => useTerminalPanePollingMock(...args),
  UNCLASSIFIED_CONFIRMATION_COUNT: 2,
  UNCLASSIFIED_CONFIRMATION_DELAY_MS: 500,
}));
vi.mock('@/hooks/useSplitMessages', () => ({
  useSplitMessages: (...args: unknown[]) => useSplitMessagesMock(...args),
  SPLIT_MESSAGES_POLL_INTERVAL_MS: 5000,
}));
vi.mock('@/components/common/Toast', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useToast: () => ({ toasts: [], showToast, removeToast: vi.fn(), clearToasts: vi.fn() }),
  };
});
// The real gate, wrapped: a row that says the gate refuses gets its real refusal, before `fetch`.
vi.mock('@/lib/handoff/page-owner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff/page-owner')>();
  const registration = await import('@/lib/handoff/page-registration');
  return {
    ...actual,
    fetchForHandoffPage: (...args: Parameters<typeof actual.fetchForHandoffPage>) => {
      if (gate.refuses) return Promise.reject(new registration.HandoffPageOperationRefusedError());
      return actual.fetchForHandoffPage(...args);
    },
  };
});

import { WorktreeDetailRefactored } from '@/components/worktree/WorktreeDetailRefactored';
import { TerminalSplitPaneContent } from '@/components/worktree/TerminalSplitPaneContent';
import { PlanReviewControls } from '@/components/worktree/PlanReviewControls';

const WORKTREE_ID = 'wt-4714';
const DECISION_ID = 'per_4714probePermission0000000';
const COMMENT = 'tighten step 2';

const APPROVAL = buildStructuredPromptData(WORKTREE_ID, {
  source: 'notification',
  message: 'edit hello.txt',
  toolName: 'edit',
  decisionOptions: STRUCTURED_DECISION_OPTIONS,
  decisionId: DECISION_ID,
  patterns: ['*'],
} as StructuredPromptFacts);
const YES_NO = { type: 'yes_no', question: 'Overwrite hello.txt?', status: 'pending', options: ['yes', 'no'] };
const CHOICE = {
  type: 'multiple_choice',
  question: 'Do you want to proceed?',
  status: 'pending',
  options: [
    { number: 1, label: 'Yes', isDefault: true },
    { number: 2, label: 'No', isDefault: false },
  ],
};

const WORKTREE = {
  id: WORKTREE_ID,
  name: 'fix/4714',
  path: '/tmp/wt',
  repositoryPath: '/tmp/repo',
  repositoryName: 'CommandMate',
  selectedAgents: ['claude', 'codex'],
  agentInstances: [
    { id: 'claude', cliTool: 'claude', alias: 'Claude', order: 0 },
    { id: 'codex', cliTool: 'codex', alias: 'Codex', order: 1 },
  ],
  sessionStatusByCli: {
    claude: { isRunning: true, isWaitingForResponse: false, isProcessing: false },
    codex: { isRunning: true, isWaitingForResponse: false, isProcessing: false },
  },
};

const clearPrompt = vi.fn();
const refresh = vi.fn(() => Promise.resolve());
const setPromptAnswering = vi.fn();

function pane(promptVisible: boolean): Record<string, unknown> {
  return {
    terminal: {
      output: 'row 1\nrow 2', realtimeSnippet: 'row 2', isRunning: true, isThinking: false,
      sessionStatus: 'waiting', isSelectionListActive: false, isPagerActive: false,
      isDismissablePanelActive: false, isUnclassifiedActive: false, composerText: '', attaching: false,
      autoScroll: true,
    },
    prompt: promptVisible
      ? { visible: true, data: CHOICE, messageId: 'prompt-4714', answering: false }
      : { visible: false, data: null, messageId: null, answering: false },
    agentSession: { session: null, context: null, diff: null },
    setAutoScroll: vi.fn(),
    setPromptAnswering,
    clearPrompt,
    refresh,
  };
}

/** What the answer's POST gets (a row's reply), as `fetch` returns it. */
function replyFor(reply: ReplyKind): Promise<Response> {
  const spec = REPLIES[reply];
  if (spec.kind === 'reply') return Promise.resolve(jsonReply(spec.status, spec.body));
  return Promise.reject(new TypeError('Failed to fetch'));
}

function isAnswerPost(url: string, init?: RequestInit): boolean {
  return init?.method === 'POST' && (url.endsWith('/prompt-response') || url.endsWith('/respond'));
}

/** The toast said about the answer, as the oracle writes it. */
function toastNotice(): string | null {
  const call = showToast.mock.calls.find(
    ([message]) => typeof message === 'string' && message.startsWith('worktree.promptResponse.'),
  );
  return call ? `toast:${String(call[0]).replace(/^worktree\./, '')}:${String(call[1])}` : null;
}

/**
 * S6 (no resend of its own): how long after a press the POSTs are counted. Long past any retry a
 * reader could schedule with a timer — the clock is faked from the press on, so a resend delayed by
 * `setTimeout` lands inside this window rather than after the count.
 */
const NO_RESEND_WINDOW_MS = 10_000;

/** Press, then let {@link NO_RESEND_WINDOW_MS} pass on a faked clock (it still moves with real time). */
async function pressThenWaitOut(press: () => void): Promise<void> {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  press();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(NO_RESEND_WINDOW_MS);
  });
}

/** R7a / R7b: the phone's sheet in the detail screen. */
async function observePhone(reader: ReaderSpec, reply: ReplyKind): Promise<Observed> {
  useTerminalPanePollingMock.mockReturnValue(pane(false));
  let answered = false;
  const posted: string[] = [];
  vi.stubGlobal('fetch', vi.fn((input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (isAnswerPost(url, init)) {
      posted.push(url);
      answered = true;
      return replyFor(reply);
    }
    if (url.includes('/current-output')) {
      if (answered) return Promise.resolve(jsonReply(503, {}));
      return Promise.resolve(jsonReply(200, {
        isRunning: true, fullOutput: 'row 1\nrow 2', realtimeSnippet: 'row 2', thinking: false,
        sessionStatus: 'waiting', isSelectionListActive: false, isPagerActive: false,
        isUnclassifiedActive: false, isPromptWaiting: true,
        promptData: reader.route === 'respond' ? APPROVAL : YES_NO,
      }));
    }
    if (url.includes('/auto-yes')) {
      return Promise.resolve(jsonReply(200, { instances: { claude: { enabled: false, expiresAt: null } } }));
    }
    if (url.includes('/messages')) return Promise.resolve(jsonReply(200, []));
    if (url.includes('/tasks')) return Promise.resolve(jsonReply(200, { tasks: [] }));
    if (url.includes('/verify/runs')) return Promise.resolve(jsonReply(200, { runs: [] }));
    return Promise.resolve(jsonReply(200, WORKTREE));
  }));

  render(<WorktreeDetailRefactored worktreeId={WORKTREE_ID} />);
  await screen.findByTestId('mobile-more-actions-button');
  const button = reader.route === 'respond'
    ? await screen.findByTestId('mobile-structured-decision-option-1')
    : await screen.findByRole('button', { name: 'prompt.yes' });
  await waitFor(() => expect(button).toBeEnabled());

  gate.refuses = reply === 'gate-refused';
  await pressThenWaitOut(() => fireEvent.click(button));
  if (posted.length > 0) expect(posted[0]).toBe(`/api/worktrees/${WORKTREE_ID}/${reader.route}`);

  return {
    notice: toastNotice(),
    kept: screen.queryByTestId('mobile-prompt-sheet') !== null,
    posts: posted.length,
  };
}

/** R7c: the PC split's prompt panel. */
async function observeSplit(reader: ReaderSpec, reply: ReplyKind): Promise<Observed> {
  useTerminalPanePollingMock.mockReturnValue(pane(true));
  const posted: string[] = [];
  vi.stubGlobal('fetch', vi.fn((input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (isAnswerPost(url, init)) {
      posted.push(url);
      return replyFor(reply);
    }
    return new Promise(() => {});
  }));
  const claude: AgentInstance = { id: 'claude', cliTool: 'claude', alias: 'claude', order: 0 };
  render(
    <TerminalSplitPaneContent
      worktreeId={WORKTREE_ID}
      splitIndex={0}
      cliToolId="claude"
      availableInstances={[claude]}
      onInstanceChange={vi.fn()}
      onFocus={vi.fn()}
      autoYes={{ onToggle: vi.fn() }}
      history={{ showToast }}
    />,
  );
  const panel = await screen.findByTestId('prompt-panel');
  gate.refuses = reply === 'gate-refused';
  await pressThenWaitOut(() => fireEvent.click(panel));
  await waitFor(() => expect(setPromptAnswering).toHaveBeenLastCalledWith(false));
  if (posted.length > 0) expect(posted[0]).toBe(`/api/worktrees/${WORKTREE_ID}/${reader.route}`);
  return { notice: toastNotice(), kept: clearPrompt.mock.calls.length === 0, posts: posted.length };
}

/** R7d: the plan review controls, a comment submitted. */
async function observePlanReview(reader: ReaderSpec, reply: ReplyKind): Promise<Observed> {
  const posted: string[] = [];
  vi.stubGlobal('fetch', vi.fn((input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (isAnswerPost(url, init)) {
      posted.push(url);
      return replyFor(reply);
    }
    return new Promise(() => {});
  }));
  render(<PlanReviewControls worktreeId={WORKTREE_ID} cliToolId="command-code" />);
  fireEvent.change(screen.getByTestId('plan-review-comment-input'), { target: { value: COMMENT } });
  gate.refuses = reply === 'gate-refused';
  await pressThenWaitOut(() => fireEvent.click(screen.getByTestId('plan-review-submit')));
  await waitFor(() => expect(screen.getByTestId('plan-review-submit')).not.toBeDisabled());
  if (posted.length > 0) expect(posted[0]).toBe(`/api/worktrees/${WORKTREE_ID}/${reader.route}`);
  const error = screen.queryByTestId('plan-review-error');
  // The first line is the localized sentence (its key, under the global next-intl mock).
  const sentence = error?.querySelector('p')?.textContent ?? null;
  return {
    notice: sentence === null ? null : `inline:${sentence.replace(/^worktree\./, '')}`,
    kept: (screen.getByTestId('plan-review-comment-input') as HTMLTextAreaElement).value === COMMENT,
    posts: posted.length,
  };
}

function observe(reader: ReaderSpec, reply: ReplyKind): Promise<Observed> {
  if (reader.id === 'R7c') return observeSplit(reader, reply);
  if (reader.id === 'R7d') return observePlanReview(reader, reply);
  return observePhone(reader, reply);
}

describe('[#4714 i4] what each prompt answer reader says, per reply (the table)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, '', `/worktrees/${WORKTREE_ID}`);
    gate.refuses = false;
    showToast.mockClear();
    clearPrompt.mockClear();
    refresh.mockClear();
    setPromptAnswering.mockClear();
    useSplitMessagesMock.mockReturnValue({ messages: [], isLoading: false, refresh: vi.fn(() => Promise.resolve()) });
    // The readers log a request that got no reply; that line is not the result.
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    gate.refuses = false;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.history.replaceState({}, '', '/');
  });

  it.each(TABLE.map((row) => [row.reader.id, row.reply, row] as const))('%s × %s', async (_id, _reply, row) => {
    expect(await observe(row.reader, row.reply)).toEqual(row.expected);
  });
});

// ---------------------------------------------------------------------------------------------
// S8: every reader's `catch` reads "no reply" through the one shared function.

interface ReaderVerdict {
  ok: boolean;
  why: string[];
}

/** The files under `<base>/src` that call `readPromptResponseReply(`, and whether each reader's catch is right. */
function judgeReaders(base: string, expected: readonly { file: string; role: 'reader' | 'definition' }[]): ReaderVerdict {
  const why: string[] = [];
  const found = scannedFiles(base, ['src']).filter(({ text }) => /readPromptResponseReply\(/.test(text));
  if (found.length === 0) why.push('the scan found no file that reads a reply (empty scan)');
  const expectedFiles = new Set(expected.map((entry) => entry.file));
  for (const { file } of found) if (!expectedFiles.has(file)) why.push(`unlisted: ${file}`);
  for (const file of expectedFiles) if (!found.some((entry) => entry.file === file)) why.push(`missing: ${file}`);

  for (const { file, text } of found) {
    if (expected.find((entry) => entry.file === file)?.role !== 'reader') continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    let calls = 0;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'readPromptResponseReply') {
        calls += 1;
        let tryStatement: ts.TryStatement | undefined;
        for (let child: ts.Node = node, up = node.parent; up; child = up, up = up.parent) {
          if (ts.isTryStatement(up) && up.tryBlock === child) {
            tryStatement = up;
            break;
          }
        }
        let catches = false;
        const look = (inner: ts.Node): void => {
          if (ts.isCallExpression(inner) && inner.expression.getText(source) === NO_REPLY_FUNCTION) catches = true;
          ts.forEachChild(inner, look);
        };
        if (tryStatement?.catchClause) look(tryStatement.catchClause.block);
        if (!catches) why.push(`${file}: the catch around readPromptResponseReply( does not call ${NO_REPLY_FUNCTION}()`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (calls === 0) why.push(`${file}: no call of readPromptResponseReply(`);
  }
  return { ok: why.length === 0, why };
}

describe('[#4714 i4] S8: the readers read "no reply" through one function (static)', () => {
  let dir: string | null = null;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  function tree(files: Record<string, string>): string {
    dir = mkdtempSync(join(tmpdir(), 'reader-no-reply-4714-'));
    mkdirSync(join(dir, 'src'), { recursive: true });
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    return dir;
  }

  const READER_OK = [
    'async function handle() {',
    '  try { ({ outcome, partial } = await readPromptResponseReply(response)); }',
    `  catch (err) { if (isHandoffPageOperationRefused(err)) return; ({ outcome, partial } = ${NO_REPLY_FUNCTION}()); }`,
    '}',
  ].join('\n');
  const READER_FAILED = READER_OK.replace(`({ outcome, partial } = ${NO_REPLY_FUNCTION}());`, "outcome = 'failed';");
  const CONTROL_LIST = [{ file: 'src/a.tsx', role: 'reader' as const }];

  it('the repository: the four readers and the definition, each reader\'s catch calls the function', () => {
    const verdict = judgeReaders(process.cwd(), READ_REPLY_FILES);
    expect(verdict.why).toEqual([]);
    expect(READERS.map((reader) => reader.file)).toEqual([
      'src/hooks/useWorktreeDetailController.ts',
      'src/components/worktree/WorktreeDetailRefactored.tsx',
      'src/components/worktree/TerminalSplitPaneContent.tsx',
      'src/components/worktree/PlanReviewControls.tsx',
    ]);
  });

  it('(control, green) a reader whose catch calls the function', () => {
    expect(judgeReaders(tree({ 'src/a.tsx': READER_OK }), CONTROL_LIST)).toEqual({ ok: true, why: [] });
  });

  it('(control, red) a reader whose catch still says failed', () => {
    const verdict = judgeReaders(tree({ 'src/a.tsx': READER_FAILED }), CONTROL_LIST);
    expect(verdict.ok).toBe(false);
    expect(verdict.why).toEqual([`src/a.tsx: the catch around readPromptResponseReply( does not call ${NO_REPLY_FUNCTION}()`]);
  });

  it('(control, red) a reader with no try around the read', () => {
    const verdict = judgeReaders(tree({ 'src/a.tsx': 'async function h() { await readPromptResponseReply(r); }' }), CONTROL_LIST);
    expect(verdict.ok).toBe(false);
  });

  it('(control, red) a reader the list does not name', () => {
    const verdict = judgeReaders(tree({ 'src/a.tsx': READER_OK, 'src/b.tsx': READER_OK }), CONTROL_LIST);
    expect(verdict.why).toEqual(['unlisted: src/b.tsx']);
  });

  it('(control, red) the scan is empty', () => {
    const verdict = judgeReaders(tree({ 'src/a.tsx': 'export const x = 1;' }), CONTROL_LIST);
    expect(verdict.ok).toBe(false);
    expect(verdict.why).toContain('the scan found no file that reads a reply (empty scan)');
  });
});

// ---------------------------------------------------------------------------------------------
// S9 (count G1): a URL with a trailing `/` is a site for the guards' scanner.

describe('[#4714 i4] S9: the guards\' URL rule sees a trailing slash', () => {
  it('positive: `…/prompt-response/` is a site (so unlisted, red, in the guard)', () => {
    expect(routePostSitesIn(TRAILING_SLASH_SITE.file, TRAILING_SLASH_SITE.text, ['prompt-response', 'respond'])).toEqual([
      {
        file: TRAILING_SLASH_SITE.file,
        fn: TRAILING_SLASH_SITE.fn,
        callee: TRAILING_SLASH_SITE.callee,
        route: TRAILING_SLASH_SITE.route,
      },
    ]);
  });

  it('positive: K1\'s `/send` sees a trailing slash too (`…/send/`), the same rule widened', () => {
    expect(isSendUrlText('/api/worktrees/${}/send/')).toBe(true);
    expect(isSendUrlText('/api/worktrees/${}/send/?x=1')).toBe(true);
    expect(isSendUrlText('/api/worktrees/${}/sender/')).toBe(false);
  });

  it('negative: a longer segment that ends in `/` is not one (`…/prompt-response-x/`)', () => {
    const text = TRAILING_SLASH_SITE.text.replace('/prompt-response/', '/prompt-response-x/');
    expect(routePostSitesIn(TRAILING_SLASH_SITE.file, text, ['prompt-response', 'respond'])).toEqual([]);
  });
});

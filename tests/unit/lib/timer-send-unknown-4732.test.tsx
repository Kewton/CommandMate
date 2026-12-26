/**
 * Issue #4732: a timer send whose delivery is unknown is recorded as `failed`
 * with `[delivery_unknown] ` at the head of the reason, and the list and the
 * detail say so; a send known not to have been sent stays as it was.
 *
 * Real: timer-manager, timer-db (in-memory DB through runMigrations), the send
 * fence, TimerPane, TimerDetailModal and the ja/en dictionaries. Fake:
 * sendUserMessage, child_process (tmux), fetch.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

const locale = vi.hoisted(() => ({ current: 'ja' as 'ja' | 'en' }));

vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock(() => locale.current);
});

const sendUserMessageMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/logger', () => ({
  createLogger: vi.fn(() => ({
    debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
    withContext: vi.fn().mockReturnThis(),
  })),
}));

vi.mock('child_process', async () => (await import('../guards/send-fence-process')).fakeChildProcess());

let db: Database.Database;
vi.mock('@/lib/db/db-instance', () => ({ getDbInstance: () => db }));
vi.mock('@/lib/session/send-user-message', () => ({
  sendUserMessage: (...args: unknown[]) => sendUserMessageMock(...args),
}));

import { runMigrations } from '@/lib/db/db-migrations';
import { createTimer, getTimerById, recoverStuckSendingTimers } from '@/lib/db/timer-db';
import { getActiveTimerCount, scheduleTimer, stopAllTimers } from '@/lib/timer-manager';
import { CLIToolManager } from '@/lib/cli-tools/manager';
import { resolveSessionName } from '@/lib/cli-tools/session-name';
import {
  currentSendRequestId,
  resetFenceForTests,
  SendTargetChangedError,
} from '@/lib/session/terminal-fence';
import {
  noteDispatchFailed,
  noteDispatchStart,
  noteInputStart,
  resetInstanceInputLocks,
} from '@/lib/session/instance-input-lock';
import { ownTicketState, readOwnSendTicket } from '@/lib/session/send-fence-outcome';
import { TimerPane } from '@/components/worktree/TimerPane';
import { ConfirmProvider } from '@/components/ui/ConfirmDialog';
import { defineTableTest } from '@tests/helpers/table-test';
import { addPane, resetWorld } from '../guards/send-fence-process';
import {
  ENDINGS,
  ENDING_LABELS,
  FENCES,
  FENCE_LABELS,
  NEW_MESSAGES,
  SCREEN_LANGS,
  SCREEN_LANG_LABELS,
  SCREEN_PLACES,
  SCREEN_PLACE_LABELS,
  SCREEN_ROWS,
  SCREEN_TABLE_ROW_IDS,
  SEND_FAILED_ERROR,
  TARGET_CHANGED_ERROR,
  THROWN_ERROR,
  TICKETS,
  TICKET_LABELS,
  screenTableOracle,
  timerTableOracle,
  type EndingId,
  type FenceId,
  type ScreenLang,
  type ScreenObservation,
  type ScreenPlace,
  type ScreenRowId,
  type TicketId,
  type TimerObservation,
} from './timer-send-unknown-4732.oracle';

const WT = 'wt-timer-4732';
const NOW = 1_700_000_000_000;
const originalUsageDeclaration = process.env.CM_ANTIGRAVITY_USAGE;
const originalInnerWidth = window.innerWidth;

function addClaudePane(): void {
  addPane(resolveSessionName('claude', WT, 'claude'), 'claude');
}

function createClaudeTimer(
  message = 'timer message',
  cliToolId = 'claude',
  instanceId = cliToolId,
): string {
  return createTimer(db, { worktreeId: WT, cliToolId, instanceId, message, delayMs: 0 }).id;
}

function applyTicketState(ticket: TicketId): void {
  switch (ticket) {
    case 'untouched':
      return;
    case 'body-started':
      noteInputStart();
      return;
    case 'dispatch-unknown':
      noteDispatchStart();
      return;
    case 'dispatch-not-sent':
      noteDispatchStart();
      noteDispatchFailed('not_sent');
      return;
    case 'earlier-dispatch-unknown':
      noteDispatchStart();
      noteDispatchStart();
      noteDispatchFailed('not_sent');
      return;
    case 'not-sent-then-body':
      noteDispatchStart();
      noteDispatchFailed('not_sent');
      noteInputStart();
      return;
    default:
      throw new Error(`test: unknown ticket ${String(ticket)}`);
  }
}

function installSendOutcome(ending: EndingId, ticket: TicketId, fence: FenceId): void {
  sendUserMessageMock.mockImplementation(async () => {
    applyTicketState(ticket);
    if (ending === 'result-not-ok') {
      if (fence === 'target-changed') {
        const own = readOwnSendTicket();
        if (own === null) throw new Error('test: no open send ticket');
        return {
          ok: false,
          stage: 'send',
          error: TARGET_CHANGED_ERROR,
          fence: {
            kind: 'target-changed',
            state: ownTicketState(own),
            order: 1,
            refusal: new SendTargetChangedError('tool-changed', own.requestId),
          },
        };
      }
      return { ok: false, stage: 'send', error: SEND_FAILED_ERROR };
    }
    if (fence === 'target-changed') {
      throw new SendTargetChangedError('tool-changed', currentSendRequestId() as string);
    }
    throw new Error(THROWN_ERROR);
  });
}

function observationOf(timerId: string): TimerObservation {
  const row = getTimerById(db, timerId);
  return {
    status: row ? row.status : null,
    error: row ? row.error : null,
    sentAtPresent: row ? row.sentAt !== null : false,
    sends: sendUserMessageMock.mock.calls.length,
  };
}

async function waitForTimerDone(timerId: string): Promise<void> {
  await vi.waitFor(
    () => {
      const row = getTimerById(db, timerId);
      if (
        getActiveTimerCount() > 0 ||
        row === undefined ||
        row.status === 'pending' ||
        row.status === 'sending'
      ) {
        throw new Error('timer still running');
      }
    },
    { timeout: 20_000, interval: 10 },
  );
}

async function waitForTimerLeft(): Promise<void> {
  await vi.waitFor(
    () => {
      if (getActiveTimerCount() > 0) throw new Error('timer still running');
    },
    { timeout: 20_000, interval: 10 },
  );
}

async function fireTimer(timerId: string): Promise<void> {
  scheduleTimer(timerId, WT, 0);
  await waitForTimerDone(timerId);
}

beforeEach(() => {
  stopAllTimers();
  resetFenceForTests();
  resetInstanceInputLocks();
  resetWorld();
  db = new Database(':memory:');
  runMigrations(db);
  db.prepare(
    `INSERT INTO worktrees (id, name, path, cli_tool_id, updated_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(WT, WT, `/tmp/${WT}`, 'claude', NOW);
  sendUserMessageMock.mockReset();
  delete process.env.CM_ANTIGRAVITY_USAGE;
  locale.current = 'ja';
  Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true, writable: true });
});

afterEach(() => {
  stopAllTimers();
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetFenceForTests();
  resetInstanceInputLocks();
  resetWorld();
  db.close();
  if (originalUsageDeclaration === undefined) {
    delete process.env.CM_ANTIGRAVITY_USAGE;
  } else {
    process.env.CM_ANTIGRAVITY_USAGE = originalUsageDeclaration;
  }
  locale.current = 'ja';
  Object.defineProperty(window, 'innerWidth', { value: originalInnerWidth, configurable: true, writable: true });
});

describe('[#4732] タイマーの記録', () => {
  defineTableTest<TimerObservation>({
    name: '送信の終わり方 × 送信の札 × 柵の分類 → 状態・理由・送信時刻・送信回数',
    axes: {
      ending: {
        values: ENDINGS,
        neutral: 'result-not-ok',
        label: (value) => ENDING_LABELS[value as EndingId],
      },
      ticket: {
        values: TICKETS,
        neutral: 'untouched',
        label: (value) => TICKET_LABELS[value as TicketId],
        alike: [
          {
            value: 'dispatch-not-sent',
            reason:
              'dispatch が not_sent で片付いた札は、手付かずと同じく「送っていない」と読む（どちらも届いたか不明にしない）',
          },
        ],
      },
      fence: {
        values: FENCES,
        neutral: 'none',
        label: (value) => FENCE_LABELS[value as FenceId],
      },
    },
    oracle: timerTableOracle,
    run: async (row) => {
      addClaudePane();
      installSendOutcome(row.ending as EndingId, row.ticket as TicketId, row.fence as FenceId);
      const timerId = createClaudeTimer();
      await fireTimer(timerId);
      return observationOf(timerId);
    },
  });
});

describe('[#4732] 足す行: 1 つの timer の記録と復旧', () => {
  it('対照: 札が開く前に isRunning が投げる: 札は無く、理由は投げた文のまま (send 0 回)', async () => {
    const tool = CLIToolManager.getInstance().getTool('claude');
    const spy = vi.spyOn(tool, 'isRunning').mockRejectedValueOnce(new Error('isRunning failed'));
    try {
      const timerId = createClaudeTimer();
      await fireTimer(timerId);
      expect(observationOf(timerId)).toStrictEqual({
        status: 'failed',
        error: 'isRunning failed',
        sentAtPresent: false,
        sends: 0,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('本文を始めて成功した後、sent への更新が投げる: 届いたか不明として記録する', async () => {
    addClaudePane();
    db.exec(
      `CREATE TRIGGER fail_sent_update BEFORE UPDATE OF status ON timer_messages
       WHEN NEW.status = 'sent'
       BEGIN SELECT RAISE(ABORT, 'sent write failed'); END;`,
    );
    try {
      sendUserMessageMock.mockImplementation(async () => {
        noteInputStart();
        return { ok: true, message: { id: 'm1' } };
      });
      const timerId = createClaudeTimer();
      await fireTimer(timerId);
      expect(observationOf(timerId)).toStrictEqual({
        status: 'failed',
        error: '[delivery_unknown] sent write failed',
        sentAtPresent: false,
        sends: 1,
      });
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_sent_update');
    }
  });

  it('本文を始めて !result.ok、失敗の更新だけが投げる: DB の文に印が付く', async () => {
    addClaudePane();
    // Match the first failure write both before the fix (`[send] send failed`) and
    // after it (`[delivery_unknown] [send] send failed`); the catch's own DB error does not match.
    db.exec(
      `CREATE TRIGGER fail_failed_update_once BEFORE UPDATE OF status ON timer_messages
       WHEN NEW.status = 'failed' AND NEW.error LIKE '%[send] send failed'
       BEGIN SELECT RAISE(ABORT, 'failed write failed'); END;`,
    );
    try {
      sendUserMessageMock.mockImplementation(async () => {
        noteInputStart();
        return { ok: false, stage: 'send', error: 'send failed' };
      });
      const timerId = createClaudeTimer();
      await fireTimer(timerId);
      expect(observationOf(timerId)).toStrictEqual({
        status: 'failed',
        error: '[delivery_unknown] failed write failed',
        sentAtPresent: false,
        sends: 1,
      });
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_failed_update_once');
    }
  });

  it('本文を始めて !result.ok、catch の更新も投げる: sending のまま残り、復旧で不明になる', async () => {
    addClaudePane();
    db.exec(
      `CREATE TRIGGER fail_failed_update BEFORE UPDATE OF status ON timer_messages
       WHEN NEW.status = 'failed'
       BEGIN SELECT RAISE(ABORT, 'failed write failed'); END;`,
    );
    try {
      sendUserMessageMock.mockImplementation(async () => {
        noteInputStart();
        return { ok: false, stage: 'send', error: 'send failed' };
      });
      const timerId = createClaudeTimer();
      scheduleTimer(timerId, WT, 0);
      await waitForTimerLeft();
      expect(observationOf(timerId)).toStrictEqual({
        status: 'sending',
        error: null,
        sentAtPresent: false,
        sends: 1,
      });
      db.exec('DROP TRIGGER IF EXISTS fail_failed_update');
      expect(recoverStuckSendingTimers(db)).toBe(1);
      expect(observationOf(timerId)).toStrictEqual({
        status: 'failed',
        error: "[delivery_unknown] Recovered from a stuck 'sending' state after a server restart.",
        sentAtPresent: false,
        sends: 1,
      });
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_failed_update');
    }
  });

  it('対照: 使用の方針の断りは今の理由のまま (send 0 回)', async () => {
    const timerId = createClaudeTimer('timer message', 'antigravity', 'antigravity');
    await fireTimer(timerId);
    expect(observationOf(timerId)).toStrictEqual({
      status: 'failed',
      error:
        'TOOL_POLICY_DENIED (ANTIGRAVITY_CONSUMER_TERMS): Refused by default for antigravity under the Google Antigravity terms §6 (consumer plans). Nothing was typed. Declare CM_ANTIGRAVITY_USAGE=api-key (or enterprise) on the server only if you use an API key or an enterprise plan. FAQ: https://antigravity.google/docs/faq',
      sentAtPresent: false,
      sends: 0,
    });
  });

  it('対照: セッションが動いていないと no_session のまま (send 0 回)', async () => {
    const timerId = createClaudeTimer();
    await fireTimer(timerId);
    expect(observationOf(timerId)).toStrictEqual({
      status: 'no_session',
      error: null,
      sentAtPresent: false,
      sends: 0,
    });
  });

  it('対照: 段 prompt_waiting の失敗は [prompt_waiting] <文> のまま印なし', async () => {
    addClaudePane();
    sendUserMessageMock.mockImplementation(async () => ({
      ok: false,
      stage: 'prompt_waiting',
      error: 'waiting for a prompt',
    }));
    const timerId = createClaudeTimer();
    await fireTimer(timerId);
    expect(observationOf(timerId)).toStrictEqual({
      status: 'failed',
      error: '[prompt_waiting] waiting for a prompt',
      sentAtPresent: false,
      sends: 1,
    });
  });

  it('対照: 段 foreign_session の失敗は [foreign_session] <文> のまま印なし', async () => {
    addClaudePane();
    sendUserMessageMock.mockImplementation(async () => ({
      ok: false,
      stage: 'foreign_session',
      error: 'session owned by another server',
    }));
    const timerId = createClaudeTimer();
    await fireTimer(timerId);
    expect(observationOf(timerId)).toStrictEqual({
      status: 'failed',
      error: '[foreign_session] session owned by another server',
      sentAtPresent: false,
      sends: 1,
    });
  });

  it(
    '2 つの timer が重なって走り片方だけ本文を始めて失敗: 不明の印はその 1 つだけ',
    async () => {
      addClaudePane();
      let releaseFirst: () => void = () => {};
      const holdFirst = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let markFirstStarted: () => void = () => {};
      const firstStarted = new Promise<void>((resolve) => {
        markFirstStarted = resolve;
      });
      sendUserMessageMock.mockImplementation(async (_db: unknown, input: { content?: string }) => {
        if (input.content === 'first timer') {
          noteInputStart();
          markFirstStarted();
          await holdFirst;
          return { ok: false, stage: 'send', error: 'first failed' };
        }
        return { ok: false, stage: 'send', error: 'second failed' };
      });
      const firstId = createClaudeTimer('first timer');
      const secondId = createClaudeTimer('second timer');
      scheduleTimer(firstId, WT, 0);
      scheduleTimer(secondId, WT, 0);
      await firstStarted;
      await vi.waitFor(
        () => {
          const second = getTimerById(db, secondId);
          if (!second || second.status !== 'failed') throw new Error('second timer still running');
        },
        { timeout: 20_000, interval: 10 },
      );
      releaseFirst();
      await waitForTimerDone(firstId);
      await waitForTimerDone(secondId);
      expect(observationOf(firstId)).toStrictEqual({
        status: 'failed',
        error: '[delivery_unknown] [send] first failed',
        sentAtPresent: false,
        sends: 2,
      });
      expect(observationOf(secondId)).toStrictEqual({
        status: 'failed',
        error: '[send] second failed',
        sentAtPresent: false,
        sends: 2,
      });
    },
    30_000,
  );

  it('復旧: sending 2 行は不明として復旧し、ほかの状態の行は変わらない', () => {
    const insert = db.prepare(
      `INSERT INTO timer_messages (id, worktree_id, cli_tool_id, instance_id, message, delay_ms, scheduled_send_time, status, created_at, sent_at, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const fixtures: Array<[string, string, string | null, number | null]> = [
      ['recover-1', 'sending', null, null],
      ['recover-2', 'sending', null, null],
      ['keep-pending', 'pending', null, null],
      ['keep-sent', 'sent', null, NOW],
      ['keep-cancelled', 'cancelled', null, null],
      ['keep-failed', 'failed', 'plain failure', null],
    ];
    for (const [id, status, error, sentAt] of fixtures) {
      insert.run(id, WT, 'claude', 'claude', 'timer message', 0, NOW, status, NOW, sentAt, error);
    }
    const untouched = new Map(
      ['keep-pending', 'keep-sent', 'keep-cancelled', 'keep-failed'].map((id) => [id, getTimerById(db, id)]),
    );
    expect(recoverStuckSendingTimers(db)).toBe(2);
    for (const id of ['recover-1', 'recover-2']) {
      const row = getTimerById(db, id);
      expect(row?.status).toBe('failed');
      expect(row?.error).toBe(
        "[delivery_unknown] Recovered from a stuck 'sending' state after a server restart.",
      );
      expect(row?.sentAt).toBeNull();
    }
    for (const [id, row] of untouched) {
      expect(getTimerById(db, id), id).toStrictEqual(row);
    }
  });
});

function screenTimer(rowId: ScreenRowId) {
  const fixture = SCREEN_ROWS[rowId].timer;
  return {
    id: 'timer-4732',
    cliToolId: 'claude',
    instanceId: 'claude',
    message: 'timer message',
    delayMs: 300000,
    scheduledSendTime: 9999999999999,
    status: fixture.status,
    createdAt: 1700000000000,
    sentAt: fixture.status === 'sent' ? 1700000100000 : null,
    error: fixture.error,
  };
}

async function observeScreen(
  rowId: ScreenRowId,
  place: ScreenPlace,
  lang: ScreenLang,
): Promise<ScreenObservation> {
  cleanup();
  locale.current = lang;
  const timer = screenTimer(rowId);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ timers: [timer], hasMore: false }),
    })),
  );
  render(
    <ConfirmProvider>
      <TimerPane worktreeId="wt-4732" />
    </ConfirmProvider>,
  );
  const row = await screen.findByTestId('timer-row');
  if (place === 'list') {
    const statusElement = row.querySelector('span.text-danger-foreground, span.text-success-foreground');
    return {
      status: statusElement ? statusElement.textContent : null,
      notice: null,
      reason: null,
      noticeAboveReason: null,
    };
  }
  fireEvent.click(row);
  const body = await screen.findByTestId('timer-detail-body');
  const statusElement = body.querySelector('span.text-danger-foreground, span.text-success-foreground');
  const noticeCandidates = [NEW_MESSAGES.ja.notice, NEW_MESSAGES.en.notice];
  let noticeElement: HTMLElement | null = null;
  let shownNotice: string | undefined;
  for (const text of noticeCandidates) {
    const found = within(body).queryByText(text, { exact: true });
    if (found !== null) {
      noticeElement = found;
      shownNotice = text;
      break;
    }
  }
  const errorElement = within(body).queryByTestId('timer-detail-error');
  const noticeAboveReason =
    noticeElement !== null && errorElement !== null
      ? (noticeElement.compareDocumentPosition(errorElement) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
      : null;
  return {
    status: statusElement ? statusElement.textContent : null,
    notice: shownNotice === undefined ? null : shownNotice,
    reason: errorElement === null ? null : errorElement.textContent,
    noticeAboveReason,
  };
}

describe('[#4732] 画面: 一覧の行と詳細', () => {
  defineTableTest<ScreenObservation>({
    name: '記録の行 × 所 × 言語 → 状態の字・知らせ・理由の字',
    axes: {
      row: {
        values: SCREEN_TABLE_ROW_IDS,
        neutral: 'delivery-unknown',
        label: (value) => SCREEN_ROWS[value as ScreenRowId].label,
      },
      place: {
        values: SCREEN_PLACES,
        neutral: 'list',
        label: (value) => SCREEN_PLACE_LABELS[value as ScreenPlace],
      },
      lang: {
        values: SCREEN_LANGS,
        neutral: 'ja',
        label: (value) => SCREEN_LANG_LABELS[value as ScreenLang],
      },
    },
    oracle: screenTableOracle,
    run: (row) =>
      observeScreen(row.row as ScreenRowId, row.place as ScreenPlace, row.lang as ScreenLang),
  });

  it('スマホの幅 375 の詳細: 不明（印が先頭）の行が FullScreenModal で同じ観測を出す', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 375, configurable: true, writable: true });
    try {
      const observation = await observeScreen('delivery-unknown', 'detail', 'ja');
      const surface = {
        fullScreenModal: screen.queryByTestId('full-screen-modal') !== null,
        pcModal: screen.queryByTestId('modal-panel') !== null,
      };
      expect({ observation, surface }).toStrictEqual({
        observation: screenTableOracle({ row: 'delivery-unknown', place: 'detail', lang: 'ja' }),
        surface: { fullScreenModal: true, pcModal: false },
      });
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: originalInnerWidth, configurable: true, writable: true });
    }
  });
});

describe('[#4732] 画面: 前の版の復旧の文に続きの字が付いた行', () => {
  it('対照: 文全体と一致しないので届いたか不明と出さない', async () => {
    for (const lang of SCREEN_LANGS) {
      for (const place of SCREEN_PLACES) {
        const actual = await observeScreen('legacy-recovery-with-suffix', place, lang);
        expect(actual).toStrictEqual(
          screenTableOracle({ row: 'legacy-recovery-with-suffix', place, lang }),
        );
      }
    }
  });
});

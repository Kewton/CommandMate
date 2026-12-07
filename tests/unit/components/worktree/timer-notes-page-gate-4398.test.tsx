/**
 * Issue #4398 (a2) — the timers' and the session note's writes go through the page's gate
 * (`fetchForHandoffPage` with the press's token). Before, TimerPane's cancel and clear-history,
 * TimerEditDialog's create and the session note's save (`useSessionNote`, behind TerminalSplitPane's editor
 * and the phone's) sent their writes with a raw `fetch`: once another entry of the page took a 401, a timer
 * was still created or cancelled, the history still cleared, the note still written.
 *
 * The table: each of the 4 presses × the gate / the server's answer × inside a page or outside one.
 * Refused, nothing is sent and nothing happens (no failure, nothing reloaded, the typed text kept — the
 * note's draft is not opened again with a reason); allowed, the request is the one it was; an ordinary failure
 * (500, no response) is told as before (negative control); outside a page it is as before. The gate's answers
 * are a1's six: `refuse` (at the press), `refuse-in-gate` (allowed at the press, the 401 taken right before the
 * request leaves), `recreated-after-press` (the page made again between the press and the request: the press's
 * token decides), `allow`, `500`, `no-response`. The flags of the press (the confirm, the dialog's submitting
 * and warning, the note's editor and reason) are watched over every commit of the tree (a React Profiler),
 * not only their last value. Expectations: `./timer-notes-page-gate-4398.oracle.ts`.
 *
 * Positive control: before #4398 every refused row is red (the write was sent).
 *
 * The files under `src/components/worktree` matching /fetchForHandoffPage\(/ (the table contract's
 * `writers`) are pinned below against the oracle's `WORKTREE_GATE_WRITERS`: AgentInstancesPane,
 * AgentSettingsPane, ExecutionLogPane, FileTreeView, FileViewer, InstanceCliCommandsModal, InterruptButton,
 * MarkdownEditor, MoveDialog, PlanReviewControls, TerminalSplitPane, TerminalSplitPaneContent, TimerPane,
 * UnsentComposerBar, VibeLocalSettings, WorktreeDetailRefactored, schedules/ExecutionLogsView,
 * schedules/ScheduleConfigWarnings, schedules/ScheduleEditDialog, timers/TimerEditDialog.
 *
 * @vitest-environment jsdom
 */
import React, { Profiler, useState } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';

/** What happens right before the page's gate runs (the row's event between the press and the request). */
const gateEvent = vi.hoisted(() => ({ before: null as null | (() => void) }));
vi.mock('@/lib/handoff/page-owner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff/page-owner')>();
  return {
    ...actual,
    fetchForHandoffPage: (...args: Parameters<typeof actual.fetchForHandoffPage>) => {
      const before = gateEvent.before;
      gateEvent.before = null;
      before?.();
      return actual.fetchForHandoffPage(...args);
    },
  };
});

const { cacheState } = vi.hoisted(() => ({
  cacheState: { value: null as null | { worktrees: unknown[]; refresh: () => Promise<void> } },
}));
vi.mock('@/components/providers/WorktreesCacheProvider', () => ({
  useOptionalWorktreesCacheContext: () => cacheState.value,
  useWorktreesCacheContext: () => cacheState.value,
  WorktreesCacheProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { TimerPane } from '@/components/worktree/TimerPane';
import { TimerEditDialog } from '@/components/worktree/timers/TimerEditDialog';
import { resetSessionNoteHandoffForTests, TerminalSplitPane } from '@/components/worktree/TerminalSplitPane';
import { MobileSessionNoteEditor, useMobileSessionNoteEditor } from '@/components/worktree/MobileTerminalTabSessionNote';
import { ConfirmProvider } from '@/components/ui/ConfirmDialog';
import { HandoffPageOwnerContext } from '@/hooks/useHandoffPageOwner';
import { resetHandoffStoreForTests } from '@/lib/handoff/close-rule';
import {
  beginHandoffPageRequest,
  registerHandoffPage,
  reportHandoffPageResponse,
  resetHandoffRegistryForTests,
  unregisterHandoffPage,
  type HandoffPageRegistration,
} from '@/lib/handoff/page-registration';
import type { AgentInstance } from '@/lib/cli-tools/types';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import {
  GATE_WORKTREE as W,
  GATED_WRITE_SITES,
  PENDING_TIMER_ID,
  REFUSED_ANSWERS,
  STORED_NOTE,
  TIMER_NOTE_WRITES,
  TYPED,
  WORKTREE_GATE_WRITERS,
  timerNotesPageGateOracle,
  type GateAnswer,
  type PagePlace,
  type SentWrite,
  type TimerNoteGateObservation,
  type TimerNoteWrite,
} from './timer-notes-page-gate-4398.oracle';

const ROOT = join(__dirname, '..', '..', '..', '..');
const WORKTREE_DIR = join(ROOT, 'src/components/worktree');

beforeAll(() => installRadixJsdomPolyfills());

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const settle = () => act(async () => new Promise<void>((done) => setTimeout(done, 0)));

const TIMERS = [
  {
    id: PENDING_TIMER_ID,
    cliToolId: 'claude',
    instanceId: 'claude',
    message: 'pending one',
    delayMs: 300000,
    scheduledSendTime: 9_999_999_999_999,
    status: 'pending',
    createdAt: 1_700_000_000_000,
    sentAt: null,
    error: null,
  },
  {
    id: 't-sent',
    cliToolId: 'claude',
    instanceId: 'claude',
    message: 'sent one',
    delayMs: 300000,
    scheduledSendTime: 1_700_000_300_000,
    status: 'sent',
    createdAt: 1_699_000_000_000,
    sentAt: 1_700_000_300_000,
    error: null,
  },
];

/** The fetch the rows run against: reads answer normally; a write answers as the row asks. */
function installFetch(answer: GateAnswer) {
  const sent: SentWrite[] = [];
  const reads: string[] = [];
  global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      reads.push(url);
      if (/\/timers(\?|$)/.test(url)) return json(200, { timers: TIMERS, hasMore: false });
      return json(200, {});
    }
    const headers = new Headers(init?.headers);
    sent.push({
      url,
      method,
      contentType: headers.get('Content-Type'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    });
    if (answer === 'no-response') throw new TypeError('Failed to fetch');
    if (answer === '500') return json(500, { error: 'boom' });
    return json(200, { success: true });
  }) as unknown as typeof fetch;
  return { sent, reads };
}

const claude: AgentInstance = { id: 'claude', cliTool: 'claude', alias: 'claude', order: 0 };
const refresh = vi.fn(async () => undefined);
function publishCache(): void {
  cacheState.value = {
    worktrees: [{ id: W, sessionNotes: { claude: { text: STORED_NOTE, updatedAt: 1, version: 3 } } }],
    refresh,
  };
}

const q = (testId: string) => document.querySelector(`[data-testid="${testId}"]`);
const inputValue = (testId: string) => (q(testId) as HTMLInputElement | HTMLTextAreaElement | null)?.value ?? null;

/** The flags of each row's press, as the DOM shows them after a commit. */
function flagsOf(write: TimerNoteWrite): string {
  switch (write) {
    case 'timer-cancel':
      return '[]';
    case 'timer-clear-history':
      return JSON.stringify([q('confirm-dialog') !== null]);
    case 'timer-create':
      return JSON.stringify([
        q('dialog-host-open')?.textContent ?? null,
        (q('timer-register-button') as HTMLButtonElement | null)?.disabled ?? null,
        q('timer-session-warning') !== null,
        inputValue('timer-message-input'),
      ]);
    default:
      return JSON.stringify([
        q('split-session-note-input-0') !== null,
        q('split-session-note-input-0-error') !== null,
        inputValue('split-session-note-input-0'),
      ]);
  }
}

function DialogHost({ onSaved }: { onSaved: () => void }) {
  const [open, setOpen] = useState(true);
  // The dialog's own open state (the Modal stays mounted for its exit animation, so the DOM is not it).
  return (
    <>
      <span data-testid="dialog-host-open">{String(open)}</span>
      <TimerEditDialog isOpen={open} worktreeId={W} onClose={() => setOpen(false)} onSaved={onSaved} />
    </>
  );
}

interface Drawn {
  history: string[];
  saved: ReturnType<typeof vi.fn>;
}

/** Draws the row's surface (under the page's holder, or outside any page), watching every commit. */
function draw(write: TimerNoteWrite, owner: { current: HandoffPageRegistration | null } | null): Drawn {
  const history: string[] = [];
  const saved = vi.fn();
  const surface =
    write === 'timer-create' ? (
      <DialogHost onSaved={saved} />
    ) : write === 'note-save' ? (
      <TerminalSplitPane
        worktreeId={W}
        splitIndex={0}
        cliToolId="claude"
        instanceId="claude"
        instance={claude}
        availableInstances={[claude]}
        onInstanceChange={vi.fn()}
        onFocus={vi.fn()}
        terminal={<div />}
        footer={<div />}
      />
    ) : (
      <ConfirmProvider>
        <TimerPane worktreeId={W} />
      </ConfirmProvider>
    );
  const watched = (
    <Profiler id="a2" onRender={() => history.push(flagsOf(write))}>
      {surface}
    </Profiler>
  );
  render(owner ? <HandoffPageOwnerContext.Provider value={owner}>{watched}</HandoffPageOwnerContext.Provider> : watched);
  return { history, saved };
}

/** Another entry of the page takes a 401: the page may not start anything new. */
function lapse(registration: HandoffPageRegistration): void {
  act(() => {
    reportHandoffPageResponse(beginHandoffPageRequest(registration), { status: 401 });
  });
}

/** Sets up the row's gate event (none for allow and the ordinary failures). */
function arm(gate: GateAnswer, registration: HandoffPageRegistration | null, owner: { current: HandoffPageRegistration | null } | null) {
  if (!registration || !owner) return;
  if (gate === 'refuse') lapse(registration);
  if (gate === 'refuse-in-gate') {
    gateEvent.before = () => reportHandoffPageResponse(beginHandoffPageRequest(registration), { status: 401 });
  }
  if (gate === 'recreated-after-press') {
    gateEvent.before = () => {
      unregisterHandoffPage(registration);
      owner.current = registerHandoffPage(W);
    };
  }
}

async function runRow(row: { write: TimerNoteWrite; gate: GateAnswer; place: PagePlace }): Promise<TimerNoteGateObservation> {
  const { write, gate } = row;
  const { sent, reads } = installFetch(gate);
  const registration = row.place === 'page' ? registerHandoffPage(W) : null;
  const owner: { current: HandoffPageRegistration | null } | null = registration ? { current: registration } : null;
  const drawn = draw(write, owner);
  await settle();

  // Up to the press: what is typed, the list that is drawn.
  if (write === 'timer-cancel' || write === 'timer-clear-history') {
    await screen.findByText(write === 'timer-cancel' ? 'schedule.timer.cancel' : 'schedule.timer.clearHistory');
  }
  if (write === 'timer-create') fireEvent.change(screen.getByTestId('timer-message-input'), { target: { value: TYPED } });
  if (write === 'note-save') {
    fireEvent.click(screen.getByTestId('split-session-note-0'));
    fireEvent.change(screen.getByTestId('split-session-note-input-0'), { target: { value: TYPED } });
  }
  await settle();
  arm(gate, registration, owner);

  const readsBefore = reads.length;
  const before = flagsOf(write);
  const rendersBefore = drawn.history.length;
  // The press.
  if (write === 'timer-cancel') fireEvent.click(screen.getByText('schedule.timer.cancel'));
  if (write === 'timer-clear-history') {
    fireEvent.click(screen.getByText('schedule.timer.clearHistory'));
    await settle();
    const confirm = screen.queryByTestId('confirm-dialog-confirm');
    if (confirm) fireEvent.click(confirm);
  }
  if (write === 'timer-create') fireEvent.click(screen.getByTestId('timer-register-button'));
  if (write === 'note-save') fireEvent.keyDown(screen.getByTestId('split-session-note-input-0'), { key: 'Enter' });
  for (let i = 0; i < 4; i++) await settle();

  const touched = drawn.history.slice(rendersBefore).some((flags) => flags !== before);
  const listReadAgain = reads.slice(readsBefore).some((url) => /\/timers(\?|$)/.test(url));
  let open: boolean | null = null;
  let draft: string | null = null;
  let failed = false;
  if (write === 'timer-create') {
    open = q('dialog-host-open')?.textContent === 'true';
    draft = open ? inputValue('timer-message-input') : null;
  }
  if (write === 'note-save') {
    open = q('split-session-note-input-0') !== null;
    failed = q('split-session-note-input-0-error') !== null;
    // What the editor shows: opened again from the chip when it was closed.
    if (!open) fireEvent.click(screen.getByTestId('split-session-note-0'));
    draft = inputValue('split-session-note-input-0');
  }
  const reloaded =
    write === 'timer-create' ? drawn.saved.mock.calls.length > 0 : write === 'note-save' ? refresh.mock.calls.length > 0 : listReadAgain;
  return { sent, failed, reloaded, open, draft, touched };
}

beforeEach(() => {
  gateEvent.before = null;
  resetHandoffRegistryForTests();
  resetHandoffStoreForTests();
  resetSessionNoteHandoffForTests();
  refresh.mockClear();
  publishCache();
  Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true, writable: true });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  cacheState.value = null;
  resetSessionNoteHandoffForTests();
  resetHandoffStoreForTests();
  resetHandoffRegistryForTests();
});

defineTableTest<TimerNoteGateObservation>({
  name: '[#4398 a2] a timer or note write of the page goes through its gate',
  axes: {
    write: { values: TIMER_NOTE_WRITES, neutral: 'note-save' },
    gate: { values: ['allow', 'refuse', 'refuse-in-gate', 'recreated-after-press', '500', 'no-response'], neutral: 'allow' },
    place: {
      values: ['page', 'outside'],
      neutral: 'page',
      alike: [{ value: 'outside', reason: '陰性対照: ページの外（owner なし）は口が無く、今までどおり（許された行と同じ答え）' }],
    },
  },
  exclude: [
    {
      when: (row) => row.place === 'outside' && REFUSED_ANSWERS.includes(row.gate as GateAnswer),
      reason: 'ページの外には口も登録も無く、拒否・作り直しが起きない',
    },
  ],
  oracle: timerNotesPageGateOracle,
  run: (row: TableRow) => runRow(row as { write: TimerNoteWrite; gate: GateAnswer; place: PagePlace }),
});

function Phone() {
  const { sessionNote, noteEditing, openNoteEditor, closeNoteEditor, commitNote } = useMobileSessionNoteEditor(W, 'claude');
  return (
    <div>
      <button data-testid="open" onClick={openNoteEditor}>
        open
      </button>
      {noteEditing && (
        <MobileSessionNoteEditor showSessionRow={false} sessionNote={sessionNote} onCommit={commitNote} onCancel={closeNoteEditor} />
      )}
    </div>
  );
}

describe('[#4398 a2] around the table', () => {
  it.each(['refuse', 'refuse-in-gate'] as const)(
    'the phone’s note (the same save): %s sends nothing, does not open the editor again, keeps the draft for the next open',
    async (gate) => {
      const { sent } = installFetch('allow');
      const registration = registerHandoffPage(W);
      const owner = { current: registration as HandoffPageRegistration | null };
      render(
        <HandoffPageOwnerContext.Provider value={owner}>
          <Phone />
        </HandoffPageOwnerContext.Provider>,
      );
      fireEvent.click(screen.getByTestId('open'));
      fireEvent.change(screen.getByTestId('mobile-session-note-input'), { target: { value: TYPED } });
      arm(gate, registration, owner);
      fireEvent.keyDown(screen.getByTestId('mobile-session-note-input'), { key: 'Enter' });
      for (let i = 0; i < 4; i++) await settle();
      expect(sent).toEqual([]);
      expect(screen.queryByTestId('mobile-session-note-input')).toBeNull();
      expect(refresh).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('open'));
      expect(screen.getByTestId('mobile-session-note-input')).toHaveValue(TYPED);
      expect(screen.queryByTestId('mobile-session-note-input-error')).toBeNull();
    },
  );

  it('the phone’s note allowed is sent once, as before (control)', async () => {
    const { sent } = installFetch('allow');
    const registration = registerHandoffPage(W);
    render(
      <HandoffPageOwnerContext.Provider value={{ current: registration }}>
        <Phone />
      </HandoffPageOwnerContext.Provider>,
    );
    fireEvent.click(screen.getByTestId('open'));
    fireEvent.change(screen.getByTestId('mobile-session-note-input'), { target: { value: TYPED } });
    fireEvent.keyDown(screen.getByTestId('mobile-session-note-input'), { key: 'Enter' });
    for (let i = 0; i < 4; i++) await settle();
    expect(sent).toHaveLength(1);
    expect(refresh).toHaveBeenCalled();
  });

  it('the PC note kept after a refusal in the gate is saved by the next Enter (with the version it started from)', async () => {
    const { sent } = installFetch('allow');
    const registration = registerHandoffPage(W);
    const owner = { current: registration as HandoffPageRegistration | null };
    draw('note-save', owner);
    fireEvent.click(screen.getByTestId('split-session-note-0'));
    fireEvent.change(screen.getByTestId('split-session-note-input-0'), { target: { value: TYPED } });
    arm('recreated-after-press', registration, owner);
    fireEvent.keyDown(screen.getByTestId('split-session-note-input-0'), { key: 'Enter' });
    for (let i = 0; i < 4; i++) await settle();
    expect(sent).toEqual([]);
    fireEvent.click(screen.getByTestId('split-session-note-0'));
    fireEvent.keyDown(screen.getByTestId('split-session-note-input-0'), { key: 'Enter' });
    for (let i = 0; i < 4; i++) await settle();
    expect(sent.map((s) => s.body)).toEqual([{ instanceId: 'claude', text: TYPED, baseVersion: 3 }]);
  });

  it('writers: the files under src/components/worktree matching /fetchForHandoffPage\\(/ are the oracle’s list', () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) return walk(full);
        return /\.(ts|tsx)$/.test(name) ? [full] : [];
      });
    const found = walk(WORKTREE_DIR)
      .filter((file) => /fetchForHandoffPage\(/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(WORKTREE_DIR, file).split('\\').join('/'))
      .sort();
    expect(found).toEqual([...WORKTREE_GATE_WRITERS].sort());
  });

  it('the a2 write call sites through the gate are the oracle’s count (no raw fetch write left)', () => {
    const counts: Record<string, number> = {};
    for (const name of Object.keys(GATED_WRITE_SITES)) {
      const code = readFileSync(join(WORKTREE_DIR, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      counts[name] = (code.match(/\bfetchForHandoffPage\s*\(/g) ?? []).length;
    }
    expect(counts).toEqual(GATED_WRITE_SITES);
  });
});

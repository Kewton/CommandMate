/**
 * Issue #4398 (a2) — the expectation of the table `timer-notes-page-gate-4398.test.tsx`, written from the
 * contract (plan-4398a §4: invariants 1〜6, the a2 decisions), never read from the product: nothing here
 * imports `src/`.
 *
 * The rows are the four writes of the timers and the session note: TimerPane's cancel
 * (`DELETE timers?timerId=`) and clear-history (`DELETE timers/history`, after its confirm),
 * TimerEditDialog's create (`POST timers`) and the PC split's note save (`PUT instances/notes`, the
 * `useSessionNote` save behind TerminalSplitPane's editor), × what the page's gate and the server answer,
 * × inside a page or outside one.
 *
 * - allowed (`allow`): one request, the same URL・method・headers・body as before (invariant 1); the success
 *   reloads what it reloaded (the timer list re-read, the dialog's `onSaved`, the list cache's refresh); the
 *   dialog and the note's editor close.
 * - refused at the press (`refuse`: another entry took a 401 before it): nothing is sent, no failure, nothing
 *   reloaded, and nothing moves at all during the press — the confirm is not asked, the dialog stays open with
 *   the typed message and is not submitting, the note's editor stays open with the draft (invariants 2・6).
 * - refused in the gate (`refuse-in-gate`: allowed at the press, the 401 taken right before the request
 *   leaves) and the page made again after the press (`recreated-after-press`: the press's registration
 *   decides): as `refuse` — nothing sent, no failure, nothing reloaded, the draft kept — except that the press
 *   had begun (`touched`: the confirm was answered, the dialog was submitting, the note's editor closed at
 *   Enter). The note's editor is not opened again (no reason to show); the draft is what it opens with next.
 * - an ordinary failure (`500`, `no-response`): sent as before and told as before (invariant 3, the negative
 *   control) — the timers say nothing (their failures are silent), the dialog stays open, the note's editor
 *   opens again with the draft and the reason.
 * - outside a page (no owner): as before (invariant 4) — there is no gate to refuse, so the refusals are not
 *   rows.
 */

export type TimerNoteWrite = 'timer-cancel' | 'timer-clear-history' | 'timer-create' | 'note-save';

export type GateAnswer = 'allow' | 'refuse' | 'refuse-in-gate' | 'recreated-after-press' | '500' | 'no-response';

/** The answers where the page's gate refuses the request (nothing is sent). */
export const REFUSED_ANSWERS: readonly GateAnswer[] = ['refuse', 'refuse-in-gate', 'recreated-after-press'];
export type PagePlace = 'page' | 'outside';

export const TIMER_NOTE_WRITES: readonly TimerNoteWrite[] = ['timer-cancel', 'timer-clear-history', 'timer-create', 'note-save'];

/** The worktree the rows press in. */
export const GATE_WORKTREE = 'wt-a2';
/** The pending timer the cancel presses on. */
export const PENDING_TIMER_ID = 't-pending';
/** What is typed before the press (the timer's message, the note's draft). */
export const TYPED = 'the typed text';
/** The note the session holds before the press (the list cache's). */
export const STORED_NOTE = 'the stored note';

export interface SentWrite {
  url: string;
  method: string;
  /** The `Content-Type` header the request carried (`null`: none). */
  contentType: string | null;
  /** The parsed JSON body (`null`: none). */
  body: unknown;
}

export interface TimerNoteGateObservation {
  /** The writes that reached `fetch` (reads are not counted). */
  sent: SentWrite[];
  /** A failure is shown (the note's reason under its editor; the timers show none). */
  failed: boolean;
  /** What the success reloads was reloaded (the timer list re-read, `onSaved`, the list cache's refresh). */
  reloaded: boolean;
  /** `timer-create`: the dialog is still open; `note-save`: the editor is open; `null` for the others. */
  open: boolean | null;
  /**
   * `timer-create`: the message the open dialog holds (`null`: closed); `note-save`: the text the editor shows
   * (opened again when it was closed); `null` for the others.
   */
  draft: string | null;
  /**
   * Some render during or after the press showed a flag other than before it (the confirm dialog, the
   * dialog's submitting and warning, the note's editor and its reason). The cancel has no flag: never.
   */
  touched: boolean;
}

const JSON_TYPE = 'application/json';
const base = `/api/worktrees/${GATE_WORKTREE}`;

/** Each press's request, as the components sent it before #4398 (the rows press with these arguments). */
export const REQUESTS: Readonly<Record<TimerNoteWrite, SentWrite>> = {
  'timer-cancel': { url: `${base}/timers?timerId=${PENDING_TIMER_ID}`, method: 'DELETE', contentType: null, body: null },
  'timer-clear-history': { url: `${base}/timers/history`, method: 'DELETE', contentType: null, body: null },
  'timer-create': {
    url: `${base}/timers`,
    method: 'POST',
    contentType: JSON_TYPE,
    body: { cliToolId: 'claude', instanceId: 'claude', message: TYPED, delayMs: 300000 },
  },
  'note-save': {
    url: `${base}/instances/notes`,
    method: 'PUT',
    contentType: JSON_TYPE,
    body: { instanceId: 'claude', text: TYPED, baseVersion: 3 },
  },
};

/** Takes a table row as the mouth hands it; its axes are `write`, `gate`, `place`. */
export function timerNotesPageGateOracle(table: Record<string, unknown>): TimerNoteGateObservation {
  const write = table.write as TimerNoteWrite;
  const gate = table.gate as GateAnswer;
  const refused = REFUSED_ANSWERS.includes(gate);
  const ordinaryFailure = gate === '500' || gate === 'no-response';
  let open: boolean | null = null;
  let draft: string | null = null;
  if (write === 'timer-create') {
    open = gate !== 'allow';
    draft = open ? TYPED : null;
  }
  if (write === 'note-save') {
    open = gate === 'refuse' || ordinaryFailure;
    draft = TYPED;
  }
  return {
    sent: refused ? [] : [REQUESTS[write]],
    failed: write === 'note-save' && ordinaryFailure,
    reloaded: gate === 'allow',
    open,
    draft,
    touched: write !== 'timer-cancel' && gate !== 'refuse',
  };
}

/**
 * The table contract's `writers`: the files under `src/components/worktree` (and its folders) that match
 * /fetchForHandoffPage\(/ — the 1c entries and the three #4398 a2 sends through the gate (TerminalSplitPane,
 * TimerPane, TimerEditDialog). Paths relative to `src/components/worktree`.
 */
export const WORKTREE_GATE_WRITERS: readonly string[] = [
  'AgentInstancesPane.tsx',
  'AgentSettingsPane.tsx',
  'ExecutionLogPane.tsx',
  'FileTreeView.tsx',
  'FileViewer.tsx',
  'InstanceCliCommandsModal.tsx',
  'InterruptButton.tsx',
  'MarkdownEditor.tsx',
  'MoveDialog.tsx',
  'PlanReviewControls.tsx',
  'TerminalSplitPane.tsx',
  'TerminalSplitPaneContent.tsx',
  'TimerPane.tsx',
  'UnsentComposerBar.tsx',
  'VibeLocalSettings.tsx',
  'WorktreeDetailRefactored.tsx',
  'schedules/ExecutionLogsView.tsx',
  'schedules/ScheduleConfigWarnings.tsx',
  'schedules/ScheduleEditDialog.tsx',
  'timers/TimerEditDialog.tsx',
];

/** The a2 write call sites that go through the gate (a call site may serve several presses). */
export const GATED_WRITE_SITES: Readonly<Record<string, number>> = {
  'TimerPane.tsx': 2,
  'timers/TimerEditDialog.tsx': 1,
  'TerminalSplitPane.tsx': 1,
};

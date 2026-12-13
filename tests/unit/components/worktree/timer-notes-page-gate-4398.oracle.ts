/**
 * Issue #4398 (a2) — the expectation of the table `timer-notes-page-gate-4398.test.tsx`, written from the
 * contract (plan-4398a §4: invariants 1〜6, the a2 decisions), never read from the product: nothing here
 * imports `src/`.
 *
 * The rows are the four writes of the timers and the session note: TimerPane's cancel
 * (`DELETE timers?timerId=`) and clear-history (`DELETE timers/history`, after its confirm),
 * TimerEditDialog's create (`POST timers`) and the note save (`PUT instances/notes`, the `useSessionNote`
 * save) from the PC split (TerminalSplitPane's editor) and from the phone (`useMobileSessionNoteEditor`),
 * × what the page's gate and the server answer, × inside a page or outside one.
 *
 * 再指示 1・1b (the PM's decision): a refusal is watched as one invariant over the whole drawing
 * (`document.body.innerHTML` after every commit of the tree), not as flags picked per row:
 * - refused at the press (`refuse`): every drawing during and after the press is the one before it
 *   (no difference at all; the phone's editor, closed at Enter by its own surface, is the one allowed item);
 * - refused in the gate / the page made again after the press: the differences, during the press and once
 *   settled, are only the named ALLOWED items of the row (each with its reason below); anything else is
 *   `unlisted` and red. The note's optimistic text that shows and goes during such a race is not allowed: it
 *   is pinned by its own name (KNOWN_OPTIMISTIC_NOTE, "known / needs decision") during the press, and must not
 *   be left once settled.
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

export type TimerNoteWrite = 'timer-cancel' | 'timer-clear-history' | 'timer-create' | 'note-save' | 'note-save-phone';

export type GateAnswer = 'allow' | 'refuse' | 'refuse-in-gate' | 'recreated-after-press' | '500' | 'no-response';

/** The answers where the page's gate refuses the request (nothing is sent). */
export const REFUSED_ANSWERS: readonly GateAnswer[] = ['refuse', 'refuse-in-gate', 'recreated-after-press'];
export type PagePlace = 'page' | 'outside';

export const TIMER_NOTE_WRITES: readonly TimerNoteWrite[] = [
  'timer-cancel',
  'timer-clear-history',
  'timer-create',
  'note-save',
  'note-save-phone',
];

/**
 * The differences a refusal in the gate (or the page made again) may draw — the PM's list (再指示 1b), each
 * with its reason. Nothing else may differ.
 */
/** timer-clear-history, during the press: the confirm is part of the person's press (the gate decides after it). */
export const CONFIRM_DIALOG = 'allowed: the confirm dialog (part of the press)';
/** timer-clear-history, during and after: the confirm's Modal kept mounted closed for its exit animation (#1114). */
export const CLOSED_MODAL = 'allowed: the closed Modal (exit animation)';
/** timer-create, during the press only: the register button disabled while submitting, and back. */
export const REGISTER_DISABLED = 'allowed: the register button disabled and back';
/** note-save (PC and phone): the editor closed at Enter (before the save reaches the gate); the draft is kept. */
export const EDITOR_CLOSED = 'allowed: the note editor closed at Enter';
/** Not allowed: pinned as today's behaviour during the press of a race refusal, never left once settled. */
export const KNOWN_OPTIMISTIC_NOTE = 'known/needs decision: the optimistic note text';
/** A difference outside the row's list. */
export const UNLISTED = 'unlisted';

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
  /** The keys of the `RequestInit` passed (sorted). */
  initKeys: string[];
  method: string;
  /** All the headers the request carried (lower-cased names). */
  headers: Record<string, string>;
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
  /** The notes: how many times `SESSION_NOTE_OPEN_EVENT` was raised (`null` for the timers). */
  openEvents: number | null;
  /**
   * Refused rows: the named differences any drawing during the press showed against the one before it
   * (sorted, `UNLISTED` for anything outside the row's list); `null` for the rows that are not refused.
   */
  pressDiffs: string[] | null;
  /** Refused rows: the named differences of the settled drawing against the one before the press. */
  settledDiffs: string[] | null;
}

const JSON_TYPE = 'application/json';
const base = `/api/worktrees/${GATE_WORKTREE}`;

/** Each press's request, as the components sent it before #4398 (the rows press with these arguments). */
export const REQUESTS: Readonly<Record<TimerNoteWrite, SentWrite>> = {
  'timer-cancel': { url: `${base}/timers?timerId=${PENDING_TIMER_ID}`, initKeys: ['method'], method: 'DELETE', headers: {}, body: null },
  'timer-clear-history': { url: `${base}/timers/history`, initKeys: ['method'], method: 'DELETE', headers: {}, body: null },
  'timer-create': {
    url: `${base}/timers`,
    initKeys: ['body', 'headers', 'method'],
    method: 'POST',
    headers: { 'content-type': JSON_TYPE },
    body: { cliToolId: 'claude', instanceId: 'claude', message: TYPED, delayMs: 300000 },
  },
  'note-save': {
    url: `${base}/instances/notes`,
    initKeys: ['body', 'headers', 'method'],
    method: 'PUT',
    headers: { 'content-type': JSON_TYPE },
    body: { instanceId: 'claude', text: TYPED, baseVersion: 3 },
  },
  'note-save-phone': {
    url: `${base}/instances/notes`,
    initKeys: ['body', 'headers', 'method'],
    method: 'PUT',
    headers: { 'content-type': JSON_TYPE },
    body: { instanceId: 'claude', text: TYPED, baseVersion: 3 },
  },
};

/** What a refused press draws, against the drawing before it: [during the press, once settled]. */
function refusedDiffs(write: TimerNoteWrite, gate: GateAnswer): [string[], string[]] {
  const phone = write === 'note-save-phone';
  if (gate === 'refuse') return phone ? [[EDITOR_CLOSED], [EDITOR_CLOSED]] : [[], []];
  switch (write) {
    case 'timer-cancel':
      return [[], []];
    case 'timer-clear-history':
      return [[CLOSED_MODAL, CONFIRM_DIALOG].sort(), [CLOSED_MODAL]];
    case 'timer-create':
      return [[REGISTER_DISABLED], []];
    default:
      return [[EDITOR_CLOSED, KNOWN_OPTIMISTIC_NOTE].sort(), [EDITOR_CLOSED]];
  }
}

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
  if (write === 'note-save-phone') {
    // The phone's editor closes at Enter; an ordinary failure opens it again with the draft and the reason.
    open = ordinaryFailure;
    draft = TYPED;
  }
  const note = write === 'note-save' || write === 'note-save-phone';
  const [pressDiffs, settledDiffs] = refused ? refusedDiffs(write, gate) : [null, null];
  return {
    sent: refused ? [] : [REQUESTS[write]],
    failed: note && ordinaryFailure,
    reloaded: gate === 'allow',
    open,
    draft,
    // Only the phone asks its editor to open again, and only on an ordinary failure.
    openEvents: note ? (write === 'note-save-phone' && ordinaryFailure ? 1 : 0) : null,
    pressDiffs,
    settledDiffs,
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
  'OpencodeSessionControls.tsx',
  'OpencodeTurnDiffPanel.tsx',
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

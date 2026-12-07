/**
 * Issue #4398 (a3) — the expectation of the table `opencode-page-gate-4398.test.tsx`, written from the
 * contract (the a3 decisions, with a2's PM decisions as the default observation), never read from the
 * product: nothing here imports `src/`.
 *
 * The rows are the four OpenCode writes of a worktree page: OpencodeSessionControls' run
 * (`POST opencode/session` — `new`, `list` and `fork`; `list` moves opencode's TUI too), its share
 * (`POST opencode/share`, after its confirm) and its unshare (`DELETE opencode/share?instance=`), and
 * OpencodeTurnDiffPanel's run (`POST opencode/diff` — `revert` and `unrevert`, each after its confirm),
 * × what the page's gate and the server answer, × inside a page or outside one. The share state's read
 * (`GET opencode/share`, `refreshShare`) is a read: it is not a row and is never gated.
 *
 * Every row is watched as one invariant over the whole drawing (`document.body.innerHTML` before the press,
 * after every commit of the tree during it, and once settled), not as flags picked per row (a2's PM decision;
 * re-instruction 2 of a3 put the rows that are not refused under it too). A row's `drawings` is the run of
 * the named differences of each drawing against the one before the press (consecutive equal entries merged,
 * the first entry the drawing before the press itself: `[]`). A difference outside the row's names is
 * `unlisted` and red.
 * - refused at the press (`refuse`): nothing at all differs (the confirm is not asked, nothing is pending,
 *   the earlier failure stays).
 * - refused while the confirm is open (`refuse-in-confirm`: share・revert・unrevert — the 401 taken while
 *   the person reads the confirm; it really happens): after the confirm nothing is sent, nothing is pending
 *   and the earlier failure stays (pm-decision-4398-a3.md 3; re-instruction 2: the press's token is checked
 *   once more after the confirm). Only the confirm and its closed Modal differ.
 * - refused in the gate (`refuse-in-gate`: allowed at the press, the 401 injected right before the request
 *   leaves) and the page made again after the press (`recreated-after-press`): the press's own check and
 *   the gate read the same registration in the same synchronous run, so this race does not happen for
 *   real; the rows inject it at the gate's entry. Only the PM's list {@link ALLOWED_RACE_DIFFS} may differ
 *   (pm-decision-4398-a3.md 1, the same kind as a2's: pm-decision-4398-a2-r1.md 1), plus one named,
 *   not-allowed item: the earlier failure is cleared there ({@link knownClearedAtGateEntry} — known / needs
 *   decision, pinned as today's behaviour; re-instruction 2 7).
 * - allowed (`allow`) and the ordinary failures (`500`, `no-response`): the drawing runs as it did before
 *   #4398 (develop) — the earlier failure cleared at the press (after the confirm for share・revert・
 *   unrevert), the pending, then the success (the link shown / gone) or the new failure. The new failure is a
 *   new element, told from the earlier one even with the same words (a no-response after a no-response, the
 *   panel's one `failed` sentence): the press took the earlier off and drew its own (a screen reader hears it
 *   again).
 *   One request, the same URL・`RequestInit` keys・method・every header・body as before.
 * - outside a page (no owner): as before — there is no gate to refuse, so the refusals are not rows.
 */

export type OpencodeWrite =
  | 'session-new'
  | 'session-list'
  | 'session-fork'
  | 'share'
  | 'unshare'
  | 'diff-revert'
  | 'diff-unrevert';

export type GateAnswer =
  | 'allow'
  | 'refuse'
  | 'refuse-in-confirm'
  | 'refuse-in-gate'
  | 'recreated-after-press'
  | '500'
  | 'no-response';
export type PagePlace = 'page' | 'outside';

/** The answers where the page's gate refuses the request (nothing is sent). */
export const REFUSED_ANSWERS: readonly GateAnswer[] = ['refuse', 'refuse-in-confirm', 'refuse-in-gate', 'recreated-after-press'];

/** The gate's answers of the tables, in order. */
export const GATE_ANSWERS: readonly GateAnswer[] = [
  'allow',
  'refuse',
  'refuse-in-confirm',
  'refuse-in-gate',
  'recreated-after-press',
  '500',
  'no-response',
];

export const OPENCODE_WRITES: readonly OpencodeWrite[] = [
  'session-new',
  'session-list',
  'session-fork',
  'share',
  'unshare',
  'diff-revert',
  'diff-unrevert',
];

/** A difference outside the row's allowed list (the whole-drawing comparison's only failing name). */
export const UNLISTED = 'unlisted';

/**
 * The differences a refusal in the gate (or the page made again) may draw — the PM's list
 * (pm-decision-4398-a3.md 1; the source of each item is a2's decision pm-decision-4398-a2-r1.md 1: the same
 * kind as a2's list — neither a failure nor a success, nothing typed is lost). Nothing else may differ.
 */
/**
 * session new・list・fork and unshare, during the press only: the pressed control's spinner and every button
 * disabled while pending, and back (settled: no difference). The same kind as a2's "register button
 * disabled and back" (pm-decision-4398-a2-r1.md 1).
 */
export const PENDING = 'allowed: the pressed control pending (spinner, the buttons disabled) and back';
/**
 * share・diff revert・unrevert, during the press: the confirm is part of the person's press (the gate decides
 * after it). The same item as a2's timer-clear-history (pm-decision-4398-a2-r1.md 1).
 */
export const CONFIRM_DIALOG = 'allowed: the confirm dialog (part of the press)';
/**
 * share・diff revert・unrevert, during and after: the confirm's Modal kept mounted closed for its exit
 * animation (#1114). The same item as a2's timer-clear-history (pm-decision-4398-a2-r1.md 1).
 */
export const CLOSED_MODAL = 'allowed: the closed Modal (exit animation)';

const confirmed = (write: OpencodeWrite): boolean => write === 'share' || write === 'diff-revert' || write === 'diff-unrevert';

export const ALLOWED_RACE_DIFFS: Readonly<Record<OpencodeWrite, readonly string[]>> = {
  'session-new': [PENDING],
  'session-list': [PENDING],
  'session-fork': [PENDING],
  share: [CLOSED_MODAL, CONFIRM_DIALOG],
  unshare: [PENDING],
  'diff-revert': [CLOSED_MODAL, CONFIRM_DIALOG],
  'diff-unrevert': [CLOSED_MODAL, CONFIRM_DIALOG],
};

/**
 * Not allowed — known / needs decision (re-instruction 2 7): a refusal injected at the gate's entry (after
 * the press's own check let it start) clears the earlier failure, as the press does before it sends. Pinned
 * as today's behaviour so that a change is red; never in {@link ALLOWED_RACE_DIFFS}.
 */
export const knownClearedAtGateEntry = (write: OpencodeWrite): string =>
  `known/needs decision: an earlier failure is cleared by a refusal injected at the gate entry (${write})`;

/** The differences of an ordinary press (allowed, 500, no response), as before #4398. */
/** The diff panel's pending: the spinner beside its buttons and the buttons disabled, and back. */
export const PANEL_PENDING = 'the panel pending (spinner, the buttons disabled)';
/** The failure (chip / notice) element shown before the press: gone, or kept / rewritten in place. */
export const EARLIER_FAILURE = 'the earlier failure';
/** A failure element other than the earlier one (drawn anew): the new failure of this press. */
export const NEW_FAILURE = 'a new failure';
/** The published link (shown by a share, taken away by an unshare). */
export const SHARE_LINK = 'the published link';

/**
 * What is shown before the press: nothing, or the failure of an earlier press — refused by the server
 * (`server`: the controls' 500, the panel's 409 busy notice) or with no response (`no-response`: the
 * sentence a second no-response tells again).
 */
export type EarlierFailure = 'none' | 'server' | 'no-response';

const sorted = (names: string[]): string[] => [...new Set(names)].sort();

/** Merges consecutive equal entries (two commits drawing the same thing are one step). */
function run(steps: string[][]): string[][] {
  const out: string[][] = [];
  for (const step of steps.map(sorted)) {
    const last = out[out.length - 1];
    if (!last || last.join('\n') !== step.join('\n')) out.push(step);
  }
  return out;
}

/** The row's drawings (see the header): from the drawing before the press to the settled one. */
function drawingsOf(write: OpencodeWrite, gate: GateAnswer, earlier: EarlierFailure): string[][] {
  const shown = earlier !== 'none';
  // The diff panel's earlier failure came from a confirmed press of its own: its closed Modal is there before.
  const modalBefore = shown && isDiff(write);
  const confirmOpen = modalBefore ? [CLOSED_MODAL, CONFIRM_DIALOG] : [CONFIRM_DIALOG];
  const residue = confirmed(write) && !modalBefore ? [CLOSED_MODAL] : [];
  const cleared = shown ? [EARLIER_FAILURE] : [];
  const pending = isDiff(write) ? PANEL_PENDING : PENDING;
  // The confirm opened, then closed by its answer (the press goes on only after it closed).
  const asked = confirmed(write) ? [confirmOpen, residue] : [];

  if (gate === 'refuse') return [[]];
  if (gate === 'refuse-in-confirm') return run([[], ...asked]);
  if (gate === 'refuse-in-gate' || gate === 'recreated-after-press') {
    const known = shown ? [knownClearedAtGateEntry(write)] : [];
    // Session・unshare: the press is pending until the gate refuses; share・diff: no pending is drawn.
    const during = confirmed(write) ? [] : [[pending, ...known]];
    return run([[], ...asked, ...during, [...residue, ...known]]);
  }
  // allow / 500 / no-response: as before #4398.
  let failure: string[];
  if (gate === 'allow') failure = cleared;
  // A new failure, told from the earlier one by its element (re-instruction 3) even where the words are the
  // same (a no-response after a no-response, the panel's one `failed` sentence for 500 and no response).
  else failure = [...cleared, NEW_FAILURE];
  const link = gate === 'allow' && (write === 'share' || write === 'unshare') ? [SHARE_LINK] : [];
  return run([[], ...asked, [...residue, pending, ...cleared], [...residue, ...failure, ...link]]);
}

/** The worktree the rows press in. */
export const GATE_WORKTREE = 'wt-a3';
/** The opencode instance the rows act on. */
export const INSTANCE = 'opencode';
/** The link the allowed share mints (and the unshare takes down). */
export const SHARE_URL = 'https://opncd.ai/share/a3TestLk';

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

export interface OpencodeGateObservation {
  /** The writes that reached `fetch` (the share state's reads are not counted). */
  sent: SentWrite[];
  /** A failure is shown once settled (the controls' inline chip, the panel's notice). */
  failed: boolean;
  /**
   * The success is drawn: `onActionComplete` called (session), the published link on screen (share), the
   * link gone (unshare); `null` for the diff panel (its success draws nothing).
   */
  completed: boolean | null;
  /** The controls: the share state was read again after the press; `null` for the diff panel. */
  shareReread: boolean | null;
  /**
   * Every row: the named differences of each drawing (before the press, every commit during it, settled)
   * against the drawing before the press, consecutive equal entries merged (see the header).
   */
  drawings: string[][];
}

const JSON_HEADERS = { 'content-type': 'application/json' };
const JSON_INIT_KEYS = ['body', 'headers', 'method'];
const base = `/api/worktrees/${GATE_WORKTREE}`;

const sessionRequest = (action: 'new' | 'list' | 'fork'): SentWrite => ({
  url: `${base}/opencode/session`,
  initKeys: JSON_INIT_KEYS,
  method: 'POST',
  headers: JSON_HEADERS,
  body: { action, instanceId: INSTANCE },
});
const diffRequest = (action: 'revert' | 'unrevert'): SentWrite => ({
  url: `${base}/opencode/diff`,
  initKeys: JSON_INIT_KEYS,
  method: 'POST',
  headers: JSON_HEADERS,
  body: { action, instanceId: INSTANCE },
});

/** Each press's request, as the components sent it before #4398 (the rows press with these arguments). */
export const REQUESTS: Readonly<Record<OpencodeWrite, SentWrite>> = {
  'session-new': sessionRequest('new'),
  'session-list': sessionRequest('list'),
  'session-fork': sessionRequest('fork'),
  share: {
    url: `${base}/opencode/share`,
    initKeys: JSON_INIT_KEYS,
    method: 'POST',
    headers: JSON_HEADERS,
    body: { instanceId: INSTANCE },
  },
  unshare: {
    url: `${base}/opencode/share?instance=${INSTANCE}`,
    initKeys: ['method'],
    method: 'DELETE',
    headers: {},
    body: null,
  },
  'diff-revert': diffRequest('revert'),
  'diff-unrevert': diffRequest('unrevert'),
};

const isDiff = (write: OpencodeWrite): boolean => write === 'diff-revert' || write === 'diff-unrevert';

/** Takes a table row as the mouth hands it; its axes are `write`, `gate`, `place`. */
export function opencodePageGateOracle(table: Record<string, unknown>): OpencodeGateObservation {
  return observe(table.write as OpencodeWrite, table.gate as GateAnswer, 'none');
}

/**
 * The second table (pm-decision-4398-a3.md 3, re-instruction 2): a failure is shown before the press, inside a
 * page. Its axes are `write`, `gate` and `earlier` (how the earlier failure came).
 */
export function opencodeShownFailureOracle(table: Record<string, unknown>): OpencodeGateObservation {
  return observe(table.write as OpencodeWrite, table.gate as GateAnswer, table.earlier as EarlierFailure);
}

function observe(write: OpencodeWrite, gate: GateAnswer, earlier: EarlierFailure): OpencodeGateObservation {
  const refused = REFUSED_ANSWERS.includes(gate);
  const ordinaryFailure = gate === '500' || gate === 'no-response';
  const allowed = gate === 'allow';
  const injected = gate === 'refuse-in-gate' || gate === 'recreated-after-press';
  let shareReread: boolean | null = null;
  if (!isDiff(write)) {
    // Read again after a success that moves the session or the link (not `list`), and after a share that
    // reached the server and failed (500: the setting may have changed under the view). A request with no
    // response, an unshare that failed and a refusal read nothing.
    shareReread = (allowed && write !== 'session-list') || (write === 'share' && gate === '500');
  }
  return {
    sent: refused ? [] : [REQUESTS[write]],
    // An ordinary failure tells its own; a refusal keeps the earlier one — but the injected race at the gate's
    // entry, which clears it (known / needs decision).
    failed: ordinaryFailure || (refused && !injected && earlier !== 'none'),
    completed: isDiff(write) ? null : allowed,
    shareReread,
    drawings: drawingsOf(write, gate, earlier),
  };
}

/**
 * The table contract's `writers`: the files under `src/components/worktree` (and its folders) that match
 * /fetchForHandoffPage\(/ — a2's list and the two #4398 a3 files (OpencodeSessionControls,
 * OpencodeTurnDiffPanel). Paths relative to `src/components/worktree`.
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

/** The a3 write call sites that go through the gate (a call site may serve several presses). */
export const GATED_WRITE_SITES: Readonly<Record<string, number>> = {
  'OpencodeSessionControls.tsx': 3,
  'OpencodeTurnDiffPanel.tsx': 1,
};

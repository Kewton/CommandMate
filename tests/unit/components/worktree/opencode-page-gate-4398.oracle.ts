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
 * A refusal is watched as one invariant over the whole drawing (`document.body.innerHTML` after every
 * commit of the tree), not as flags picked per row (a2's PM decision, the default from the start here):
 * - refused at the press (`refuse`): every drawing during and after the press is the one before it — no
 *   difference at all (the confirm is not asked, nothing is pending, no failure).
 * - refused in the gate (`refuse-in-gate`: allowed at the press, the 401 taken right before the request
 *   leaves) and the page made again after the press (`recreated-after-press`): the same invariant, but for
 *   the named items of {@link ALLOWED_RACE_DIFFS} — the PM's list (pm-decision-4398-a3.md 1, the same kind
 *   as a2's list: pm-decision-4398-a2-r1.md 1 — neither a failure nor a success, nothing typed is lost),
 *   each with its reason below. Anything else is `unlisted` and red.
 * - a failure shown before the press (the controls' inline chip, the panel's notice): a refused press of any
 *   of the three kinds leaves it as it was (pm-decision-4398-a3.md 3 — "nothing happens" keeps the state
 *   before the press); an allowed press clears it and an ordinary failure tells its own, as before.
 *
 * - allowed (`allow`): one request, the same URL・`RequestInit` keys・method・every header・body as before;
 *   the success is what it was (`onActionComplete` for the session, the published link shown for the share,
 *   the link gone for the unshare; the share state is read again after `new`・`fork`・share・unshare).
 * - an ordinary failure (`500`, `no-response`): sent as before and told as before (the negative control) —
 *   the inline failure chip of the controls, the panel's `failed` notice; a failed share reads the share
 *   state again, as before.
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

export type GateAnswer = 'allow' | 'refuse' | 'refuse-in-gate' | 'recreated-after-press' | '500' | 'no-response';
export type PagePlace = 'page' | 'outside';

/** The answers where the page's gate refuses the request (nothing is sent). */
export const REFUSED_ANSWERS: readonly GateAnswer[] = ['refuse', 'refuse-in-gate', 'recreated-after-press'];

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

/** What a press shows before it: nothing, or a failure of an earlier press (the chip, the notice). */
export type ShownBefore = 'nothing' | 'failure';

/**
 * What a refused press draws against the drawing before it: [during the press, once settled]. `refuse`
 * (at the press): nothing. In the gate / made again: the pending of the press (no confirm), or the confirm
 * and its closed Modal (the closed one replaced by the open one during the press) — when an earlier confirm
 * already left its closed Modal before the press (the diff panel's failure shown before), settled is the
 * same drawing.
 */
function refusedDiffs(write: OpencodeWrite, gate: GateAnswer, shown: ShownBefore): [string[], string[]] {
  if (gate === 'refuse') return [[], []];
  if (!confirmed(write)) return [[PENDING], []];
  const modalBefore = shown === 'failure' && isDiff(write);
  return [[CLOSED_MODAL, CONFIRM_DIALOG], modalBefore ? [] : [CLOSED_MODAL]];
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
  /** A failure is shown (the controls' inline chip, the panel's notice). */
  failed: boolean;
  /**
   * The success is drawn: `onActionComplete` called (session), the published link on screen (share), the
   * link gone (unshare); `null` for the diff panel (its success draws nothing).
   */
  completed: boolean | null;
  /** The controls: the share state was read again after the press; `null` for the diff panel. */
  shareReread: boolean | null;
  /** Refused rows: the named differences any drawing during the press showed against the one before it. */
  pressDiffs: string[] | null;
  /** Refused rows: the named differences of the settled drawing against the one before the press. */
  settledDiffs: string[] | null;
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
  return observe(table.write as OpencodeWrite, table.gate as GateAnswer, 'nothing');
}

/**
 * The second table (pm-decision-4398-a3.md 3): a failure is shown before the press, inside a page. Its axes
 * are `write` and `gate`. A refused press keeps it; an allowed one clears it; 500・no response tell theirs.
 */
export function opencodeShownFailureOracle(table: Record<string, unknown>): OpencodeGateObservation {
  return observe(table.write as OpencodeWrite, table.gate as GateAnswer, 'failure');
}

function observe(write: OpencodeWrite, gate: GateAnswer, shown: ShownBefore): OpencodeGateObservation {
  const refused = REFUSED_ANSWERS.includes(gate);
  const ordinaryFailure = gate === '500' || gate === 'no-response';
  const allowed = gate === 'allow';
  let shareReread: boolean | null = null;
  if (!isDiff(write)) {
    // Read again after a success that moves the session or the link (not `list`), and after a share that
    // reached the server and failed (500: the setting may have changed under the view). A request with no
    // response, an unshare that failed and a refusal read nothing.
    shareReread = (allowed && write !== 'session-list') || (write === 'share' && gate === '500');
  }
  const [pressDiffs, settledDiffs] = refused ? refusedDiffs(write, gate, shown) : [null, null];
  return {
    sent: refused ? [] : [REQUESTS[write]],
    // A refusal keeps the failure shown before it (none, or the earlier one).
    failed: ordinaryFailure || (refused && shown === 'failure'),
    completed: isDiff(write) ? null : allowed,
    shareReread,
    pressDiffs,
    settledDiffs,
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

/**
 * The reference reading of "when does `wait` report" once a dialog comes up after a stop that left
 * background work behind (Issue #4879).
 *
 * It does not import src/. The timeline and the rules are written out here; the test
 * (wait-self-resume-dialog-4879.test.ts) plays the same timeline through the real server state and
 * the real poller, and holds what comes out to this.
 *
 * ## The timeline of one row (seconds, the stop is 0)
 *
 *   -300  the prompt (also the chat ledger's newest one); the agent works until the stop
 *      0  the stop. It either says background work will wake the agent, or says nothing
 *    +12  a dialog comes up on the screen (when the row has one)
 *    +17  the same dialog is notified a second time, or for the first time after a forecast (when
 *         the row says so)
 *    +22  the dialog is answered; the composer is back
 *    +24 or +60  Claude's `idle_prompt`
 *    +90  the ending: the agent wakes, or stops again, or the session or its process ends
 *   +110  the stop of the woken turn, when it woke
 *
 * `wait` polls at its start and every 5 s after it.
 *
 * ## The rules
 *
 *   - A stop that promised nothing is reported on the first poll that reads the composer.
 *   - A stop that promised a wake is held from the first poll that reads it. A dialog that comes and
 *     goes does not end the hold: only a turn that opens, a later stop, or the end of the session
 *     or of the process does. After a wake, the woken turn's own stop is what is reported.
 *   - The hold is bounded at 30 min from the stop. A dialog neither restarts nor extends it.
 *   - `--on-prompt agent` still leaves with exit 10 on the first poll that reads the dialog.
 *   - When it leaves with exit 10 or 124, one line on stderr warns that a `wait` started again will
 *     not know of the background work. It is there only if that is so and still matters: the promise
 *     was read, the last payload read no longer shows it, and the bound of the hold has not passed.
 *   - A server without `closedDetail` shows the promise only while the stop is the newest event. With
 *     no dialog in between, its `idle_prompt` ends the hold (as before this Issue).
 *   - known limit: a `wait` that starts after the dialog came up has never read the promise, so it
 *     holds nothing. This is what it answers today, not what would be right.
 */

export const POLL_SEC = 5;

/** Event times, in seconds after the stop. */
export const AT = {
  prompt: -300,
  stop: 0,
  dialog: 12,
  dialogAgain: 17,
  dialogGone: 22,
  ending: 90,
  wokenStop: 110,
} as const;

/** The bound of the hold, from the stop. */
export const HOLD_BOUND_SEC = 30 * 60;
/** Consecutive reads of a finished composer after which the server closes the record itself. */
const READS_TO_CLOSE = 3;

export type Interposed = 'none' | 'notification' | 'forecast' | 'notification-twice' | 'forecast-then-notification';
export type IdleAt = 60 | 24;
export type Ending = 'wake' | 'next-stop' | 'session-end' | 'generation';
export type StopPromise = 'pending' | 'none';
/** `wait`'s start: before the stop, between the stop and the dialog, after the dialog came up. */
export type StartAt = -9 | 1 | 13;
export type ServerShape = 'now' | 'no-closedDetail';
export type OnPrompt = 'human' | 'agent';

export const DIALOGS: readonly Interposed[] = [
  'notification',
  'forecast',
  'notification-twice',
  'forecast-then-notification',
];
export const INTERPOSED: readonly Interposed[] = ['none', ...DIALOGS];
export const IDLE_AT: readonly IdleAt[] = [60, 24];
export const ENDINGS: readonly Ending[] = ['wake', 'next-stop', 'session-end', 'generation'];
export const PROMISES: readonly StopPromise[] = ['pending', 'none'];
export const STARTS: readonly StartAt[] = [1, -9, 13];
export const STARTS_BEFORE_DIALOG: readonly StartAt[] = [1, -9];
export const SERVERS: readonly ServerShape[] = ['now', 'no-closedDetail'];
export const ON_PROMPTS: readonly OnPrompt[] = ['human', 'agent'];

export interface DialogRow {
  interposed: Interposed;
  idleAt: IdleAt;
  ending: Ending;
  promise: StopPromise;
  startAt: StartAt;
  server: ServerShape;
  onPrompt: OnPrompt;
}

/** The dialog as the exit-10 payload names it. */
export interface ReportedPrompt {
  cliToolId: string;
  type: string;
  question: string;
  options: { number: number; label: string }[];
  status: string;
  answerVia: string;
}

/** Everything one run is compared on. Times and holds are seconds. */
export interface Outcome {
  exit: number | null;
  at: number | null;
  basis: string | null;
  held: number | null;
  /** How many times the hold was given up because the agent "has moved past the stop". */
  movedPast: number;
  /** How many lines warned that a `wait` started again does not know of the background work. */
  backgroundNote: number;
  prompt: ReportedPrompt | null;
  /** Whether a payload `wait` read had its record closed by the screen. */
  sawScreenClose: boolean;
}

/** What the permission dialog of the timeline reads as. */
export const DIALOG_PROMPT: ReportedPrompt = {
  cliToolId: 'claude',
  type: 'multiple_choice',
  question: 'Do you want to make this edit to useVirtualKeyboard.ts?',
  options: [
    { number: 1, label: 'Yes' },
    { number: 2, label: 'Yes, allow all edits during this session (shift+tab)' },
    { number: 3, label: 'No' },
  ],
  status: 'pending',
  answerVia: 'screen',
};

/** The first poll at or after `sec`, for a `wait` that started at `start`. */
export function pollAt(start: number, sec: number): number {
  return start + Math.max(0, Math.ceil((sec - start) / POLL_SEC)) * POLL_SEC;
}

/** The first poll whose payload shows the record the screen closed, once the composer is back. */
function screenCloseShownAt(start: number, composerBack: number): number {
  return pollAt(start, composerBack) + READS_TO_CLOSE * POLL_SEC;
}

function reported(at: number, over: Partial<Outcome> = {}): Outcome {
  return {
    exit: 0,
    at,
    basis: 'hook_stop',
    held: null,
    movedPast: 0,
    backgroundNote: 0,
    prompt: null,
    sawScreenClose: false,
    ...over,
  };
}

function handedOver(at: number): Outcome {
  return reported(at, { exit: 10, basis: null, prompt: DIALOG_PROMPT });
}

/**
 * Where the promise is when `wait` leaves: on the last payload it read, only in its memory (a dialog
 * has replaced the record), or nowhere (never made, or overtaken by a turn).
 */
export type PromiseAtExit = 'published' | 'remembered' | 'none';

/** How many warnings an exit 10 or 124 at `at` prints. */
function backgroundNotes(at: number, promise: PromiseAtExit): number {
  return promise === 'remembered' && at < HOLD_BOUND_SEC ? 1 : 0;
}

/** How `--on-prompt agent` leaves on the dialog, without the count of released holds. */
export function agentHandover(start: number): Pick<Outcome, 'exit' | 'at' | 'prompt'> {
  const { exit, at, prompt } = handedOver(pollAt(start, AT.dialog));
  return { exit, at, prompt };
}

/** The tables' oracle: a row's cells are the axes of {@link DialogRow}. */
export function dialogOracle(cells: Record<string, unknown>): Outcome {
  const row = cells as unknown as DialogRow;
  const start = row.startAt;
  const hasDialog = row.interposed !== 'none';
  const firstReadOfStop = pollAt(start, AT.stop);
  const dialogIsUp = hasDialog && firstReadOfStop >= AT.dialog;

  // Nothing to hold on. For a promise this is the known limit: it was never read.
  if (row.promise === 'none' || dialogIsUp) {
    if (!dialogIsUp) return reported(firstReadOfStop);
    return row.onPrompt === 'agent' ? handedOver(firstReadOfStop) : reported(pollAt(start, AT.dialogGone));
  }

  if (hasDialog && row.onPrompt === 'agent') {
    const at = pollAt(start, AT.dialog);
    return { ...handedOver(at), backgroundNote: backgroundNotes(at, 'remembered') };
  }

  // Without a dialog, a server that has no `closedDetail` loses the promise to the `idle_prompt`.
  if (!hasDialog && row.server === 'no-closedDetail') {
    const release = pollAt(start, row.idleAt);
    return reported(release, { held: release - firstReadOfStop, movedPast: 1 });
  }

  const release = pollAt(start, AT.ending);
  const at = row.ending === 'wake' ? pollAt(start, AT.wokenStop) : release;
  return reported(at, {
    held: release - firstReadOfStop,
    movedPast: 1,
    sawScreenClose: hasDialog && screenCloseShownAt(start, AT.dialogGone) <= at,
  });
}

/** Held from `heldFrom` through the dialog until the wake, and reported on the woken turn's stop. */
export function heldUntilWake(start: number, heldFrom: number): Outcome {
  return reported(pollAt(start, AT.wokenStop), {
    held: pollAt(start, AT.ending) - heldFrom,
    movedPast: 1,
    sawScreenClose: true,
  });
}

/** `ask` judges its stop once more on a settled frame, half a second after the poll that read it. */
export const SETTLE_SEC = 0.5;

export function askHeldUntilWake(start: number): Outcome {
  const wait = heldUntilWake(start, pollAt(start, AT.stop));
  return { ...wait, at: (wait.at as number) + SETTLE_SEC };
}

/**
 * A second stop that promises again, after the dialog, and no wake: the hold on the first ends there,
 * and the second is held to its own bound.
 */
export function heldToSecondBound(start: number, secondStopAt: number): Outcome {
  const secondHoldFrom = pollAt(start, secondStopAt);
  const at = pollAt(start, secondStopAt + HOLD_BOUND_SEC);
  const heldOnFirst = secondHoldFrom - pollAt(start, AT.stop);
  return reported(at, { held: heldOnFirst + (at - secondHoldFrom), movedPast: 1, sawScreenClose: true });
}

/** No wake ever comes: reported at the bound, counted from the stop and not from the dialog. */
export function heldToBound(start: number): Outcome {
  const at = pollAt(start, HOLD_BOUND_SEC);
  return reported(at, { held: at - pollAt(start, AT.stop), sawScreenClose: true });
}

/** `--timeout` ends a held wait, after the dialog has taken the promise off the payload. */
export function timedOut(start: number, timeoutSec: number): Outcome {
  const at = pollAt(start, start + timeoutSec);
  // The poll at the deadline reads nothing, so the last payload is one poll older.
  const lastRead = at - POLL_SEC;
  return reported(at, {
    exit: 124,
    basis: null,
    backgroundNote: backgroundNotes(at, 'remembered'),
    sawScreenClose: screenCloseShownAt(start, AT.dialogGone) <= lastRead,
  });
}

/** `--stall-timeout` ends a held wait: the last change of the screen is the composer coming back. */
export function stalled(start: number, stallSec: number): Outcome {
  const lastChange = pollAt(start, AT.dialogGone);
  const at = pollAt(start, lastChange + stallSec);
  return reported(at, {
    exit: 124,
    basis: null,
    backgroundNote: backgroundNotes(at, 'remembered'),
    sawScreenClose: screenCloseShownAt(start, AT.dialogGone) <= at - POLL_SEC,
  });
}

/** The session disappears while the wait is held. */
export function sessionGone(start: number, goneAt: number): Outcome {
  const at = pollAt(start, goneAt);
  return reported(at, {
    basis: 'session_gone',
    held: at - pollAt(start, AT.stop),
    sawScreenClose: screenCloseShownAt(start, AT.dialogGone) <= at,
  });
}

/** An upstream fault is drawn while the wait is held; it is judged on the settled frame. */
export function upstreamFault(start: number, faultAt: number): Outcome {
  const firstRead = pollAt(start, faultAt);
  const at = firstRead + SETTLE_SEC;
  // The third read of a finished composer is the fault's own first poll; the settle reads the result.
  const thirdRead = pollAt(start, AT.dialogGone) + (READS_TO_CLOSE - 1) * POLL_SEC;
  return reported(at, { exit: 11, basis: null, sawScreenClose: thirdRead < at });
}

/** A server without a turn record: the dialog ends the hold, as before this Issue. */
export function releasedByDialog(start: number): Outcome {
  return reported(pollAt(start, AT.dialogGone), {
    held: pollAt(start, AT.dialog) - pollAt(start, AT.stop),
    movedPast: 1,
  });
}

/** The agent's process was replaced while it was starting: the promise died with the old one. */
export function releasedByRestart(start: number, startingDone: number): Outcome {
  return reported(pollAt(start, AT.dialogGone), {
    held: pollAt(start, startingDone) - pollAt(start, AT.stop),
    movedPast: 1,
  });
}

/** What the rows about the warning are compared on. */
export type NotedExit = Pick<Outcome, 'exit' | 'at' | 'backgroundNote'>;

const notedExit = (exit: number, at: number, promise: PromiseAtExit): NotedExit => ({
  exit,
  at,
  backgroundNote: backgroundNotes(at, promise),
});

/** A selection list is handed over on the first poll that reads it. */
export function selectionListHandover(start: number, shownAt: number, promise: PromiseAtExit): NotedExit {
  return notedExit(10, pollAt(start, shownAt), promise);
}

/** A screen nothing can read is handed over once it has stayed up for 60 s of polls. */
export function unreadableHandover(start: number, shownAt: number, promise: PromiseAtExit): NotedExit {
  const DWELL_SEC = 60;
  return notedExit(10, pollAt(start, pollAt(start, shownAt) + DWELL_SEC), promise);
}

/** A dialog inside the woken turn: that turn has overtaken the promise. */
export function wokenTurnHandover(start: number, shownAt: number): NotedExit {
  return notedExit(10, pollAt(start, shownAt), 'none');
}

/** `--timeout` ends the wait, whatever is on the screen. */
export function timeoutExit(start: number, timeoutSec: number, promise: PromiseAtExit): NotedExit {
  return notedExit(124, pollAt(start, start + timeoutSec), promise);
}

/** The whole warning, as each of the two exits words it. */
export function backgroundNoteLine(exit: 10 | 124, worktreeId: string, stopIso: string): string {
  const restarted = exit === 10 ? 'started again after this prompt is answered' : 'started again';
  return (
    `Note: ${worktreeId} said at its stop (stoppedAt=${stopIso}) that background work was still running. ` +
    `A wait ${restarted} does not know that, and can report completion before that work is done.`
  );
}

/** A stop that promised nothing, first read under an unreadable screen: reported once the composer is back. */
export function unheldAfterDialog(start: number): Outcome {
  return reported(pollAt(start, AT.dialogGone));
}

/** What the known-limit rows are compared on: how `wait` ended, not how long it says it held. */
export type Ended = Pick<Outcome, 'exit' | 'at' | 'basis'>;

/**
 * known limit: answering a question opens a turn, which ends the hold. No stop comes for that turn,
 * so once the screen has closed it and stayed still for 60 s, `wait` reports, background work or not.
 */
export function questionAnsweredThenQuiet(start: number): Ended {
  const QUIET_SEC = 60;
  return { exit: 0, at: pollAt(start, screenCloseShownAt(start, AT.dialogGone) + QUIET_SEC), basis: 'hook_stop' };
}

/** known limit: a dialog still up at the bound; `wait` reports as soon as it is answered. */
export function dialogOutlastsBound(start: number, answeredAt: number): Ended {
  return { exit: 0, at: pollAt(start, answeredAt), basis: 'hook_stop' };
}

/** The parts of a hold line that say which stop it is about, and where the promise was read. */
export interface HoldLineFacts {
  stoppedAt: string | null;
  detail: string | null;
  namesClose: boolean;
}

/** The field the promise is read from on each server. */
export const PROMISE_FIELD: Readonly<Record<ServerShape, string>> = {
  now: 'closedDetail',
  'no-closedDetail': 'lastEventDetail',
};

/** A hold on a promise that is no longer on the payload: its own stop and field, no other record's close. */
export function rememberedHoldLine(server: ServerShape, stopIso: string): HoldLineFacts {
  return { stoppedAt: stopIso, detail: `${PROMISE_FIELD[server]}=self_resume_pending`, namesClose: false };
}

/** The whole hold line while the promise is on the payload, on the poll the hold starts. */
export function publishedHoldLine(server: ServerShape, worktreeId: string, stopIso: string, turnId: string): string {
  return (
    `Waiting: ${worktreeId} ended its turn with background work still running ` +
    `(stoppedAt=${stopIso}, ${PROMISE_FIELD[server]}=self_resume_pending, turn=${turnId} closedBy=stop); ` +
    'it resumes by itself when that work finishes. Not reporting completion ' +
    `(held 0s, at most ${HOLD_BOUND_SEC}s after the stop).`
  );
}

/**
 * The reference reading of "when does `wait` complete after a stop that left background work
 * behind" (Issue #4613).
 *
 * It does not import src/. The timeline and the rules are written out here as the issue, its
 * RCA (§3, §4) and the rules of #1839, #2614 and #3430 state them; the table test
 * (wait-self-resume-claude-3430.test.ts) builds `current-output` from the same timeline and
 * holds what `wait` really does to this.
 *
 * ## The timeline of one row (times relative to the first stop, `S`)
 *
 *   - `S - 5 min`  the prompt (`user_prompt_submit`, and the chat ledger's newest prompt)
 *   - `S`          the stop. Its detail is `self_resume_pending` or none
 *   - `S + 60 s`   Claude's `Notification(idle_prompt)`, when the row has one and nothing else
 *                  was heard in those 60 s (Claude sends it 60 s after any stop it stays idle at)
 *   - the wake     a `user_prompt_submit` (the `<task-notification>`, not a ledger prompt) 21 s or
 *                  3 min after the stop, or never; the woken turn stops 60 s later, without detail
 *   - `wait`       starts 60 s before the stop (the turn is still running), 10 s after it, or 61 s
 *                  after it (after the `idle_prompt`, when there is one)
 *
 * The close axis is the server's `closedBy` on the turn the first stop ended: `stop`, or the
 * same turn retired as `generation` / `session_end` (written over the record, as
 * wait-self-resume-2614.test.ts does).
 *
 * The server axis: `closedDetail` is a server that publishes the closed stop's detail on the turn
 * record (this Issue); `old` publishes the four turn fields only.
 *
 * ## The rules
 *
 *   R1 (#1839, #1930) A turn open when `wait` starts is waited for until a stop closes it.
 *   R2 (#2614, #3430) A stop that closed the turn (`closedBy: stop`) and said
 *      `self_resume_pending` is held: the hold ends when the agent wakes (a turn opens) and the
 *      woken turn's own stop is what completes, or at the bound — 30 min from the stop.
 *   R3 (#1839) `idle_prompt` opens no turn and closes none, so it changes none of the above.
 *   R4 (#2614) A turn closed by anything but the agent's `stop` is not held.
 *   R5 (I6) A server without `closedDetail` keeps the reading it always had: the hold lasts only
 *      while that stop is the newest event, so its `idle_prompt` ends the hold and `wait`
 *      completes on that poll; a `wait` that starts after it does not hold at all.
 *   R6 (I1) A stop that is not held completes on the first poll that sees it.
 *
 * Every completion is `exit 0` with `basis=hook_stop`. `held` is whether the completion line
 * carries `heldForSelfResume=` (some poll was held).
 */

export type StopDetail = 'self_resume_pending' | 'none';
export type IdleAfterStop = 'none' | '+60s';
export type WaitStart = 'working' | 'stop+10s' | 'stop+61s';
export type Wake = 'never' | '+21s' | '+3min';
export type ClosedBy = 'stop' | 'generation' | 'session_end';
export type ServerShape = 'closedDetail' | 'old';

export const STOP_DETAILS: readonly StopDetail[] = ['none', 'self_resume_pending'];
export const IDLE_AFTER_STOP: readonly IdleAfterStop[] = ['none', '+60s'];
export const WAIT_STARTS: readonly WaitStart[] = ['stop+10s', 'working', 'stop+61s'];
export const WAKES: readonly Wake[] = ['never', '+21s', '+3min'];
export const CLOSED_BY: readonly ClosedBy[] = ['stop', 'generation', 'session_end'];
export const SERVER_SHAPES: readonly ServerShape[] = ['closedDetail', 'old'];

export interface SelfResumeRow {
  detail: StopDetail;
  idle: IdleAfterStop;
  start: WaitStart;
  wake: Wake;
  close: ClosedBy;
  server: ServerShape;
}

/** Which instant of the timeline the `Completed:` line came right after. */
export type CompletedOn = 'stop' | 'first-poll' | 'idle_prompt' | 'wake-stop' | 'bound';

export interface SelfResumeOutcome {
  exit: number;
  completedOn: CompletedOn;
  basis: string;
  held: boolean;
}

/** The prompt, before the first stop. */
export const PROMPT_BEFORE_STOP_MS = 5 * 60_000;
/** Claude's `idle_prompt` after a stop it stays idle at (measured: 60.0 s, RCA §1-2). */
export const IDLE_PROMPT_AFTER_STOP_MS = 60_000;
/** The bound of a self-resume hold (#2614: 30 min). */
export const HOLD_BOUND_MS = 30 * 60_000;
/** How long the woken turn runs before its own stop. */
export const WOKEN_TURN_MS = 60_000;

export const START_OFFSET_MS: Readonly<Record<WaitStart, number>> = {
  working: -60_000,
  'stop+10s': 10_000,
  'stop+61s': 61_000,
};

export const WAKE_OFFSET_MS: Readonly<Record<Wake, number | null>> = {
  never: null,
  '+21s': 21_000,
  '+3min': 180_000,
};

/** The `idle_prompt` after the first stop, relative to it, or null when the row has none. */
export function idleOffsetMs(row: Pick<SelfResumeRow, 'idle' | 'wake'>): number | null {
  if (row.idle === 'none') return null;
  const wake = WAKE_OFFSET_MS[row.wake];
  // Claude sends it only to a composer that stayed idle for those 60 s.
  if (wake !== null && wake <= IDLE_PROMPT_AFTER_STOP_MS) return null;
  return IDLE_PROMPT_AFTER_STOP_MS;
}

function completion(completedOn: CompletedOn, held: boolean): SelfResumeOutcome {
  return { exit: 0, completedOn, basis: 'hook_stop', held };
}

/** The table's oracle: a row's cells are the axes of {@link SelfResumeRow}. */
export function selfResumeOracle(cells: Record<string, unknown>): SelfResumeOutcome {
  return expectedCompletion(cells as unknown as SelfResumeRow);
}

function expectedCompletion(row: SelfResumeRow): SelfResumeOutcome {
  const start = START_OFFSET_MS[row.start];
  const wake = WAKE_OFFSET_MS[row.wake];
  const wokenStop = wake === null ? null : wake + WOKEN_TURN_MS;

  // R1: `wait` starts inside the woken turn — it waits for that turn's stop, which has no detail.
  if (wake !== null && wokenStop !== null && start >= wake && start < wokenStop) {
    return completion('wake-stop', false);
  }

  const seenOn: CompletedOn = start < 0 ? 'stop' : 'first-poll';
  // R4, R6: nothing to hold.
  if (row.detail !== 'self_resume_pending' || row.close !== 'stop') return completion(seenOn, false);

  // R5: a server without the field holds only while that stop is the newest event.
  if (row.server === 'old') {
    const idle = idleOffsetMs(row);
    if (idle !== null && (wake === null || idle < wake)) {
      return start >= idle ? completion('first-poll', false) : completion('idle_prompt', true);
    }
  }

  // R2, R3: held until the wake, whose turn's stop completes; or until the bound.
  return wake === null ? completion('bound', true) : completion('wake-stop', true);
}

/**
 * The reference reading of "a send to a stopped instance with the screen's choice" (Issue #4610, the
 * human's decision 12-06: 案 A — wake the instance and deliver in one operation; brief-4610 §2 S1〜S7,
 * design `docs/design/mem-ui-4227.md` §3.2). Written from the invariants, never from the product: it
 * imports nothing from `src/`. It simulates the ledger (`session_brief_boundaries`) row by row.
 *
 * The writers of the ledger's rows (src matching /openLaunchBoundary\(|openBoundary\(/):
 * `session-brief-db.ts` (`openBoundary`), `session-boundary.ts` (`openLaunchBoundary`, the hook intake,
 * a reset typed by a send), `session-brief.ts` (`force`'s explicit row), `agent-session-lifecycle.ts`
 * (`beginAgentSession` → `openLaunchBoundary`). Rows here are opened by: the setup's launch (A), this
 * request's own launch in the route (`startSessionForSend`), another send's launch this one joins, the
 * hook intake (`/clear`, `startup`), a launch that fires after this request's start returned, and the
 * delivery's own relaunch (`auto_restart`, `opened_by_send`).
 *
 * The one exception (S1): `decline` only. The row the screen showed (A) is replaced by B when all hold:
 * this request's launch opened exactly one row B (recorded inside the launch, in the same synchronous
 * stretch as the row's opening), the row current right before B was A and it was `pending`, and at the
 * plan B is the current row and `pending`. Otherwise A stays the shown row, and today's predicate
 * answers (`superseded` for a replaced A). Everything else (`full`, `auto`, `skip`, `force`, a running
 * instance) is as today (S4).
 */

export type Choice = 'decline' | 'full' | 'auto' | 'skip' | 'force';
/**
 * Who opens rows while the request wakes the instance:
 *  - `none`: the instance is running; nothing is launched;
 *  - `self`: this request's launch opens one row (B);
 *  - `reuse`: this request's start opens none (a healthy pane reused);
 *  - `self-two`: this request's launch opens two (codex's update relaunch into the same pane);
 *  - `joined`: another send's launch is in flight; this request joins it (that launch opens B);
 *  - `clear-in-launch`: a `/clear` hook opens X inside this request's launch, before its own row;
 *  - `hook-binds`: after this request's row, a `startup` hook binds its conversation to it;
 *  - `hook-opens`: after this request's row, a `/clear` hook opens another row;
 *  - `late-launch`: this request's start opens none, and a launch it scheduled fires after it returned;
 *  - `start-fails`: this request's launch opens its row, then the start throws;
 *  - `other-instance-in-launch`: inside this request's launch, another instance of the worktree
 *    (`codex-2`) opens its own launch row first; then this request's launch opens B (only the target
 *    instance's rows are this request's);
 *  - `other-worktree-in-launch`: inside this request's launch, the same instance id (`codex`) of
 *    another worktree (`wt-other`) opens its launch row first; then this request's launch opens B.
 */
export type Waker =
  | 'none'
  | 'self'
  | 'reuse'
  | 'self-two'
  | 'joined'
  | 'clear-in-launch'
  | 'hook-binds'
  | 'hook-opens'
  | 'late-launch'
  | 'start-fails'
  | 'other-instance-in-launch'
  | 'other-worktree-in-launch';
/** A before the launch: `pending`, held by another send's claim, or used up (sent with a brief). */
export type ABefore = 'pending' | 'claimed' | 'used';
/**
 * B after this request's start returned and before its plan: still `pending`; used up by another
 * send (`auto`, sent with its brief); or held by another send's live claim (its body typed once this
 * request has answered). Either way the other send ends with B sent with its brief.
 */
export type BAfter = 'pending' | 'used' | 'claimed';
/** How the delivery ended: the sender confirmed, threw after typing, or refused before any key. */
export type Outcome = 'sent' | 'unknown' | 'not_sent';
export type YesNo = 'no' | 'yes';

export const CHOICES: readonly Choice[] = ['decline', 'full', 'auto', 'skip', 'force'];
export const WAKERS: readonly Waker[] = [
  'none',
  'self',
  'reuse',
  'self-two',
  'joined',
  'clear-in-launch',
  'hook-binds',
  'hook-opens',
  'late-launch',
  'start-fails',
  'other-instance-in-launch',
  'other-worktree-in-launch',
];
export const A_BEFORE: readonly ABefore[] = ['pending', 'claimed', 'used'];
export const B_AFTER: readonly BAfter[] = ['pending', 'used', 'claimed'];
/** The other send's body (`bAfter` other than `pending`). */
export const OTHER_BODY = 'other';
/** The worktree's other instance (`other-instance-in-launch`). */
export const OTHER_INSTANCE = 'codex-2';
/** Another worktree (`other-worktree-in-launch`): its instance `codex` is not this request's target. */
export const OTHER_WORKTREE = 'wt-other';

/**
 * T3 (the successor established, then a change): `decline`, this request's own launch opened B with A
 * `pending` before it, so the plan takes B as the successor. Then, from the final reading's table
 * (`session-brief-final-reading-4227`'s `CHANGES`, applied to B), while this request waits for the
 * input lock after its plan:
 *  - `none`: nothing (201, B `skipped(declined)`);
 *  - `other_takes_b`: another send (`auto`) takes B and sends it with its brief → `claimed`;
 *  - `seeded_claim`: another process's claim is put on B → `claimed`;
 *  - `instance_remade`: the instance is deleted and made again under the same id → `incarnation_changed`;
 *  - `a_to_b`: a new row C opens (B → C) → `superseded`;
 *  - `mode_off` → `off`; `inject_off` → `disabled`; `membership` (HEAD moves) → `settings_changed`;
 *  - `worktree_remade`: the worktree is deleted and made again under the same id → `worktree_changed`
 *    (the delete takes the worktree's rows with it, A included: the 409's `boundary` is `null`);
 *  - `claimed_and_remade`: both at once — another process's claim is put on B and the instance is
 *    made again → `incarnation_changed` (the predicate reads the instance, condition 4, before the
 *    row's state, condition 5).
 * And two stops of the plan itself, after it took B:
 *  - `inject_off_before`: `injectOnStart` is off before the request → `disabled`;
 *  - `instance_remade_before_plan`: the instance is made again after the start, before the plan →
 *    `incarnation_changed`.
 * The 409 names A (`boundary`), whatever the reason (PM decision P2-2); nothing is typed for this
 * request. `instance_remade*` rows run with `codex` on the worktree's roster (the rows record it).
 */
export type Change =
  | 'none'
  | 'other_takes_b'
  | 'seeded_claim'
  | 'instance_remade'
  | 'a_to_b'
  | 'mode_off'
  | 'inject_off'
  | 'membership'
  | 'worktree_remade'
  | 'claimed_and_remade'
  | 'inject_off_before'
  | 'instance_remade_before_plan';
export const CHANGES: readonly Change[] = [
  'none',
  'other_takes_b',
  'seeded_claim',
  'instance_remade',
  'a_to_b',
  'mode_off',
  'inject_off',
  'membership',
  'worktree_remade',
  'claimed_and_remade',
  'inject_off_before',
  'instance_remade_before_plan',
];
/** Whether a change runs with `codex` on the roster (made again under the same id). */
export function onRosterFor(change: Change): boolean {
  return change === 'instance_remade' || change === 'instance_remade_before_plan' || change === 'claimed_and_remade';
}
/**
 * Every reason the final reading's one predicate (and the plan's stops) can answer once the successor
 * is taken (design §3.2, conditions 1〜5): the reasons T3's 409 rows must show, no more, no fewer.
 */
export const SUCCESSOR_ABORT_REASONS: readonly string[] = [
  'worktree_changed',
  'off',
  'disabled',
  'settings_changed',
  'superseded',
  'incarnation_changed',
  'claimed',
];
export const OUTCOMES: readonly Outcome[] = ['sent', 'unknown', 'not_sent'];
export const YES_NO: readonly YesNo[] = ['no', 'yes'];

export const WT = 'wt-brief-4274';
export const FAKE_BRIEF = '[[brief:fixed]]';
export const BODY = 'x';

/** Every column of a row; ids as `#<seq>`, the volatile ones as what they are. */
export interface RowImage {
  /** `#<seq>` for the target instance (`codex`), `<instance>#<seq>` for another instance of the worktree. */
  id: string;
  worktreeId: string;
  instanceId: string;
  cliToolId: string;
  /** `set`: an incarnation was recorded (the instance on the roster). */
  instanceIncarnation: 'set' | null;
  onRoster: boolean;
  seq: number;
  kind: string;
  evidence: string;
  conversationId: string | null;
  late: boolean;
  openedAt: 'number';
  observationKey: string | null;
  /** `token`: a send's claim token. */
  openedBySend: 'token' | null;
  resetSendToken: null;
  state: string;
  skipReason: string | null;
  /** `token`: this send's (or the setup send's) claim; `other`: another live send's; `seeded`: another process's. */
  claimToken: 'token' | 'other' | 'seeded' | null;
  attempts: number;
  lastOutcome: string | null;
  briefBytes: number | null;
  briefMode: string | null;
  includedIds: string[] | null;
  settledAt: 'set' | null;
}

export interface Observation {
  status: number;
  json: Record<string, unknown>;
  typed: string[];
  rows: RowImage[];
}

const START_FAILED = 'Failed to start codex session: boom';
const UNKNOWN_ERROR =
  'Failed to send message to codex: the pane answered something unexpected [send state: indeterminate (send-error): part of the message may have been typed or submitted. CommandMate does not resend it; do not resend before checking the pane (`commandmate capture <worktree-id> --pane`), or it may arrive twice.]';
const NOT_SENT_ERROR =
  'Failed to send message to codex: load-buffer failed [send state: not-sent (paste-not-started): the message was not typed. CommandMate does not resend it; send it again once the input prompt is back (`commandmate prompt <worktree-id> --json` shows the screen and lastSend).]';

function newRow(seq: number, kind: string, evidence: string, extra: Partial<RowImage> = {}, instanceId = 'codex', worktreeId = WT): RowImage {
  return {
    id: worktreeId !== WT ? `${worktreeId}/${instanceId}#${seq}` : instanceId === 'codex' ? `#${seq}` : `${instanceId}#${seq}`,
    worktreeId,
    instanceId,
    cliToolId: 'codex',
    instanceIncarnation: null,
    onRoster: false,
    seq,
    kind,
    evidence,
    conversationId: null,
    late: false,
    openedAt: 'number',
    observationKey: null,
    openedBySend: null,
    resetSendToken: null,
    state: 'pending',
    skipReason: null,
    claimToken: null,
    attempts: 0,
    lastOutcome: null,
    briefBytes: null,
    briefMode: null,
    includedIds: null,
    settledAt: null,
    ...extra,
  };
}

/** A row used up with the brief in front of a body that went in. */
function sentWithBrief(row: RowImage): void {
  Object.assign(row, {
    state: 'sent',
    claimToken: 'token',
    lastOutcome: 'sent',
    briefBytes: FAKE_BRIEF.length,
    briefMode: 'on',
    includedIds: ['n1'],
    settledAt: 'set',
  });
}

class Ledger {
  constructor(private readonly onRoster: boolean) {}
  rows: RowImage[] = [];
  /** Rows of the worktree's other instance (observed after the target's). */
  others: RowImage[] = [];

  all(): RowImage[] {
    return [...this.rows, ...this.others];
  }

  current(): RowImage {
    return this.rows[this.rows.length - 1];
  }

  /** `openBoundary`: every `pending` row superseded, then the new row (the current one). */
  open(kind: string, evidence: string, extra: Partial<RowImage> = {}): RowImage {
    for (const row of this.rows) {
      if (row.state === 'pending') Object.assign(row, { state: 'superseded', settledAt: 'set' });
    }
    const row = newRow(this.rows.length + 1, kind, evidence, {
      ...(this.onRoster ? { onRoster: true, instanceIncarnation: 'set' as const } : {}),
      ...extra,
    });
    this.rows.push(row);
    return row;
  }
}

export interface Row {
  choice: Choice;
  waker: Waker;
  aBefore: ABefore;
  bAfter: BAfter;
  change: Change;
  outcome: Outcome;
  relaunchInDelivery: YesNo;
}

/** The oracle: from the row's axes alone. */
export function expectedObservation(input: Record<string, unknown>): Observation {
  const row: Row = {
    choice: input.choice as Choice,
    waker: input.waker as Waker,
    aBefore: (input.aBefore as ABefore | undefined) ?? 'pending',
    bAfter: (input.bAfter as BAfter | undefined) ?? 'pending',
    change: (input.change as Change | undefined) ?? 'none',
    outcome: (input.outcome as Outcome | undefined) ?? 'sent',
    relaunchInDelivery: (input.relaunchInDelivery as YesNo | undefined) ?? 'no',
  };
  const ledger = new Ledger(onRosterFor(row.change));
  const a = ledger.open('launch', 'launch');
  if (row.aBefore === 'used') sentWithBrief(a);
  if (row.aBefore === 'claimed') Object.assign(a, { state: 'claimed', claimToken: 'other' });

  // The launch. `recorded`: the rows this request's own launch opened, each with the row current
  // right before it (and that row's state then).
  const recorded: { opened: RowImage; previous: { id: string; state: string } }[] = [];
  const ownLaunch = (): void => {
    const previous = { id: ledger.current().id, state: ledger.current().state };
    recorded.push({ opened: ledger.open('launch', 'launch'), previous });
  };
  const clearHook = (): void => {
    ledger.open('reset', 'hook', { conversationId: 's-clear', observationKey: 'clear:s-clear' });
  };
  switch (row.waker) {
    case 'none':
    case 'reuse':
      break;
    case 'self':
      ownLaunch();
      break;
    case 'self-two':
      ownLaunch();
      ownLaunch();
      break;
    case 'joined':
    case 'late-launch':
      ledger.open('launch', 'launch');
      break;
    case 'clear-in-launch':
      clearHook();
      ownLaunch();
      break;
    case 'hook-binds':
      ownLaunch();
      Object.assign(ledger.current(), { conversationId: 's-start', observationKey: 'startup:s-start' });
      break;
    case 'hook-opens':
      ownLaunch();
      clearHook();
      break;
    case 'other-instance-in-launch':
      ledger.others.push(newRow(1, 'launch', 'launch', {}, OTHER_INSTANCE));
      ownLaunch();
      break;
    case 'other-worktree-in-launch':
      ledger.others.push(newRow(1, 'launch', 'launch', {}, 'codex', OTHER_WORKTREE));
      ownLaunch();
      break;
    case 'start-fails':
      ownLaunch();
      return { status: 500, json: { error: START_FAILED }, typed: [], rows: ledger.all() };
  }

  // Another send between this request's start and its plan, on the row then current (B).
  const otherTyped: string[] = [];
  if (row.bAfter !== 'pending') {
    sentWithBrief(ledger.current());
    otherTyped.push(`${FAKE_BRIEF}\n\n${OTHER_BODY}`);
  }

  const strict = row.choice === 'decline' || row.choice === 'full';
  let shown = a;
  if (row.choice === 'decline' && recorded.length === 1) {
    const { opened, previous } = recorded[0];
    const current = ledger.current();
    if (previous.id === a.id && previous.state === 'pending' && current === opened && current.state === 'pending') shown = opened;
  }
  const current = ledger.current();
  const briefed = `${FAKE_BRIEF}\n\n${BODY}`;
  const refusedWith = (reason: string, boundary: { id: string; state: string } | null): Observation => ({
    status: 409,
    json: { code: 'brief_choice', reason, boundary, error: 'boundary_changed', sendOutcome: 'not_sent' },
    typed: otherTyped,
    rows: ledger.all(),
  });

  // T3: the plan's own stops after it took the successor, then the changes before the final reading.
  if (row.change !== 'none') {
    const aImage = (): { id: string; state: string } => ({ id: a.id, state: a.state });
    switch (row.change) {
      case 'instance_remade_before_plan':
        return refusedWith('incarnation_changed', aImage());
      case 'inject_off_before':
        return refusedWith('disabled', aImage());
      case 'worktree_remade':
        ledger.rows = [];
        ledger.others = ledger.others.filter((r) => r.worktreeId !== WT);
        return refusedWith('worktree_changed', null);
      case 'mode_off':
        return refusedWith('off', aImage());
      case 'inject_off':
        return refusedWith('disabled', aImage());
      case 'membership':
        return refusedWith('settings_changed', aImage());
      case 'a_to_b':
        ledger.open('launch', 'launch');
        return refusedWith('superseded', aImage());
      case 'instance_remade':
        return refusedWith('incarnation_changed', aImage());
      case 'other_takes_b':
        sentWithBrief(current);
        otherTyped.push(`${FAKE_BRIEF}\n\n${OTHER_BODY}`);
        return refusedWith('claimed', aImage());
      case 'seeded_claim':
        Object.assign(current, { state: 'claimed', claimToken: 'seeded' });
        return refusedWith('claimed', aImage());
      case 'claimed_and_remade':
        Object.assign(current, { state: 'claimed', claimToken: 'seeded' });
        return refusedWith('incarnation_changed', aImage());
    }
  }

  if (strict) {
    // The other send's row is not `pending` at the plan: no successor, and A is not current.
    if (current !== shown || current.state === 'superseded') {
      return {
        status: 409,
        json: { code: 'brief_choice', reason: 'superseded', boundary: { id: a.id, state: a.state }, error: 'boundary_changed', sendOutcome: 'not_sent' },
        typed: otherTyped,
        rows: ledger.all(),
      };
    }
    if (current.state === 'claimed') {
      return {
        status: 409,
        json: { code: 'brief_choice', reason: 'claimed', boundary: { id: a.id, state: a.state }, error: 'boundary_changed', sendOutcome: 'not_sent' },
        typed: otherTyped,
        rows: ledger.all(),
      };
    }
  }

  // The delivery, on the row the plan settled on.
  const typedText = row.choice === 'decline' || row.choice === 'skip' ? BODY : briefed;
  const claims = row.choice !== 'skip' && current.state === 'pending';
  if (claims) Object.assign(current, { state: 'claimed', claimToken: 'token' });
  if (row.relaunchInDelivery === 'yes') ledger.open('auto_restart', 'launch', { openedBySend: 'token' });

  if (row.choice === 'skip') {
    return { status: 201, json: { brief: { state: 'skipped', reason: 'no_brief' } }, typed: [...otherTyped, typedText], rows: ledger.all() };
  }
  if (row.choice !== 'decline') {
    // `auto` / `full` / `force` (delivered: the table runs them with `sent` only).
    sentWithBrief(current);
    return { status: 201, json: { brief: { state: 'attached', boundaryId: current.id } }, typed: [...otherTyped, typedText], rows: ledger.all() };
  }
  if (row.outcome === 'not_sent') {
    // `settleBoundaryClaim`: back to `pending` while it is the current row, else `superseded`.
    const stillCurrent = ledger.current() === current;
    Object.assign(current, {
      state: stillCurrent ? 'pending' : 'superseded',
      claimToken: null,
      attempts: current.attempts + 1,
      lastOutcome: 'not_sent',
      settledAt: stillCurrent ? null : 'set',
    });
    return {
      status: 500,
      json: { brief: { state: 'not_sent', boundaryId: current.id }, error: NOT_SENT_ERROR },
      typed: [...otherTyped, typedText],
      rows: ledger.all(),
    };
  }
  // `sent` / `unknown`: used up as `skipped(declined)`; a relaunch row of the delivery stays pending.
  Object.assign(current, { state: 'skipped', skipReason: 'declined', claimToken: null, settledAt: 'set' });
  const report = { state: 'skipped', reason: 'declined', boundaryId: current.id };
  return row.outcome === 'sent'
    ? { status: 201, json: { brief: report }, typed: [...otherTyped, typedText], rows: ledger.all() }
    : { status: 500, json: { brief: report, error: UNKNOWN_ERROR }, typed: [...otherTyped, typedText], rows: ledger.all() };
}

/** T3's oracle: `decline`, own launch (`self`), A `pending`, the row's change. */
export function expectedChangeObservation(input: Record<string, unknown>): Observation {
  return expectedObservation({ ...input, choice: 'decline', waker: 'self', aBefore: 'pending', bAfter: 'pending' });
}

/** T2's oracle: `decline`, A `pending` before the launch, the row's outcome, relaunch and waker. */
export function expectedDeclineObservation(input: Record<string, unknown>): Observation {
  return expectedObservation({ ...input, choice: 'decline', aBefore: 'pending' });
}

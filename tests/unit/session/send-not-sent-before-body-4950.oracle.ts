/**
 * Issue #4950: what a failed `/send` says, read from the Issue's text alone (no import of `src/`).
 *
 * One rule: a failure before the first character of the body, and before a dispatch that may
 * have arrived, is `not_sent`; any later one is `unknown`. The refusal's wording decides nothing.
 */

export const TOOLS = [
  'claude', 'codex', 'command-code', 'gemini', 'vibe-local', 'opencode', 'opencode-v2', 'copilot', 'antigravity',
] as const;
export type Tool = (typeof TOOLS)[number];

/** The tools that put a brief in front of the first send after a boundary. */
const BRIEF_TOOLS: readonly Tool[] = ['claude', 'codex', 'command-code'];

/** Where the send stops. */
export const STOPS = [
  'nowhere',
  'composer never shown',
  'picker open',
  'session gone',
  'pane unreadable',
  'relaunch fails',
  'clear fails',
  'dispatch refused, composer never shown',
  'body key fails',
  'enter fails',
  'dispatch unanswered',
] as const;
export type Stop = (typeof STOPS)[number];

/** The stops a tool does not have, each with why. */
export const ABSENT: ReadonlyArray<{ stop: Stop; tools: readonly Tool[]; reason: string }> = [
  {
    stop: 'picker open',
    tools: TOOLS.filter((tool) => tool !== 'opencode-v2'),
    reason: 'only opencode-v2 refuses at once for its own picker; the others wait their composer out, or answer the dialog as a prompt',
  },
  {
    stop: 'pane unreadable',
    tools: TOOLS.filter((tool) => tool !== 'claude'),
    reason: 'every other wait takes a failed read as "not yet" and ends as "composer never shown"',
  },
  { stop: 'relaunch fails', tools: ['claude'], reason: 'claude does not relaunch an exited tool inside a send' },
  {
    stop: 'clear fails',
    tools: TOOLS.filter((tool) => tool !== 'claude' && tool !== 'codex'),
    reason: 'only the composers of claude and codex are cleared before the body',
  },
  {
    stop: 'dispatch refused, composer never shown',
    tools: TOOLS.filter((tool) => tool !== 'opencode'),
    reason: 'only opencode dispatches over HTTP',
  },
  {
    stop: 'dispatch unanswered',
    tools: TOOLS.filter((tool) => tool !== 'opencode'),
    reason: 'only opencode dispatches over HTTP',
  },
];

export interface Boundary {
  state: string;
  attempts: number;
  lastOutcome: string | null;
}

export interface SendResult {
  status: number;
  sendOutcome: string;
  /** The instance's `lastSend` record. */
  attempt: { state: string; reason: string } | null;
  relay: { state: string; hold: string | null };
  /** The instance's brief boundaries, oldest first. */
  boundaries: Boundary[];
  /** How many times the body was typed, pasted or posted, a failed try included. */
  bodyTries: number;
}

const BODY_TRIES: Record<Stop, number> = {
  nowhere: 1,
  'composer never shown': 0,
  'picker open': 0,
  'session gone': 0,
  'pane unreadable': 0,
  'relaunch fails': 0,
  'clear fails': 0,
  'dispatch refused, composer never shown': 1,
  'body key fails': 1,
  'enter fails': 1,
  'dispatch unanswered': 1,
};

/** The tools whose composer wait ends in a wording that names no reason (the Issue's table); the others say `prompt not ready`. */
const NAMELESS_WAIT: readonly Tool[] = ['claude', 'opencode-v2'];

/**
 * `send-error` on a `not-sent` record: the wording said "not known", and the ticket said
 * "not sent". It is what tells that a row took the Issue's road, not a refusal known before it.
 */
function attemptOf(tool: Tool, stop: Stop, outcome: string): SendResult['attempt'] {
  if (outcome === 'sent') return { state: 'sent', reason: 'submitted' };
  if (stop === 'dispatch unanswered') return { state: 'indeterminate', reason: 'dispatch-unknown' };
  if (outcome === 'unknown') return { state: 'indeterminate', reason: 'send-error' };
  const named = stop === 'dispatch refused, composer never shown' || (stop === 'composer never shown' && !NAMELESS_WAIT.includes(tool));
  return { state: 'not-sent', reason: named ? 'prompt-not-ready' : 'send-error' };
}

const UNKNOWN: readonly Stop[] = ['body key fails', 'enter fails', 'dispatch unanswered'];

function boundariesOf(tool: Tool, stop: Stop, outcome: string): Boundary[] {
  // A boundary of a tool with no brief is never taken.
  if (!BRIEF_TOOLS.includes(tool)) return [{ state: 'pending', attempts: 0, lastOutcome: null }];
  if (outcome !== 'not_sent') return [{ state: outcome, attempts: 0, lastOutcome: outcome }];
  // The relaunch opened a newer boundary, which is the one the next send briefs.
  if (stop === 'relaunch fails') {
    return [
      { state: 'superseded', attempts: 1, lastOutcome: 'not_sent' },
      { state: 'pending', attempts: 0, lastOutcome: null },
    ];
  }
  return [{ state: 'pending', attempts: 1, lastOutcome: 'not_sent' }];
}

export function sendOracle(row: Record<string, unknown>): SendResult {
  const tool = row.tool as Tool;
  const stop = row.stop as Stop;
  const outcome = stop === 'nowhere' ? 'sent' : UNKNOWN.includes(stop) ? 'unknown' : 'not_sent';
  const relay =
    outcome === 'sent'
      ? { state: 'sent', hold: null }
      : outcome === 'not_sent'
        ? { state: 'failed', hold: null }
        : { state: 'unknown', hold: stop === 'dispatch unanswered' ? 'dispatch_unknown' : 'send_unknown' };
  return {
    status: outcome === 'sent' ? 201 : 500,
    sendOutcome: outcome,
    attempt: attemptOf(tool, stop, outcome),
    relay,
    boundaries: boundariesOf(tool, stop, outcome),
    bodyTries: BODY_TRIES[stop],
  };
}

// ---------------------------------------------------------------------------
// The wording decides nothing (invariants 2 and 3)
// ---------------------------------------------------------------------------

/** How far the send got when it threw. */
export const PHASES = ['before the body', 'dispatch refused', 'body started', 'dispatch started'] as const;
export type Phase = (typeof PHASES)[number];

export const WORDINGS = [
  'a wording nobody listed',
  'Prompt detection timeout (10000ms)',
  'Codex prompt not ready: timed out',
  'submit could not be confirmed',
  'Command failed: tmux send-keys -t =s: -l -- hello',
  'Enter was not pressed, so nothing was submitted',
] as const;

/** The reason a wording names, where the state it speaks of is the ticket's; any other pair is `send-error`. */
const NAMED: Readonly<Partial<Record<(typeof WORDINGS)[number], { state: string; reason: string }>>> = {
  'Codex prompt not ready: timed out': { state: 'not-sent', reason: 'prompt-not-ready' },
  'submit could not be confirmed': { state: 'indeterminate', reason: 'submit-unconfirmed' },
  'Enter was not pressed, so nothing was submitted': { state: 'indeterminate', reason: 'body-not-landed' },
};
function wordedAttempt(wording: (typeof WORDINGS)[number], state: string): SendResult['attempt'] {
  const named = NAMED[wording];
  return { state, reason: named?.state === state ? named.reason : 'send-error' };
}

export function wordingOracle(row: Record<string, unknown>): Omit<SendResult, 'bodyTries'> {
  const phase = row.phase as Phase;
  const wording = row.wording as (typeof WORDINGS)[number];
  if (phase === 'before the body' || phase === 'dispatch refused') {
    return {
      status: 500,
      sendOutcome: 'not_sent',
      attempt: wordedAttempt(wording, 'not-sent'),
      relay: { state: 'failed', hold: null },
      boundaries: [{ state: 'pending', attempts: 1, lastOutcome: 'not_sent' }],
    };
  }
  return {
    status: 500,
    sendOutcome: 'unknown',
    attempt: wordedAttempt(wording, 'indeterminate'),
    relay: { state: 'unknown', hold: 'send_unknown' },
    boundaries: [{ state: 'unknown', attempts: 0, lastOutcome: 'unknown' }],
  };
}

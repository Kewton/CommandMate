/**
 * What a `/send` refused before the first body character leaves behind (Issue #4466, form C).
 *
 * Measured by running today's `/send` (see the `.test.ts`), then written here by hand. Every
 * write is one line of {@link LEDGER}, and every line is in exactly one of three lists:
 *
 * - `ALLOWED` — may stay after a refusal. `§2-n` is the row of the comparison document
 *   (`compare-4466-shapes-v2.md` §2). `§2-16` is added here: the record of a launch, a fact
 *   like §2-3 (written on every claude / codex launch, with or without a role).
 * - `CURRENT_EXTRA` — today's `/send` leaves it, and form C takes it away. Form C empties this list.
 * - `KNOWN_LIMIT` — the named exception to form C's promise. claude's wait for its composer ends
 *   with `Prompt detection timeout`, which is read as "may have been typed" although nothing was,
 *   so the brief and the relay of that send are used up as `unknown`. Same as today's `/send`.
 *   When #4950 is merged these lines move to `CURRENT_EXTRA`.
 *
 * Adding an `ALLOWED` line or loosening an expectation is a change of the promise, not a fix of a test.
 * §2 rows 7, 8, 11 and 13 are not reached by these stages, so they have no line: a write of
 * theirs is red here until it is measured and written down.
 */

export type LedgerList = 'ALLOWED' | 'CURRENT_EXTRA' | 'KNOWN_LIMIT';

export interface LedgerEntry {
  list: LedgerList;
  /** The write as the test prints it: ids `<id>`, times `<time>`, hashes `<hash>`, sizes `<bytes>`. */
  line: string;
}

/** Tables of the migrated database, `sqlite_sequence` included. A new table is looked at before it is counted. */
export const TABLE_COUNT = 59;

/** Columns printed with a row that was added. */
export const ROW_COLUMNS: Record<string, readonly string[]> = {
  agent_role_launch_records: ['cli_tool_id', 'phase'],
  ask_correlations: ['cli_tool_id', 'send_state', 'attribution_state'],
  chat_messages: ['cli_tool_id', 'role'],
  session_brief_boundaries: ['kind'],
};

/** Columns printed after a column that changed: whose row it is and how the row ended. */
export const CONTEXT_COLUMNS: Record<string, readonly string[]> = {
  chat_messages: ['role'],
  session_brief_boundaries: ['cli_tool_id', 'state'],
  session_relays: ['to_instance_id', 'send_state'],
};

/**
 * What an insert leaves in a new boundary row. The test compares an added row with it column by
 * column, so opening the row (§2-3, §2-14) and what this send did to it afterwards are apart.
 */
export const FRESH_ROWS: Record<string, Record<string, unknown>> = {
  session_brief_boundaries: {
    state: 'pending', settled_at: null, claim_token: null, attempts: 0, last_outcome: null,
    brief_bytes: null, brief_mode: null, skip_reason: null,
  },
};

const B = 'session_brief_boundaries["<id>"]';
const R = 'session_relays["<id>"]';
const W = 'worktrees["wt-4466"]';

export const LEDGER = {
  '§2-1 incarnation': { list: 'ALLOWED', line: 'row-added mem_worktree_incarnations["wt-4466"]' },
  '§2-2 role claude': { list: 'ALLOWED', line: 'row-added agent_instance_roles["wt-4466","claude"]' },
  '§2-2 role codex': { list: 'ALLOWED', line: 'row-added agent_instance_roles["wt-4466","codex"]' },
  '§2-3 launch': { list: 'ALLOWED', line: `row-added ${B} kind="launch"` },
  '§2-3 auto_restart': { list: 'ALLOWED', line: `row-added ${B} kind="auto_restart"` },
  '§2-3 superseded claude': { list: 'ALLOWED', line: `${B}.state: "pending" -> "superseded" (cli_tool_id="claude" state="superseded")` },
  '§2-3 superseded at claude': { list: 'ALLOWED', line: `${B}.settled_at: null -> <time> (cli_tool_id="claude" state="superseded")` },
  '§2-3 superseded codex': { list: 'ALLOWED', line: `${B}.state: "pending" -> "superseded" (cli_tool_id="codex" state="superseded")` },
  '§2-3 superseded at codex': { list: 'ALLOWED', line: `${B}.settled_at: null -> <time> (cli_tool_id="codex" state="superseded")` },
  '§2-4 archived': { list: 'ALLOWED', line: 'chat_messages["<id>"].archived: 0 -> 1 (role="user")' },
  '§2-4 last message': { list: 'ALLOWED', line: `${W}.last_user_message: "before" -> null` },
  '§2-4 last message at': { list: 'ALLOWED', line: `${W}.last_user_message_at: <time> -> null` },
  '§2-5 initial branch': { list: 'ALLOWED', line: `${W}.initial_branch: null -> "feature/a"` },
  '§2-6 claude dir': { list: 'ALLOWED', line: 'file-added home/.commandmate' },
  '§2-6 claude hooks dir': { list: 'ALLOWED', line: 'file-added home/.commandmate/hooks' },
  '§2-6 claude hooks': { list: 'ALLOWED', line: 'file-added home/.commandmate/hooks/claude-wt-4466-claude-<hash>.json' },
  '§2-6 claude roles dir': { list: 'ALLOWED', line: 'file-added home/.commandmate/agent-roles' },
  '§2-6 claude roles tool dir': { list: 'ALLOWED', line: 'file-added home/.commandmate/agent-roles/claude' },
  '§2-6 claude role': { list: 'ALLOWED', line: 'file-added home/.commandmate/agent-roles/claude/cm-role-<hash>-<hash>-<hash>.md' },
  '§2-6 codex dir': { list: 'ALLOWED', line: 'file-added home/.codex' },
  '§2-6 codex script dir': { list: 'ALLOWED', line: 'file-added home/.codex/commandmate' },
  '§2-6 codex script': { list: 'ALLOWED', line: 'file-added home/.codex/commandmate/cmate-agent-event.sh' },
  '§2-6 codex hooks': { list: 'ALLOWED', line: 'file-added home/.codex/hooks.json' },
  '§2-6 codex role': { list: 'ALLOWED', line: 'file-added home/.codex/cm-role-<hash>-<hash>-<hash>.config.toml' },
  '§2-10 answer': { list: 'ALLOWED', line: 'row-added chat_messages["<id>"] cli_tool_id="codex" role="assistant"' },
  '§2-10 position': { list: 'ALLOWED', line: 'row-added session_states["wt-4466","codex"]' },
  '§2-10 updated': { list: 'ALLOWED', line: `${W}.updated_at: <time> -> <time>` },
  // §2-12: the claim goes back to `pending`, and the row keeps that it was tried.
  '§2-12 attempts': { list: 'ALLOWED', line: `${B}.attempts: 0 -> 1 (cli_tool_id="codex" state="pending")` },
  '§2-12 outcome': { list: 'ALLOWED', line: `${B}.last_outcome: null -> "not_sent" (cli_tool_id="codex" state="pending")` },
  // The same on a row the relaunch inside the send had already superseded.
  '§2-12 attempts superseded': { list: 'ALLOWED', line: `${B}.attempts: 0 -> 1 (cli_tool_id="codex" state="superseded")` },
  '§2-12 outcome superseded': { list: 'ALLOWED', line: `${B}.last_outcome: null -> "not_sent" (cli_tool_id="codex" state="superseded")` },
  '§2-14 explicit': { list: 'ALLOWED', line: `row-added ${B} kind="explicit"` },
  '§2-16 requested claude': { list: 'ALLOWED', line: 'row-added agent_role_launch_records["<id>"] cli_tool_id="claude" phase="requested"' },
  '§2-16 launched claude': { list: 'ALLOWED', line: 'row-added agent_role_launch_records["<id>"] cli_tool_id="claude" phase="launched"' },
  '§2-16 requested codex': { list: 'ALLOWED', line: 'row-added agent_role_launch_records["<id>"] cli_tool_id="codex" phase="requested"' },
  '§2-16 launched codex': { list: 'ALLOWED', line: 'row-added agent_role_launch_records["<id>"] cli_tool_id="codex" phase="launched"' },

  // §2-9: a send with no brief uses the boundary up before it is known to have been sent.
  '§2-9 skipped claude': { list: 'CURRENT_EXTRA', line: `${B}.state: "pending" -> "skipped" (cli_tool_id="claude" state="skipped")` },
  '§2-9 reason claude': { list: 'CURRENT_EXTRA', line: `${B}.skip_reason: null -> "off" (cli_tool_id="claude" state="skipped")` },
  '§2-9 at claude': { list: 'CURRENT_EXTRA', line: `${B}.settled_at: null -> <time> (cli_tool_id="claude" state="skipped")` },
  '§2-9 skipped codex': { list: 'CURRENT_EXTRA', line: `${B}.state: "pending" -> "skipped" (cli_tool_id="codex" state="skipped")` },
  '§2-9 reason codex': { list: 'CURRENT_EXTRA', line: `${B}.skip_reason: null -> "off" (cli_tool_id="codex" state="skipped")` },
  '§2-9 at codex': { list: 'CURRENT_EXTRA', line: `${B}.settled_at: null -> <time> (cli_tool_id="codex" state="skipped")` },
  // `relayId`: reserved before the launch, settled after the refusal.
  'relay attempt claude': { list: 'CURRENT_EXTRA', line: `${R}.bind_attempt_id: null -> "<id>" (to_instance_id="claude" send_state="unknown")` },
  'relay owner claude': { list: 'CURRENT_EXTRA', line: `${R}.bind_owner: null -> "<id>" (to_instance_id="claude" send_state="unknown")` },
  'relay updated claude': { list: 'CURRENT_EXTRA', line: `${R}.updated_at: <time> -> <time> (to_instance_id="claude" send_state="unknown")` },
  'relay attempt codex': { list: 'CURRENT_EXTRA', line: `${R}.bind_attempt_id: null -> "<id>" (to_instance_id="codex" send_state="failed")` },
  'relay owner codex': { list: 'CURRENT_EXTRA', line: `${R}.bind_owner: null -> "<id>" (to_instance_id="codex" send_state="failed")` },
  'relay updated codex': { list: 'CURRENT_EXTRA', line: `${R}.updated_at: <time> -> <time> (to_instance_id="codex" send_state="failed")` },
  'relay failed codex': { list: 'CURRENT_EXTRA', line: `${R}.send_state: "awaiting" -> "failed" (to_instance_id="codex" send_state="failed")` },
  // `ask`: the whole row goes with form C, claude's `send_unknown` (the classification of #4950) with it.
  'ask claude': { list: 'CURRENT_EXTRA', line: 'row-added ask_correlations["<id>"] cli_tool_id="claude" send_state="send_unknown" attribution_state="pending"' },
  'ask codex': { list: 'CURRENT_EXTRA', line: 'row-added ask_correlations["<id>"] cli_tool_id="codex" send_state="not_sent" attribution_state="unmatched"' },

  // #4950: nothing was typed, and the send is read as `unknown`. claude only.
  '#4950 brief state': { list: 'KNOWN_LIMIT', line: `${B}.state: "pending" -> "unknown" (cli_tool_id="claude" state="unknown")` },
  '#4950 brief outcome': { list: 'KNOWN_LIMIT', line: `${B}.last_outcome: null -> "unknown" (cli_tool_id="claude" state="unknown")` },
  '#4950 brief at': { list: 'KNOWN_LIMIT', line: `${B}.settled_at: null -> <time> (cli_tool_id="claude" state="unknown")` },
  '#4950 brief claim': { list: 'KNOWN_LIMIT', line: `${B}.claim_token: null -> "<id>:<id>" (cli_tool_id="claude" state="unknown")` },
  '#4950 brief mode': { list: 'KNOWN_LIMIT', line: `${B}.brief_mode: null -> "on" (cli_tool_id="claude" state="unknown")` },
  // The size follows the wording of the brief, which is not this ledger's subject.
  '#4950 brief bytes': { list: 'KNOWN_LIMIT', line: `${B}.brief_bytes: null -> <bytes> (cli_tool_id="claude" state="unknown")` },
  '#4950 relay state': { list: 'KNOWN_LIMIT', line: `${R}.send_state: "awaiting" -> "unknown" (to_instance_id="claude" send_state="unknown")` },
  '#4950 relay hold': { list: 'KNOWN_LIMIT', line: `${R}.hold_reason: null -> "send_unknown" (to_instance_id="claude" send_state="unknown")` },
} as const satisfies Record<string, LedgerEntry>;

export type LedgerId = keyof typeof LEDGER;
export type Tool = 'claude' | 'codex';

export const STAGES = [
  'foreign session',
  'launched, composer never shown',
  'launched, composer gone',
  'role refused',
  'role launched, composer gone',
  'no brief, composer missing',
  'tool had exited, relaunched, composer never shown',
  'brief claimed, composer missing',
  'explicit brief, composer missing',
  'relay, composer missing',
  'ask, composer missing',
] as const;
export type Stage = (typeof STAGES)[number];

export interface Refusal {
  status: number;
  sendOutcome: 'not_sent' | 'unknown';
  tables: number;
  /** Body or text that reached tmux. Anything here means the stage did not refuse in time. */
  typed: string[];
  /** Commands the fake does not know. */
  unknownCommands: string[];
  /** Writes in none of the lists, or in two, with their content. */
  unlisted: string[];
  writes: Partial<Record<LedgerId, number>>;
}

const LAUNCH_CLAUDE = {
  '§2-1 incarnation': 1, '§2-3 launch': 1, '§2-4 archived': 1, '§2-4 last message': 1, '§2-4 last message at': 1,
  '§2-6 claude dir': 1, '§2-6 claude hooks dir': 1, '§2-6 claude hooks': 1, '§2-16 requested claude': 1,
} as const;
const LAUNCH_CODEX = {
  '§2-1 incarnation': 1, '§2-3 launch': 1, '§2-4 archived': 1, '§2-4 last message': 1, '§2-4 last message at': 1,
  '§2-5 initial branch': 1, '§2-6 codex dir': 1, '§2-6 codex script dir': 1, '§2-6 codex script': 1, '§2-6 codex hooks': 1,
  '§2-10 answer': 1, '§2-10 position': 1, '§2-10 updated': 1, '§2-12 attempts': 1, '§2-12 outcome': 1,
  '§2-16 requested codex': 1, '§2-16 launched codex': 1,
} as const;
const ANSWER_CODEX = { '§2-10 answer': 1, '§2-10 position': 1, '§2-10 updated': 1 } as const;
const UNKNOWN_BRIEF_CLAUDE = {
  '#4950 brief state': 1, '#4950 brief outcome': 1, '#4950 brief at': 1, '#4950 brief claim': 1, '#4950 brief mode': 1, '#4950 brief bytes': 1,
} as const;

type Expected = Pick<Refusal, 'status' | 'sendOutcome' | 'writes'>;

const EXPECTED: Record<Stage, Record<Tool, Expected>> = {
  'foreign session': {
    claude: { status: 409, sendOutcome: 'not_sent', writes: { '§2-1 incarnation': 1 } },
    codex: { status: 409, sendOutcome: 'not_sent', writes: { '§2-1 incarnation': 1 } },
  },
  'launched, composer never shown': {
    claude: { status: 503, sendOutcome: 'not_sent', writes: LAUNCH_CLAUDE },
    codex: { status: 500, sendOutcome: 'not_sent', writes: LAUNCH_CODEX },
  },
  'launched, composer gone': {
    claude: {
      status: 500, sendOutcome: 'unknown',
      writes: { ...LAUNCH_CLAUDE, '§2-5 initial branch': 1, '§2-16 launched claude': 1, ...UNKNOWN_BRIEF_CLAUDE },
    },
    codex: { status: 500, sendOutcome: 'not_sent', writes: LAUNCH_CODEX },
  },
  'role refused': {
    claude: { status: 409, sendOutcome: 'not_sent', writes: { '§2-1 incarnation': 1, '§2-2 role claude': 1 } },
    codex: { status: 409, sendOutcome: 'not_sent', writes: { '§2-1 incarnation': 1, '§2-2 role codex': 1 } },
  },
  'role launched, composer gone': {
    claude: {
      status: 500, sendOutcome: 'unknown',
      writes: {
        ...LAUNCH_CLAUDE, '§2-2 role claude': 1, '§2-5 initial branch': 1, '§2-16 launched claude': 1,
        '§2-6 claude roles dir': 1, '§2-6 claude roles tool dir': 1, '§2-6 claude role': 1, ...UNKNOWN_BRIEF_CLAUDE,
      },
    },
    codex: { status: 500, sendOutcome: 'not_sent', writes: { ...LAUNCH_CODEX, '§2-2 role codex': 1, '§2-6 codex role': 1 } },
  },
  'no brief, composer missing': {
    claude: { status: 500, sendOutcome: 'unknown', writes: { '§2-9 skipped claude': 1, '§2-9 reason claude': 1, '§2-9 at claude': 1 } },
    codex: {
      status: 500, sendOutcome: 'not_sent',
      writes: { ...ANSWER_CODEX, '§2-9 skipped codex': 1, '§2-9 reason codex': 1, '§2-9 at codex': 1 },
    },
  },
  // claude is started anew by the route (its `isRunning` reads the pane); codex relaunches inside the send (§2-15).
  'tool had exited, relaunched, composer never shown': {
    claude: { status: 503, sendOutcome: 'not_sent', writes: { ...LAUNCH_CLAUDE, '§2-3 superseded claude': 1, '§2-3 superseded at claude': 1 } },
    codex: {
      status: 500, sendOutcome: 'not_sent',
      writes: {
        '§2-1 incarnation': 1, '§2-3 auto_restart': 1, '§2-3 superseded codex': 1, '§2-3 superseded at codex': 1,
        '§2-4 archived': 1, '§2-4 last message': 1, '§2-4 last message at': 1,
        '§2-6 codex dir': 1, '§2-6 codex script dir': 1, '§2-6 codex script': 1, '§2-6 codex hooks': 1, ...ANSWER_CODEX,
        '§2-12 attempts superseded': 1, '§2-12 outcome superseded': 1, '§2-16 requested codex': 1, '§2-16 launched codex': 1,
      },
    },
  },
  'brief claimed, composer missing': {
    claude: { status: 500, sendOutcome: 'unknown', writes: { '§2-1 incarnation': 1, ...UNKNOWN_BRIEF_CLAUDE } },
    codex: { status: 500, sendOutcome: 'not_sent', writes: { '§2-1 incarnation': 1, ...ANSWER_CODEX, '§2-12 attempts': 1, '§2-12 outcome': 1 } },
  },
  'explicit brief, composer missing': {
    claude: { status: 500, sendOutcome: 'unknown', writes: { '§2-1 incarnation': 1, '§2-14 explicit': 1, ...UNKNOWN_BRIEF_CLAUDE } },
    codex: {
      status: 500, sendOutcome: 'not_sent',
      writes: { '§2-1 incarnation': 1, '§2-14 explicit': 1, ...ANSWER_CODEX, '§2-12 attempts': 1, '§2-12 outcome': 1 },
    },
  },
  'relay, composer missing': {
    claude: {
      status: 500, sendOutcome: 'unknown',
      writes: {
        '§2-1 incarnation': 1, 'relay attempt claude': 1, 'relay owner claude': 1, 'relay updated claude': 1,
        '#4950 relay state': 1, '#4950 relay hold': 1,
      },
    },
    codex: {
      status: 500, sendOutcome: 'not_sent',
      writes: {
        '§2-1 incarnation': 1, ...ANSWER_CODEX, 'relay attempt codex': 1, 'relay owner codex': 1, 'relay updated codex': 1, 'relay failed codex': 1,
      },
    },
  },
  'ask, composer missing': {
    claude: { status: 500, sendOutcome: 'unknown', writes: { '§2-1 incarnation': 1, 'ask claude': 1 } },
    codex: { status: 500, sendOutcome: 'not_sent', writes: { '§2-1 incarnation': 1, ...ANSWER_CODEX, 'ask codex': 1 } },
  },
};

export function expectedRefusal(stage: Stage, tool: Tool): Refusal {
  const { status, sendOutcome, writes } = EXPECTED[stage][tool];
  return { status, sendOutcome, tables: TABLE_COUNT, typed: [], unknownCommands: [], unlisted: [], writes: { ...writes } };
}

/**
 * Oracle for `opencode-v2-model-4775.test.ts` (Issue #4775 PR2: `--model` for OpenCode V2, only
 * for a new launch of a stopped instance).
 *
 * It imports nothing from `src/`: the model, the session ID, the rows, the deadline and the codes
 * are written here as literals, and every expectation is derived from the spec's items below (not
 * from the product's readers). The writers that reach the driver's `cliTool.sendMessage(` and that
 * this table goes through: `send-user-message.ts` (the `POST /api/worktrees/[id]/send` handler, the
 * relay and the timers reach the driver through it) and `src/app/api/worktrees/[id]/terminal/route.ts`.
 *
 * The spec (brief §2, one atomic item per line; the id is what the mutation map names):
 *
 *  Launch table (`LAUNCH_*`, caller × story):
 *  - A1  `--model` is taken for opencode-v2 when this send STARTS the instance (route: 201 / direct: the start returns).
 *  - A2  `--model` to a running opencode-v2 session is refused: route 400 `model_refused`; nothing typed, no POST.
 *  - A3  a driver start with a model on a pane whose TUI is already up is refused (never "reused" as if the model held).
 *  - A4  without `--model` the launch is today's: the line carries no `--session-file`, no POST, the TUI opens with no session.
 *  - A5  a model launch needs the wrapper (a server port): a standalone launch is refused before any launch line.
 *  - A6  the model launch's line carries `--session-file`.
 *  - A7  a session file left by an earlier launch is removed before the line (the wrapper must not read it).
 *  - A8  POST waits until `GET /api/model` lists the providerID/id ...
 *  - A9  ... with the requested variant in its `variants` ...
 *  - A10 ... until a deadline of 20 000 ms after the line; past it: refused, no POST.
 *  - A11 POST /api/session at most once per launch (no retry on a failure, a mismatch, a network error).
 *  - A12 the POST body's `model` is `{id, providerID, variant}` of the request and `location.directory` the worktree.
 *  - A13 the TUI is opened only when the response's `model` is the request's ...
 *  - A14 ... and its `id` is a session ID (`ses…`) ...
 *  - A15 ... and its `model` has the observed keys only (id, providerID, variant).
 *  - A16 the TUI is opened with the ID the server returned and with no other (`--session <id>`).
 *  - A17 a refused launch never opens the TUI (not with the default model either): not-sent
 *        `opencode-v2-model-launch-refused`, route 500 + code `OPENCODE_V2_MODEL_LAUNCH_REFUSED`.
 *  - A18 a model without `#variant` is refused before anything (route 400 `model_refused`; driver: refused, no line).
 *  - B1  right before the first key: `GET /api/session/{id}`'s `data.model` is the request's ...
 *  - B2  ... a GET that fails counts as not the same ...
 *  - B3  ... and the composer's model row exists ...
 *  - B4  ... and does not read `(unavailable)`; any of B1〜B4 missing → 0 keys, not-sent
 *        `opencode-v2-session-model-unconfirmed`. Both halves are needed (a row with B1 only, a row with B3/B4 only).
 *  - B5  PR1's wait for the model row still applies to the model launch (an `(unavailable)` row that turns into the
 *        display name is sent on the display name).
 *  - B6  after the body was typed the session's model is read again; not the same (or unreadable) → not `sent`:
 *        indeterminate `opencode-v2-session-model-after-send`.
 *  - B7  the check holds for every send to that pane while it lives (a second send is checked too).
 *  - B8  `killSession` forgets the pane's model launch (a later plain launch's sends are not checked).
 *  - B9  a launch without a model forgets it as well (a relaunch after the TUI exited).
 *
 *  Validation table (`VALIDATION_*`, agent × value):
 *  - V1  CLI and server accept `providerID/modelID#variant` for opencode-v2.
 *  - V2  CLI and server refuse a value without `#variant`, or not of that form, for opencode-v2.
 *  - V3  every other agent is judged as before (copilot / claude / antigravity by their own pattern, the rest refused).
 *  - V4  `defersAutoYes` does not defer for opencode-v2 (it stays as for claude); copilot / antigravity still defer.
 *
 * Not observable, left out of the table (PR body): the POST body's fields other than `model` and
 * `location.directory`; the internal API's fields other than `model` and `id`; log wording (only results are
 * read); the TUI's drawing beyond "a row exists / reads `(unavailable)`".
 */

/** The request (`--model`), as observed on the real machine (s19/l3/realsend-4775/create.json). */
export const MODEL = 'opencode-go/deepseek-v4.1-flash#max';
export const MODEL_OBJECT = { id: 'deepseek-v4.1-flash', providerID: 'opencode-go', variant: 'max' } as const;
export const MODEL_NO_VARIANT = 'opencode-go/deepseek-v4.1-flash';
/** The session ID the server returned (create.json). */
export const SESSION_ID = 'ses_db69249ebffepfjN0lm8rUDtR7';
/** A session ID an earlier launch left in the session file (A7). */
export const STALE_SESSION_ID = 'ses_stale0000000000000000000000';
/** The model row once the TUI has the list (80 columns), and before it (s19/l3/ocv2-api). */
export const NAME_ROW = 'Build · DeepSeek V4.1 Flash 1017 OpenCode Go · max';
export const UNAVAILABLE_ROW = 'Build · deepseek-v4.1-flash (unavailable) opencode-go · max';
export const FALLBACK_ROW = 'Build · Gemini 4 Hydrogen GitHub Copilot · high';

/** A10: from the launch line. */
const LIST_DEADLINE_MS = 20000;

const LAUNCH_REFUSED = { state: 'not-sent', reason: 'opencode-v2-model-launch-refused' } as const;
const LAUNCH_REFUSED_CODE = 'OPENCODE_V2_MODEL_LAUNCH_REFUSED';
const SESSION_UNCONFIRMED = { state: 'not-sent', reason: 'opencode-v2-session-model-unconfirmed' } as const;
const AFTER_SEND = { state: 'indeterminate', reason: 'opencode-v2-session-model-after-send' } as const;
const MODEL_REFUSED_CODE = 'model_refused';

export type Screen = { kind: 'none' } | { kind: 'boot' } | { kind: 'row'; row: string };
export type Series = ReadonlyArray<readonly [number, Screen]>;
const NONE: Screen = { kind: 'none' };
const BOOT: Screen = { kind: 'boot' };
const row = (r: string): Screen => ({ kind: 'row', row: r });

/** PR1's observation of a plain launch (fallback, then the user's default). */
export const PLAIN_SERIES: Series = [[0, NONE], [1430, row(FALLBACK_ROW)], [2030, row(NAME_ROW)]];
/** The TUI opened with `--session` (from its start): the display name from the first row (ocv2-api §2). */
const NAME_SERIES: Series = [[0, NONE], [500, row(NAME_ROW)]];
const UNAVAILABLE_SERIES: Series = [[0, NONE], [500, row(UNAVAILABLE_ROW)]];
const UNAVAILABLE_THEN_NAME: Series = [[0, NONE], [500, row(UNAVAILABLE_ROW)], [1000, row(NAME_ROW)]];
const ROWLESS_SERIES: Series = [[0, NONE], [500, BOOT]];

export type GetAnswer = 'match' | 'mismatch' | 'fail';
export type PostAnswer = 'match' | 'mismatch' | 'fail' | 'net' | 'bad-id' | 'extra-key';

export interface Story {
  /** The `--model` value of the first send / start, or null. */
  model: string | null;
  /** Whether the instance's TUI is already up when the row starts. */
  running: boolean;
  /** Whether the launch gets a server port (the wrapper) rather than the standalone fallback. */
  port: boolean;
  /** ms after the launch line when `GET /api/model` lists the model (null: never). */
  listAt: number | null;
  /** Whether that listing carries the requested variant. */
  listedVariant: boolean;
  post: PostAnswer;
  /** `GET /api/session/{id}`'s answers in call order (the last one repeats). */
  gets: readonly GetAnswer[];
  /** The screens of a TUI opened by the model launch, from its start. */
  tui: Series;
  staleFile: boolean;
  sequel: 'none' | 'second-send' | 'kill-plain' | 'exit-plain';
}

const BASE: Story = {
  model: MODEL,
  running: false,
  port: true,
  listAt: 900,
  listedVariant: true,
  post: 'match',
  gets: ['match', 'match'],
  tui: NAME_SERIES,
  staleFile: false,
  sequel: 'none',
};

const STORY_DEFS = {
  'plain-stopped': { ...BASE, model: null },
  'plain-running': { ...BASE, model: null, running: true },
  'model-ok': BASE,
  'model-listed-late': { ...BASE, listAt: 6000 },
  'model-never-listed': { ...BASE, listAt: null },
  'model-listed-past-deadline': { ...BASE, listAt: 21000 },
  'model-variant-unlisted': { ...BASE, listedVariant: false },
  'model-variantless': { ...BASE, model: MODEL_NO_VARIANT },
  'model-standalone': { ...BASE, port: false },
  'model-running': { ...BASE, running: true },
  'post-mismatch': { ...BASE, post: 'mismatch' },
  'post-fail': { ...BASE, post: 'fail' },
  'post-net': { ...BASE, post: 'net' },
  'post-bad-id': { ...BASE, post: 'bad-id' },
  'post-extra-key': { ...BASE, post: 'extra-key' },
  'stale-session-file': { ...BASE, staleFile: true, listAt: 3000 },
  'get-mismatch': { ...BASE, gets: ['mismatch'] },
  'get-fail': { ...BASE, gets: ['fail'] },
  'row-unavailable': { ...BASE, tui: UNAVAILABLE_SERIES },
  'row-none': { ...BASE, tui: ROWLESS_SERIES },
  'row-unavailable-then-name': { ...BASE, tui: UNAVAILABLE_THEN_NAME },
  'after-send-mismatch': { ...BASE, gets: ['match', 'mismatch'] },
  'after-send-fail': { ...BASE, gets: ['match', 'fail'] },
  'second-send-mismatch': { ...BASE, gets: ['match', 'match', 'mismatch'], sequel: 'second-send' },
  'kill-then-plain': { ...BASE, gets: ['match', 'match', 'mismatch'], sequel: 'kill-plain' },
  'exit-then-plain': { ...BASE, gets: ['match', 'match', 'mismatch'], sequel: 'exit-plain' },
} satisfies Record<string, Story>;

export type StoryId = keyof typeof STORY_DEFS;
export const STORIES: Record<StoryId, Story> = STORY_DEFS;
export const STORY_IDS = Object.keys(STORY_DEFS) as StoryId[];

export type Caller = 'direct' | 'route' | 'terminal';
export const CALLERS: readonly Caller[] = ['direct', 'route', 'terminal'];

/** The stories the terminal route adds something to (it does not start sessions; its start is the direct one). */
const TERMINAL_STORIES: ReadonlySet<StoryId> = new Set<StoryId>([
  'plain-stopped',
  'plain-running',
  'model-ok',
  'get-mismatch',
  'row-unavailable',
  'after-send-mismatch',
]);

export function excludedLaunchPair(r: { caller: Caller; story: StoryId }): boolean {
  return r.caller === 'terminal' && !TERMINAL_STORIES.has(r.story);
}

export type Outcome = 'ok' | 'sent' | { state: string; reason: string };
export interface LaunchObservation {
  /** Per launch line typed: whether it carried `--session-file`. */
  lines: boolean[];
  /** POST /api/session bodies: their `model` and `location.directory`. */
  posts: Array<{ model: unknown; directory: unknown }>;
  /** Per TUI started: the `--session` it was given (null: none). */
  tuis: Array<string | null>;
  /** direct / terminal: the first start's outcome. */
  start: Outcome | null;
  /** direct sends (for the route / terminal caller: the sequel's sends only). */
  results: Array<{ send: string; outcome: Outcome }>;
  /** Keys typed into the pane other than launch lines. */
  keys: string[];
  http?: { status: number; code: string | null; sendOutcome: string | null; sendState: string | null };
}

const BODY = (name: string): string[] => [`text:body-${name}`, 'Enter'];
const EXIT_KEYS = ['text:/exit', 'Enter'];
const same = (a: GetAnswer | undefined): boolean => a === 'match';
const getAt = (s: Story, i: number): GetAnswer => s.gets[Math.min(i, s.gets.length - 1)];

/** The last row the TUI shows (the one a send ends up reading). */
function finalRow(series: Series): string | null {
  const last = series[series.length - 1][1];
  return last.kind === 'row' ? last.row : null;
}

/** The model launch's own steps (A5〜A17): what was posted, whether the TUI opened. */
function modelLaunch(s: Story): { lines: boolean[]; posts: LaunchObservation['posts']; tuis: Array<string | null>; ok: boolean } {
  const validForm = /^[^/#\s]+\/[^#\s]+#[^#\s]+$/.test(s.model ?? '');
  if (!validForm) return { lines: [], posts: [], tuis: [], ok: false }; // A18
  if (!s.port) return { lines: [], posts: [], tuis: [], ok: false }; // A5
  const listed = s.listAt !== null && s.listAt <= LIST_DEADLINE_MS && s.listedVariant; // A8〜A10
  if (!listed) return { lines: [true], posts: [], tuis: [], ok: false };
  const posts = [{ model: { ...MODEL_OBJECT }, directory: 'WORKTREE' }]; // A11, A12
  const ok = s.post === 'match'; // A13〜A15
  return { lines: [true], posts, tuis: ok ? [SESSION_ID] : [], ok }; // A16, A17
}

/** One checked send on a model-launched pane (B1〜B6), with the GET index it starts at. */
function checkedSend(s: Story, name: string, getIndex: number): { outcome: Outcome; keys: string[]; gets: number } {
  const r = finalRow(s.tui);
  const rowOk = r !== null && !r.includes('(unavailable)'); // B3, B4 (B5: the final row is what PR1 settles on)
  if (!same(getAt(s, getIndex)) || !rowOk) return { outcome: SESSION_UNCONFIRMED, keys: [], gets: 1 }; // B1, B2
  const after = getAt(s, getIndex + 1);
  return { outcome: same(after) ? 'sent' : AFTER_SEND, keys: BODY(name), gets: 2 }; // B6
}

interface Built {
  lines: boolean[];
  posts: LaunchObservation['posts'];
  tuis: Array<string | null>;
  /** The first send's (or start's) outcome, before the caller shapes it. */
  first: { start: Outcome; send: Outcome | null };
  sequel: Array<{ send: string; outcome: Outcome }>;
  keys: string[];
}

function build(s: Story): Built {
  if (s.running) {
    // A2 / A3 (direct: a start with a model on a live pane). Without a model: a plain send.
    if (s.model !== null) return { lines: [], posts: [], tuis: [], first: { start: LAUNCH_REFUSED, send: null }, sequel: [], keys: [] };
    return { lines: [], posts: [], tuis: [], first: { start: 'ok', send: 'sent' }, sequel: [], keys: BODY('A') };
  }
  if (s.model === null) {
    // A4: today's launch, PR1's wait, sent.
    return { lines: [false], posts: [], tuis: [null], first: { start: 'ok', send: 'sent' }, sequel: [], keys: BODY('A') };
  }
  const launch = modelLaunch(s);
  if (!launch.ok) {
    return { lines: launch.lines, posts: launch.posts, tuis: launch.tuis, first: { start: LAUNCH_REFUSED, send: null }, sequel: [], keys: [] };
  }
  const a = checkedSend(s, 'A', 0);
  const out: Built = { ...launch, first: { start: 'ok', send: a.outcome }, sequel: [], keys: [...a.keys] };
  if (s.sequel === 'second-send') {
    const b = checkedSend(s, 'B', a.gets); // B7
    out.sequel.push({ send: 'B', outcome: b.outcome });
    out.keys.push(...b.keys);
  } else if (s.sequel === 'kill-plain') {
    // B8: stopped, then a plain launch (PR1's series) and a send that is not checked.
    out.keys.push(...EXIT_KEYS, ...BODY('B'));
    out.lines.push(false);
    out.tuis.push(null);
    out.sequel.push({ send: 'B', outcome: 'sent' });
  } else if (s.sequel === 'exit-plain') {
    // B9: the TUI exited; the plain send relaunches without a model and is not checked.
    out.keys.push(...BODY('B'));
    out.lines.push(false);
    out.tuis.push(null);
    out.sequel.push({ send: 'B', outcome: 'sent' });
  }
  return out;
}

function stateText(o: Outcome): string | null {
  return typeof o === 'object' ? `${o.state} (${o.reason})` : null;
}

export function expectedLaunch(r: Record<string, unknown>): LaunchObservation {
  const caller = r.caller as Caller;
  const id = r.story as StoryId;
  const s = STORIES[id];
  const b = build(s);
  const base = { lines: b.lines, posts: b.posts, tuis: b.tuis, keys: b.keys };
  if (caller === 'direct') {
    const results = b.first.send === null ? [] : [{ send: 'A', outcome: b.first.send }];
    return { ...base, start: b.first.start, results: [...results, ...b.sequel] };
  }
  if (caller === 'terminal') {
    const failed = b.first.send !== 'sent';
    return {
      ...base,
      start: b.first.start,
      results: b.sequel,
      http: failed
        ? { status: 500, code: null, sendOutcome: null, sendState: 'Failed to send command to terminal' }
        : { status: 200, code: null, sendOutcome: null, sendState: null },
    };
  }
  // route: `POST /api/worktrees/[id]/send` starts by itself.
  const variantless = s.model !== null && !/#/.test(s.model);
  if (s.model !== null && (s.running || variantless)) {
    // A2 / A18: refused before anything (400 model_refused).
    return { ...base, lines: [], posts: [], tuis: [], keys: [], start: null, results: [], http: { status: 400, code: MODEL_REFUSED_CODE, sendOutcome: 'not_sent', sendState: null } };
  }
  if (b.first.send === null) {
    // A17: the launch refused; route 500 with the code.
    return { ...base, start: null, results: [], http: { status: 500, code: LAUNCH_REFUSED_CODE, sendOutcome: 'not_sent', sendState: stateText(LAUNCH_REFUSED) } };
  }
  const sent = b.first.send === 'sent';
  const sendOutcome = sent ? null : typeof b.first.send === 'object' && b.first.send.state === 'not-sent' ? 'not_sent' : 'unknown';
  return {
    ...base,
    start: null,
    results: b.sequel,
    http: sent ? { status: 201, code: null, sendOutcome: null, sendState: null } : { status: 500, code: null, sendOutcome, sendState: stateText(b.first.send) },
  };
}

// ---------------------------------------------------------------------------
// The validation table (agent × value): CLI `validateSendModel`, server `validateSendModel`, `defersAutoYes`
// ---------------------------------------------------------------------------

export type Agent = 'opencode-v2' | 'copilot' | 'claude' | 'antigravity' | 'opencode' | 'codex';
export const AGENTS: readonly Agent[] = ['opencode-v2', 'copilot', 'claude', 'antigravity', 'opencode', 'codex'];
export type ValueId = 'full' | 'no-variant' | 'bare' | 'two-hashes' | 'none';
export const VALUE_IDS: readonly ValueId[] = ['full', 'no-variant', 'bare', 'two-hashes', 'none'];
export const VALUES: Record<ValueId, string | undefined> = {
  full: MODEL,
  'no-variant': MODEL_NO_VARIANT,
  bare: 'deepseek-v4.1-flash',
  'two-hashes': 'opencode-go/deepseek#max#low',
  none: undefined,
};

export interface ValidationObservation {
  /** CLI: 'ok', or the exit code it stopped with. */
  cli: 'ok' | number;
  /** Server: null (goes on), or the refusal's status and code. */
  server: { status: number; code: string | null } | null;
  /** `defersAutoYes`. */
  defers: boolean;
}

/** V3: the existing patterns, as the spec's words for them ('#' is in none of the three). */
function existingAccepts(agent: Agent, value: string): boolean {
  if (agent === 'copilot' || agent === 'claude' || agent === 'antigravity') return !value.includes('#');
  return false;
}

export function expectedValidation(r: Record<string, unknown>): ValidationObservation {
  const agent = r.agent as Agent;
  const value = VALUES[r.value as ValueId];
  if (value === undefined) return { cli: 'ok', server: null, defers: false };
  const accepted =
    agent === 'opencode-v2' ? /^[^/#\s]+\/[^#\s]+#[^#\s]+$/.test(value) : existingAccepts(agent, value); // V1〜V3
  // V4: copilot and antigravity arm Auto-Yes after the send; claude and opencode-v2 do not.
  const defers = agent !== 'claude' && agent !== 'opencode-v2';
  return {
    cli: accepted ? 'ok' : 2,
    server: accepted ? null : { status: 400, code: MODEL_REFUSED_CODE },
    defers,
  };
}

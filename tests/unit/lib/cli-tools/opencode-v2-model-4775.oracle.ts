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
 *  - A5  a model launch needs the wrapper (a server port): a standalone launch is refused before any launch line ...
 *  - A5b ... also when a port was reserved but the line fell back to standalone (no launch script / password file).
 *  - A6  the model launch's line carries `--session-file`.
 *  - A7  the wrapper never reads a session file an earlier launch left (each launch hands its answer in a file of
 *        its own) ...
 *  - A7b ... nor the `refused` a killed earlier launch writes after the next launch's line (brief §2.2: the TUI opens
 *        with the ID the server returned to THIS launch's POST; review r1-b F2). The order is fixed by the fake
 *        server: the killed launch's POST answers only after the next launch's line was typed.
 *  - A8  POST waits until `GET /api/model` lists the providerID/id (both on ONE entry: another provider's entry with
 *        that id, or the provider's entry with another id, is not it) ...
 *  - A8b ... polled no faster than every 250 ms ...
 *  - A9  ... with the requested variant in its `variants` (an entry without a `variants` list does not list it) ...
 *  - A9b ... a variant is matched by its id: the real server answers each element as an object `{id, settings}`
 *        (B3-16; a string element is taken as the id too). An object without an `id`, an `id` that is not a
 *        string, another id, a number or null does not list it: refused, no POST, nothing typed. An empty
 *        `variants`, or a `variants` that is not an array (an id → settings map), does not list it either.
 *        One element naming the variant lists it even beside elements that name none (mixed).
 *  - A10 ... until a deadline of 20 000 ms after the line; past it: refused, no POST.
 *  - A11 POST /api/session at most once per launch (no retry on a failure, a mismatch, a network error).
 *  - A12 the POST body's `model` is `{id, providerID, variant}` of the request and `location.directory` the worktree,
 *        sent as JSON (`Content-Type: application/json`).
 *  - A12b the server's password is read for the launch's calls; unreadable → refused, no POST.
 *  - A13 the TUI is opened only when the response's `model` is the request's (its id, its providerID and its variant,
 *        each; a missing or null `model` is not) ...
 *  - A14 ... and its `id` is a session ID (`ses…`, a string) ...
 *  - A15 ... and its `model` has the observed keys only (id, providerID, variant).
 *  - A15b the response is read inside its `data` envelope, as the real server answers it (`{data: Session.Info}`;
 *        B3-16 2nd, `create.json`): `data.id` and `data.model` are A13〜A15's id and model. A session at the top level
 *        with no envelope (the earlier fixture's shape), beside a `data` that is not a session, a `data` that is null
 *        or an array, or a `data` without `id`: refused, one POST, nothing typed, no TUI.
 *  - A16 the TUI is opened with the ID the server returned and with no other (`--session <id>`).
 *  - A17 a refused launch never opens the TUI (not with the default model either): not-sent
 *        `opencode-v2-model-launch-refused` (recorded as the instance's last send), route 500 + code
 *        `OPENCODE_V2_MODEL_LAUNCH_REFUSED`; a refusal after the line hands the wrapper `refused` (it exits at once
 *        rather than at its own timeout).
 *  - A17b a launch failure that is not a model refusal keeps today's answer (no code; route 500 not_sent
 *        `session-start-failed`; the driver's generic `indeterminate (send-error)`).
 *  - A18 a model without `#variant`, or longer than 128 characters, is refused before anything (route 400
 *        `model_refused`; driver: refused, no line).
 *  - B1  right before the first key: `GET /api/session/{id}` answers 200 for that `data.id` with `data.model` the
 *        request's (a 500 with that body, another conversation's id: not the same) ...
 *  - B2  ... a GET that fails, or a server whose password can no longer be read, counts as not the same ...
 *  - B3  ... and the composer's model row exists ...
 *  - B4  ... and does not read `(unavailable)`; any of B1〜B4 missing → 0 keys, not-sent
 *        `opencode-v2-session-model-unconfirmed`. Both halves are needed (a row with B1 only, a row with B3/B4 only).
 *  - B5  PR1's wait for the model row still applies to the model launch (an `(unavailable)` row that turns into the
 *        display name is sent on the display name).
 *  - B6  after the body was typed the session's model is read again; not the same (or unreadable) → not `sent`:
 *        indeterminate `opencode-v2-session-model-after-send`.
 *  - B7  the check holds for every send to that pane while it lives (a second send is checked too).
 *  - B7b a send that comes while the model launch is still in flight waits for it and is checked like the launch's
 *        own send (brief §2.3: right before the first key, whichever send it is).
 *  - B8  `killSession` forgets the pane's model launch (a TUI another hand brings up in that pane later is not checked).
 *  - B9  the `--model` request's own send (the first send after its launch) whose `requireSession` relaunches the
 *        pane (its TUI ended between the launch and the first key; the relaunch carries no model, so the new TUI is
 *        on the default model) types nothing: 0 keys, not-sent `opencode-v2-session-model-unconfirmed`. Derived from
 *        brief §2.3 「どれかが欠ければ 0 打鍵の未送信 … TUI を既定のモデルで黙って開かない」, §2.4 「打った後に違う
 *        モデルと分かれたら成功と言わない」 and §3 「未送信のとき 0 打鍵」: the request named a model, and typing
 *        would run its body on the default model and report `sent` (review r1-a F-1 / r1-b F1).
 *  - B9d a send without `--model` (a later request) to such a pane after its TUI exited is today's: the pane is
 *        relaunched without a model and the body is sent, unchecked (brief §2.1 「`--model` が無い起動は今のまま」;
 *        the approvals 12・13 cover `--model` for a new launch only; PM r2 (b)). Pairs: (plain, relaunch) sent —
 *        exit-then-plain; (`--model`, relaunch) stopped — drop-ctrl-c; (plain, no relaunch) checked as B7 —
 *        second-send-mismatch; (`--model`, no relaunch) — model-ok. The plain send goes through each caller.
 *  - B9b a pane that held no model launch relaunches and sends as today (PR1's plain launch) ...
 *  - B9c ... and a launch without a model whose TUI exits before its composer goes on as today (brief §2.1: 「`--model`
 *        が無い起動は今のまま」): the start returns, and the send relaunches and sends.
 *  - B9e the request is told by its ID (the send fence's ticket; `POST /send`, the terminal route, timers and relay
 *        deliveries each open their own): a send of another request is never the `--model` request's own send,
 *        whichever enters first. A plain send in the window (between the launch line and the request's own send),
 *        through the terminal route, a timer's ticket or a relay's ticket, is today's even when it meets the
 *        relaunch (it relaunches and sends), and the request's own send that comes after it still stops on the
 *        relaunch: 0 keys, unconfirmed (brief §2.1 / §2.3 / §3; review r3 R3-1). The terminal caller's own send is
 *        such a plain send (the terminal route is a request of its own): drop-ctrl-c × terminal relaunches and sends.
 *  - B9f a launch made outside any request (no ticket: no request ID) has no own send: every send to it is plain,
 *        and one that meets the relaunch relaunches and sends (the default chosen for an unknown ID; design doc).
 *  - B10 a model launch whose TUI does not show its composer after the ID was handed (it exited) is refused:
 *        `opencode-v2-model-launch-refused`, 0 keys (brief §2.3 / §3; review r1-b F1 (a)) ...
 *  - B10b ... and the refusal leaves no model launch behind: a send without `--model` after it is today's (it
 *        relaunches and sends; brief §2.1; review r2 R2-4) — also a plain send that joined the launch in flight.
 *        A TUI that shows its composer only after the wait (slow, not exited) is refused the same way, and a
 *        plain send to it after its composer shows is today's: unchecked, sent (no record of the refused launch).
 *  - B10c ... and only its own: a killed launch refused late does not forget the record of the launch sent again
 *        after the kill; that launch's own send is checked before and after its keys (review r3 R3-2), and still stops
 *        when it meets a relaunch (its wait is not the killed launch's to forget).
 *  - B8b `killSession` forgets the launch's record (B8), not the request's wait: the request's own send that comes after
 *        the stop meets a TUI that is not its launch's (another hand's, or a plain request's relaunch) and stops: 0 keys,
 *        unconfirmed (review r4 F-1). The plain request's send in between is today's (it starts and sends).
 *  - B8c a stop forgets only the record it found: a `--model` launch of another request that set its record while the
 *        stop was waiting for the TUI to exit keeps it, and that request's own send is checked before and after its keys
 *        (reinstruct-4 KL-T).
 *  - B9g the own send is the request's first send only: a second send of the same request that meets a relaunch is
 *        today's (it relaunches and sends; reinstruct-2 (2): the mark is taken off by that first send).
 *  - B9h a `--model` request that joins a launch in flight with the same model has an own send too: the launch drops
 *        (its TUI ends after the composer), and both requests' sends stop, 0 keys, unconfirmed, whichever goes first
 *        (review r4 F-2). A plain request that joins, and one asking for another model (refused at the join), have none:
 *        their sends are today's (they relaunch and send). A request that joins after the launch handed the ID (its
 *        wait is there; the launch still waits for the composer) has one as well: it stops after the drop, after A.
 *  - B9i a `--model` request that comes after the launch ended (no launch in flight) does not join it, and gets no part
 *        of that launch's wait: refused on the running TUI, its send after the TUI exits is today's (it relaunches
 *        and sends); the launching request's own send still stops (reinstruct-6 J-c).
 *  - B11 the launch ends between the launch and the first key in three ways, each 0 keys and never `sent`:
 *        the server stops while the TUI stays (B2: the GET fails), the TUI exits before its composer (B10),
 *        a person's Ctrl-C after the composer ends the wrapper and its server (B9).
 *
 *  Validation table (`VALIDATION_*`, agent × value):
 *  - V1  CLI and server accept `providerID/modelID#variant` for opencode-v2.
 *  - V2  CLI and server refuse a value without `#variant`, or not of that form, for opencode-v2.
 *  - V3  every other agent is judged as before (copilot / claude / antigravity by their own pattern, the rest refused).
 *  - V4  `defersAutoYes` does not defer for opencode-v2 (it stays as for claude); copilot / antigravity still defer.
 *  - V5  a value longer than 128 characters is refused for opencode-v2 (CLI and server).
 *  - V6  a running session refuses `--model` (400 `model_refused`) for antigravity / claude (today) and opencode-v2;
 *        not for copilot (it switches in the session).
 *
 * Not observable, left out of the table (PR body): the POST body's fields other than `model` and
 * `location.directory`; the internal API's fields other than `model` and `id`; log wording (only results are
 * read); the TUI's drawing beyond "a row exists / reads `(unavailable)`".
 */

/** The request (`--model`), as observed on the real machine (s19/l3/realsend-4775/create.json). */
export const MODEL = 'opencode-go/deepseek-v4.1-flash#max';
export const MODEL_OBJECT = { id: 'deepseek-v4.1-flash', providerID: 'opencode-go', variant: 'max' } as const;
export const MODEL_NO_VARIANT = 'opencode-go/deepseek-v4.1-flash';
/** B9h: another model, of the form. */
export const MODEL_OTHER = 'opencode-go/glm-5.1#high';
/** 129 characters, of the form otherwise (A18 / V5). */
export const MODEL_TOO_LONG = `opencode-go/${'m'.repeat(113)}#max`;
const MAX_MODEL_LENGTH = 128;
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
/** A8b. */
export const LIST_POLL_MIN_MS = 250;

const LAUNCH_REFUSED = { state: 'not-sent', reason: 'opencode-v2-model-launch-refused' } as const;
const LAUNCH_REFUSED_CODE = 'OPENCODE_V2_MODEL_LAUNCH_REFUSED';
const SESSION_UNCONFIRMED = { state: 'not-sent', reason: 'opencode-v2-session-model-unconfirmed' } as const;
const AFTER_SEND = { state: 'indeterminate', reason: 'opencode-v2-session-model-after-send' } as const;
const MODEL_REFUSED_CODE = 'model_refused';
const START_FAILED_DIRECT = { state: 'indeterminate', reason: 'send-error' } as const;
const START_FAILED_RECORDED = 'not-sent (session-start-failed)';
const REFUSED_HANDOFF = 'refused';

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
/** B10c: the successor's TUI, whose row comes after the killed launch's readiness wait ran out. */
const SLOW_NAME_SERIES: Series = [[0, NONE], [5000, row(NAME_ROW)]];
/** B10b: a TUI whose composer comes after the launch's readiness wait (about 31 s) ran out. */
const LATE_COMPOSER_SERIES: Series = [[0, NONE], [35000, row(NAME_ROW)]];

export type GetAnswer = 'match' | 'mismatch' | 'fail' | 'other-id' | 'match-500';
export type PostAnswer =
  | 'match' | 'mismatch' | 'fail' | 'net' | 'bad-id' | 'extra-key'
  | 'model-missing' | 'model-null' | 'other-id' | 'other-provider' | 'id-array'
  /** A15b negatives: the envelope missing (the session at the top level), not a session, null, an array; `data.id` missing. */
  | 'unwrapped' | 'unwrapped-beside-bad-data' | 'data-null' | 'data-array' | 'data-id-missing'
  /** A7b: the first POST answers 500 only after the next launch's line; any later POST matches. */
  | 'fail-after-relaunch';
/** How `GET /api/model` shows the requested model once it lists it. */
export type Listing =
  | 'target' | 'other-provider' | 'other-id' | 'no-variants'
  /** A9b: the real answer's shape (`models-variant-objects.json`): `variants` as `{id, settings}` objects. */
  | 'variant-objects'
  /** A9b negatives: the requested entry's `variants` holds only elements that do not name the variant. */
  | 'variant-objects-other-id' | 'variant-object-no-id' | 'variant-object-id-not-string' | 'variant-number' | 'variant-null'
  /** A9b negatives: an empty `variants`, and a `variants` that is an id → settings map (not an array). */
  | 'variant-objects-empty' | 'variant-objects-map'
  /** A9b: `{id: 'max', settings}` beside elements that name no variant (null, an object without `id`): listed. */
  | 'variant-objects-mixed';

/** A9 / A9b: the listings that list the requested model with its variant. */
const LISTING_LISTS: ReadonlySet<Listing> = new Set<Listing>(['target', 'variant-objects', 'variant-objects-mixed']);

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
  listing: Listing;
  /** A port was reserved, but the line fell back to standalone (A5b). */
  degraded: boolean;
  /** Building the launch line throws (A17b). */
  lineFails: boolean;
  /** How many reads of the server's password succeed (null: all). */
  passwordReads: number | null;
  post: PostAnswer;
  /** `GET /api/session/{id}`'s answers in call order (the last one repeats). */
  gets: readonly GetAnswer[];
  /** The screens of a TUI opened by the model launch, from its start. */
  tui: Series;
  staleFile: boolean;
  sequel: 'none' | 'second-send' | 'kill-foreign' | 'exit-plain' | 'kill-relaunch' | 'join-launch' | 'plain-after' | 'kill-late' | 'kill-late-drop' | 'kill-foreign-own'
    | 'kill-during' | 'own-twice' | 'kill-plain-own' | 'join-own-a' | 'join-own-b' | 'join-plain' | 'join-other'
    | 'join-after-set' | 'late-model';
  /** B9e: a plain send of another request in the window, and its path. */
  window: 'none' | 'terminal' | 'timer' | 'relay';
  /** B9f: whether the direct caller's start and send run as one request (a ticket); false: no request ID. */
  request: boolean;
  /** How the launch ends between the launch and the first key (B11). */
  drop: 'none' | 'serve' | 'tui' | 'ctrl-c' | 'slow';
}

const BASE: Story = {
  model: MODEL,
  running: false,
  port: true,
  listAt: 900,
  listedVariant: true,
  listing: 'target',
  degraded: false,
  lineFails: false,
  passwordReads: null,
  post: 'match',
  gets: ['match', 'match'],
  tui: NAME_SERIES,
  staleFile: false,
  sequel: 'none',
  drop: 'none',
  window: 'none',
  request: true,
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
  'model-too-long': { ...BASE, model: MODEL_TOO_LONG },
  'model-standalone': { ...BASE, port: false },
  'model-degraded-standalone': { ...BASE, degraded: true },
  'model-no-password': { ...BASE, passwordReads: 0 },
  'list-other-provider': { ...BASE, listing: 'other-provider' },
  'list-other-id': { ...BASE, listing: 'other-id' },
  'list-no-variants': { ...BASE, listing: 'no-variants' },
  'list-variant-objects': { ...BASE, listing: 'variant-objects' },
  'list-variant-objects-other-id': { ...BASE, listing: 'variant-objects-other-id' },
  'list-variant-object-no-id': { ...BASE, listing: 'variant-object-no-id' },
  'list-variant-object-id-not-string': { ...BASE, listing: 'variant-object-id-not-string' },
  'list-variant-number': { ...BASE, listing: 'variant-number' },
  'list-variant-null': { ...BASE, listing: 'variant-null' },
  'list-variant-objects-empty': { ...BASE, listing: 'variant-objects-empty' },
  'list-variant-objects-map': { ...BASE, listing: 'variant-objects-map' },
  'list-variant-objects-mixed': { ...BASE, listing: 'variant-objects-mixed' },
  'model-running': { ...BASE, running: true },
  'post-mismatch': { ...BASE, post: 'mismatch' },
  'post-fail': { ...BASE, post: 'fail' },
  'post-net': { ...BASE, post: 'net' },
  'post-bad-id': { ...BASE, post: 'bad-id' },
  'post-extra-key': { ...BASE, post: 'extra-key' },
  'post-model-missing': { ...BASE, post: 'model-missing' },
  'post-model-null': { ...BASE, post: 'model-null' },
  'post-other-id': { ...BASE, post: 'other-id' },
  'post-other-provider': { ...BASE, post: 'other-provider' },
  'post-id-array': { ...BASE, post: 'id-array' },
  'post-unwrapped': { ...BASE, post: 'unwrapped' },
  'post-unwrapped-beside-bad-data': { ...BASE, post: 'unwrapped-beside-bad-data' },
  'post-data-null': { ...BASE, post: 'data-null' },
  'post-data-array': { ...BASE, post: 'data-array' },
  'post-data-id-missing': { ...BASE, post: 'data-id-missing' },
  'plain-launch-fails': { ...BASE, model: null, lineFails: true },
  'stale-session-file': { ...BASE, staleFile: true, listAt: 3000 },
  'get-mismatch': { ...BASE, gets: ['mismatch'] },
  'get-fail': { ...BASE, gets: ['fail'] },
  'get-other-id': { ...BASE, gets: ['other-id'] },
  'get-500-with-body': { ...BASE, gets: ['match-500'] },
  'password-gone-before-send': { ...BASE, passwordReads: 1 },
  'row-unavailable': { ...BASE, tui: UNAVAILABLE_SERIES },
  'row-none': { ...BASE, tui: ROWLESS_SERIES },
  'row-unavailable-then-name': { ...BASE, tui: UNAVAILABLE_THEN_NAME },
  'after-send-mismatch': { ...BASE, gets: ['match', 'mismatch'] },
  'after-send-fail': { ...BASE, gets: ['match', 'fail'] },
  'second-send-mismatch': { ...BASE, gets: ['match', 'match', 'mismatch'], sequel: 'second-send' },
  'kill-then-foreign': { ...BASE, gets: ['match', 'match', 'mismatch'], sequel: 'kill-foreign' },
  'exit-then-plain': { ...BASE, gets: ['match', 'match', 'mismatch'], sequel: 'exit-plain' },
  'plain-exit-relaunch': { ...BASE, model: null, sequel: 'exit-plain' },
  'drop-serve': { ...BASE, drop: 'serve' },
  'drop-tui': { ...BASE, drop: 'tui' },
  'drop-ctrl-c': { ...BASE, drop: 'ctrl-c' },
  'kill-relaunch': { ...BASE, post: 'fail-after-relaunch', sequel: 'kill-relaunch' },
  'plain-tui-exits': { ...BASE, model: null, drop: 'tui' },
  'drop-tui-then-plain': { ...BASE, drop: 'tui', sequel: 'plain-after' },
  'window-terminal-drop': { ...BASE, drop: 'ctrl-c', window: 'terminal' },
  'window-timer-drop': { ...BASE, drop: 'ctrl-c', window: 'timer' },
  'window-relay-drop': { ...BASE, drop: 'ctrl-c', window: 'relay' },
  'window-refused': { ...BASE, drop: 'tui', window: 'timer' },
  'kill-late-refusal': { ...BASE, drop: 'tui', tui: SLOW_NAME_SERIES, gets: ['match', 'mismatch'], sequel: 'kill-late' },
  'no-request-drop': { ...BASE, drop: 'ctrl-c', request: false },
  'slow-refused-then-plain': { ...BASE, drop: 'slow', tui: LATE_COMPOSER_SERIES, gets: ['mismatch'], sequel: 'plain-after' },
  'kill-late-drop': { ...BASE, drop: 'tui', tui: SLOW_NAME_SERIES, sequel: 'kill-late-drop' },
  'kill-foreign-own': { ...BASE, gets: ['mismatch'], sequel: 'kill-foreign-own' },
  'join-model-launch': { ...BASE, sequel: 'join-launch' },
  'kill-during': { ...BASE, sequel: 'kill-during' },
  'own-twice': { ...BASE, sequel: 'own-twice' },
  'kill-plain-own': { ...BASE, sequel: 'kill-plain-own' },
  'join-own-a-first': { ...BASE, drop: 'ctrl-c', sequel: 'join-own-a' },
  'join-own-b-first': { ...BASE, drop: 'ctrl-c', sequel: 'join-own-b' },
  'join-plain-first': { ...BASE, drop: 'ctrl-c', sequel: 'join-plain' },
  'join-other-first': { ...BASE, drop: 'ctrl-c', sequel: 'join-other' },
  'join-after-set': { ...BASE, drop: 'ctrl-c', sequel: 'join-after-set' },
  'late-model-after-launch': { ...BASE, sequel: 'late-model' },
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
  'drop-ctrl-c',
  'exit-then-plain',
]);

export function excludedLaunchPair(r: { caller: Caller; story: StoryId }): boolean {
  return r.caller === 'terminal' && !TERMINAL_STORIES.has(r.story);
}

/** Stories the direct caller drives by hand: a kill, a second request or no request while a driver start is in flight. */
const DIRECT_ONLY: ReadonlySet<StoryId> = new Set<StoryId>([
  'kill-relaunch',
  'join-model-launch',
  'window-terminal-drop',
  'window-timer-drop',
  'window-relay-drop',
  'window-refused',
  'kill-late-refusal',
  'no-request-drop',
  'kill-late-drop',
  'kill-foreign-own',
  'kill-during',
  'own-twice',
  'kill-plain-own',
  'join-own-a-first',
  'join-own-b-first',
  'join-plain-first',
  'join-other-first',
  'join-after-set',
  'late-model-after-launch',
]);

/** A7b / B7b / B9e / B9f / B10c: every caller reaches the driver start the same way. */
export function excludedKillRelaunch(r: { caller: Caller; story: StoryId }): boolean {
  return DIRECT_ONLY.has(r.story) && r.caller !== 'direct';
}

export type Outcome = 'ok' | 'sent' | { state: string; reason: string };
export interface LaunchObservation {
  /** Per launch line typed: whether it carried `--session-file`. */
  lines: boolean[];
  /** POST /api/session bodies: their `model` and `location.directory`, and the request's Content-Type. */
  posts: Array<{ model: unknown; directory: unknown; type: string | null }>;
  /** What the wrapper read from its session file, per read (A16 / A17). */
  handoffs: string[];
  /** Whether two `GET /api/model` calls came less than {@link LIST_POLL_MIN_MS} apart (A8b). */
  listPolledFast: boolean;
  /** Per TUI started: the `--session` it was given (null: none). */
  tuis: Array<string | null>;
  /** direct / terminal: the first start's outcome. */
  start: Outcome | null;
  /** direct sends (for the route / terminal caller: the sequel's sends only). */
  results: Array<{ send: string; outcome: Outcome }>;
  /** Keys typed into the pane other than launch lines. */
  keys: string[];
  http?: {
    status: number;
    code: string | null;
    sendOutcome: string | null;
    sendState: string | null;
    /** route, on a 500: the instance's last recorded send (`state (reason)`); otherwise null. */
    recorded: string | null;
  };
}

const BODY = (name: string): string[] => [`text:body-${name}`, 'Enter'];
/** `killSession` types `/exit` as keys (not literal), then Enter. */
const EXIT_KEYS = ['/exit', 'Enter'];
const same = (a: GetAnswer | undefined): boolean => a === 'match';
const validForm = (m: string | null): boolean => m !== null && m.length <= MAX_MODEL_LENGTH && /^[^/#\s]+\/[^#\s]+#[^#\s]+$/.test(m);
/** Whether the n-th password read (0-based) succeeds. */
const passwordAt = (s: Story, n: number): boolean => s.passwordReads === null || n < s.passwordReads;
const getAt = (s: Story, i: number): GetAnswer => s.gets[Math.min(i, s.gets.length - 1)];

/** The last row the TUI shows (the one a send ends up reading). */
function finalRow(series: Series): string | null {
  const last = series[series.length - 1][1];
  return last.kind === 'row' ? last.row : null;
}

/** The model launch's own steps (A5〜A17): what was posted, whether the TUI opened. */
function modelLaunch(s: Story): { lines: boolean[]; posts: LaunchObservation['posts']; tuis: Array<string | null>; handoffs: string[]; ok: boolean } {
  const none = { lines: [], posts: [], tuis: [], handoffs: [], ok: false };
  if (!validForm(s.model)) return none; // A18
  if (!s.port || s.degraded) return none; // A5, A5b
  const refused = { lines: [true], posts: [], tuis: [], handoffs: [REFUSED_HANDOFF], ok: false }; // A17
  if (!passwordAt(s, 0)) return refused; // A12b
  const listed = s.listAt !== null && s.listAt <= LIST_DEADLINE_MS && s.listedVariant && LISTING_LISTS.has(s.listing); // A8〜A10, A9b
  if (!listed) return refused;
  const posts = [{ model: { ...MODEL_OBJECT }, directory: 'WORKTREE', type: 'application/json' }]; // A11, A12
  const ok = s.post === 'match'; // A13〜A15, A15b
  return { lines: [true], posts, tuis: ok ? [SESSION_ID] : [], handoffs: [ok ? SESSION_ID : REFUSED_HANDOFF], ok }; // A16, A17
}

/** One checked send on a model-launched pane (B1〜B6), with the GET index it starts at. */
function checkedSend(s: Story, name: string, getIndex: number, passwordRead: number): { outcome: Outcome; keys: string[]; gets: number } {
  const r = finalRow(s.tui);
  const rowOk = r !== null && !r.includes('(unavailable)'); // B3, B4 (B5: the final row is what PR1 settles on)
  const readable = passwordAt(s, passwordRead); // B2: no password, no GET
  const gets = readable ? 1 : 0;
  if (!readable || !same(getAt(s, getIndex)) || !rowOk) return { outcome: SESSION_UNCONFIRMED, keys: [], gets }; // B1, B2
  const after = getAt(s, getIndex + 1);
  return { outcome: same(after) ? 'sent' : AFTER_SEND, keys: BODY(name), gets: 2 }; // B6
}

interface Built {
  lines: boolean[];
  posts: LaunchObservation['posts'];
  tuis: Array<string | null>;
  handoffs: string[];
  /** The first send's (or start's) outcome, before the caller shapes it. */
  first: { start: Outcome; send: Outcome | null };
  sequel: Array<{ send: string; outcome: Outcome }>;
  keys: string[];
}

function build(s: Story): Built {
  if (s.running) {
    // A2 / A3 (direct: a start with a model on a live pane). Without a model: a plain send.
    if (s.model !== null) return { lines: [], posts: [], tuis: [], handoffs: [], first: { start: LAUNCH_REFUSED, send: null }, sequel: [], keys: [] };
    return { lines: [], posts: [], tuis: [], handoffs: [], first: { start: 'ok', send: 'sent' }, sequel: [], keys: BODY('A') };
  }
  if (s.model === null) {
    // A17b: the line could not be built; today's failure.
    if (s.lineFails) return { lines: [], posts: [], tuis: [], handoffs: [], first: { start: START_FAILED_DIRECT, send: null }, sequel: [], keys: [] };
    // A4: today's launch, PR1's wait, sent.
    const plain: Built = { lines: [false], posts: [], tuis: [null], handoffs: [], first: { start: 'ok', send: 'sent' }, sequel: [], keys: BODY('A') };
    if (s.drop === 'tui') {
      // B9c: today's launch goes on; the send relaunches the pane and sends.
      plain.lines.push(false);
      plain.tuis.push(null);
    }
    if (s.sequel === 'exit-plain') {
      // B9b: no model launch on the pane: the relaunch and its send are today's.
      plain.lines.push(false);
      plain.tuis.push(null);
      plain.keys.push(...BODY('B'));
      plain.sequel.push({ send: 'B', outcome: 'sent' });
    }
    return plain;
  }
  if (s.sequel === 'kill-relaunch') {
    // A7b: launch A is killed while its POST is out; launch B (same model) opens on B's ID and B's send is checked.
    // A's refusal (after B's line) never reaches B's wrapper.
    const post = { model: { ...MODEL_OBJECT }, directory: 'WORKTREE', type: 'application/json' };
    const b = checkedSend(s, 'B', 0, 2);
    return {
      lines: [true, true],
      posts: [post, { ...post, model: { ...MODEL_OBJECT } }],
      tuis: [SESSION_ID],
      handoffs: [SESSION_ID],
      first: { start: LAUNCH_REFUSED, send: null },
      sequel: [{ send: 'B', outcome: b.outcome }],
      keys: [...EXIT_KEYS, ...b.keys],
    };
  }
  if (s.sequel === 'kill-late-drop') {
    // B10c: as kill-late, and B's TUI ends at its attach: B's own send meets the relaunch and stops.
    const post = { model: { ...MODEL_OBJECT }, directory: 'WORKTREE', type: 'application/json' };
    return {
      lines: [true, true, false],
      posts: [post, { ...post, model: { ...MODEL_OBJECT } }],
      tuis: [SESSION_ID, SESSION_ID, null],
      handoffs: [SESSION_ID, SESSION_ID],
      first: { start: LAUNCH_REFUSED, send: null },
      sequel: [{ send: 'B', outcome: SESSION_UNCONFIRMED }],
      keys: [...EXIT_KEYS],
    };
  }
  if (s.sequel === 'kill-late') {
    // B10c: A (its TUI ended before its composer) is killed; B, sent again late, opens on its own conversation.
    // A's refusal comes after B's record; B's own send is checked (and the GET after its keys reads another model).
    const post = { model: { ...MODEL_OBJECT }, directory: 'WORKTREE', type: 'application/json' };
    return {
      lines: [true, true],
      posts: [post, { ...post, model: { ...MODEL_OBJECT } }],
      tuis: [SESSION_ID, SESSION_ID],
      handoffs: [SESSION_ID, SESSION_ID],
      first: { start: LAUNCH_REFUSED, send: null },
      sequel: [{ send: 'B', outcome: AFTER_SEND }],
      keys: [...EXIT_KEYS, ...BODY('B')],
    };
  }
  const launch = modelLaunch(s);
  if (launch.ok && s.window !== 'none') {
    // B9e: plain B (another request) joined the launch in flight; it never takes the request's mark.
    const relaunched = { ...launch, lines: [...launch.lines, false], tuis: [...launch.tuis, null] };
    if (s.drop === 'tui') {
      // B10b: the launch is refused; B relaunches and sends.
      return { ...relaunched, first: { start: LAUNCH_REFUSED, send: null }, sequel: [{ send: 'B', outcome: 'sent' }], keys: BODY('B') };
    }
    // B9e: B met the relaunch and sent; the request's own send A, after it, stops on that relaunch.
    return { ...relaunched, first: { start: 'ok', send: SESSION_UNCONFIRMED }, sequel: [{ send: 'B', outcome: 'sent' }], keys: BODY('B') };
  }
  if (launch.ok && s.sequel === 'kill-foreign-own') {
    // B8b: the request's launch, a stop, a TUI another hand brought up, then the request's own send: it stops.
    return { ...launch, first: { start: 'ok', send: null }, sequel: [{ send: 'B', outcome: SESSION_UNCONFIRMED }], keys: [...EXIT_KEYS] };
  }
  if (launch.ok && s.sequel === 'kill-plain-own') {
    // B8b: the request is stopped before its send; plain request B starts the instance (today's) and sends; the
    // request's own send A then stops on B's TUI.
    return {
      ...launch,
      lines: [...launch.lines, false],
      tuis: [...launch.tuis, null],
      first: { start: 'ok', send: SESSION_UNCONFIRMED },
      sequel: [{ send: 'B', outcome: 'sent' }],
      keys: [...EXIT_KEYS, ...BODY('B')],
    };
  }
  if (launch.ok && s.sequel === 'kill-during') {
    // B8c: A's launch and send; a stop; while it waits for the TUI to exit, request C launches with the model again.
    // C's record outlives the stop: C's own send is checked before and after its keys.
    const a = checkedSend(s, 'A', 0, 1);
    const c = checkedSend(s, 'C', a.gets, 3);
    return {
      lines: [true, true],
      posts: [...launch.posts, ...launch.posts.map((p) => ({ ...p, model: { ...MODEL_OBJECT } }))],
      tuis: [SESSION_ID, SESSION_ID],
      handoffs: [SESSION_ID, SESSION_ID],
      first: { start: 'ok', send: a.outcome },
      sequel: [{ send: 'C', outcome: c.outcome }],
      keys: [...a.keys, ...EXIT_KEYS, ...c.keys],
    };
  }
  if (launch.ok && s.sequel === 'own-twice') {
    // B9g: the request's own send is checked and sent; the TUI exits; the same request's second send is today's.
    const a = checkedSend(s, 'A', 0, 1);
    return {
      ...launch,
      lines: [...launch.lines, false],
      tuis: [...launch.tuis, null],
      first: { start: 'ok', send: a.outcome },
      sequel: [{ send: 'B', outcome: 'sent' }],
      keys: [...a.keys, ...BODY('B')],
    };
  }
  if (launch.ok && s.sequel === 'join-after-set') {
    // B9h: B joins after the ID was handed; the launch drops; A's send relaunches and stops, then B's stops.
    return {
      ...launch,
      lines: [...launch.lines, false],
      tuis: [...launch.tuis, null],
      first: { start: 'ok', send: SESSION_UNCONFIRMED },
      sequel: [{ send: 'B', outcome: SESSION_UNCONFIRMED }],
      keys: [],
    };
  }
  if (launch.ok && s.sequel === 'late-model') {
    // B9i: C (--model, after the launch) is refused on the running TUI; the TUI exits; C's send relaunches and
    // sends; A's own send then stops on C's relaunch.
    return {
      ...launch,
      lines: [...launch.lines, false],
      tuis: [...launch.tuis, null],
      first: { start: 'ok', send: null },
      sequel: [{ send: 'C', outcome: 'sent' }, { send: 'A', outcome: SESSION_UNCONFIRMED }],
      keys: BODY('C'),
    };
  }
  if (launch.ok && (s.sequel === 'join-own-a' || s.sequel === 'join-own-b')) {
    // B9h: A launches, B joins with the same model, the launch drops: the first send relaunches, both stop.
    const both = { ...launch, lines: [...launch.lines, false], tuis: [...launch.tuis, null], keys: [] };
    return s.sequel === 'join-own-a'
      ? { ...both, first: { start: 'ok', send: SESSION_UNCONFIRMED }, sequel: [{ send: 'B', outcome: SESSION_UNCONFIRMED }] }
      : { ...both, first: { start: 'ok', send: null }, sequel: [{ send: 'B', outcome: SESSION_UNCONFIRMED }, { send: 'A', outcome: SESSION_UNCONFIRMED }] };
  }
  if (launch.ok && (s.sequel === 'join-plain' || s.sequel === 'join-other')) {
    // B9h: B (plain, or another model refused at the join) sends first: it relaunches and sends; A's own send stops.
    return {
      ...launch,
      lines: [...launch.lines, false],
      tuis: [...launch.tuis, null],
      first: { start: 'ok', send: null },
      sequel: [{ send: 'B', outcome: 'sent' }, { send: 'A', outcome: SESSION_UNCONFIRMED }],
      keys: BODY('B'),
    };
  }
  if (launch.ok && s.drop === 'slow') {
    // B10b: the composer came after the wait: refused; a plain send after the composer is unchecked and sent.
    return { ...launch, first: { start: LAUNCH_REFUSED, send: null }, sequel: [{ send: 'B', outcome: 'sent' }], keys: BODY('B') };
  }
  if (launch.ok && s.sequel === 'join-launch') {
    // B7b: send B joined the launch in flight; there is no send A.
    const b = checkedSend(s, 'B', 0, 1);
    return { ...launch, first: { start: 'ok', send: null }, sequel: [{ send: 'B', outcome: b.outcome }], keys: b.keys };
  }
  if (!launch.ok) {
    return { lines: launch.lines, posts: launch.posts, tuis: launch.tuis, handoffs: launch.handoffs, first: { start: LAUNCH_REFUSED, send: null }, sequel: [], keys: [] };
  }
  if (s.drop === 'tui') {
    // B10 / B11: the TUI exited before its composer: the launch is refused, nothing typed.
    const refused: Built = { ...launch, first: { start: LAUNCH_REFUSED, send: null }, sequel: [], keys: [] };
    if (s.sequel === 'plain-after') {
      // B10b: a later send without --model relaunches and sends.
      refused.lines = [...refused.lines, false];
      refused.tuis = [...refused.tuis, null];
      refused.keys = BODY('B');
      refused.sequel = [{ send: 'B', outcome: 'sent' }];
    }
    return refused;
  }
  if (s.drop === 'serve') {
    // B2 / B11: the server stopped, the TUI stays: the GET right before the first key fails.
    return { ...launch, first: { start: 'ok', send: SESSION_UNCONFIRMED }, sequel: [], keys: [] };
  }
  if (s.drop === 'ctrl-c' && !s.request) {
    // B9f: no request ID, no own send: the send relaunches and sends.
    return { ...launch, lines: [...launch.lines, false], tuis: [...launch.tuis, null], first: { start: 'ok', send: 'sent' }, sequel: [], keys: BODY('A') };
  }
  if (s.drop === 'ctrl-c') {
    // B9 / B11: the wrapper ended; the send's relaunch (no model) opens a TUI on the default model: nothing typed.
    return {
      ...launch,
      lines: [...launch.lines, false],
      tuis: [...launch.tuis, null],
      first: { start: 'ok', send: SESSION_UNCONFIRMED },
      sequel: [],
      keys: [],
    };
  }
  const a = checkedSend(s, 'A', 0, 1);
  const out: Built = { ...launch, first: { start: 'ok', send: a.outcome }, sequel: [], keys: [...a.keys] };
  if (s.sequel === 'second-send') {
    const b = checkedSend(s, 'B', a.gets, 2); // B7
    out.sequel.push({ send: 'B', outcome: b.outcome });
    out.keys.push(...b.keys);
  } else if (s.sequel === 'kill-foreign') {
    // B8: stopped, then a TUI another hand brought up in that pane (no launch line of ours): not checked.
    out.keys.push(...EXIT_KEYS, ...BODY('B'));
    out.sequel.push({ send: 'B', outcome: 'sent' });
  } else if (s.sequel === 'exit-plain') {
    // B9d: the TUI exited; a later send without --model relaunches (no model) and is sent as today.
    out.lines.push(false);
    out.tuis.push(null);
    out.keys.push(...BODY('B'));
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
  const base = { lines: b.lines, posts: b.posts, tuis: b.tuis, handoffs: b.handoffs, listPolledFast: false, keys: b.keys };
  if (caller === 'direct') {
    const results = b.first.send === null ? [] : [{ send: 'A', outcome: b.first.send }];
    return { ...base, start: b.first.start, results: [...results, ...b.sequel] };
  }
  if (caller === 'terminal') {
    if (s.drop === 'ctrl-c') {
      // B9e: the terminal route's send is a request of its own (plain): it relaunches and sends.
      return { ...base, keys: BODY('A'), start: b.first.start, results: b.sequel, http: { status: 200, code: null, sendOutcome: null, sendState: null, recorded: null } };
    }
    const failed = b.first.send !== 'sent';
    return {
      ...base,
      start: b.first.start,
      results: b.sequel,
      http: failed
        ? { status: 500, code: null, sendOutcome: null, sendState: 'Failed to send command to terminal', recorded: null }
        : { status: 200, code: null, sendOutcome: null, sendState: null, recorded: null },
    };
  }
  // route: `POST /api/worktrees/[id]/send` starts by itself.
  if (s.model !== null && (s.running || !validForm(s.model))) {
    // A2 / A18: refused before anything (400 model_refused).
    return { ...base, lines: [], posts: [], tuis: [], handoffs: [], keys: [], start: null, results: [], http: { status: 400, code: MODEL_REFUSED_CODE, sendOutcome: 'not_sent', sendState: null, recorded: null } };
  }
  if (b.first.send === null && s.model === null) {
    // A17b: today's start failure.
    return { ...base, start: null, results: [], http: { status: 500, code: null, sendOutcome: 'not_sent', sendState: null, recorded: START_FAILED_RECORDED } };
  }
  if (b.first.send === null) {
    // A17: the launch refused; route 500 with the code.
    const refused = stateText(LAUNCH_REFUSED);
    return { ...base, start: null, results: b.sequel, http: { status: 500, code: LAUNCH_REFUSED_CODE, sendOutcome: 'not_sent', sendState: refused, recorded: refused } };
  }
  const sent = b.first.send === 'sent';
  const sendOutcome = sent ? null : typeof b.first.send === 'object' && b.first.send.state === 'not-sent' ? 'not_sent' : 'unknown';
  return {
    ...base,
    start: null,
    results: b.sequel,
    http: sent
      ? { status: 201, code: null, sendOutcome: null, sendState: null, recorded: null }
      : { status: 500, code: null, sendOutcome, sendState: stateText(b.first.send), recorded: stateText(b.first.send) },
  };
}

// ---------------------------------------------------------------------------
// The validation table (agent × value): CLI `validateSendModel`, server `validateSendModel`, `defersAutoYes`
// ---------------------------------------------------------------------------

export type Agent = 'opencode-v2' | 'copilot' | 'claude' | 'antigravity' | 'opencode' | 'codex';
export const AGENTS: readonly Agent[] = ['opencode-v2', 'copilot', 'claude', 'antigravity', 'opencode', 'codex'];
export type ValueId = 'full' | 'no-variant' | 'bare' | 'two-hashes' | 'too-long' | 'none';
export const VALUE_IDS: readonly ValueId[] = ['full', 'no-variant', 'bare', 'two-hashes', 'too-long', 'none'];
export const VALUES: Record<ValueId, string | undefined> = {
  full: MODEL,
  'no-variant': MODEL_NO_VARIANT,
  bare: 'deepseek-v4.1-flash',
  'two-hashes': 'opencode-go/deepseek#max#low',
  'too-long': MODEL_TOO_LONG,
  none: undefined,
};

export interface ValidationObservation {
  /** CLI: 'ok', or the exit code it stopped with. */
  cli: 'ok' | number;
  /** Server: null (goes on), or the refusal's status and code. */
  server: { status: number; code: string | null } | null;
  /** `defersAutoYes`. */
  defers: boolean;
  /** Server, to a running session (`refuseModelOnRunningSession`): null, or the refusal's status and code. */
  running: { status: number; code: string | null } | null;
}

/** V3: the existing patterns, as the spec's words for them ('#' is in none of the three). */
function existingAccepts(agent: Agent, value: string): boolean {
  if (agent === 'copilot' || agent === 'claude' || agent === 'antigravity') return !value.includes('#');
  return false;
}

export function expectedValidation(r: Record<string, unknown>): ValidationObservation {
  const agent = r.agent as Agent;
  const value = VALUES[r.value as ValueId];
  if (value === undefined) return { cli: 'ok', server: null, defers: false, running: null };
  const accepted = agent === 'opencode-v2' ? validForm(value) : existingAccepts(agent, value); // V1〜V3, V5
  // V6: fixed at launch for these three.
  const fixedAtLaunch = agent === 'antigravity' || agent === 'claude' || agent === 'opencode-v2';
  // V4: copilot and antigravity arm Auto-Yes after the send; claude and opencode-v2 do not.
  const defers = agent !== 'claude' && agent !== 'opencode-v2';
  return {
    cli: accepted ? 'ok' : 2,
    server: accepted ? null : { status: 400, code: MODEL_REFUSED_CODE },
    defers,
    running: fixedAtLaunch ? { status: 400, code: MODEL_REFUSED_CODE } : null,
  };
}

/**
 * Oracle for `opencode-v2-start-model-4775.test.ts` (Issue #4775 PR1).
 *
 * It states, for every caller × story row, what the keys at tmux's level, the captures, the
 * launch's return, the readiness handed to the sender, the results and the warnings must be.
 * It imports nothing from `src/`: N, M and the intervals are written here as literals, and the
 * model row is read here by the spec's sentence (S12), not by the product's reader.
 *
 * The writers that reach the driver's `cliTool.sendMessage(` and that this table goes through:
 * `src/lib/session/send-user-message.ts` (the `POST /api/worktrees/[id]/send` handler, the relay,
 * the timers) and `src/app/api/worktrees/[id]/terminal/route.ts`.
 *
 * The spec, in short (the human's decision 12-06: a mitigation by time, not a guarantee):
 *  - S2/S5: a pane that a launch of this process typed its launch line into is marked (per
 *    session name, S4; held process-wide, so another copy of the module sees it). Only a marked
 *    pane waits; an unmarked pane is sent to exactly as today (S11).
 *  - S6: after the composer was found, the model row is read at once and every 500 ms; it is
 *    stable when it read the same value from a frame at least N = 3000 ms after the frame it was
 *    first read in. A change or an unreadable frame starts the count again. Stable is checked
 *    before the deadline M = 15000 ms after the composer was found.
 *  - S6b: a dialog frame in the wait refuses at once with the composer wait's own refusal.
 *  - S6c: a send already waiting keeps the condition even when the mark goes; a new launch number
 *    starts the count again.
 *  - S7: deadline, and the row was read at least once → nothing typed, not-sent
 *    (opencode-v2-model-unconfirmed). S8: never read → typed as today, no readiness, a warning.
 *  - S9: otherwise the sender gets a readiness: under the lock the frame must show the same row and
 *    no dialog; the existing re-read (every 200 ms, up to 2000 ms) decides, else prompt-not-ready.
 *  - S3: the mark goes only when that readiness said yes (for the same launch number), at the end
 *    of the S8 path, and in `killSession`'s finally. A not-sent leaves it.
 */

export const FALLBACK = 'Build · Gemini 4 Hydrogen GitHub Copilot · high';
export const DEFAULT = 'Build · DeepSeek V4.1 Flash 1017 OpenCode Go · max';
export const LOCK_DIALOG_PICKER = 'picker';
export const LOCK_DIALOG_PERMISSION = 'permission';
/** The picker over a composer whose row under it reads the settled value (review r1 P2-2). */
export const LOCK_DIALOG_PICKER_SAME_ROW = 'picker-same-row';
/** The row the test writes under that picker: the value the launch's series settles on. */
export const LOCK_PICKER_ROW = DEFAULT;
/** The rows that sit in the scrollback / in a reply, above the real composer (S12). */
const QUOTED_REPLY_ROW = 'Build · Quoted Model 9 OpenCode Zen · low';
const QUOTED_SCROLLBACK_ROW = 'Build · Old Model 1 OpenCode Zen · max';

/** N, M and the poll interval (Issue #4775), and the sender's re-read under the lock. */
const STABLE_MS = 3000;
const DEADLINE_MS = 15000;
const POLL_MS = 500;
const UNDER_LOCK_POLL_MS = 200;
const UNDER_LOCK_WAIT_MS = 2000;
/** The instance input lock's wait limit. */
const LOCK_WAIT_MS = 60000;
/** Text → Enter, and Enter → the send's return. */
const TEXT_TO_ENTER_MS = 100;
const ENTER_TO_RETURN_MS = 200;
/** `killSession`: `/exit`, Enter after 100 ms, the exit wait (3000 ms), then the pane is gone. */
const KILL_GONE_AFTER_MS = 3100;
/** A launch after a kill: `new-session`, then the launch line 100 ms later. */
const RELAUNCH_LINE_AFTER_GONE_MS = 100;
/**
 * kill-during-ready: the captures before the send (the launch's `waitForReady` polls until the
 * composer another hand brought up shows at 6000, which is also when the launch returns). These
 * two numbers were counted by running the row once; the rest of the row is derived as for the others.
 */
const KDR_CAPTURES = 15;
const KDR_START_RETURNED = 6000;

export type Screen =
  | { kind: 'none' }
  | { kind: 'boot' }
  | { kind: 'row'; row: string }
  /** The box with its row and border but nothing under the border (no footer: no composer, S12). */
  | { kind: 'nofooter'; row: string }
  /** The box with its placeholder right above the border (no model row line). */
  | { kind: 'placeholder' }
  /** A row right above the border without the box's gutter. */
  | { kind: 'nogutter'; row: string }
  | { kind: 'shell' }
  | { kind: 'dialog'; dialog: typeof LOCK_DIALOG_PICKER | typeof LOCK_DIALOG_PERMISSION | typeof LOCK_DIALOG_PICKER_SAME_ROW };
export type Series = ReadonlyArray<readonly [number, Screen]>;
export interface Look {
  width: 80 | 40;
  sidebar: boolean;
  quoted: 'none' | 'reply' | 'scrollback';
  pathTicks: boolean;
  ansi: boolean;
}
export interface Story {
  /** Screens from the launch line (or, for a pane already there, from the row's start). */
  series: Series;
  /** The screens of the second launch of the same session name. */
  series2?: Series;
  look: Look;
  /** What the pane shows from the moment the sender is entered (for `forMs`, or for good). */
  lockScreen?: { screen: Screen; forMs: number | null };
  sendAt?: number;
  secondAt?: number;
  killAt?: number;
  holdFrom?: number;
  holdUntil?: number;
}

export type Caller = 'direct' | 'route' | 'terminal' | 'outer';
export const CALLERS: readonly Caller[] = ['direct', 'route', 'terminal', 'outer'];

const row = (r: string): Screen => ({ kind: 'row', row: r });
const NONE: Screen = { kind: 'none' };
const BOOT: Screen = { kind: 'boot' };
const LOOK: Look = { width: 80, sidebar: false, quoted: 'none', pathTicks: false, ansi: false };
/** Observed 12-06 (80x200): the fallback at 1.43 s, the user's default from 2.03 s. */
const PRODUCT: Series = [[0, NONE], [1430, row(FALLBACK)], [2030, row(DEFAULT)]];

function alternate(a: Screen, b: Screen, from: number, step: number, until: number): Array<readonly [number, Screen]> {
  const out: Array<readonly [number, Screen]> = [];
  for (let t = from, i = 0; t < until; t += step, i++) out.push([t, i % 2 === 0 ? a : b]);
  return out;
}
const CHANGING: Series = [[0, NONE], [1430, row(FALLBACK)], ...alternate(row(DEFAULT), row(FALLBACK), 2030, 1000, 120000)];

const STORY_DEFS = {
  reuse: { series: [[0, row(DEFAULT)]], look: LOOK },
  launch: { series: PRODUCT, look: LOOK },
  'ready-gave-up': { series: [[0, NONE], [31000, row(FALLBACK)], [31600, row(DEFAULT)]], look: LOOK },
  relaunch: { series: PRODUCT, look: LOOK },
  joined: { series: PRODUCT, look: LOOK, sendAt: 100 },
  'start-threw': { series: PRODUCT, look: LOOK },
  booting: { series: PRODUCT, look: LOOK, sendAt: 1500 },
  restart: { series: PRODUCT, look: LOOK },
  'fresh-module': { series: PRODUCT, look: LOOK },
  'other-instance': { series: PRODUCT, look: LOOK },
  'kill-relaunch': { series: PRODUCT, series2: PRODUCT, look: LOOK },
  'kill-throws': { series: PRODUCT, look: LOOK, sendAt: 2500 },
  stable: { series: [[0, NONE], [1430, row(DEFAULT)]], look: LOOK },
  changing: { series: CHANGING, look: LOOK },
  'changing-relay': { series: CHANGING, look: LOOK },
  unreadable: { series: [[0, NONE], [1430, BOOT]], look: LOOK },
  alternating: { series: [[0, NONE], ...alternate(row(DEFAULT), BOOT, 1430, 500, 120000)], look: LOOK },
  'late-first': { series: [[0, NONE], [1430, BOOT], [16400, row(DEFAULT)]], look: LOOK },
  sidebar: { series: PRODUCT, look: { ...LOOK, sidebar: true } },
  quoted: { series: PRODUCT, look: { ...LOOK, quoted: 'reply' } },
  scrollback: { series: PRODUCT, look: { ...LOOK, quoted: 'scrollback' } },
  path: { series: PRODUCT, look: { ...LOOK, pathTicks: true } },
  narrow: { series: [[0, NONE], [1430, row('Gemini 4 Hydrogen · high')], [2030, row('DeepSeek V4.1 Flash 1017 · max')]], look: { ...LOOK, width: 40 } },
  novariant: { series: [[0, NONE], [1430, row(FALLBACK)], [2030, row('Build · Step 5 OpenCode Go')]], look: LOOK },
  agent: { series: [[0, NONE], [1430, row('Plan · Gemini 4 Hydrogen GitHub Copilot · high')], [2030, row('Plan · DeepSeek V4.1 Flash 1017 OpenCode Go · max')]], look: LOOK },
  ansi: { series: PRODUCT, look: { ...LOOK, ansi: true } },
  slow: { series: PRODUCT, look: LOOK },
  'two-sends': { series: PRODUCT, look: LOOK, secondAt: 4000 },
  'kill-mid-wait': { series: PRODUCT, look: LOOK, killAt: 1600 },
  'kill-relaunch-mid-wait': { series: PRODUCT, series2: [[0, row(DEFAULT)]], look: LOOK, killAt: 1500 },
  'dialog-mid-wait': { series: [[0, NONE], [1430, row(FALLBACK)], [2030, row(DEFAULT)], [3000, { kind: 'dialog', dialog: LOCK_DIALOG_PICKER }], [4000, row(DEFAULT)]], look: LOOK, secondAt: 4500 },
  'composer-gone': { series: [[0, NONE], [1430, row(FALLBACK)], [2030, row(DEFAULT)], [3000, NONE], [3600, row(DEFAULT)]], look: LOOK },
  'lock-row-stays': { series: PRODUCT, look: LOOK, lockScreen: { screen: row(FALLBACK), forMs: null } },
  'lock-row-returns': { series: PRODUCT, look: LOOK, lockScreen: { screen: row(FALLBACK), forMs: 1000 } },
  'lock-dialog-picker-same-row': { series: PRODUCT, look: LOOK, lockScreen: { screen: { kind: 'dialog', dialog: LOCK_DIALOG_PICKER_SAME_ROW }, forMs: null } },
  'sent-then-next': { series: PRODUCT, look: LOOK, secondAt: 9000 },
  'relaunch-keeps-deadline': { series: PRODUCT, series2: alternate(row(DEFAULT), row(FALLBACK), 0, 1000, 120000), look: LOOK, killAt: 1500 },
  'kill-during-ready': { series: [[0, NONE], [6000, row(DEFAULT)]], look: LOOK, killAt: 1000, sendAt: 8000 },
  'kill-relaunch-then-next': { series: PRODUCT, series2: [[0, row(DEFAULT)]], look: LOOK, killAt: 1500, secondAt: 10000 },
  'no-footer': { series: [[0, NONE], [1430, { kind: 'nofooter', row: DEFAULT }]], look: LOOK },
  'placeholder-only': { series: [[0, NONE], [1430, { kind: 'placeholder' }]], look: LOOK },
  'no-gutter': { series: [[0, NONE], [1430, { kind: 'nogutter', row: DEFAULT }]], look: LOOK },
  'lock-dialog-permission': { series: PRODUCT, look: LOOK, lockScreen: { screen: { kind: 'dialog', dialog: LOCK_DIALOG_PERMISSION }, forMs: null } },
  'lock-dialog-picker': { series: PRODUCT, look: LOOK, lockScreen: { screen: { kind: 'dialog', dialog: LOCK_DIALOG_PICKER }, forMs: null } },
  'lock-timeout': { series: PRODUCT, look: LOOK, holdFrom: 1000, holdUntil: 70000, secondAt: 70000 },
  'unsent-then-next': { series: [[0, NONE], [1430, row(FALLBACK)], ...alternate(row(DEFAULT), row(FALLBACK), 2030, 1000, 20000), [20000, row(DEFAULT)]], look: LOOK },
  'start-on-live': { series: PRODUCT, look: LOOK, sendAt: 1500 },
  'early-throw': { series: PRODUCT, look: LOOK, sendAt: 1500 },
  'dialog-first': { series: [[0, NONE], [1430, { kind: 'dialog', dialog: LOCK_DIALOG_PICKER }], [3000, row(DEFAULT)]], look: LOOK, secondAt: 4000 },
  'relaunch-under-lock': { series: PRODUCT, series2: [[0, row(DEFAULT)]], look: LOOK, holdFrom: 1000, holdUntil: 20000, killAt: 6000, secondAt: 21000 },
  'variant-swap': { series: [[0, NONE], [1430, row('Build · DeepSeek V4.1 Flash 1017 OpenCode Go · high')], [2030, row(DEFAULT)]], look: LOOK },
  'unreadable-then-next': { series: [[0, NONE], [1430, BOOT], [20000, row(DEFAULT)]], look: LOOK, secondAt: 21000 },
  'not-ready-then-next': { series: PRODUCT, look: LOOK, lockScreen: { screen: row(FALLBACK), forMs: 2500 }, secondAt: 9000 },
  'outer-slow-relaunch': { series: [[0, NONE], [44500, row(FALLBACK)], ...alternate(row(DEFAULT), row(FALLBACK), 45000, 1000, 56500), [56500, row(DEFAULT)]], look: LOOK, secondAt: 10 },
} satisfies Record<string, Story>;

export type StoryId = keyof typeof STORY_DEFS;
export const STORIES: Record<StoryId, Story> = STORY_DEFS;
export const STORY_IDS = Object.keys(STORIES) as StoryId[];

const ONLY_FOR: Partial<Record<StoryId, Caller>> = { 'changing-relay': 'route', 'outer-slow-relaunch': 'outer' };
const CALLER_STORIES: Record<Exclude<Caller, 'direct'>, readonly StoryId[]> = {
  route: ['reuse', 'launch', 'changing', 'changing-relay'],
  terminal: ['reuse', 'changing'],
  outer: ['reuse', 'launch', 'joined', 'outer-slow-relaunch'],
};
/** Not every pair: the stories that are about the caller run for it, the rest run direct. */
export function excludedPair(r: { caller: Caller; story: StoryId }): boolean {
  const only = ONLY_FOR[r.story];
  if (only !== undefined) return r.caller !== only;
  return r.caller !== 'direct' && !CALLER_STORIES[r.caller].includes(r.story);
}

type Outcome = 'sent' | { state: string; reason: string; said?: string };
/**
 * The composer wait's refusal for the model picker (#2971), as `sendMessage` wraps it; the wait for
 * the row refuses a dialog with the same sentence (S6b, S14: the wording is not changed).
 */
const PICKER_REFUSAL: Outcome = {
  state: 'indeterminate',
  reason: 'send-error',
  said:
    'Failed to send message to OpenCode V2: OpenCode V2 composer not available: the "Select model" dialog is open. ' +
    'Close it (esc) or finish the choice, then send again',
};
type Key = { key: string; at: number; on: string | null };
export interface Observation {
  /** Every `send-keys` but the launch line's, in fake ms from the first launch line. */
  keys: Key[];
  captures: number;
  startReturnedAt: number | null;
  /** Per call of the sender: whether the driver handed it a readiness. */
  readiness: boolean[];
  results: Array<{ send: string; outcome: Outcome; at: number }>;
  warns: string[];
  http?: { status: number; sendOutcome: string | null; sendState: string | null };
  relay?: { state: string | null; sendState: string | null };
}

// ---------------------------------------------------------------------------
// The spec's model
// ---------------------------------------------------------------------------

type At = (t: number) => Screen;
/** The screen of `series` (relative to `base`) at `t`. */
const seriesAt =
  (series: Series, base = 0): At =>
  (t) => {
    let current: Screen = NONE;
    for (const [from, screen] of series) if (t - base >= from) current = screen;
    return current;
  };

/**
 * S12: the row above the LOWEST composer border that has a footer under it, whole. On the home
 * screen before the composer is drawn, the lowest such border is a quoted one (a reply / the
 * scrollback), and that is what is read.
 */
function readRow(look: Look, screen: Screen): string | 'dialog' | null {
  if (screen.kind === 'dialog') return 'dialog';
  // No footer under the border, the placeholder right above it, or no gutter: nothing to read.
  if (screen.kind === 'nofooter' || screen.kind === 'placeholder' || screen.kind === 'nogutter') return null;
  if (screen.kind === 'row') return screen.row;
  if (screen.kind === 'none') return look.quoted === 'reply' ? QUOTED_REPLY_ROW : look.quoted === 'scrollback' ? QUOTED_SCROLLBACK_ROW : null;
  return null;
}

type Settled =
  | { kind: 'stable'; at: number; reads: number; value: string }
  | { kind: 'unconfirmed'; at: number; reads: number }
  | { kind: 'unreadable'; at: number; reads: number }
  | { kind: 'dialog'; at: number; reads: number };

/**
 * S6〜S8 (and S6b, S6c): the wait from the moment the composer was found. `launchAt(t)` is the
 * launch number the pane carries at `t`; a change starts the count again (the deadline stays).
 */
function settle(look: Look, at: At, foundAt: number, launchAt: (t: number) => number = () => 1): Settled {
  let held: string | null = null;
  let since = 0;
  let ever = false;
  let launch = launchAt(foundAt);
  let reads = 0;
  for (let t = foundAt; ; t += POLL_MS) {
    if (launchAt(t) !== launch) {
      launch = launchAt(t);
      held = null;
    }
    reads += 1;
    const value = readRow(look, at(t));
    if (value === 'dialog') return { kind: 'dialog', at: t, reads };
    if (value === null) held = null;
    else {
      ever = true;
      if (value !== held) {
        held = value;
        since = t;
      }
      if (t - since >= STABLE_MS) return { kind: 'stable', at: t, reads, value };
    }
    if (t >= foundAt + DEADLINE_MS) return { kind: ever ? 'unconfirmed' : 'unreadable', at: t, reads };
  }
}

interface Sent {
  keys: Key[];
  captures: number;
  readiness: boolean;
  outcome: Outcome;
  at: number;
  warns: string[];
}

/** What the sender does with the pane, from `t0` (S9; without a readiness: types at once). */
function sender(name: string, at: At, t0: number, value: string | null, lockScreen?: Story['lockScreen']): Sent {
  const screenAt = (t: number): Screen =>
    lockScreen && (lockScreen.forMs === null || t < t0 + lockScreen.forMs) ? lockScreen.screen : at(t);
  const typed = (t: number, reads: number): Sent => {
    const shown = screenAt(t);
    return {
      keys: [
        { key: `text:body-${name}`, at: t, on: shown.kind === 'row' ? shown.row : null },
        { key: 'Enter', at: t + TEXT_TO_ENTER_MS, on: null },
      ],
      // The readiness' re-reads, then the sender's own read of the composer before typing.
      captures: reads + 1,
      readiness: value !== null,
      outcome: 'sent',
      at: t + TEXT_TO_ENTER_MS + ENTER_TO_RETURN_MS,
      warns: [],
    };
  };
  if (value === null) return typed(t0, 1);
  let reads = 0;
  for (let t = t0; t < t0 + UNDER_LOCK_WAIT_MS; t += UNDER_LOCK_POLL_MS) {
    reads += 1;
    const shown = screenAt(t);
    if (shown.kind === 'row' && shown.row === value) return typed(t, reads);
  }
  return {
    keys: [],
    captures: reads,
    readiness: true,
    outcome: { state: 'not-sent', reason: 'prompt-not-ready' },
    at: t0 + UNDER_LOCK_WAIT_MS,
    warns: ['input-readiness-not-ready-under-lock'],
  };
}

const UNCONFIRMED: Outcome = { state: 'not-sent', reason: 'opencode-v2-model-unconfirmed' };

/**
 * One send `name` whose composer was found at `foundAt`, on a pane `marked` or not. `pre` is the
 * captures before the composer was found (the launch's, `requireSession`'s, the composer wait's):
 * what the unfixed code does too (S10, S11), measured once with it.
 */
function oneSend(
  name: string,
  story: Story,
  at: At,
  foundAt: number,
  marked: boolean,
  launchAt?: (t: number) => number
): Sent {
  if (!marked) return sender(name, at, foundAt, null);
  const s = settle(story.look, at, foundAt, launchAt);
  if (s.kind === 'dialog') {
    // S6b / S14: the composer wait's own refusal, classified as it is today.
    return { keys: [], captures: s.reads, readiness: false, outcome: PICKER_REFUSAL, at: s.at, warns: [] };
  }
  if (s.kind === 'unconfirmed') {
    return { keys: [], captures: s.reads, readiness: false, outcome: UNCONFIRMED, at: s.at, warns: ['opencode-v2-model-unconfirmed'] };
  }
  if (s.kind === 'unreadable') {
    const sent = sender(name, at, s.at, null);
    return { ...sent, captures: s.reads + sent.captures, warns: ['opencode-v2-model-row-unreadable'] };
  }
  const sent = sender(name, at, s.at, s.value, story.lockScreen);
  return { ...sent, captures: s.reads + sent.captures };
}

interface Built {
  sends: Array<{ name: string; sent: Sent; calledSender: boolean }>;
  before: Key[];
  captures: number;
  startReturnedAt: number | null;
  extraResults?: Observation['results'];
}

function observation(b: Built): Observation {
  const keys = [...b.before];
  const readiness: boolean[] = [];
  const results: Observation['results'] = [...(b.extraResults ?? [])];
  const warns: string[] = [];
  let captures = b.captures;
  for (const { name, sent, calledSender } of b.sends) {
    keys.push(...sent.keys);
    if (calledSender) readiness.push(sent.readiness);
    results.push({ send: name, outcome: sent.outcome, at: sent.at });
    warns.push(...sent.warns);
    captures += sent.captures;
  }
  keys.sort((a, z) => a.at - z.at);
  results.sort((a, z) => a.at - z.at);
  return { keys, captures, startReturnedAt: b.startReturnedAt, readiness, results, warns };
}

/** Whether the sender was entered (a refusal in the settle wait never reaches it). */
const reachedSender = (sent: Sent): boolean =>
  sent.outcome === 'sent' || (typeof sent.outcome === 'object' && sent.outcome.reason === 'prompt-not-ready');

function single(story: Story, at: At, foundAt: number, marked: boolean, pre: number, startReturnedAt: number | null, before: Key[] = [], launchAt?: (t: number) => number): Built {
  const sent = oneSend('A', story, at, foundAt, marked, launchAt);
  return { sends: [{ name: 'A', sent, calledSender: reachedSender(sent) }], before, captures: pre, startReturnedAt };
}

const exitKeys = (t: number): Key[] => [
  { key: '/exit', at: t, on: null },
  { key: 'Enter', at: t + TEXT_TO_ENTER_MS, on: null },
];

/** The rows of the direct caller (the relay and the timers reach the driver this way). */
function direct(id: StoryId): Built {
  const story = STORIES[id];
  const at = seriesAt(story.series);
  // Launched by the row (the composer is found right after `startSession` returns at 1500).
  const launched = (): Built => single(story, at, 1500, true, 6, 1500);
  switch (id) {
    case 'reuse':
      return single(story, at, 0, false, 2, null);
    case 'ready-gave-up':
      // `waitForReady` gives up at 30 s; the composer comes at 31 s and is found then (S5).
      return single(story, at, 31000, true, 64, 30000);
    case 'relaunch':
      // `requireSession` relaunched the exited pane (S5); nothing returned a start time.
      return single(story, at, 1500, true, 9, null);
    case 'booting':
      // A pane no launch of this process marked, still drawing (S11: today's keys).
      return single(story, at, story.sendAt ?? 0, false, 2, null);
    case 'restart':
      // A CommandMate restart leaves no mark (S11).
      return single(story, at, 1500, false, 6, 1500);
    case 'other-instance':
      // The launch marked this instance's pane, not the other instance's (S4).
      return single(STORIES.reuse, seriesAt(STORIES.reuse.series), 1500, false, 6, 1500);
    case 'kill-throws':
      // `killSession` threw on `/exit`; its finally still took the mark (S3).
      return single(story, at, story.sendAt ?? 0, false, 6, 1500, [{ key: '/exit', at: 1500, on: null }]);
    case 'kill-during-ready':
      // The kill during the launch's `waitForReady` took the mark, and the composer another hand
      // brought up is not marked again (S2: placed before `waitForReady`): A at 8000 as today.
      return single(story, at, story.sendAt ?? 0, false, KDR_CAPTURES, KDR_START_RETURNED, exitKeys(story.killAt ?? 0));
    case 'kill-relaunch': {
      // The kill took the first launch's mark; the next launch marked again (S3).
      const second = 1500 + KILL_GONE_AFTER_MS + RELAUNCH_LINE_AFTER_GONE_MS;
      const twice = seriesAt(story.series2 ?? [], second);
      return single(story, twice, second + 1500, true, 10, 1500, exitKeys(1500));
    }
    case 'quoted':
    case 'scrollback':
      // The quoted border convinces `waitForReady` and the composer wait at once (today too).
      return single(story, at, 0, true, 3, 0);
    case 'slow': {
      // Every capture takes 1000 ms. The composer is found at 3500 (its capture started at 2500);
      // the reads start when the frame was taken: 3500, 5000, 6500 — stable at the third read,
      // since time is what counts, not reads (S6); the sender's two reads take 7500 → 9500.
      const sent: Sent = {
        keys: [
          { key: 'text:body-A', at: 9500, on: DEFAULT },
          { key: 'Enter', at: 9600, on: null },
        ],
        captures: 3 + 2,
        readiness: true,
        outcome: 'sent',
        at: 9600 + ENTER_TO_RETURN_MS + 1000,
        warns: [],
      };
      return { sends: [{ name: 'A', sent, calledSender: true }], before: [], captures: 4, startReturnedAt: 2500 };
    }
    case 'two-sends': {
      // B came while A waited: B waits for itself (S6c) even after A's success took the mark.
      const a = oneSend('A', story, at, 1500, true);
      const b = oneSend('B', story, at, story.secondAt ?? 0, true);
      return { sends: [{ name: 'A', sent: a, calledSender: true }, { name: 'B', sent: b, calledSender: true }], before: [], captures: 6 + 2, startReturnedAt: 1500 };
    }
    case 'kill-mid-wait': {
      // The kill takes the mark; A keeps the condition on what the pane shows now: a shell (S6c).
      const killAt = story.killAt ?? 0;
      const gone = killAt + KILL_GONE_AFTER_MS;
      const shown: At = (t) => (t >= gone ? { kind: 'shell' } : at(t));
      return single(story, shown, 1500, true, 6, 1500, exitKeys(killAt));
    }
    case 'kill-relaunch-mid-wait':
    case 'relaunch-keeps-deadline': {
      // A new launch number in the middle of A's wait: the count starts again, the deadline does
      // not (S6c). relaunch-keeps-deadline's new pane never settles: refused at the first deadline.
      const killAt = story.killAt ?? 0;
      const gone = killAt + KILL_GONE_AFTER_MS;
      const second = gone + RELAUNCH_LINE_AFTER_GONE_MS;
      const twice = seriesAt(story.series2 ?? [], second);
      const shown: At = (t) => (t >= second ? twice(t) : t >= gone ? { kind: 'shell' } : at(t));
      // The second launch's `waitForReady` reads once (its composer is there at once).
      return single(story, shown, 1500, true, 6 + 1, 1500, exitKeys(killAt), (t) => (t >= second ? 2 : 1));
    }
    case 'sent-then-next': {
      // A's readiness said yes under the lock and A was sent: the mark went (S3), B does not wait.
      const a = oneSend('A', story, at, 1500, true);
      const b = oneSend('B', story, at, story.secondAt ?? 0, false);
      return { sends: [{ name: 'A', sent: a, calledSender: true }, { name: 'B', sent: b, calledSender: true }], before: [], captures: 6 + 2, startReturnedAt: 1500 };
    }
    case 'kill-relaunch-then-next': {
      // A counted again on launch 2 and was sent: the mark of the launch it saw settle (launch 2)
      // went (S3), so B does not wait.
      const killAt = story.killAt ?? 0;
      const gone = killAt + KILL_GONE_AFTER_MS;
      const second = gone + RELAUNCH_LINE_AFTER_GONE_MS;
      const twice = seriesAt(story.series2 ?? [], second);
      const shown: At = (t) => (t >= second ? twice(t) : t >= gone ? { kind: 'shell' } : at(t));
      const a = oneSend('A', story, shown, 1500, true, (t) => (t >= second ? 2 : 1));
      const b = oneSend('B', story, shown, story.secondAt ?? 0, false);
      // The second launch's `waitForReady` reads once; B's composer wait reads twice.
      return { sends: [{ name: 'A', sent: a, calledSender: true }, { name: 'B', sent: b, calledSender: true }], before: exitKeys(killAt), captures: 6 + 1 + 2, startReturnedAt: 1500 };
    }
    case 'dialog-mid-wait': {
      // A is refused at the dialog (S6b); the mark stays, so B waits too.
      const a = oneSend('A', story, at, 1500, true);
      const b = oneSend('B', story, at, story.secondAt ?? 0, true);
      return { sends: [{ name: 'A', sent: a, calledSender: false }, { name: 'B', sent: b, calledSender: true }], before: [], captures: 6 + 2, startReturnedAt: 1500 };
    }
    case 'lock-timeout': {
      // Another writer holds the lock 1000 → 70000: A's sender waits the lock's limit and gives up
      // (not-sent, the mark stays: S3); B, after the writer, waits again.
      const a = oneSend('A', story, at, 1500, true);
      const settledAt = a.keys[0]?.at ?? 0;
      const refused: Sent = { keys: [], captures: settle(story.look, at, 1500).reads, readiness: true, outcome: { state: 'not-sent', reason: 'input-lock-timeout' }, at: settledAt + LOCK_WAIT_MS, warns: [] };
      const b = oneSend('B', story, at, story.secondAt ?? 0, true);
      return { sends: [{ name: 'A', sent: refused, calledSender: true }, { name: 'B', sent: b, calledSender: true }], before: [], captures: 6 + 2, startReturnedAt: 1500 };
    }
    case 'unsent-then-next': {
      // A not-sent leaves the mark (S3): B, sent right after, waits again.
      const a = oneSend('A', story, at, 1500, true);
      const b = oneSend('B', story, at, a.at, true);
      return { sends: [{ name: 'A', sent: a, calledSender: false }, { name: 'B', sent: b, calledSender: true }], before: [], captures: 6 + 2, startReturnedAt: 1500 };
    }
    case 'start-on-live':
      // A start on a live pane takes the reuse branch: no launch line, no mark (S2).
      return single(story, at, story.sendAt ?? 0, false, 4, 0);
    case 'early-throw':
      // The launch threw before its line was typed (at 100): no mark; the TUI another hand started
      // is sent to as today (S2).
      return single(story, at, story.sendAt ?? 0, false, 2, 100);
    case 'dialog-first': {
      // The composer wait's refusal, as today (S14): before the row's wait, so the mark stays and
      // B waits.
      const a: Sent = { keys: [], captures: 0, readiness: false, outcome: PICKER_REFUSAL, at: 1500, warns: [] };
      const b = oneSend('B', story, at, story.secondAt ?? 0, true);
      return { sends: [{ name: 'A', sent: a, calledSender: false }, { name: 'B', sent: b, calledSender: true }], before: [], captures: 6 + 2, startReturnedAt: 1500 };
    }
    case 'relaunch-under-lock': {
      // A settles on launch 1 (5500) and queues behind the writer holding the lock until 20000;
      // that writer kills the pane at 6000 and launches it again. A's readiness says yes on the
      // new pane at 20000 and drops only launch 1's mark (S3): launch 2's stays, so B waits.
      const killAt = story.killAt ?? 0;
      const second = killAt + KILL_GONE_AFTER_MS + RELAUNCH_LINE_AFTER_GONE_MS;
      const twice = seriesAt(story.series2 ?? [], second);
      const settled = settle(story.look, at, 1500);
      const value = settled.kind === 'stable' ? settled.value : null;
      const a = sender('A', twice, story.holdUntil ?? 0, value);
      const b = oneSend('B', story, twice, story.secondAt ?? 0, true);
      return {
        sends: [{ name: 'A', sent: { ...a, captures: settled.reads + a.captures }, calledSender: true }, { name: 'B', sent: b, calledSender: true }],
        before: exitKeys(killAt),
        // The second launch's `waitForReady` reads once.
        captures: 6 + 1 + 2,
        startReturnedAt: 1500,
      };
    }
    case 'unreadable-then-next': {
      // A never read a row: typed at the deadline without a readiness, and the mark ended (S8, S3):
      // B, once the row is readable, is sent to as today.
      const a = oneSend('A', story, at, 1500, true);
      const b = oneSend('B', story, at, story.secondAt ?? 0, false);
      return { sends: [{ name: 'A', sent: a, calledSender: true }, { name: 'B', sent: b, calledSender: true }], before: [], captures: 6 + 2, startReturnedAt: 1500 };
    }
    case 'not-ready-then-next': {
      // A's readiness said no under the lock (prompt-not-ready, S9): the mark stays (S3), B waits.
      const a = oneSend('A', story, at, 1500, true);
      const b = oneSend('B', { ...story, lockScreen: undefined }, at, story.secondAt ?? 0, true);
      return { sends: [{ name: 'A', sent: a, calledSender: true }, { name: 'B', sent: b, calledSender: true }], before: [], captures: 6 + 2, startReturnedAt: 1500 };
    }
    case 'outer-slow-relaunch':
    case 'changing-relay':
      throw new Error(`${id} is not a direct row`);
    default:
      // launch, joined, start-threw, fresh-module, and the row's series and looks.
      return launched();
  }
}

export function expectedObservation(r: Record<string, unknown>): Observation {
  const caller = r.caller as Caller;
  const id = r.story as StoryId;
  const story = STORIES[id];
  if (caller === 'direct') return observation(direct(id));
  if (caller === 'outer') {
    if (id === 'joined') {
      // A caller that holds the input lock cannot join a launch in flight: refused, nothing typed.
      return { keys: [], captures: 4, startReturnedAt: 1500, readiness: [], results: [{ send: 'A', outcome: { state: 'not-sent', reason: 'session-starting' }, at: 100 }], warns: [] };
    }
    if (id === 'outer-slow-relaunch') {
      // The outer caller holds the lock from the start (1000 ms before the relaunch line): the
      // relaunch, the composer at 44.5 s and the row's wait together pass the lock's 60 s limit,
      // so a writer queued behind it at 10 ms gets the lock's timeout at 60010 ms.
      const at = seriesAt(story.series);
      const built = single(story, at, 44500, true, 94, null);
      const behindAt = (story.secondAt ?? 0) - 1000;
      const a = built.sends[0].sent;
      const behind: Outcome = a.at > behindAt + LOCK_WAIT_MS ? { state: 'error', reason: 'InstanceInputLockTimeoutError' } : 'sent';
      return observation({ ...built, extraResults: [{ send: 'behind', outcome: behind, at: behind === 'sent' ? a.at : behindAt + LOCK_WAIT_MS }] });
    }
    // The outer lock is joined by the sender (same caller): the same as direct.
    return observation(direct(id));
  }
  const at = seriesAt(story.series);
  if (caller === 'terminal') {
    // The terminal route (`src/app/api/worktrees/[id]/terminal/route.ts`) reads once more.
    const base = observation(id === 'reuse' ? single(story, at, 0, false, 3, null) : single(story, at, 1500, true, 7, 1500));
    const failed = base.results.some((x) => x.outcome !== 'sent');
    return {
      ...base,
      results: [],
      http: failed ? { status: 500, sendOutcome: null, sendState: 'Failed to send command to terminal' } : { status: 200, sendOutcome: null, sendState: null },
    };
  }
  // route: `POST /api/worktrees/[id]/send` → `send-user-message.ts` (it launches by itself).
  const base = observation(id === 'reuse' ? single(story, at, 0, false, 4, null) : single(story, at, 1500, true, 7, null));
  const result = base.results[0];
  const failed = result.outcome !== 'sent';
  const reason = typeof result.outcome === 'object' ? `${result.outcome.state} (${result.outcome.reason})` : null;
  const out: Observation = {
    ...base,
    results: [],
    http: failed ? { status: 500, sendOutcome: 'not_sent', sendState: reason } : { status: 201, sendOutcome: id === 'changing-relay' ? 'sent' : null, sendState: null },
  };
  // A bound relay whose send was not sent is not delivered: its send state is `failed`.
  if (id === 'changing-relay') out.relay = { state: 'pending', sendState: failed ? 'failed' : 'sent' };
  return out;
}

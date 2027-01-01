/**
 * The screens of Issue #4921 and what each one IS, decided by whoever built it.
 *
 * Nothing here imports product code. A screen is a real capture with rows added
 * at a place this file chooses, so the answer (`quoted` or `live`) comes from
 * where the row was put, never from a reading of the finished frame. The size of
 * each capture's input box is written down by hand from the capture.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

const FIXTURES = path.resolve(__dirname, '../../fixtures');
const LIB_FIXTURES = path.resolve(__dirname, '../lib/detection/fixtures');

export type OracleTool =
  | 'claude' | 'antigravity' | 'command-code' | 'copilot' | 'opencode' | 'opencode-v2' | 'codex';

export const TOOLS: readonly OracleTool[] = [
  'claude', 'antigravity', 'command-code', 'copilot', 'opencode', 'opencode-v2', 'codex',
];

/** The five spellings, each as a question row an agent's reply or a shell may hold. */
export const FORMS: readonly { name: string; row: (subject: string) => string }[] = [
  { name: '(y/n)', row: s => `  ${s}? (y/n)` },
  { name: '[y/N]', row: s => `  ${s}? [y/N]` },
  { name: '[Y/n]', row: s => `  ${s}? [Y/n]` },
  { name: '(yes/no)', row: s => `  ${s}? (yes/no)` },
  { name: 'Approve?', row: s => `  ${s}. Approve?` },
];

/**
 * What a live question's `approvalTarget` is, read off the capture by hand: how
 * its top row begins, and whether the target is marked cut short. The rows from
 * there down to the question are the target.
 */
export type Reach = readonly [top: string, completeness?: 'truncated'];

/** Rows above the input box, the last ones straddling the 20-row window. */
export const DISTANCES: readonly number[] = [1, 5, 19, 20, 21];

export type State = 'idle' | 'working';

export interface Base {
  tool: OracleTool;
  state: State;
  name: string;
  file: string;
  /** Rows from the input box's first row to the last row drawn. */
  boxRows: number;
  /** What the first of those rows looks like: the size above is checked against it. */
  boxTop: RegExp;
  /** Offset of the row the operator types on, from the box's first row. */
  inputRow: number;
  /** A row the capture does not hold, for a state nobody has captured. */
  rewriteLast?: string;
  /** The working row is the last thing above the box: a reply never sits under it. */
  minDistance?: number;
  /**
   * Distances at which a quote inserted above the box sits below this capture's
   * interrupted row (so the E3 reading turns to running). Read off the capture.
   */
  belowInterruptedDistances?: readonly number[];
  /**
   * The target of a question under the box: drawn two columns in like `FORMS`,
   * the same with a quotation three rows above the box, and drawn at column 0.
   * It ends at the box's own `❯` / `›` / `>` where there is one (a `>` may be a
   * here-document's, so that is `truncated`). A box without one (opencode,
   * copilot 1.0.82) lets it reach into the reply, up to 12 rows; a quotation it
   * reaches makes it `truncated` too.
   */
  asks: { alone: Reach; underQuote: Reach; flushLeft: Reach };
  /**
   * The same for a STATUS whose 15 rows (`STATUS_READS_15_ROWS`) end below the
   * top above: the target then starts at the first of them, and today nothing
   * marks it cut. `underQuoteAndRow` has one more row under the question.
   */
  statusAsks?: { alone: Reach; underQuote: Reach; underQuoteAndRow: Reach; flushLeft: Reach };
}

const RULE = /^─{10,}$/;
const F = (file: string): string => path.join(FIXTURES, file);
const L = (file: string): string => path.join(LIB_FIXTURES, file);

export const BASES: readonly Base[] = [
  { tool: 'claude', state: 'idle', name: 'claude idle', file: F('canary/idle.raw.txt'), boxRows: 5, boxTop: RULE, inputRow: 1,
    asks: { alone: ['⏸ manual mode on'], underQuote: ['⏸ manual mode on'], flushLeft: ['⏸ manual mode on'] } },
  { tool: 'claude', state: 'working', name: 'claude generating', file: F('canary/generating.raw.txt'), boxRows: 4, boxTop: RULE, inputRow: 1,
    asks: { alone: ['⏸ manual mode on'], underQuote: ['⏸ manual mode on'], flushLeft: ['⏸ manual mode on'] } },
  { tool: 'antigravity', state: 'idle', name: 'agy idle', file: F('antigravity-live-2364/idle-after-deny.txt'), boxRows: 4, boxTop: RULE, inputRow: 1,
    asks: { alone: ['? for shortcuts', 'truncated'], underQuote: ['? for shortcuts', 'truncated'], flushLeft: ['? for shortcuts', 'truncated'] } },
  // No capture of agy working exists: its footer reads `esc to cancel` then (#989).
  { tool: 'antigravity', state: 'working', name: 'agy working (footer reworded)', file: F('antigravity-live-2364/idle-after-deny.txt'), boxRows: 4, boxTop: RULE, inputRow: 1, rewriteLast: 'esc to cancel',
    asks: { alone: ['esc to cancel', 'truncated'], underQuote: ['esc to cancel', 'truncated'], flushLeft: ['esc to cancel', 'truncated'] } },
  { tool: 'command-code', state: 'idle', name: 'command-code done', file: F('command-code-live-2250/turn-done-1490.txt'), boxRows: 4, boxTop: RULE, inputRow: 1,
    asks: { alone: ['? for shortcuts'], underQuote: ['? for shortcuts'], flushLeft: ['? for shortcuts'] } },
  { tool: 'command-code', state: 'working', name: 'command-code thinking', file: F('command-code-live-2250/turn-thinking-1490.txt'), boxRows: 4, boxTop: RULE, inputRow: 1,
    asks: { alone: ['? for shortcuts'], underQuote: ['? for shortcuts'], flushLeft: ['? for shortcuts'] } },
  { tool: 'copilot', state: 'idle', name: 'copilot 1.0.82 done', file: L('copilot-live-2269/turn-complete.txt'), boxRows: 5, boxTop: /^\/private\//, inputRow: 2,
    asks: { alone: ['/private/tmp/claude-501/'], underQuote: ['/private/tmp/claude-501/'], flushLeft: ['/private/tmp/claude-501/', 'truncated'] } },
  { tool: 'copilot', state: 'working', name: 'copilot 1.0.82 working', file: L('copilot-live-2269/turn-running.txt'), boxRows: 5, boxTop: /^\/private\//, inputRow: 2,
    asks: { alone: ['/private/tmp/claude-501/'], underQuote: ['Delete the notes? (y/n)', 'truncated'], flushLeft: ['/private/tmp/claude-501/', 'truncated'] } },
  { tool: 'copilot', state: 'idle', name: 'copilot 1.0.80 done', file: L('copilot-live-1885/turn-complete.txt'), boxRows: 5, boxTop: /^\/private\//, inputRow: 2,
    asks: { alone: ['← open sidebar'], underQuote: ['← open sidebar'], flushLeft: ['← open sidebar'] } },
  { tool: 'copilot', state: 'working', name: 'copilot 1.0.80 working', file: L('copilot-live-1885/turn-running-thinking.txt'), boxRows: 5, boxTop: /^\/private\//, inputRow: 2,
    asks: { alone: ['◉ Working'], underQuote: ['◉ Working'], flushLeft: ['◉ Working'] } },
  { tool: 'opencode', state: 'idle', name: 'opencode done', file: F('canary/opencode-turn-complete.raw.txt'), boxRows: 8, boxTop: /^┃$/, inputRow: 1,
    asks: { alone: ['anything happened.', 'truncated'], underQuote: ['When you reconnect', 'truncated'], flushLeft: ['anything happened.', 'truncated'] } },
  { tool: 'opencode', state: 'working', name: 'opencode generating', file: F('canary/opencode-generating.raw.txt'), boxRows: 6, boxTop: /^┃$/, inputRow: 1,
    asks: { alone: ['Without using any tools'], underQuote: ['Without using any tools', 'truncated'], flushLeft: ['Without using any tools'] } },
  { tool: 'opencode-v2', state: 'idle', name: 'opencode-v2 done', file: F('opencode-v2-live-2934/turn-done.txt'), boxRows: 6, boxTop: /^┃$/, inputRow: 1,
    asks: { alone: ['Reply with exactly', 'truncated'], underQuote: ['tools.', 'truncated'], flushLeft: ['Reply with exactly', 'truncated'] },
    statusAsks: { alone: ['+ Thought'], underQuote: ['+ Thought', 'truncated'], underQuoteAndRow: ['+ Thought', 'truncated'], flushLeft: ['+ Thought'] } },
  { tool: 'opencode-v2', state: 'working', name: 'opencode-v2 running', file: F('opencode-v2-live-2934/turn-running.txt'), boxRows: 6, boxTop: /^┃$/, inputRow: 1,
    asks: { alone: ['⠴ New session'], underQuote: ['⠴ New session', 'truncated'], flushLeft: ['⠴ New session'] },
    statusAsks: { alone: ['⠴ New session'], underQuote: ['⠴ New session', 'truncated'], underQuoteAndRow: ['Reply with exactly', 'truncated'], flushLeft: ['⠴ New session'] } },
  { tool: 'codex', state: 'idle', name: 'codex 0.157 idle (no rules)', file: F('codex-dialogs-0157/idle.txt'), boxRows: 4, boxTop: /^›/, inputRow: 0,
    asks: { alone: ['GPT-6-Sol low'], underQuote: ['GPT-6-Sol low'], flushLeft: ['GPT-6-Sol low'] } },
  { tool: 'codex', state: 'working', name: 'codex 0.157 working (no rules)', file: F('codex-dialogs-0157/running.txt'), boxRows: 4, boxTop: /^›/, inputRow: 0, minDistance: 5,
    asks: { alone: ['GPT-6-Sol low'], underQuote: ['GPT-6-Sol low'], flushLeft: ['GPT-6-Sol low'] } },
  { tool: 'codex', state: 'idle', name: 'codex 0.179 idle, four rows below', file: F('codex-composer-footer-4839/27-w24-idle-after-interrupt.ansi'), boxRows: 7, boxTop: RULE, inputRow: 1,
    belowInterruptedDistances: [1, 5],
    asks: { alone: ['GPT-6.3-Astra high'], underQuote: ['GPT-6.3-Astra high'], flushLeft: ['GPT-6.3-Astra high'] } },
  { tool: 'codex', state: 'working', name: 'codex 0.179 working, queue above', file: F('codex-composer-footer-4839/22-w40-working-queue3.ansi'), boxRows: 6, boxTop: RULE, inputRow: 1,
    asks: { alone: ['GPT-6.3-Astra high'], underQuote: ['GPT-6.3-Astra high'], flushLeft: ['GPT-6.3-Astra high'] } },
];

export const distancesOf = (base: Base): readonly number[] => DISTANCES.filter(d => d >= (base.minDistance ?? 1));

/** A row with its escapes gone. */
function withoutEscapes(row: string): string {
  // eslint-disable-next-line no-control-regex
  return row.replace(/\x1b\[[0-9;:?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

/** A row as the eye sees it: escapes gone, ends trimmed. */
export function visible(row: string): string {
  return withoutEscapes(row).trim();
}

/** The capture's rows with the padding under the last one gone and runs of blanks folded. */
function contentRows(base: Base): string[] {
  const rows: string[] = [];
  for (const row of readFileSync(base.file, 'utf8').split('\n')) {
    if (visible(row) === '' && rows.length > 0 && visible(rows[rows.length - 1]) === '') continue;
    rows.push(row);
  }
  while (visible(rows[rows.length - 1]) === '') rows.pop();
  if (base.rewriteLast !== undefined) rows[rows.length - 1] = base.rewriteLast;
  return rows;
}

/** The capture cut at its input box: what is above it, and the box down to the last row. */
export function parts(base: Base): { above: string[]; box: string[] } {
  const rows = contentRows(base);
  const at = rows.length - base.boxRows;
  if (!base.boxTop.test(visible(rows[at] ?? ''))) {
    throw new Error(`${base.name}: the box does not start ${base.boxRows} rows from the bottom: ${visible(rows[at] ?? '')}`);
  }
  return { above: rows.slice(0, at), box: rows.slice(at) };
}

/** The pane as tmux hands it over: the rows, then unused ones. */
const pane = (rows: readonly string[]): string => `${rows.join('\n')}\n${'\n'.repeat(12)}`;

export const bare = (base: Base): string => pane(contentRows(base));

/** `row` put in the reply, `distance` rows above the input box. */
function withQuote(above: readonly string[], row: string, distance: number): string[] {
  const under = distance - 1;
  const kept = under === 0 ? [] : above.slice(-under);
  const padding = Array.from({ length: under - kept.length }, (_, i) => `  reply row ${i}`);
  return [...above.slice(0, above.length - kept.length), row, ...padding, ...kept];
}

/** QUOTED: the reply holds the row; the input box is under it. */
export function quotedInReply(base: Base, row: string, distance: number): string {
  const { above, box } = parts(base);
  return pane([...withQuote(above, row, distance), ...box]);
}

/** QUOTED: the operator is typing the row, nothing has asked it. */
export function typedInBox(base: Base, text: string): string {
  const { above, box } = parts(base);
  const glyph: Record<OracleTool, string> = {
    claude: '❯ ', 'command-code': '❯ ', antigravity: '> ', opencode: '  ┃  ', 'opencode-v2': '  ┃  ',
    copilot: base.name.includes('1.0.82') ? '┃' : '❯ ',
    codex: '\x1b[1m›\x1b[0m ',
  };
  const typed = [...box];
  typed[base.inputRow] = `${glyph[base.tool]}${text}`;
  return pane([...above, ...typed]);
}

/** What may be drawn under a live question that sits below the box. */
export const UNDER_LIVE: readonly { name: string; rows: readonly string[] }[] = [
  { name: 'nothing', rows: [] },
  { name: 'a ─ rule', rows: ['─'.repeat(40)] },
  { name: 'a ━ rule', rows: ['━'.repeat(40)] },
  { name: 'a ─ rule with text after it', rows: [`${'─'.repeat(40)} 1 shell`] },
  { name: 'a ╹▀ rule', rows: [`╹${'▀'.repeat(40)}`] },
];

/** LIVE: the question is drawn under the box (a shell's, once the tool has died). */
export function liveUnderBox(base: Base, liveRows: readonly string[], under: readonly string[], quote?: string): string {
  const { above, box } = parts(base);
  return pane([...(quote === undefined ? above : withQuote(above, quote, Math.max(3, base.minDistance ?? 1))), ...box, ...liveRows, ...under]);
}

/** LIVE: no input box anywhere, a plain shell asking. */
export function liveInShell(row: string): string {
  return pane(['~/work/repo $ rm -i notes.txt', row]);
}

/** QUOTED for a reader, but on a tool with no input-box rule: today's reading stays. */
export function quotedWithoutBoxRule(row: string): string {
  return pane(['  The script asks:', row, '', '> ']);
}

// ---------------------------------------------------------------------------
// The rows a question carries with it: `instructionText` and `approvalTarget`.
// ---------------------------------------------------------------------------

/** Runs of blank rows folded into one, those at the end gone. */
function folded(rows: readonly string[]): string[] {
  const kept = rows.filter((row, i) => row.trim() !== '' || i === 0 || rows[i - 1].trim() !== '');
  while (kept.length > 0 && kept[kept.length - 1].trim() === '') kept.pop();
  return kept;
}

/** A row without the border drawn around it; a row that is only border is blank. */
function withoutBorder(row: string): string {
  if (/^[│┃╭╮╯╰─╹▀█\s]+$/.test(row)) return '';
  return row.replace(/^\s*[│┃]\s?/, '').replace(/\s*[│┃█]$/, '');
}

/** The text rows of a screen, or of its last `last` rows. */
function textRows(raw: string, last?: number): string[] {
  const rows = folded(raw.split('\n').map(withoutEscapes));
  return folded((last === undefined ? rows : rows.slice(-last)).map(withoutBorder));
}

/** The tools whose STATUS reads the last 15 rows; the rest, and the other readers, read all of them. */
export const STATUS_READS_15_ROWS: readonly string[] = ['antigravity', 'command-code', 'opencode-v2', 'gemini', 'vibe-local'];

/** The rows the lowest question on the screen carries: the last 20 as they are, and its target. */
export function carried(raw: string, [top, completeness]: Reach, last?: number): Record<string, unknown> {
  const rows = textRows(raw, last);
  const asking = rows.map(row => /(?:\(y\/n\)|\[y\/N\]|\[Y\/n\]|\(yes\/no\)|Approve\?)\s*$/.test(row)).lastIndexOf(true);
  const from = rows.map((row, i) => i <= asking && row.trimStart().startsWith(top)).lastIndexOf(true);
  if (from < 0) throw new Error(`no row above the question begins with ${JSON.stringify(top)}`);
  return {
    instructionText: rows.slice(-20).join('\n').trim(),
    approvalTarget: rows.slice(from, asking + 1).map(row => row.trimEnd()).join('\n').trim(),
    ...(completeness !== undefined && { approvalTargetCompleteness: completeness }),
  };
}

/**
 * One screen's rows written out letter by letter, not through `carried()`: a
 * mistake shared by that function and the product would pass everywhere else.
 * `opencode done` with `  Overwrite the config? (y/n)` under its box; the rows
 * are the capture's 37 to 199, without the box's border, blanks folded.
 */
export const WRITTEN_OUT: { base: string; carries: Readonly<Record<string, string>> } = {
  base: 'opencode done',
  carries: {
    instructionText: [
      '1. The SSH client process dies.',
      "     2. SIGHUP is sent to the SSH session's process group.",
      '     3. The tmux client receives SIGHUP and exits — but it is just a thin ',
      '        rendering layer.',
      '     4. The tmux server is in a completely separate session and receives ',
      '        nothing. It keeps running.',
      '     5. Your shell, editor, or long-running build inside tmux never knows ',
      '        anything happened.',
      '',
      '     When you reconnect, a new tmux client attaches to the still-running ',
      '     server socket, and your session is exactly as you left it.',
      '',
      '     ▣  Build · Claude Sonnet 4.6 · 12.1s',
      '',
      ' Build · Claude Sonnet 4.6 GitHub Copilot                                 ',
      '',
      '   /private/var/folders/07/                            8.9K (1%) ·  ctrl+p ',
      '   jbhw26n10nj_59d4yp7g5lx80000gn/T/cmate-canary-home-              commands',
      '   uwFr0l/work/opencode-turn-complete',
      '  Overwrite the config? (y/n)',
    ].join('\n'),
    approvalTarget: [
      'anything happened.',
      '',
      '     When you reconnect, a new tmux client attaches to the still-running',
      '     server socket, and your session is exactly as you left it.',
      '',
      '     ▣  Build · Claude Sonnet 4.6 · 12.1s',
      '',
      ' Build · Claude Sonnet 4.6 GitHub Copilot',
      '',
      '   /private/var/folders/07/                            8.9K (1%) ·  ctrl+p',
      '   jbhw26n10nj_59d4yp7g5lx80000gn/T/cmate-canary-home-              commands',
      '   uwFr0l/work/opencode-turn-complete',
      '  Overwrite the config? (y/n)',
    ].join('\n'),
    approvalTargetCompleteness: 'truncated',
  },
};

/**
 * copilot's STATUS settles a working screen from its bottom row and hands the
 * generic parser's reading along with it, not published (`hasActivePrompt` is
 * false). So a quotation within the last 20 rows, or a draft, still rides there:
 * these do, by screen, and nothing rides on any other.
 */
export const SET_ASIDE: Readonly<Record<string, {
  /** By the quotation's distance from the box. */
  quoted: Readonly<Record<number, Reach>>;
  typed: Reach;
  /** What the draft's row begins with, once its border is gone. */
  draftGlyph: string;
}>> = {
  'copilot 1.0.82 working': {
    quoted: { 1: ['Delete the notes'], 5: ['Delete the notes'] },
    typed: ['/private/tmp/claude-501/', 'truncated'],
    draftGlyph: '',
  },
  'copilot 1.0.80 working': {
    quoted: { 1: ['The user wants an essay', 'truncated'], 5: ['⌄ Thinking…'] },
    typed: ['requirements without overshooting.', 'truncated'],
    draftGlyph: '❯ ',
  },
};

// ---------------------------------------------------------------------------
// Auto-Yes: what reaches the pane, by tool, setting and screen.
// ---------------------------------------------------------------------------

export type GateTool = 'command-code' | 'antigravity' | 'claude' | 'codex';

/** Every way an operator can have `CM_AUTOYES_DIALOG_GATE` set for one tool. */
export type GateSetting = 'unset' | 'tool=legacy' | 'tool=enforce' | '*=legacy';

export type GateScreen = 'quoted' | 'live in a shell' | 'live under the box';

/** A call that types into the pane: the function's name, then its arguments after the session's name. */
export type TypedCall = readonly unknown[];

/** One Auto-Yes tick: what `detectAndRespondToPrompt` answered, and every typing call it made, in order. */
export interface GateOutcome {
  result: string;
  keys: readonly TypedCall[];
}
export type GateRow = readonly [tool: GateTool, setting: GateSetting, screen: GateScreen, before: GateOutcome, after: GateOutcome];

/** `y` as text (#4303's `literal`) with no Enter on it, then an Enter of its own. */
const TYPED_Y: GateOutcome = {
  result: 'responded',
  keys: [['sendKeys', 'y', false, { literal: true }], ['sendKeys', '', true]],
};
const NO_PROMPT: GateOutcome = { result: 'no_prompt', keys: [] };
const NO_ANSWER: GateOutcome = { result: 'no_answer', keys: [] };

/**
 * Written out, not derived. `before` was measured on the src of 5f9a207e2 (the
 * commit with the tests only, so the src from before the fix). antigravity's
 * `enforce` rows answer because it declares no dialog rules for the gate to ask.
 * Issue #3823: `legacy` is read as not written, so the live questions of claude
 * and codex under it are left to a person (`after`, 8 rows); `before` is as measured.
 */
export const GATE_ROWS: readonly GateRow[] = [
  ['command-code', 'unset', 'quoted', TYPED_Y, NO_PROMPT],
  ['command-code', 'unset', 'live in a shell', TYPED_Y, TYPED_Y],
  ['command-code', 'unset', 'live under the box', TYPED_Y, TYPED_Y],
  ['command-code', 'tool=legacy', 'quoted', TYPED_Y, NO_PROMPT],
  ['command-code', 'tool=legacy', 'live in a shell', TYPED_Y, TYPED_Y],
  ['command-code', 'tool=legacy', 'live under the box', TYPED_Y, TYPED_Y],
  ['command-code', 'tool=enforce', 'quoted', NO_ANSWER, NO_PROMPT],
  ['command-code', 'tool=enforce', 'live in a shell', NO_ANSWER, NO_ANSWER],
  ['command-code', 'tool=enforce', 'live under the box', NO_ANSWER, NO_ANSWER],
  ['command-code', '*=legacy', 'quoted', TYPED_Y, NO_PROMPT],
  ['command-code', '*=legacy', 'live in a shell', TYPED_Y, TYPED_Y],
  ['command-code', '*=legacy', 'live under the box', TYPED_Y, TYPED_Y],
  ['antigravity', 'unset', 'quoted', TYPED_Y, NO_PROMPT],
  ['antigravity', 'unset', 'live in a shell', TYPED_Y, TYPED_Y],
  ['antigravity', 'unset', 'live under the box', TYPED_Y, TYPED_Y],
  ['antigravity', 'tool=legacy', 'quoted', TYPED_Y, NO_PROMPT],
  ['antigravity', 'tool=legacy', 'live in a shell', TYPED_Y, TYPED_Y],
  ['antigravity', 'tool=legacy', 'live under the box', TYPED_Y, TYPED_Y],
  ['antigravity', 'tool=enforce', 'quoted', TYPED_Y, NO_PROMPT],
  ['antigravity', 'tool=enforce', 'live in a shell', TYPED_Y, TYPED_Y],
  ['antigravity', 'tool=enforce', 'live under the box', TYPED_Y, TYPED_Y],
  ['antigravity', '*=legacy', 'quoted', TYPED_Y, NO_PROMPT],
  ['antigravity', '*=legacy', 'live in a shell', TYPED_Y, TYPED_Y],
  ['antigravity', '*=legacy', 'live under the box', TYPED_Y, TYPED_Y],
  ['claude', 'unset', 'quoted', NO_ANSWER, NO_PROMPT],
  ['claude', 'unset', 'live in a shell', NO_ANSWER, NO_ANSWER],
  ['claude', 'unset', 'live under the box', NO_ANSWER, NO_ANSWER],
  ['claude', 'tool=legacy', 'quoted', TYPED_Y, NO_PROMPT],
  ['claude', 'tool=legacy', 'live in a shell', TYPED_Y, NO_ANSWER],
  ['claude', 'tool=legacy', 'live under the box', TYPED_Y, NO_ANSWER],
  ['claude', 'tool=enforce', 'quoted', NO_ANSWER, NO_PROMPT],
  ['claude', 'tool=enforce', 'live in a shell', NO_ANSWER, NO_ANSWER],
  ['claude', 'tool=enforce', 'live under the box', NO_ANSWER, NO_ANSWER],
  ['claude', '*=legacy', 'quoted', TYPED_Y, NO_PROMPT],
  ['claude', '*=legacy', 'live in a shell', TYPED_Y, NO_ANSWER],
  ['claude', '*=legacy', 'live under the box', TYPED_Y, NO_ANSWER],
  ['codex', 'unset', 'quoted', NO_ANSWER, NO_PROMPT],
  ['codex', 'unset', 'live in a shell', NO_ANSWER, NO_ANSWER],
  ['codex', 'unset', 'live under the box', NO_ANSWER, NO_ANSWER],
  ['codex', 'tool=legacy', 'quoted', TYPED_Y, NO_PROMPT],
  ['codex', 'tool=legacy', 'live in a shell', TYPED_Y, NO_ANSWER],
  ['codex', 'tool=legacy', 'live under the box', TYPED_Y, NO_ANSWER],
  ['codex', 'tool=enforce', 'quoted', NO_ANSWER, NO_PROMPT],
  ['codex', 'tool=enforce', 'live in a shell', NO_ANSWER, NO_ANSWER],
  ['codex', 'tool=enforce', 'live under the box', NO_ANSWER, NO_ANSWER],
  ['codex', '*=legacy', 'quoted', TYPED_Y, NO_PROMPT],
  ['codex', '*=legacy', 'live in a shell', TYPED_Y, NO_ANSWER],
  ['codex', '*=legacy', 'live under the box', TYPED_Y, NO_ANSWER],
];

/** A live question as Auto-Yes reads it: the fields an answer or a deny pattern is decided on. */
export interface GatePrompt {
  question: string;
  options: readonly string[];
  defaultOption: 'yes' | 'no' | undefined;
  reach: Reach;
}

const overwrite = (...reach: Reach): GatePrompt =>
  ({ question: 'Overwrite the config?', options: ['yes', 'no'], defaultOption: undefined, reach });

/** The live screens of `GATE_ROWS`, read before the fix (same src as `before` above) and after it. */
export const GATE_PROMPTS: readonly (readonly [GateTool, Exclude<GateScreen, 'quoted'>, before: GatePrompt, after: GatePrompt])[] = [
  ['command-code', 'live in a shell', overwrite('~/work/repo $ rm -i notes.txt'), overwrite('~/work/repo $ rm -i notes.txt')],
  ['command-code', 'live under the box', overwrite('? for shortcuts'), overwrite('? for shortcuts')],
  ['antigravity', 'live in a shell', overwrite('~/work/repo $ rm -i notes.txt'), overwrite('~/work/repo $ rm -i notes.txt')],
  ['antigravity', 'live under the box', overwrite('? for shortcuts', 'truncated'), overwrite('? for shortcuts', 'truncated')],
  ['claude', 'live in a shell', overwrite('~/work/repo $ rm -i notes.txt'), overwrite('~/work/repo $ rm -i notes.txt')],
  ['claude', 'live under the box', overwrite('⏸ manual mode on'), overwrite('⏸ manual mode on')],
  ['codex', 'live in a shell', overwrite('~/work/repo $ rm -i notes.txt'), overwrite('~/work/repo $ rm -i notes.txt')],
  ['codex', 'live under the box', overwrite('GPT-6-Sol low'), overwrite('GPT-6-Sol low')],
];

// ---------------------------------------------------------------------------
// Which captures are looked at.
// ---------------------------------------------------------------------------

/** A path names its tool by the first of these it contains; `/canary/` without one is claude's. */
const TOOL_IN_PATH = ['opencode-v2', 'command-code', 'antigravity', 'copilot', 'opencode', 'codex', 'gemini', 'claude'] as const;

export function captureTool(file: string): (typeof TOOL_IN_PATH)[number] | null {
  return TOOL_IN_PATH.find(tool => file.includes(tool)) ?? (file.includes('/canary/') ? 'claude' : null);
}

export type LeftOutReason =
  | 'text, but no tool in its path'
  | 'a screen saved under another suffix (.capture / .screen)'
  | 'not a screen (documents, records, code, images)';

/** Why a fixture is not among the captures looked at, or null when it is. */
export function leftOut(file: string): LeftOutReason | null {
  if (/\.(txt|ansi)$/.test(file)) return captureTool(file) === null ? 'text, but no tool in its path' : null;
  return /\.(capture|screen)$/.test(file)
    ? 'a screen saved under another suffix (.capture / .screen)'
    : 'not a screen (documents, records, code, images)';
}

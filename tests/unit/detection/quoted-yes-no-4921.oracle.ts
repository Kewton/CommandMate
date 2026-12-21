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
}

const RULE = /^─{10,}$/;
const F = (file: string): string => path.join(FIXTURES, file);
const L = (file: string): string => path.join(LIB_FIXTURES, file);

export const BASES: readonly Base[] = [
  { tool: 'claude', state: 'idle', name: 'claude idle', file: F('canary/idle.raw.txt'), boxRows: 5, boxTop: RULE, inputRow: 1 },
  { tool: 'claude', state: 'working', name: 'claude generating', file: F('canary/generating.raw.txt'), boxRows: 4, boxTop: RULE, inputRow: 1 },
  { tool: 'antigravity', state: 'idle', name: 'agy idle', file: F('antigravity-live-2364/idle-after-deny.txt'), boxRows: 4, boxTop: RULE, inputRow: 1 },
  // No capture of agy working exists: its footer reads `esc to cancel` then (#989).
  { tool: 'antigravity', state: 'working', name: 'agy working (footer reworded)', file: F('antigravity-live-2364/idle-after-deny.txt'), boxRows: 4, boxTop: RULE, inputRow: 1, rewriteLast: 'esc to cancel' },
  { tool: 'command-code', state: 'idle', name: 'command-code done', file: F('command-code-live-2250/turn-done-1490.txt'), boxRows: 4, boxTop: RULE, inputRow: 1 },
  { tool: 'command-code', state: 'working', name: 'command-code thinking', file: F('command-code-live-2250/turn-thinking-1490.txt'), boxRows: 4, boxTop: RULE, inputRow: 1 },
  { tool: 'copilot', state: 'idle', name: 'copilot 1.0.82 done', file: L('copilot-live-2269/turn-complete.txt'), boxRows: 5, boxTop: /^\/private\//, inputRow: 2 },
  { tool: 'copilot', state: 'working', name: 'copilot 1.0.82 working', file: L('copilot-live-2269/turn-running.txt'), boxRows: 5, boxTop: /^\/private\//, inputRow: 2 },
  { tool: 'copilot', state: 'idle', name: 'copilot 1.0.80 done', file: L('copilot-live-1885/turn-complete.txt'), boxRows: 5, boxTop: /^\/private\//, inputRow: 2 },
  { tool: 'copilot', state: 'working', name: 'copilot 1.0.80 working', file: L('copilot-live-1885/turn-running-thinking.txt'), boxRows: 5, boxTop: /^\/private\//, inputRow: 2 },
  { tool: 'opencode', state: 'idle', name: 'opencode done', file: F('canary/opencode-turn-complete.raw.txt'), boxRows: 8, boxTop: /^┃$/, inputRow: 1 },
  { tool: 'opencode', state: 'working', name: 'opencode generating', file: F('canary/opencode-generating.raw.txt'), boxRows: 6, boxTop: /^┃$/, inputRow: 1 },
  { tool: 'opencode-v2', state: 'idle', name: 'opencode-v2 done', file: F('opencode-v2-live-2934/turn-done.txt'), boxRows: 6, boxTop: /^┃$/, inputRow: 1 },
  { tool: 'opencode-v2', state: 'working', name: 'opencode-v2 running', file: F('opencode-v2-live-2934/turn-running.txt'), boxRows: 6, boxTop: /^┃$/, inputRow: 1 },
  { tool: 'codex', state: 'idle', name: 'codex 0.157 idle (no rules)', file: F('codex-dialogs-0157/idle.txt'), boxRows: 4, boxTop: /^›/, inputRow: 0 },
  { tool: 'codex', state: 'working', name: 'codex 0.157 working (no rules)', file: F('codex-dialogs-0157/running.txt'), boxRows: 4, boxTop: /^›/, inputRow: 0, minDistance: 5 },
  { tool: 'codex', state: 'idle', name: 'codex 0.179 idle, four rows below', file: F('codex-composer-footer-4839/27-w24-idle-after-interrupt.ansi'), boxRows: 7, boxTop: RULE, inputRow: 1 },
  { tool: 'codex', state: 'working', name: 'codex 0.179 working, queue above', file: F('codex-composer-footer-4839/22-w40-working-queue3.ansi'), boxRows: 6, boxTop: RULE, inputRow: 1 },
];

export const distancesOf = (base: Base): readonly number[] => DISTANCES.filter(d => d >= (base.minDistance ?? 1));

/** A row as the eye sees it: escapes gone, ends trimmed. */
export function visible(row: string): string {
  // eslint-disable-next-line no-control-regex
  return row.replace(/\x1b\[[0-9;:?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').trim();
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
  return pane([...(quote === undefined ? above : withQuote(above, quote, 3)), ...box, ...liveRows, ...under]);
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
// Auto-Yes: what reaches the pane, by tool, setting and screen.
// ---------------------------------------------------------------------------

export type GateTool = 'command-code' | 'antigravity' | 'claude' | 'codex';

/** Every way an operator can have `CM_AUTOYES_DIALOG_GATE` set for one tool. */
export type GateSetting = 'unset' | 'tool=legacy' | 'tool=enforce' | '*=legacy';

export type GateScreen = 'quoted' | 'live in a shell' | 'live under the box';

/**
 * One Auto-Yes tick: what `detectAndRespondToPrompt` answered, then every key
 * that reached the pane (`Enter` is the bare one).
 */
export type GateOutcome = string;
export type GateRow = readonly [tool: GateTool, setting: GateSetting, screen: GateScreen, before: GateOutcome, after: GateOutcome];

/**
 * Written out, not derived. `before` was measured on the src of 5f9a207e2 (the
 * commit with the tests only, so the src from before the fix). antigravity's
 * `enforce` rows answer because it declares no dialog rules for the gate to ask.
 */
export const GATE_ROWS: readonly GateRow[] = [
  ['command-code', 'unset', 'quoted', 'responded y Enter', 'no_prompt'],
  ['command-code', 'unset', 'live in a shell', 'responded y Enter', 'responded y Enter'],
  ['command-code', 'unset', 'live under the box', 'responded y Enter', 'responded y Enter'],
  ['command-code', 'tool=legacy', 'quoted', 'responded y Enter', 'no_prompt'],
  ['command-code', 'tool=legacy', 'live in a shell', 'responded y Enter', 'responded y Enter'],
  ['command-code', 'tool=legacy', 'live under the box', 'responded y Enter', 'responded y Enter'],
  ['command-code', 'tool=enforce', 'quoted', 'no_answer', 'no_prompt'],
  ['command-code', 'tool=enforce', 'live in a shell', 'no_answer', 'no_answer'],
  ['command-code', 'tool=enforce', 'live under the box', 'no_answer', 'no_answer'],
  ['command-code', '*=legacy', 'quoted', 'responded y Enter', 'no_prompt'],
  ['command-code', '*=legacy', 'live in a shell', 'responded y Enter', 'responded y Enter'],
  ['command-code', '*=legacy', 'live under the box', 'responded y Enter', 'responded y Enter'],
  ['antigravity', 'unset', 'quoted', 'responded y Enter', 'no_prompt'],
  ['antigravity', 'unset', 'live in a shell', 'responded y Enter', 'responded y Enter'],
  ['antigravity', 'unset', 'live under the box', 'responded y Enter', 'responded y Enter'],
  ['antigravity', 'tool=legacy', 'quoted', 'responded y Enter', 'no_prompt'],
  ['antigravity', 'tool=legacy', 'live in a shell', 'responded y Enter', 'responded y Enter'],
  ['antigravity', 'tool=legacy', 'live under the box', 'responded y Enter', 'responded y Enter'],
  ['antigravity', 'tool=enforce', 'quoted', 'responded y Enter', 'no_prompt'],
  ['antigravity', 'tool=enforce', 'live in a shell', 'responded y Enter', 'responded y Enter'],
  ['antigravity', 'tool=enforce', 'live under the box', 'responded y Enter', 'responded y Enter'],
  ['antigravity', '*=legacy', 'quoted', 'responded y Enter', 'no_prompt'],
  ['antigravity', '*=legacy', 'live in a shell', 'responded y Enter', 'responded y Enter'],
  ['antigravity', '*=legacy', 'live under the box', 'responded y Enter', 'responded y Enter'],
  ['claude', 'unset', 'quoted', 'no_answer', 'no_prompt'],
  ['claude', 'unset', 'live in a shell', 'no_answer', 'no_answer'],
  ['claude', 'unset', 'live under the box', 'no_answer', 'no_answer'],
  ['claude', 'tool=legacy', 'quoted', 'responded y Enter', 'no_prompt'],
  ['claude', 'tool=legacy', 'live in a shell', 'responded y Enter', 'responded y Enter'],
  ['claude', 'tool=legacy', 'live under the box', 'responded y Enter', 'responded y Enter'],
  ['claude', 'tool=enforce', 'quoted', 'no_answer', 'no_prompt'],
  ['claude', 'tool=enforce', 'live in a shell', 'no_answer', 'no_answer'],
  ['claude', 'tool=enforce', 'live under the box', 'no_answer', 'no_answer'],
  ['claude', '*=legacy', 'quoted', 'responded y Enter', 'no_prompt'],
  ['claude', '*=legacy', 'live in a shell', 'responded y Enter', 'responded y Enter'],
  ['claude', '*=legacy', 'live under the box', 'responded y Enter', 'responded y Enter'],
  ['codex', 'unset', 'quoted', 'no_answer', 'no_prompt'],
  ['codex', 'unset', 'live in a shell', 'no_answer', 'no_answer'],
  ['codex', 'unset', 'live under the box', 'no_answer', 'no_answer'],
  ['codex', 'tool=legacy', 'quoted', 'responded y Enter', 'no_prompt'],
  ['codex', 'tool=legacy', 'live in a shell', 'responded y Enter', 'responded y Enter'],
  ['codex', 'tool=legacy', 'live under the box', 'responded y Enter', 'responded y Enter'],
  ['codex', 'tool=enforce', 'quoted', 'no_answer', 'no_prompt'],
  ['codex', 'tool=enforce', 'live in a shell', 'no_answer', 'no_answer'],
  ['codex', 'tool=enforce', 'live under the box', 'no_answer', 'no_answer'],
  ['codex', '*=legacy', 'quoted', 'responded y Enter', 'no_prompt'],
  ['codex', '*=legacy', 'live in a shell', 'responded y Enter', 'responded y Enter'],
  ['codex', '*=legacy', 'live under the box', 'responded y Enter', 'responded y Enter'],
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

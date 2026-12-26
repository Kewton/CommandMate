/**
 * Issue #4839 PR-3: the turn region of a confirmed codex box (no recorded turn).
 *
 * `locateCodexTurnRegion` finds the box through `composer-text.ts` and returns
 * the raw row boundaries. `readCodexTurnScreen` decides status, turnActive and
 * interrupted once from those rows and the footer under the closing rule.
 *
 * It imports `composer-text`, `cli-patterns`, `ansi` and the logger; the other
 * codex readers import it in turn (P10, no import cycle).
 */

import { createLogger } from '@/lib/logger';
import { stripAnsi } from '../../ansi';
import { isStaleComposerRow } from './cli-patterns';
import {
  findCodexInputBox,
  findCodexRuleClosingRow,
  scanAttributedChars,
  type AttributedChar,
  type CodexInputBox,
  type SgrState,
} from '../../composer-text';

const logger = createLogger('codex-turn-region');

export interface CodexTurnRegion {
  /** Raw row of the last sent row or startup heading above the box; -1 when absent. */
  turnTop: number;
  /** Raw row of the opening rule. */
  fenceTop: number;
  /** Raw row of the closing rule. */
  fenceBottom: number;
  /** Raw row of the last non-blank footer row (inclusive; equals fenceBottom without a footer). */
  footerEnd: number;
}

export type CodexTurnStatus = 'ready' | 'running';

export interface CodexTurnScreenReading {
  status: CodexTurnStatus;
  turnActive: boolean;
  interrupted: boolean;
}

/** The codex composer's box, wrapped here so the box is sought in one module. */
export function findCodexComposerRows(rows: string[]): CodexInputBox | null {
  return findCodexInputBox(rows);
}

interface ScannedRow {
  /** Visible text with trailing blanks removed. */
  text: string;
  chars: AttributedChar[];
}

/** Scan every row from the top, carrying SGR attributes across rows. */
function scanRawRows(raw: string): ScannedRow[] {
  const rawLines = raw.split('\n');
  const rows: ScannedRow[] = [];
  let state: SgrState = { dim: false, bold: false, fg: null, rev: false };
  for (const rawLine of rawLines) {
    // The trailing newline captures the state left by escape-only rows.
    const parsed = scanAttributedChars(`${rawLine}\n`, state);
    const hasSentinel = parsed.length > 0 && parsed[parsed.length - 1].ch === '\n';
    const end = parsed[parsed.length - 1];
    if (end !== undefined) {
      state = { dim: end.dim, bold: end.bold, fg: end.fg, rev: end.rev };
    }
    const chars = hasSentinel ? parsed.slice(0, -1) : parsed;
    rows.push({
      text: chars.map((c) => c.ch).join('').trimEnd(),
      chars,
    });
  }
  return rows;
}

const MARK_ROW = /^[•◦■▸▾⌕✗]/;
const RULE_ROW = /^\s*─+\s*$/;
const BACKGROUND_TERMINAL_ROW =
  /^\s*\d+ background terminals?(?: (?:r|ru|run|runn|runni|runnin|running\b.*))?…?$/;
const WORKING_SHAPE_ELAPSED = /\((?:\d+h\s*)?(?:\d+m\s*)?\d+s(?: •|\))/;
const WORKING_SHAPE_B = /^(?:[•◦]\s*)?(?:Working|Thinking|Reconnecting)\b.*\(/;
const ELAPSED = /\((?:\d+h\s*)?(?:\d+m\s*)?\d+s/;
const WORKED_FOR_TRIANGLE = /^[▸▾] Worked for \d/;
const E1_ROW = /^ {2}Worked for \d/;
const CONFIRMATION_FORMS = [
  /^\s*›/,
  /^\s*\d+[.)]\s/,
  /[([]y\/n[)\]]/i,
  /press enter to|enter to (?:confirm|continue|submit)/i,
];

function isColumn0(row: ScannedRow): boolean {
  return row.text.length > 0 && !/^\s/.test(row.text);
}

function isMarkRow(row: ScannedRow): boolean {
  return MARK_ROW.test(row.text);
}

function isRuleRow(row: ScannedRow): boolean {
  return RULE_ROW.test(row.text);
}

function isInverseSelectionRow(row: ScannedRow): boolean {
  if (!row.text.startsWith('›')) return false;
  return row.chars[0]?.rev === true;
}

function isSentRow(row: ScannedRow): boolean {
  if (row.text[0] !== '›') return false;
  const glyph = row.chars[0];
  if (glyph === undefined || glyph.ch !== '›' || !glyph.bold) return false;
  if (glyph.dim) return true;
  return !glyph.rev && glyph.fg === null;
}

function isStartupHeading(row: ScannedRow): boolean {
  if (!/^ {2}>_ OpenAI Codex/.test(row.text)) return false;
  const gt = row.chars[2];
  const openAi = row.chars[5];
  return gt?.ch === '>' && gt.fg !== null && openAi?.ch === 'O' && openAi.bold === true;
}

function isWorkingShape(row: ScannedRow): boolean {
  if (!isColumn0(row)) return false;
  if (row.text.startsWith('•') && row.chars[0]?.dim === true) return false;
  return WORKING_SHAPE_ELAPSED.test(row.text) || row.text.includes('to interrupt)') || WORKING_SHAPE_B.test(row.text);
}

/**
 * W2: a bold key immediately before a non-bold ` to interrupt` or
 * ` twice to interrupt`. Colors do not matter, and the rest of the row may
 * follow. Every non-space character of the wording must be non-bold.
 */
function isW2Row(row: ScannedRow): boolean {
  for (const match of row.text.matchAll(/ (?:twice )?to interrupt/g)) {
    const start = match.index;
    if (start === undefined || start < 1) continue;
    const keyLast = row.chars[start - 1];
    if (keyLast === undefined || /\s/.test(keyLast.ch) || !keyLast.bold) continue;
    let wordingBold = false;
    for (let i = start; i < start + match[0].length; i++) {
      const c = row.chars[i];
      if (c !== undefined && !/\s/.test(c.ch) && c.bold) {
        wordingBold = true;
        break;
      }
    }
    if (!wordingBold) return true;
  }
  return false;
}

function isWorkedForTriangleRow(row: ScannedRow): boolean {
  return WORKED_FOR_TRIANGLE.test(row.text) && row.chars[0]?.dim === true;
}

function isE1Row(row: ScannedRow): boolean {
  return E1_ROW.test(row.text) && row.chars[2]?.dim === true;
}

function hasCancelingColumn0Line(rows: readonly ScannedRow[], fromExclusive: number, endExclusive: number): boolean {
  for (let i = fromExclusive + 1; i < endExclusive; i++) {
    const row = rows[i];
    if (!isColumn0(row)) continue;
    if (isMarkRow(row) || isRuleRow(row) || isInverseSelectionRow(row)) continue;
    return true;
  }
  return false;
}

function findTurnTop(rows: readonly ScannedRow[], fenceTop: number): number {
  for (let i = fenceTop - 1; i >= 0; i--) {
    if (isSentRow(rows[i]) || isStartupHeading(rows[i])) return i;
  }
  return -1;
}

function lastNonBlankRow(rawRows: readonly string[], floor: number): number {
  let i = rawRows.length - 1;
  while (i > floor && stripAnsi(rawRows[i]).trim() === '') i--;
  return Math.max(i, floor);
}

function locateWithRows(raw: string): { region: CodexTurnRegion; rows: ScannedRow[] } | null {
  const rawRows = raw.split('\n');
  const box = findCodexInputBox(rawRows);
  if (box === null) return null;
  if (isStaleComposerRow(rawRows, box.firstRow)) return null;
  const fenceBottom = findCodexRuleClosingRow(rawRows, box.firstRow);
  if (fenceBottom < 0) return null;
  const fenceTop = box.firstRow - 1;
  const rows = scanRawRows(raw);
  const turnTop = findTurnTop(rows, fenceTop);
  return {
    region: {
      turnTop,
      fenceTop,
      fenceBottom,
      footerEnd: lastNonBlankRow(rawRows, fenceBottom),
    },
    rows,
  };
}

type TurnAnswer = Readonly<{
  region: Readonly<CodexTurnRegion>;
  reading: Readonly<CodexTurnScreenReading>;
}>;

let lastRaw: string | null = null;
let lastAnswer: TurnAnswer | null = null;

/** Build the region and its three answers once for the last raw capture. */
function turnAnswer(raw: string): TurnAnswer | null {
  if (lastRaw === raw) return lastAnswer;
  const located = locateWithRows(raw);
  if (located === null) {
    lastRaw = raw;
    lastAnswer = null;
    return null;
  }
  const region = Object.freeze({ ...located.region });
  const reading = Object.freeze(readRows(located.rows, region));
  const answer = Object.freeze({ region, reading });
  lastRaw = raw;
  lastAnswer = answer;
  return answer;
}

/**
 * Locate the confirmed codex box and the rows that belong to the current turn.
 * Returns null when no box is confirmed: there is no closing rule, or the box is
 * the stale box of Issue #4573.
 */
export function locateCodexTurnRegion(raw: string): Readonly<CodexTurnRegion> | null {
  return turnAnswer(raw)?.region ?? null;
}

function hasE1(rows: readonly ScannedRow[], turnStart: number, turnEnd: number): boolean {
  for (let i = turnStart; i < turnEnd; i++) {
    if (!isE1Row(rows[i])) continue;
    let blocked = false;
    for (let j = i + 1; j < turnEnd; j++) {
      if (isMarkRow(rows[j]) || isWorkingShape(rows[j])) {
        blocked = true;
        break;
      }
    }
    if (blocked) continue;
    if (hasCancelingColumn0Line(rows, i, turnEnd)) continue;
    return true;
  }
  return false;
}

function hasE2(rows: readonly ScannedRow[], turnTop: number, turnEnd: number): boolean {
  if (turnTop < 0 || !isSentRow(rows[turnTop])) return false;
  let worked = -1;
  for (let j = turnTop + 1; j < turnEnd; j++) {
    const row = rows[j];
    if (row.text.trim() === '') continue;
    if (row.text.startsWith('  ')) continue;
    if (isWorkedForTriangleRow(row)) {
      worked = j;
      break;
    }
    return false;
  }
  if (worked < 0) return false;

  for (let j = worked + 1; j < turnEnd; j++) {
    if (isWorkingShape(rows[j])) return false;
  }

  let markCount = 0;
  let reply = -1;
  for (let j = worked + 1; j < turnEnd; j++) {
    if (!isMarkRow(rows[j])) continue;
    markCount++;
    if (markCount === 1) reply = j;
  }
  if (markCount !== 1 || reply < 0 || !rows[reply].text.startsWith('• ') || rows[reply].chars[0]?.dim !== true) return false;
  if (hasCancelingColumn0Line(rows, worked, turnEnd)) return false;
  return true;
}

function hasE3(rows: readonly ScannedRow[], turnStart: number, turnEnd: number): boolean {
  for (let i = turnStart; i < turnEnd; i++) {
    if (!rows[i].text.startsWith('■')) continue;
    let joined = rows[i].text;
    let j = i + 1;
    while (j < turnEnd) {
      const row = rows[j];
      if (!isColumn0(row)) break;
      if (row.text.startsWith('›')) break;
      if (isMarkRow(row) || isRuleRow(row)) break;
      joined += ` ${row.text}`;
      j++;
    }
    if (!/^■ Conversation interrupted\b/.test(joined)) continue;
    let ok = true;
    for (let k = i + 1; k < turnEnd; k++) {
      if (isWorkingShape(rows[k])) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    for (let k = j; k < turnEnd; k++) {
      const row = rows[k];
      if (row.text.trim() === '') continue;
      if (BACKGROUND_TERMINAL_ROW.test(row.text.trim())) continue;
      if (isRuleRow(row)) continue;
      ok = false;
      break;
    }
    if (ok) return true;
  }
  return false;
}

function hasE4(rows: readonly ScannedRow[], turnTop: number, turnStart: number, turnEnd: number): boolean {
  if (turnTop < 0 || !isStartupHeading(rows[turnTop])) return false;
  for (let i = turnStart; i < turnEnd; i++) {
    if (isMarkRow(rows[i])) return false;
  }
  return !hasCancelingColumn0Line(rows, turnTop, turnEnd);
}

const loggedWorkingRows = new Set<string>();
const LOGGED_WORKING_ROW_CAP = 64;

function reportCodexWorkingRowWithoutDim(line: string): void {
  const key = line.replace(ELAPSED, '(…').slice(0, 200);
  if (loggedWorkingRows.has(key)) return;
  if (loggedWorkingRows.size >= LOGGED_WORKING_ROW_CAP) return;
  loggedWorkingRows.add(key);
  logger.warn('codexWorkingRowWithoutDim', {
    line: line.slice(0, 200),
    hint: 'a working-looking row whose elapsed time is not dim is not W1',
  });
}

function readRows(
  rows: readonly ScannedRow[],
  region: Readonly<CodexTurnRegion>
): CodexTurnScreenReading {
  const { turnTop, fenceTop, fenceBottom, footerEnd } = region;
  const turnStart = turnTop >= 0 ? turnTop + 1 : 0;
  const turnEnd = fenceTop;

  let w1 = false;
  for (let i = turnStart; i < turnEnd; i++) {
    const row = rows[i];
    if (!isWorkingShape(row)) continue;
    const elapsed = ELAPSED.exec(row.text);
    const parenIndex = elapsed !== null ? elapsed.index : row.text.indexOf('(');
    const dim = parenIndex >= 0 && row.chars[parenIndex]?.dim === true;
    if (elapsed !== null && dim) {
      w1 = true;
    } else if (parenIndex >= 0 && !dim) {
      reportCodexWorkingRowWithoutDim(row.text);
    }
  }

  let w2 = false;
  let form = false;
  const underEnd = Math.min(footerEnd, rows.length - 1);
  for (let i = fenceBottom + 1; i <= underEnd; i++) {
    const row = rows[i];
    if (isW2Row(row)) w2 = true;
    if (CONFIRMATION_FORMS.some((pattern) => pattern.test(row.text))) form = true;
  }

  const e1 = hasE1(rows, turnStart, turnEnd);
  const e2 = hasE2(rows, turnTop, turnEnd);
  const e3 = hasE3(rows, turnStart, turnEnd);
  const e4 = hasE4(rows, turnTop, turnStart, turnEnd);

  const working = w1 || w2;
  const hasEnd = e1 || e2 || e3 || e4;
  const status: CodexTurnStatus = !working && hasEnd && !form ? 'ready' : 'running';
  return {
    status,
    turnActive: working || !hasEnd,
    interrupted: e3 && !working,
  };
}

/**
 * Read a confirmed codex box's screen once from the same answer as the region.
 * Returns null when the box is not confirmed, leaving the old reading to the caller.
 */
export function readCodexTurnScreen(raw: string): Readonly<CodexTurnScreenReading> | null {
  return turnAnswer(raw)?.reading ?? null;
}

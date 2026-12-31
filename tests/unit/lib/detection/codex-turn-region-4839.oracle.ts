/**
 * Issue #4839 PR-3 — materials and expectations for the state reading of a
 * confirmed codex box (no recorded turn).
 *
 * This file imports no product code. It reads only screen material from
 * `composer-text-codex-footer-4839.oracle.ts` (`CAPTURES`, `captureOf`) and the
 * fixture files the record (`record-4839-pr3-before.md`) names. Every
 * expectation below is written from the rules in `spec-4839-pr3.md` §3, from
 * the materials placed in the frame, never from a reading of the finished
 * product.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { CAPTURES, captureOf } from './composer-text-codex-footer-4839.oracle';

const RUNNING = 'running/thinking_indicator';
const READY = 'ready/input_prompt';
const WAITING_PROMPT = 'waiting/prompt_detected';
const WAITING_SELECTION = 'waiting/codex_selection_list';

export interface CoreReading {
  /** `status/reason`. */
  status: string;
  activePrompt: boolean;
  turnActive: boolean;
  interrupted: boolean;
  atBottom: boolean;
  /** `detectDialog` kind, or null. */
  dialog: string | null;
}

export interface BoxReading extends CoreReading {
  startRow: number | null;
  endRow: number | null;
}

export interface T1Reading extends CoreReading {
  /** `composerEndRow - startRow`. */
  boxDiff: number | null;
}

export interface T6Reading {
  status: string;
  activePrompt: boolean;
  atBottom: boolean;
  interrupted: boolean;
  turnActive: boolean;
  dialog: string | null;
  lifecycle: string | null;
}

// ---------------------------------------------------------------------------
// T1 — the 45 captures of codex-cli 0.179.0
// ---------------------------------------------------------------------------

export const T1_CAPTURES: string[] = [...CAPTURES];

export const T1_WORKING = [
  '11-working-early',
  '11b-working-tool',
  '12-working-queue-draft',
  '12b-working-draft-blank2',
  '13-working-queue4-tab',
  '13b-working-queue',
  '14-working-queue3-steer1',
  '21-w40-working',
  '22-w40-working-queue3',
  '30-noanim-working',
  '31-noanim-working-queue3',
  '40-reorder-working',
  '50-nobar-working',
  '60-w40-noanim-nopath-warn-working',
  '61-w40-noanim-warn-queue6',
] as const;

export const T1_INTERRUPTED = [
  '15-interrupt-0.3s',
  '15-interrupt-1st-esc',
  '16-interrupt-after-queue',
  '16b-interrupt-empty-composer',
  '20-w40-idle',
  '23-w40-interrupt-queue',
  '24-w40-interrupt-empty',
  '25-w40-draft-wrap',
  '26-w30-idle-after-interrupt',
  '27-w24-idle-after-interrupt',
  '32-noanim-interrupt',
  '62-w40-noanim-warn-interrupt',
] as const;

/** Captures whose status changed from the record before the fix (26). */
export const T1_STATUS_CHANGED = [
  '00-startup-recap',
  '01-composer-empty',
  '02-composer-1line',
  '03-composer-2line',
  '04-slash-popup',
  '05-idle-after-turn',
  '06-idle-1line',
  '07-idle-2line',
  '09-paste-large',
  '10-wrap',
  '15-interrupt-0.3s',
  '15-interrupt-1st-esc',
  '16-interrupt-after-queue',
  '16b-interrupt-empty-composer',
  '17-idle-quoted-status',
  '20-w40-idle',
  '23-w40-interrupt-queue',
  '24-w40-interrupt-empty',
  '25-w40-draft-wrap',
  '26-w30-idle-after-interrupt',
  '32-noanim-interrupt',
  '41-reorder-idle',
  '42-reorder-draft',
  '52-nobar-typed-bar',
  '60-w40-noanim-nopath-warn-working',
  '61-w40-noanim-warn-queue6',
] as const;

export const T1_TURN_ACTIVE_CHANGED = ['17-idle-quoted-status', '61-w40-noanim-warn-queue6'] as const;
export const T1_INTERRUPTED_CHANGED = [
  '15-interrupt-0.3s',
  '15-interrupt-1st-esc',
  '16-interrupt-after-queue',
  '16b-interrupt-empty-composer',
  '20-w40-idle',
  '23-w40-interrupt-queue',
  '24-w40-interrupt-empty',
  '25-w40-draft-wrap',
  '26-w30-idle-after-interrupt',
  '27-w24-idle-after-interrupt',
  '32-noanim-interrupt',
  '62-w40-noanim-warn-interrupt',
] as const;

/** `composerEndRow - startRow`, by capture; every unlisted capture is 0. Consecutive blank rows count as one. */
const T1_BOX_DIFF: Record<string, number> = {
  '03-composer-2line': 1,
  '07-idle-2line': 1,
  '10-wrap': 1,
  '25-w40-draft-wrap': 1,
  '15-interrupt-1st-esc': 2,
  '16-interrupt-after-queue': 2,
  '23-w40-interrupt-queue': 2,
  '54-nobar-typed-both': 2,
  '12b-working-draft-blank2': 2,
  '08-paste-small': 3,
};

export function frameOfT1(name: string): string {
  return captureOf(name);
}

export function t1Label(value: unknown): string {
  const name = String(value);
  const red =
    (T1_STATUS_CHANGED as readonly string[]).includes(name) ||
    (T1_INTERRUPTED_CHANGED as readonly string[]).includes(name) ||
    (T1_TURN_ACTIVE_CHANGED as readonly string[]).includes(name);
  return `${red ? '[先に赤]' : '[対照]'} ${name}`;
}

export function expectedT1(row: Record<string, unknown>): T1Reading {
  const name = row.capture as string;
  if (!T1_CAPTURES.includes(name)) throw new Error(`unknown capture: ${name}`);
  const working = (T1_WORKING as readonly string[]).includes(name);
  const interrupted = (T1_INTERRUPTED as readonly string[]).includes(name);
  return {
    status: working ? RUNNING : READY,
    activePrompt: false,
    turnActive: working,
    interrupted,
    atBottom: true,
    dialog: null,
    boxDiff: T1_BOX_DIFF[name] ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Shared codex frame material
// ---------------------------------------------------------------------------

const RULE_SGR = '\u001b[38;2;128;128;128m';
const YELLOW = '\u001b[38;2;246;226;183m';
const GREEN = '\u001b[38;2;171;223;167m';
const CYAN = '\u001b[38;2;137;220;235m';
const BLUE = '\u001b[38;2;99;168;248m';
const DIM = '\u001b[2m';
const BOLD = '\u001b[1m';
const OFF = '\u001b[39m';
const RESET = '\u001b[0m';
const RULE = `${RULE_SGR}${'─'.repeat(30)}`;
const GLYPH = `${BOLD}${OFF}›${RESET}`;

const MODEL = `${OFF}  ${YELLOW}GPT-6.3-Astra high${OFF} · ${GREEN}~/${OFF}`;
const FOLDER = `  ${GREEN}codex-probe-0.179.0/repo${OFF} ·`;
const TITLE = `  ${CYAN}Run sleep command${OFF}`;
const TITLE_2 = `  ${CYAN}and one more row${OFF}`;
const AGENTS = `  ${BOLD}←${RESET} for agents`;
const INTERRUPT_HINT = `  ${BOLD}esc${RESET} to interrupt`;
const INTERRUPT_TWICE_HINT = `  ${BOLD}esc${RESET} twice to interrupt`;

const PLACEHOLDER_ROW = `${GLYPH} ${DIM}Ask Codex to do anything${RESET}`;
const DRAFT_ONE_ROW = `${GLYPH} hello world`;
const DRAFT_TWO_BLANK_ROWS = [`${GLYPH} hello`, '', '', '  after two blanks'];
const DRAFT_WORKING_ROW = [`${GLYPH} x`, '  • Working (3s • esc to interrupt)'];
const DRAFT_INTERRUPTED_ROW = [`${GLYPH} x`, '  ■ Conversation interrupted'];
const DRAFT_YES_NO = [`${GLYPH} hello`, '  Continue? (y/n)'];
const DRAFT_NUMBERED = [`${GLYPH} pick one?`, '  1. Yes', '  2. No'];

const E1_LINE = `${DIM}  Worked for 3s • 19:28${RESET}`;
const SENT_ECHO = `${BOLD}${DIM}› ${RESET}New message sent to codex`;
const WORKED_FOR_TRIANGLE = `${DIM}▸ Worked for 17s • 19:32${RESET}`;
const REPLY_OK = `${DIM}• ${RESET}done`;
const E3_LINE = '■ Conversation interrupted - use /feedback if something went wrong';
const E4_HEADING = `  ${BLUE}>_ ${BOLD}${OFF}OpenAI Codex${RESET}${DIM} (v0.179.0)${RESET}`;
const E4_PATH = `     ${DIM}~/codex-probe-0.179.0/repo${RESET}`;
const W1_RAW_FULL =
  `${BOLD}${RULE_SGR}•${RESET} ${DIM}Working${RESET} ${DIM}(15s • ${RESET}${BOLD}esc${RESET}${DIM} to interrupt) · 1 background terminal running · /ps to view · /stop to close${RESET}`;

const DIMLESS_WORKING = `${BOLD}${RULE_SGR}•${RESET} Working (3s • esc to interrupt)`;
const W1_LOG_ROW = `${BOLD}${RULE_SGR}•${RESET} ${DIM}Working on the dim log row${RESET} ${DIM}(58s • ${RESET}${BOLD}esc${RESET}${DIM} to interrupt)${RESET}`;
const DIMLESS_LOG_ROW = `${BOLD}${RULE_SGR}•${RESET} Working on the plain log row (57s • esc to interrupt)`;
const workingRowWithoutDim = (index: number): string =>
  `${BOLD}${RULE_SGR}•${RESET} Working (57s • esc to interrupt) row ${index}`;

type FooterId = '0 rows' | '1 row' | '3 rows' | '4 rows' | '5 rows';

function footerRows(id: FooterId): string[] {
  switch (id) {
    case '0 rows':
      return [];
    case '1 row':
      return [MODEL];
    case '3 rows':
      return [MODEL, FOLDER, AGENTS];
    case '4 rows':
      return [MODEL, FOLDER, TITLE, AGENTS];
    case '5 rows':
      return [MODEL, FOLDER, TITLE, TITLE_2, AGENTS];
  }
  throw new Error(`unknown footer: ${String(id)}`);
}

function fullFrame(turnRows: readonly string[], draftRows: readonly string[], footer: readonly string[]): string {
  return [...turnRows, RULE, ...draftRows, RULE, ...footer].join('\n');
}

const DEFAULT_DRAFT = [PLACEHOLDER_ROW];
const DEFAULT_FOOTER = [MODEL, AGENTS];

function ready(interrupted = false): CoreReading {
  return { status: READY, activePrompt: false, turnActive: false, interrupted, atBottom: true, dialog: null };
}

function running(): CoreReading {
  return { status: RUNNING, activePrompt: false, turnActive: true, interrupted: false, atBottom: true, dialog: null };
}

/** A confirmation form changes only the state reading; E1 is present and no W1/W2 is. */
function runningWithInactiveTurn(): CoreReading {
  return { status: RUNNING, activePrompt: false, turnActive: false, interrupted: false, atBottom: true, dialog: null };
}

/** One of the five yes/no spellings under the footer is a question, whatever the turn does (Issue #4933). */
function waitingOnQuestion(reading: CoreReading): CoreReading {
  return { ...reading, status: WAITING_PROMPT, activePrompt: true };
}

function alikeEntries<T extends { key: string }>(
  all: readonly T[],
  keys: readonly string[],
  what: string,
  reason: string
): { value: T; reason: string }[] {
  const byKey = new Map(all.map((item) => [item.key, item]));
  return keys.map((key) => {
    const value = byKey.get(key);
    if (value === undefined) throw new Error(`${what}: missing key ${key}`);
    return { value, reason };
  });
}

// ---------------------------------------------------------------------------
// T2 — turn x draft x footer (6 x 7 x 4 = 168)
// ---------------------------------------------------------------------------

export type TurnId = 'E1' | 'E2' | 'E3' | 'E4' | 'W1' | 'none';
export type DraftId =
  | 'placeholder'
  | 'one line'
  | 'two blank rows'
  | 'working row'
  | 'interrupted row'
  | '(y/n)'
  | 'numbered options';

export interface T2Scene {
  key: string;
  label: string;
  turn: TurnId;
  draft: DraftId;
  footer: FooterId;
}

export const T2_TURNS: readonly TurnId[] = ['E1', 'E2', 'E3', 'E4', 'W1', 'none'];
export const T2_DRAFTS: readonly DraftId[] = [
  'placeholder',
  'one line',
  'two blank rows',
  'working row',
  'interrupted row',
  '(y/n)',
  'numbered options',
];
export const T2_FOOTERS: readonly FooterId[] = ['0 rows', '1 row', '3 rows', '4 rows'];

function t2TurnRows(turn: TurnId): string[] {
  switch (turn) {
    case 'E1':
      return [E1_LINE];
    case 'E2':
      return [SENT_ECHO, WORKED_FOR_TRIANGLE, REPLY_OK];
    case 'E3':
      return [E3_LINE];
    case 'E4':
      return [E4_HEADING, E4_PATH];
    case 'W1':
      return [W1_RAW_FULL];
    case 'none':
      return [REPLY_OK];
  }
  throw new Error(`unknown turn: ${String(turn)}`);
}

function t2DraftRows(draft: DraftId): string[] {
  switch (draft) {
    case 'placeholder':
      return [PLACEHOLDER_ROW];
    case 'one line':
      return [DRAFT_ONE_ROW];
    case 'two blank rows':
      return [...DRAFT_TWO_BLANK_ROWS];
    case 'working row':
      return [...DRAFT_WORKING_ROW];
    case 'interrupted row':
      return [...DRAFT_INTERRUPTED_ROW];
    case '(y/n)':
      return [...DRAFT_YES_NO];
    case 'numbered options':
      return [...DRAFT_NUMBERED];
  }
  throw new Error(`unknown draft: ${String(draft)}`);
}

function t2Verdict(turn: TurnId, draft: DraftId, footer: FooterId): string {
  const multiRow =
    draft === 'two blank rows' ||
    draft === 'working row' ||
    draft === 'interrupted row' ||
    draft === '(y/n)' ||
    draft === 'numbered options';
  if (footer === '4 rows' && multiRow) return '[先に赤]';
  // The paper names this row explicitly: before the fix the shared stage 2
  // reads the draft's working line and answers running, though E1 says ready.
  if (turn === 'E1' && draft === 'working row' && footer !== '4 rows') return '[先に赤]';
  return '[先に赤か未確認]';
}

export const T2_SCENES: T2Scene[] = T2_TURNS.flatMap((turn) =>
  T2_DRAFTS.flatMap((draft) =>
    T2_FOOTERS.map((footer) => ({
      key: `${turn}|${draft}|${footer}`,
      label: `${t2Verdict(turn, draft, footer)} turn=${turn}, draft=${draft}, footer=${footer}`,
      turn,
      draft,
      footer,
    }))
  )
);

/** Chosen for a reading that only one turn/draft pair produces (except footers, declared alike). */
export const T2_NEUTRAL = T2_SCENES.find((scene) => scene.key === 'E2|numbered options|0 rows') as T2Scene;

export function frameOfT2(scene: T2Scene): string {
  return fullFrame(t2TurnRows(scene.turn), t2DraftRows(scene.draft), footerRows(scene.footer));
}

export function expectedT2(row: Record<string, unknown>): BoxReading {
  const scene = row.scene as T2Scene;
  const turnRows = t2TurnRows(scene.turn);
  const draftRows = t2DraftRows(scene.draft);
  const startRow = turnRows.length + 1;
  const draftLineCount = draftRows.filter(
    (row, index) => index === 0 || !(row.trim() === '' && draftRows[index - 1].trim() === '')
  ).length;
  const endRow = startRow + draftLineCount - 1;
  const isReady = scene.turn === 'E1' || scene.turn === 'E2' || scene.turn === 'E3' || scene.turn === 'E4';
  return {
    status: isReady ? READY : RUNNING,
    activePrompt: false,
    turnActive: !isReady,
    interrupted: scene.turn === 'E3',
    atBottom: true,
    dialog: null,
    startRow,
    endRow,
  };
}

export const T2_ALIKE = [
  ...alikeEntries(
    T2_SCENES,
    [
      'E2|numbered options|1 row',
      'E2|numbered options|3 rows',
      'E2|numbered options|4 rows',
    ],
    'T2_ALIKE',
    'the footer rows confirm the box and do not change the reading'
  ),
  ...alikeEntries(
    T2_SCENES,
    [
      'E2|two blank rows|0 rows',
      'E2|two blank rows|1 row',
      'E2|two blank rows|3 rows',
      'E2|two blank rows|4 rows',
    ],
    'T2_ALIKE',
    'consecutive blank rows count as one, so this four-row draft ends on the same row as the three-row neutral draft'
  ),
];

// ---------------------------------------------------------------------------
// T3 — W1 working-row shapes, positions and the non-working look-alikes
// ---------------------------------------------------------------------------

export interface Scene<Reading = CoreReading> {
  key: string;
  label: string;
  frame: string;
  expected: Reading;
}

export type T3Scene = Scene;

const filler = (index: number): string => `  filler ${index + 1}`;
const fillers = (count: number): string[] => Array.from({ length: count }, (_, i) => filler(i));
const QUEUE_ROWS = [`${DIM}• ${RESET}Queued follow-up inputs`, '  ↳ Queued note'];

const W1_SHAPES: Record<string, string> = {
  'bullet with hints': W1_RAW_FULL,
  'no bullet with hints': `Working ${DIM}(3s • ${RESET}${BOLD}esc${RESET}${DIM} to interrupt)${RESET}`,
  'bullet time only': `${BOLD}${RULE_SGR}•${RESET} ${DIM}Working${RESET} ${DIM}(13s)${RESET}`,
  'no bullet time only': `Working ${DIM}(13s)${RESET}`,
};

function t3Scene(key: string, detail: string, rows: readonly string[], expected: CoreReading): Scene {
  return {
    key,
    label: `[先に赤か未確認] ${detail}`,
    frame: fullFrame(rows, DEFAULT_DRAFT, DEFAULT_FOOTER),
    expected,
  };
}

function buildT3Scenes(): Scene[] {
  const scenes: Scene[] = [];

  scenes.push(
    t3Scene(
      'dimless-above-e1',
      'E1 above: a non-dim working sentence above E1 does not move E1 -> ready',
      [DIMLESS_WORKING, E1_LINE],
      ready()
    ),
    t3Scene(
      'dimless-below-e1',
      'E1 below: a non-dim working sentence below E1 takes E1 away -> running',
      [E1_LINE, DIMLESS_WORKING],
      running()
    ),
    t3Scene(
      'dimless-e2-reply',
      'E2 reply replaced by a non-dim working sentence -> running (E2 gone)',
      [SENT_ECHO, WORKED_FOR_TRIANGLE, DIMLESS_WORKING],
      running()
    )
  );

  for (const [shape, row] of Object.entries(W1_SHAPES)) {
    for (const position of ['box', 'over 5', 'over 20'] as const) {
      const pads = position === 'box' ? 0 : position === 'over 5' ? 6 : 21;
      const e1Rows = position === 'box' ? [E1_LINE, row] : [row, ...fillers(pads), E1_LINE];
      scenes.push(
        t3Scene(
          `e1|${shape}|${position}`,
          `E1 + W1 (${shape}) ${position} -> running`,
          e1Rows,
          running()
        )
      );
      const noneRows = position === 'box' ? [REPLY_OK, row] : [REPLY_OK, row, ...fillers(pads)];
      scenes.push(
        t3Scene(
          `none|${shape}|${position}`,
          `no evidence + W1 (${shape}) ${position} -> running`,
          noneRows,
          running()
        )
      );
    }
  }

  for (const base of ['e1', 'none'] as const) {
    const rows =
      base === 'e1'
        ? [E1_LINE, W1_RAW_FULL, ...QUEUE_ROWS]
        : [REPLY_OK, W1_RAW_FULL, ...QUEUE_ROWS];
    scenes.push(
      t3Scene(
        `${base}|queue`,
        `W1 with queued inputs between it and the box (${base}) -> running`,
        rows,
        running()
      )
    );
  }

  const brokenRows: Record<string, string> = {
    'time cut with ellipsis': `${BOLD}${RULE_SGR}•${RESET} ${DIM}Working${RESET} ${DIM}(1…${RESET}`,
    'only the opening parenthesis': `${BOLD}${RULE_SGR}•${RESET} ${DIM}Working${RESET} ${DIM}(${RESET}`,
  };
  for (const [name, row] of Object.entries(brokenRows)) {
    scenes.push(t3Scene(`broken-e1|${name}`, `cut elapsed time below E1 (${name}) -> running`, [E1_LINE, row], running()));
    scenes.push(
      t3Scene(`broken-none|${name}`, `cut elapsed time on the no-evidence base (${name}) -> running`, [REPLY_OK, row], running())
    );
  }

  return scenes;
}

export const T3_SCENES: Scene[] = buildT3Scenes();
export const T3_NEUTRAL = T3_SCENES.find((scene) => scene.key === 'dimless-above-e1') as Scene;
export function expectedT3(row: Record<string, unknown>): CoreReading {
  return (row.scene as Scene).expected;
}

// ---------------------------------------------------------------------------
// T4 — quoted working / interrupted / Worked for rows
// ---------------------------------------------------------------------------

export type QuoteId = 'working' | 'interrupted' | 'worked-for';
export type QuoteWhere = 'sent' | 'reply-indented' | 'reply-after-bullet' | 'draft';
export type QuoteBase = 'e1' | 'w1' | 'none';

export interface T4Scene {
  key: string;
  label: string;
  base: QuoteBase;
  quote: QuoteId;
  where: QuoteWhere;
  frame: string;
}

const QUOTES: Record<QuoteId, { content: string; indented: string }> = {
  working: {
    content: '• Working (3s • esc to interrupt)',
    indented: '  • Working (3s • esc to interrupt)',
  },
  interrupted: {
    content: '■ Conversation interrupted - use /feedback if something went wrong',
    indented: '  ■ Conversation interrupted - use /feedback if something went wrong',
  },
  'worked-for': {
    content: '  Worked for 3s',
    indented: '  Worked for 3s',
  },
};

function t4Placement(where: QuoteWhere, quote: QuoteId): { turnRows: string[]; draftRows: string[] | null } {
  const { content, indented } = QUOTES[quote];
  switch (where) {
    case 'sent':
      return { turnRows: [SENT_ECHO, indented], draftRows: null };
    case 'reply-indented':
      return { turnRows: [REPLY_OK, indented], draftRows: null };
    case 'reply-after-bullet':
      return { turnRows: [`${DIM}• ${RESET}${content}`], draftRows: null };
    case 'draft':
      return { turnRows: [], draftRows: [`${GLYPH} x`, indented] };
  }
  throw new Error(`unknown placement: ${String(where)}`);
}

function t4Frame(base: QuoteBase, quote: QuoteId, where: QuoteWhere): string {
  const placement = t4Placement(where, quote);
  const turnRows: string[] = [];
  if (base === 'none') turnRows.push(REPLY_OK);
  turnRows.push(...placement.turnRows);
  if (base === 'e1') turnRows.push(E1_LINE);
  if (base === 'w1') turnRows.push(W1_RAW_FULL);
  return fullFrame(turnRows, placement.draftRows ?? DEFAULT_DRAFT, DEFAULT_FOOTER);
}

export const T4_QUOTES: readonly QuoteId[] = ['working', 'interrupted', 'worked-for'];
export const T4_WHERES: readonly QuoteWhere[] = ['sent', 'reply-indented', 'reply-after-bullet', 'draft'];
export const T4_BASES: readonly QuoteBase[] = ['e1', 'w1', 'none'];

export const T4_SCENES: T4Scene[] = T4_BASES.flatMap((base) =>
  T4_QUOTES.flatMap((quote) =>
    T4_WHERES.map((where) => ({
      key: `${base}|${quote}|${where}`,
      label: `[先に赤か未確認] base=${base}, quote=${quote}, where=${where}`,
      base,
      quote,
      where,
      frame: t4Frame(base, quote, where),
    }))
  )
);

export const T4_NEUTRAL = T4_SCENES.find((scene) => scene.key === 'e1|working|sent') as T4Scene;

export function expectedT4(row: Record<string, unknown>): CoreReading {
  const scene = row.scene as T4Scene;
  if (scene.base === 'e1') return ready();
  return running();
}

export const T4_ALIKE = alikeEntries(
  T4_SCENES,
  [
    'e1|working|reply-indented',
    'e1|working|reply-after-bullet',
    'e1|working|draft',
    'e1|interrupted|sent',
    'e1|interrupted|reply-indented',
    'e1|interrupted|reply-after-bullet',
    'e1|interrupted|draft',
    'e1|worked-for|sent',
    'e1|worked-for|reply-indented',
    'e1|worked-for|reply-after-bullet',
    'e1|worked-for|draft',
  ],
  'T4_ALIKE',
  'the quoted text is not evidence: the E1 base reads the same whatever is quoted and wherever it is placed'
);

// ---------------------------------------------------------------------------
// T5 — named rows
// ---------------------------------------------------------------------------

export interface T5Scene {
  key: string;
  label: string;
  frame: string;
  expected: CoreReading;
}

function t5(
  key: string,
  label: string,
  turnRows: readonly string[],
  expected: CoreReading,
  draftRows: readonly string[] = DEFAULT_DRAFT,
  footer: readonly string[] = DEFAULT_FOOTER
): T5Scene {
  return { key, label, frame: fullFrame(turnRows, draftRows, footer), expected };
}

// Without coloured rules the box is not confirmed, so these screens stay on the old reading.
function withoutColouredRules(scene: T5Scene): T5Scene {
  const plainRule = '─'.repeat(30);
  const parts = scene.frame.split(RULE);
  if (parts.length - 1 !== 2) {
    throw new Error(`expected 2 coloured rules in ${scene.key}, found ${parts.length - 1}`);
  }
  return { ...scene, frame: parts.join(plainRule) };
}

function buildT5Scenes(): T5Scene[] {
  const scenes: T5Scene[] = [];
  scenes.push(t5('e1-baseline', '[先に赤] E1: dim Worked for and nothing else -> ready', [E1_LINE], ready()));
  scenes.push(
    t5(
      'e1-then-reply-mark',
      '[先に赤か未確認] E1 with a column-0 mark below -> running',
      [E1_LINE, REPLY_OK],
      running()
    )
  );
  scenes.push(
    t5(
      'turnTop-new-startup',
      '[先に赤か未確認] turnTop at a new startup heading leaves the old E1 above it outside the turn -> running',
      [E1_LINE, E4_HEADING, E4_PATH, REPLY_OK],
      running()
    ),
    t5(
      'turnTop-after-w1-sent',
      '[先に赤か未確認] W1 above a new sent row: turnTop at the sent row and E2 below it -> ready',
      [W1_RAW_FULL, SENT_ECHO, WORKED_FOR_TRIANGLE, REPLY_OK],
      ready()
    ),
    t5(
      'turnTop-after-w1-heading',
      '[先に赤か未確認] W1 above a new startup heading: turnTop at the heading and E4 below it -> ready',
      [W1_RAW_FULL, E4_HEADING, E4_PATH],
      ready()
    ),
    t5(
      'heading-text-in-sent-row',
      '[先に赤か未確認] heading text inside a sent row is not a startup heading -> running',
      [E1_LINE, `${BOLD}${DIM}› ${RESET}what is >_ OpenAI Codex (v0.179.0)`],
      running()
    ),
    t5(
      'heading-text-in-sent-continuation',
      '[先に赤か未確認] heading text in a plain sent continuation is not a startup heading -> running',
      [E1_LINE, SENT_ECHO, '  >_ OpenAI Codex (v0.179.0)'],
      running()
    )
  );

  // W2, under the closing rule, with E1 also on screen.
  scenes.push(
    t5('w2-esc', '[先に赤か未確認] W2 esc to interrupt under the closing rule beats E1 -> running', [E1_LINE], running(), DEFAULT_DRAFT, [
      MODEL,
      INTERRUPT_HINT,
    ]),
    t5(
      'w2-esc-twice',
      '[先に赤か未確認] W2 esc twice to interrupt under the closing rule beats E1 -> running',
      [E1_LINE],
      running(),
      DEFAULT_DRAFT,
      [MODEL, INTERRUPT_TWICE_HINT]
    ),
    t5(
      'w2-esc-only',
      '[先に赤か未確認] W2 esc to interrupt alone under the closing rule -> running',
      [REPLY_OK],
      running(),
      DEFAULT_DRAFT,
      [MODEL, INTERRUPT_HINT]
    ),
    t5(
      'w2-esc-twice-only',
      '[先に赤か未確認] W2 esc twice to interrupt alone under the closing rule -> running',
      [REPLY_OK],
      running(),
      DEFAULT_DRAFT,
      [MODEL, INTERRUPT_TWICE_HINT]
    )
  );

  const WARN = `${' '.repeat(10)}⚠ 1 warning`;
  scenes.push(
    t5(
      'name-how-to-interrupt-coloured',
      '[先に赤か未確認] coloured conversation name How to interrupt codex is not W2 -> ready',
      [E1_LINE],
      ready(),
      DEFAULT_DRAFT,
      [MODEL, `  ${CYAN}How to interrupt codex${OFF}`]
    ),
    t5(
      'name-how-to-interrupt-plain',
      '[先に赤か未確認] plain conversation name How to interrupt codex is not W2 -> ready',
      [E1_LINE],
      ready(),
      DEFAULT_DRAFT,
      [MODEL, '  How to interrupt codex']
    ),
    t5(
      'w2-key-then-warning',
      '[先に赤か未確認] W2 key followed by a warning keeps running',
      [E1_LINE],
      running(),
      DEFAULT_DRAFT,
      [MODEL, `${INTERRUPT_HINT}${WARN}`]
    ),
    t5(
      'w2-spaced-key',
      '[先に赤か未確認] W2 with a bold key containing a space -> running',
      [E1_LINE],
      running(),
      DEFAULT_DRAFT,
      [MODEL, `  ${BOLD}ctrl-x ctrl-c${RESET} to interrupt`]
    ),
    t5(
      'e2-reply-with-elapsed',
      '[先に赤か未確認] E2 reply whose dim bullet carries an elapsed-looking (12s) -> ready',
      [SENT_ECHO, WORKED_FOR_TRIANGLE, `${DIM}• ${RESET}all passed (12s)`],
      ready()
    )
  );

  // Previous turn's Worked for is above the newly sent bold-dim row (one screen).
  scenes.push(
    t5(
      'previous-worked-for',
      '[先に赤か未確認] previous turn Worked for above a newly sent bold-dim row -> running',
      [E1_LINE, SENT_ECHO],
      running()
    ),
    t5(
      'sent-inherited-colour-dim',
      '[先に赤か未確認] sent row dim inheriting the previous row colour starts the turn -> running',
      [
        E1_LINE,
        `${BOLD}${GREEN}reply with a colour`,
        `${BOLD}${DIM}› ${RESET}new message`,
      ],
      running()
    ),
    t5(
      'e2-inherited-colour-dim-sent',
      '[先に赤か未確認] E2 with a dim sent row inheriting the previous row colour -> ready',
      [
        `${BOLD}${GREEN}previous row carries colour`,
        `${BOLD}${DIM}› ${RESET}New message`,
        WORKED_FOR_TRIANGLE,
        REPLY_OK,
      ],
      ready()
    ),
    t5(
      'e2-folded-sent-row',
      '[先に赤か未確認] E2 under a sent row folded onto a second row -> ready',
      [SENT_ECHO, '  and the rest of the message', '', WORKED_FOR_TRIANGLE, REPLY_OK],
      ready()
    ),
    t5(
      'sent-bold-not-dim',
      '[先に赤か未確認] sent row bold not dim starts the turn -> running',
      [E1_LINE, `${BOLD}${OFF}›${RESET} new message`],
      running()
    )
  );

  // Selection rows under E1.
  scenes.push(
    t5(
      'inverse-selection-under-e1',
      '[先に赤か未確認] inverse selection row under E1 does not cancel E1 -> ready',
      [E1_LINE, `${BOLD}\u001b[7m› Watch now${RESET}`],
      ready()
    ),
    t5(
      'coloured-selection-under-e1',
      '[先に赤か未確認] coloured selection row under E1 cancels E1 -> running',
      [E1_LINE, `${BOLD}\u001b[38;5;6m› 1. Yes, proceed (y)${RESET}`],
      running()
    )
  );

  // E3 folded at 40 / 30 / 24 columns.
  scenes.push(
    t5(
      'e3-folded-40',
      '[先に赤か未確認] interrupted row folded at 40 columns -> ready, interrupted',
      ['■ Conversation interrupted - use /', 'feedback if something went wrong'],
      ready(true)
    ),
    t5(
      'e3-folded-30',
      '[先に赤か未確認] interrupted row folded at 30 columns -> ready, interrupted',
      ['■ Conversation interrupted -', 'use /feedback if something', 'went wrong'],
      ready(true)
    ),
    t5(
      'e3-folded-24',
      '[先に赤か未確認] interrupted row folded at 24 columns -> ready, interrupted',
      ['■ Conversation', 'interrupted - use /', 'feedback if something', 'went wrong'],
      ready(true)
    )
  );

  // E3 followed by background-terminal rows, full and cut short.
  scenes.push(
    t5(
      'e3-background-full',
      '[先に赤か未確認] interrupted row with the background terminal row below -> ready, interrupted',
      [E3_LINE, `${DIM}  1 background terminal running · /ps to view · /stop to close${RESET}`],
      ready(true)
    ),
    t5(
      'e3-background-cut-24',
      '[先に赤か未確認] interrupted row with the cut background row (1 background terminal) -> ready, interrupted',
      [E3_LINE, `${DIM}  1 background terminal${RESET}`],
      ready(true)
    ),
    t5(
      'e3-background-cut-30',
      '[先に赤か未確認] interrupted row with the cut background row (1 background terminal runnin) -> ready, interrupted',
      [E3_LINE, `${DIM}  1 background terminal runnin${RESET}`],
      ready(true)
    )
  );

  // E3 with a working-shaped row below: no interruption, running.
  scenes.push(
    t5(
      'e3-then-dim-working',
      '[先に赤か未確認] interrupted row with a dim W1 row below -> running, not interrupted',
      [E3_LINE, W1_RAW_FULL],
      running()
    ),
    t5(
      'e3-then-dimless-working',
      '[先に赤か未確認] interrupted row with a non-dim working sentence below -> running, not interrupted',
      [E3_LINE, DIMLESS_WORKING],
      running()
    ),
    t5(
      'e3-then-coloured-selection',
      '[先に赤か未確認] interrupted row followed by a ›-leading coloured selection row -> running, not interrupted',
      [E3_LINE, `${BOLD}\u001b[38;5;6m› 1. Yes, proceed (y)${RESET}`],
      running()
    )
  );

  // Known limit: Context compacted has two marks below Worked for.
  scenes.push(
    t5(
      'limit-context-compacted',
      '[先に赤か未確認] 限界: Worked for -> Context compacted -> done stays running',
      [SENT_ECHO, WORKED_FOR_TRIANGLE, `${DIM}• ${RESET}Context compacted`, `${DIM}• ${RESET}done`],
      running()
    )
  );

  // /compact in progress, under E1, E2 and E4.
  const compactRow = 'Compacting context …';
  scenes.push(
    t5('compact-under-e1', '[先に赤か未確認] /compact line under E1 cancels E1 -> running', [E1_LINE, compactRow], running()),
    t5(
      'compact-under-e2',
      '[先に赤か未確認] /compact line under E2 cancels E2 -> running',
      [SENT_ECHO, WORKED_FOR_TRIANGLE, REPLY_OK, compactRow],
      running()
    ),
    t5(
      'compact-under-e4',
      '[先に赤か未確認] /compact line under E4 cancels E4 -> running',
      [E4_HEADING, E4_PATH, compactRow],
      running()
    )
  );

  // Confirmation-screen shapes under the closing rule, one line each.
  const confirmationShapes = [
    '  › pick',
    '  1. Yes',
    '  1) Yes',
    '  Continue? (y/n)',
    '  Continue? [y/n]',
    '  Press enter to continue',
    '  enter to confirm',
    '  enter to continue',
    '  enter to submit',
  ];
  for (const shape of confirmationShapes) {
    const asks = shape === '  Continue? (y/n)';
    scenes.push(
      t5(
        `confirmation|${shape.trim()}`,
        `[対照] confirmation shape under the closing rule (${shape.trim()}) -> ${asks ? 'waiting, a prompt' : 'running'}, turnActive stays false`,
        [E1_LINE],
        asks ? waitingOnQuestion(runningWithInactiveTurn()) : runningWithInactiveTurn(),
        DEFAULT_DRAFT,
        [MODEL, shape]
      )
    );
  }
  scenes.push(
    t5(
      'confirmation-none|Continue? (y/n)',
      '[先に赤か未確認] confirmation shape under the closing rule with no end evidence -> waiting, a prompt, turnActive true',
      [REPLY_OK],
      waitingOnQuestion(running()),
      DEFAULT_DRAFT,
      [MODEL, '  Continue? (y/n)']
    )
  );

  // Conversation name ending in (y/n) in the status bar.
  const namedBar = `  ${YELLOW}GPT-6.3-Astra high${OFF} · ${GREEN}~/${OFF} · ${CYAN}Continue? (y/n)${OFF}`;
  scenes.push(
    t5(
      'name-ends-yes-no',
      '[対照] status bar whose conversation name ends with (y/n) -> running, turnActive stays false, not a prompt',
      [E1_LINE],
      runningWithInactiveTurn(),
      DEFAULT_DRAFT,
      [namedBar, AGENTS]
    )
  );

  // A four-row folded footer with a two-row draft whose second row holds (y/n).
  scenes.push(
    t5(
      'folded-footer-two-row-draft',
      '[先に赤か未確認] 4 rows under the closing rule with a two-row draft holding (y/n) -> ready',
      [E1_LINE],
      ready(),
      [`${GLYPH} hello`, '  continued (y/n)'],
      footerRows('4 rows')
    )
  );

  // E2 reply and look-alikes, plus a coloured confirmation dialog under the box.
  const liveBullet = `${BOLD}${RULE_SGR}•${RESET}`;
  scenes.push(
    t5(
      'e2-cut-reconnecting',
      '[先に赤] E2 with a cut live Reconnecting... waiti… row below -> running',
      [SENT_ECHO, WORKED_FOR_TRIANGLE, `${liveBullet} Reconnecting... waiti…`],
      running()
    ),
    t5(
      'e2-cut-compacting',
      '[先に赤] E2 with a cut live Compacting context (1… row below -> running',
      [SENT_ECHO, WORKED_FOR_TRIANGLE, `${liveBullet} Compacting context (1…`],
      running()
    ),
    t5(
      'e2-no-reply',
      '[対照] E2 with Worked for and no reply yet -> running',
      [SENT_ECHO, WORKED_FOR_TRIANGLE],
      running()
    ),
    t5(
      'e2-triangle-not-dim',
      '[対照] E2 with a non-dim ▸ Worked for 3s row -> running',
      [SENT_ECHO, '▸ Worked for 3s', REPLY_OK],
      running()
    ),
    t5(
      'e2-row-between',
      '[対照] E2 with a row between the sent row and ▸ Worked for -> running',
      [SENT_ECHO, `${DIM}• ${RESET}Ran ls`, WORKED_FOR_TRIANGLE, REPLY_OK],
      running()
    ),
    t5(
      'e2-other-mark',
      '[対照] E2 with one non-bullet-space mark as the reply -> running',
      [SENT_ECHO, WORKED_FOR_TRIANGLE, `${DIM}✗ failed${RESET}`],
      running()
    ),
    t5(
      'coloured-dialog-under-box',
      '[対照] coloured confirmation dialog under the closing rule with E1 -> running, turnActive stays false',
      [E1_LINE],
      runningWithInactiveTurn(),
      DEFAULT_DRAFT,
      [MODEL, `${BOLD}\u001b[36m› 1. Yes, proceed (y)${RESET}`, '  2. No']
    ),
    t5(
      'e3-then-cut-working-no-mark',
      '[対照] E3 followed by a cut working-shaped row without a mark -> running',
      [E3_LINE, 'Working (1…'],
      running()
    ),
    t5(
      'confirmation-press-enter-to-view',
      '[対照] Press enter to view under the closing rule with E1 -> running, turnActive stays false',
      [E1_LINE],
      runningWithInactiveTurn(),
      DEFAULT_DRAFT,
      [MODEL, '  Press enter to view']
    ),
    t5(
      'e2-then-inverse-working',
      '[対照] E2 followed by an inverse › Working (3s) row -> running',
      [SENT_ECHO, WORKED_FOR_TRIANGLE, REPLY_OK, `${BOLD}\u001b[7m› Working (3s)${RESET}`],
      running()
    ),
    withoutColouredRules(
      t5(
        'plain-rules-e1',
        '[対照] E1 above a box whose rules have no colour or dim -> running, turnActive stays false',
        [E1_LINE],
        runningWithInactiveTurn()
      )
    ),
    withoutColouredRules(
      t5(
        'plain-rules-no-evidence',
        '[対照] no end evidence above a box whose rules have no colour or dim -> running, turnActive stays false',
        [SENT_ECHO, WORKED_FOR_TRIANGLE],
        runningWithInactiveTurn()
      )
    )
  );

  // Five footer rows.
  scenes.push(
    t5(
      'footer-5-e1',
      '[先に赤か未確認] footer 5 rows with E1 -> ready',
      [E1_LINE],
      ready(),
      DEFAULT_DRAFT,
      footerRows('5 rows')
    ),
    t5(
      'footer-5-none',
      '[先に赤か未確認] footer 5 rows with no evidence -> running',
      [REPLY_OK],
      running(),
      DEFAULT_DRAFT,
      footerRows('5 rows')
    ),
    t5(
      'stale-box-plain-dialog-indented',
      '[対照] stale box with an indented plain › 1. under the status bar -> waiting/prompt_detected',
      [E1_LINE],
      {
        status: WAITING_PROMPT,
        activePrompt: true,
        turnActive: false,
        interrupted: false,
        atBottom: false,
        dialog: null,
      },
      DEFAULT_DRAFT,
      [MODEL, '  › 1. Yes, proceed (y)', '  2. No']
    ),
    t5(
      'stale-box-plain-dialog-column0',
      '[対照] stale box with a column-0 plain › 1. under the status bar -> waiting/prompt_detected',
      [E1_LINE],
      {
        status: WAITING_PROMPT,
        activePrompt: true,
        turnActive: false,
        interrupted: false,
        atBottom: false,
        dialog: null,
      },
      DEFAULT_DRAFT,
      [MODEL, '› 1. Yes, proceed (y)', '  2. No']
    )
  );

  return scenes;
}

export const T5_SCENES: T5Scene[] = buildT5Scenes();
export const T5_NEUTRAL = T5_SCENES.find((scene) => scene.key === 'e1-baseline') as T5Scene;
export function expectedT5(row: Record<string, unknown>): CoreReading {
  return (row.scene as T5Scene).expected;
}
export const T5_ALIKE = alikeEntries(
  T5_SCENES,
  [
    'turnTop-after-w1-sent',
    'turnTop-after-w1-heading',
    'e2-inherited-colour-dim-sent',
    'e2-folded-sent-row',
    'name-how-to-interrupt-coloured',
    'name-how-to-interrupt-plain',
    'e2-reply-with-elapsed',
    'inverse-selection-under-e1',
    'folded-footer-two-row-draft',
    'footer-5-e1',
  ],
  'T5_ALIKE',
  'reads the same as the neutral E1 screen (ready, not interrupted)'
);

// ---------------------------------------------------------------------------
// T6 — unchanged readings: ANSI-stripped 45 captures and the old screens
// ---------------------------------------------------------------------------

export interface T6Screen {
  key: string;
  label: string;
  kind: 'stripped' | 'old';
  source: string;
  expected: T6Reading;
}

const OLD_ROOT = path.resolve(__dirname, '../../../fixtures');

function strippedScreen(name: string, status: string, atBottom: boolean, turnActive: boolean): T6Screen {
  return {
    key: `stripped|${name}`,
    label: `[対照] stripped ${name}`,
    kind: 'stripped',
    source: name,
    expected: {
      status,
      activePrompt: false,
      atBottom,
      interrupted: false,
      turnActive,
      dialog: null,
      lifecycle: null,
    },
  };
}

function oldScreen(
  source: string,
  status: string,
  activePrompt: boolean,
  atBottom: boolean,
  interrupted: boolean,
  turnActive: boolean,
  dialog: string | null,
  lifecycle: string | null
): T6Screen {
  return {
    key: `old|${source}`,
    label: `[対照] old ${source}`,
    kind: 'old',
    source,
    expected: { status, activePrompt, atBottom, interrupted, turnActive, dialog, lifecycle },
  };
}

const STRIPPED_STATUS: Record<string, string> = {
  '27-w24-idle-after-interrupt': READY,
  '51-nobar-idle': READY,
  '53-nobar-typed-option': READY,
  '54-nobar-typed-both': READY,
  '60-w40-noanim-nopath-warn-working': READY,
  '61-w40-noanim-warn-queue6': READY,
  '62-w40-noanim-warn-interrupt': READY,
};

const STRIPPED_TURN_ACTIVE = new Set([
  '11-working-early',
  '11b-working-tool',
  '12-working-queue-draft',
  '12b-working-draft-blank2',
  '13-working-queue4-tab',
  '13b-working-queue',
  '14-working-queue3-steer1',
  '17-idle-quoted-status',
  '21-w40-working',
  '22-w40-working-queue3',
  '30-noanim-working',
  '31-noanim-working-queue3',
  '40-reorder-working',
  '50-nobar-working',
  '60-w40-noanim-nopath-warn-working',
]);

const T6_STRIPPED: T6Screen[] = CAPTURES.map((name) =>
  strippedScreen(
    name,
    STRIPPED_STATUS[name] ?? RUNNING,
    name === '54-nobar-typed-both',
    STRIPPED_TURN_ACTIVE.has(name)
  )
);

const OLD_SCREENS: T6Screen[] = [
  oldScreen('codex-mid-turn-3337/codex-0.160.0-interrupted-idle.txt', READY, false, true, true, false, null, null),
  oldScreen('codex-mid-turn-3337/codex-0.160.0-reconnecting-bullet.txt', RUNNING, false, true, false, true, null, null),
  oldScreen('codex-mid-turn-3337/codex-0.160.0-reconnecting-hollow.txt', RUNNING, false, true, false, true, null, null),
  oldScreen('codex-mid-turn-3337/codex-0.160.0-working-bullet.txt', RUNNING, false, true, false, true, null, null),
  oldScreen('codex-mid-turn-3337/codex-0.160.0-working-hollow.txt', RUNNING, false, true, false, true, null, null),
  oldScreen('startup-screen-3293/codex-0.160.0-boot-idle.txt', READY, false, true, false, false, null, null),
  oldScreen('startup-screen-3293/codex-0.160.0-boot-typed.txt', READY, false, true, false, false, null, null),
  oldScreen('startup-screen-3293/codex-0.160.0-dialog-trust.txt', WAITING_PROMPT, true, false, false, false, 'trust', 'trust'),
  oldScreen('startup-screen-3293/codex-0.160.0-first-turn-interrupted.txt', READY, false, true, true, false, null, null),
  oldScreen('startup-screen-3293/codex-0.160.0-first-turn-reply.txt', READY, false, true, false, false, null, null),
  oldScreen('startup-screen-3293/codex-0.160.0-overflow-interrupted.txt', READY, false, true, true, false, null, null),
  oldScreen('codex-live-2310/dialog-experimental-toggles.txt', WAITING_SELECTION, false, false, false, false, null, null),
  oldScreen('codex-live-2310/dialog-keymap-editor.txt', WAITING_SELECTION, false, false, false, false, null, null),
  oldScreen('codex-live-2310/dialog-permissions-picker.txt', WAITING_SELECTION, false, false, false, false, null, null),
  oldScreen('codex-live-2310/dialog-trust-directory.txt', WAITING_PROMPT, true, false, false, false, 'trust', 'trust'),
  oldScreen('codex-live-2310/idle-composer.txt', READY, false, true, false, false, null, null),
  oldScreen('codex-live-2310/saturated-idle-tail.txt', READY, false, true, false, false, null, null),
  oldScreen('codex-live-2310/steer-queued-running.txt', READY, false, true, false, true, null, null),
  oldScreen('codex-live-2310/turn-running.txt', RUNNING, false, true, false, true, null, null),
  oldScreen('codex-live-2310/turn-submitted-no-status.txt', READY, false, true, false, false, null, null),
  oldScreen('codex-dialogs-0157/approval.txt', WAITING_PROMPT, true, false, false, false, null, null),
  oldScreen('codex-dialogs-0157/idle.txt', READY, false, true, false, false, null, null),
  oldScreen('codex-dialogs-0157/model-picker-digit.txt', WAITING_SELECTION, false, false, false, false, null, null),
  oldScreen('codex-dialogs-0157/model-picker-effort.txt', WAITING_SELECTION, false, false, false, false, null, null),
  oldScreen('codex-dialogs-0157/model-picker.txt', WAITING_SELECTION, false, false, false, false, null, null),
  oldScreen('codex-dialogs-0157/quoted-approval-idle.txt', READY, false, true, false, false, null, null),
  oldScreen('codex-dialogs-0157/running.txt', RUNNING, false, true, false, true, null, null),
  oldScreen('codex-dialogs-0157/trust.txt', WAITING_PROMPT, true, false, false, false, 'trust', 'trust'),
];

export const T6_SCREENS: T6Screen[] = [...T6_STRIPPED, ...OLD_SCREENS];
export const T6_NEUTRAL = T6_SCREENS[0];

export function frameOfT6Old(source: string): string {
  return readFileSync(path.join(OLD_ROOT, source), 'utf8');
}

export function expectedT6(row: Record<string, unknown>): T6Reading {
  return (row.screen as T6Screen).expected;
}

export const T6_ALIKE = alikeEntries(
  T6_SCREENS,
  [
    'stripped|01-composer-empty',
    'stripped|02-composer-1line',
    'stripped|03-composer-2line',
    'stripped|04-slash-popup',
    'stripped|05-idle-after-turn',
    'stripped|06-idle-1line',
    'stripped|07-idle-2line',
    'stripped|08-paste-small',
    'stripped|09-paste-large',
    'stripped|10-wrap',
    'stripped|15-interrupt-0.3s',
    'stripped|15-interrupt-1st-esc',
    'stripped|16-interrupt-after-queue',
    'stripped|16b-interrupt-empty-composer',
    'stripped|20-w40-idle',
    'stripped|23-w40-interrupt-queue',
    'stripped|24-w40-interrupt-empty',
    'stripped|25-w40-draft-wrap',
    'stripped|26-w30-idle-after-interrupt',
    'stripped|32-noanim-interrupt',
    'stripped|41-reorder-idle',
    'stripped|42-reorder-draft',
    'stripped|52-nobar-typed-bar',
  ],
  'T6_ALIKE',
  'the record gives the same reading as the neutral screen; nothing moved'
);

// ---------------------------------------------------------------------------
// Logging test material (distinct line text between screens on purpose).
// The key normalizes elapsed time, so these differ by words, not by seconds.
// ---------------------------------------------------------------------------

export const LOG_FRAMES = {
  nonDim: fullFrame([DIMLESS_LOG_ROW], DEFAULT_DRAFT, DEFAULT_FOOTER),
  dim: fullFrame([W1_LOG_ROW], DEFAULT_DRAFT, DEFAULT_FOOTER),
  draft: fullFrame(
    [REPLY_OK],
    [`${GLYPH} x`, '  • Working on the draft log row (59s • esc to interrupt)'],
    DEFAULT_FOOTER
  ),
};

export const LOG_THINKING_FRAMES: readonly string[] = ['3s', '4s', '1m 5s'].map((elapsed) =>
  fullFrame(
    [`${BOLD}${RULE_SGR}•${RESET} Thinking about the log rows (${elapsed} • esc to interrupt)`],
    DEFAULT_DRAFT,
    DEFAULT_FOOTER
  )
);

export function logCapFrame(index: number): string {
  return fullFrame([workingRowWithoutDim(index)], DEFAULT_DRAFT, DEFAULT_FOOTER);
}

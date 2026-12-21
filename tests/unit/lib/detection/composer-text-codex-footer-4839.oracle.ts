/**
 * Frames and expectations for a codex composer whose footer wrapped to four rows
 * or more (Issue #4839 PR-1). Imports nothing from `src/`.
 *
 * Three sets:
 *  - {@link CAPTURES}: the 45 screens of codex-cli 0.179.0. What the composer holds and
 *    which rows it takes were read off the screens by eye.
 *  - {@link FOOTERS} x {@link CONTENTS}: composed frames. The expectation is the rows
 *    that were put in, never a reading of the frame.
 *  - {@link STATE_BEFORE} and the `status` of the captures: what the code BEFORE the fix
 *    (develop 544060c49) answered, written out. A record, not a claim that it is right:
 *    `running` on an idle screen is the rest of #4839, for the later PRs.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

const FIXTURES = path.resolve(__dirname, '../../../fixtures/codex-composer-footer-4839');
export const captureOf = (name: string): string => readFileSync(path.join(FIXTURES, `${name}.ansi`), 'utf8');

export interface Reading {
  state: 'content' | 'ghost' | 'empty' | 'no_composer';
  text: string;
}

/** What the state side answers on one frame. */
export interface StateReading {
  /** `status/reason`. */
  status: string;
  activePrompt: boolean;
  dialog: string | null;
  lifecycle: string | null;
  interrupted: boolean;
  turnActive: boolean;
}

/** Every reader the send goes through, on one frame. */
export interface SendReading {
  extract: Reading;
  live: Reading;
  clear: Reading;
  /** The composer's first and last row and its closing rule, 0-based; null: no box. */
  box: { first: number; last: number; closing: number } | null;
  /** Clearing before a send: did it end empty, and the keys it pressed (`U` C-u, `B` BSpace). */
  clearing: { cleared: boolean; keys: string };
  /** After typing, before Enter. The body is what the composer holds, or one that is not there. */
  landed: string;
  whole: boolean;
  /** After Enter: `state/rule` of the submit check, asked with the same body. */
  enter: string;
}

/** The body asked for when the composer holds none. */
export const ABSENT_BODY = 'a body that is not on the screen';
const REFUSED = 'U'.repeat(12);

/** What the send readers answer when the box is confirmed and holds `reading`. */
function confirmed(reading: Reading, first: number, last: number): SendReading {
  const held = reading.state === 'content';
  const token = /^\[Pasted Content \d+ chars\]$/.test(reading.text);
  return {
    extract: reading,
    live: reading,
    clear: reading,
    box: { first, last, closing: last + 1 },
    clearing: held ? { cleared: false, keys: token ? 'B'.repeat(12) : REFUSED } : { cleared: true, keys: '' },
    landed: held ? 'landed' : 'unseen',
    whole: held && !token,
    enter: held ? (token ? 'pending/C' : 'pending/D') : reading.state === 'ghost' ? 'submitted/F' : 'submitted/B-empty',
  };
}

// ---------------------------------------------------------------------------
// The captures
// ---------------------------------------------------------------------------

const GHOST: Reading = { state: 'ghost', text: '' };
const typed = (...rows: string[]): Reading => ({ state: 'content', text: rows.join('\n') });
const wraps = (count: number): string => Array.from({ length: count }, () => 'wrap').join(' ');

const RUNNING = 'running/thinking_indicator';
const READY = 'ready/input_prompt';

/** name: [the `›` row, the composer's last row, what it holds, status before the fix, turnActive before the fix]. */
const CAPTURE_ROWS: Record<string, [number, number, Reading, string, boolean]> = {
  '00-startup-recap': [57, 57, GHOST, RUNNING, false],
  '01-composer-empty': [57, 57, GHOST, RUNNING, false],
  '02-composer-1line': [57, 57, typed('hello one line'), RUNNING, false],
  '03-composer-2line': [56, 57, typed('hello one line', 'second line here'), RUNNING, false],
  '04-slash-popup': [57, 57, typed('/quit'), RUNNING, false],
  '05-idle-after-turn': [62, 62, GHOST, RUNNING, false],
  '06-idle-1line': [62, 62, typed('hello one line'), RUNNING, false],
  '07-idle-2line': [61, 62, typed('hello one line', 'second line here'), RUNNING, false],
  '08-paste-small': [58, 62, typed('pasted line 1', '', '', 'pasted line 4', '  indented 5'), READY, false],
  '09-paste-large': [62, 62, typed('[Pasted Content 1590 chars]'), RUNNING, false],
  '10-wrap': [61, 62, typed(wraps(39), wraps(21)), RUNNING, false],
  '11-working-early': [62, 62, GHOST, RUNNING, true],
  '11b-working-tool': [62, 62, GHOST, RUNNING, true],
  '12-working-queue-draft': [62, 62, typed('draft while working'), RUNNING, true],
  '12b-working-draft-blank2': [59, 62, typed('one line draft', '', '', 'after two blanks'), RUNNING, true],
  '13-working-queue4-tab': [62, 62, GHOST, RUNNING, true],
  '13b-working-queue': [62, 62, GHOST, RUNNING, true],
  '14-working-queue3-steer1': [62, 62, GHOST, RUNNING, true],
  '15-interrupt-0.3s': [62, 62, GHOST, RUNNING, false],
  '15-interrupt-1st-esc': [
    60, 62, typed('Queued note 2, reply ok', 'Queued note 3, reply ok', 'Queued note 4, reply ok'), RUNNING, false,
  ],
  '16-interrupt-after-queue': [
    60, 62, typed('Queued note 2, reply ok', 'Queued note 3, reply ok', 'Queued note 4, reply ok'), RUNNING, false,
  ],
  '16b-interrupt-empty-composer': [62, 62, GHOST, RUNNING, false],
  '17-idle-quoted-status': [62, 62, GHOST, RUNNING, true],
  '20-w40-idle': [70, 70, GHOST, RUNNING, false],
  '21-w40-working': [70, 70, GHOST, RUNNING, true],
  '22-w40-working-queue3': [70, 70, GHOST, RUNNING, true],
  '23-w40-interrupt-queue': [
    68, 70, typed('Queued note 1, reply ok', 'Queued note 2, reply ok', 'Queued note 3, reply ok'), RUNNING, false,
  ],
  '24-w40-interrupt-empty': [70, 70, GHOST, RUNNING, false],
  '25-w40-draft-wrap': [69, 70, typed('a draft that wraps at forty columns', 'ok'), RUNNING, false],
  // The two screens with four rows under the closing rule: refused before the fix.
  '26-w30-idle-after-interrupt': [69, 69, GHOST, RUNNING, false],
  '27-w24-idle-after-interrupt': [69, 69, GHOST, READY, false],
  '30-noanim-working': [56, 56, GHOST, RUNNING, true],
  '31-noanim-working-queue3': [56, 56, GHOST, RUNNING, true],
  '32-noanim-interrupt': [56, 56, GHOST, RUNNING, false],
  '40-reorder-working': [67, 67, GHOST, RUNNING, true],
  '41-reorder-idle': [67, 67, GHOST, RUNNING, false],
  '42-reorder-draft': [67, 67, typed('a draft'), RUNNING, false],
  '50-nobar-working': [76, 76, GHOST, RUNNING, true],
  '51-nobar-idle': [76, 76, GHOST, READY, false],
  '52-nobar-typed-bar': [76, 76, typed('  gpt-5 default · ~/repo'), RUNNING, false],
  '53-nobar-typed-option': [76, 76, typed('  › 1. Yes, proceed (y)'), READY, false],
  '54-nobar-typed-both': [74, 76, typed('x', '  gpt-5 default · ~/repo', '  › 1. Yes, proceed (y)'), READY, false],
  '60-w40-noanim-nopath-warn-working': [55, 55, GHOST, READY, true],
  '61-w40-noanim-warn-queue6': [55, 55, GHOST, READY, false],
  '62-w40-noanim-warn-interrupt': [55, 55, GHOST, READY, false],
};
export const CAPTURES = Object.keys(CAPTURE_ROWS);
export const captureBody = (name: string): string =>
  name === '09-paste-large' ? 'x'.repeat(1590) : CAPTURE_ROWS[name][2].text || ABSENT_BODY;

/** The working row is among the last twelve rows, so the submit check reads "generating". */
const GENERATING_IN_REACH = [
  '11-working-early',
  '11b-working-tool',
  '12b-working-draft-blank2',
  '21-w40-working',
  '40-reorder-working',
  '50-nobar-working',
];

export interface CaptureReading extends SendReading {
  state: StateReading;
}
export function expectedCapture(row: Record<string, unknown>): CaptureReading {
  const [first, last, reading, status, turnActive] = CAPTURE_ROWS[row.capture as string];
  return {
    ...confirmed(reading, first, last),
    ...(GENERATING_IN_REACH.includes(row.capture as string) ? { enter: 'submitted/A' } : {}),
    state: { status, activePrompt: false, dialog: null, lifecycle: null, interrupted: false, turnActive },
  };
}

// ---------------------------------------------------------------------------
// Composed frames: what is under the closing rule
// ---------------------------------------------------------------------------

const RULE_SGR = '\u001b[38;2;128;128;128m';
const YELLOW = '\u001b[38;2;246;226;183m';
const GREEN = '\u001b[38;2;171;223;167m';
const CYAN = '\u001b[38;2;137;220;235m';
const DIM = '\u001b[2m';
const OFF = '\u001b[39m';
const RESET = '\u001b[0m';
const DASHES = '─'.repeat(30);
const RULE = `${RULE_SGR}${DASHES}`;
const G = '\u001b[1m\u001b[39m›\u001b[0m';

/** A footer row as drawn, and the text it leaves when it is read as typed (no dim, gutter off). */
type Row = [raw: string, text: string];

// The status bar as captures 26 and 27 draw it: the first row takes the rule's colour off.
const MODEL: Row = [`${OFF}  ${YELLOW}GPT-6.3-Astra high${OFF} · ${GREEN}~/${OFF}`, 'GPT-6.3-Astra high · ~/'];
const FOLDER: Row = [`  ${GREEN}codex-probe-0.179.0/repo${OFF} ·`, 'codex-probe-0.179.0/repo ·'];
const TITLE: Row = [`  ${CYAN}Run sleep command${OFF}`, 'Run sleep command'];
const TITLE_2: Row = [`  ${CYAN}and one more row${OFF}`, 'and one more row'];
const AGENTS: Row = ['  \u001b[1m←\u001b[0m for agents', '← for agents'];
const INTERRUPT: Row = ['  \u001b[1mesc\u001b[0m to interrupt', 'esc to interrupt'];
const BLANK: Row = ['', ''];
const bold = (key: string, does: string): Row => [`  \u001b[1m${key}\u001b[0m ${does}`, `${key} ${does}`];
const plain = (text: string): Row => [`  ${text}`, text];
const inked = (text: string): Row => [`  ${YELLOW}${text}${OFF}`, text];
const range = (count: number): Row[] => Array.from({ length: count }, (_, i) => inked(`part ${i + 1}`));

interface Footer {
  rows: Row[];
  /** Whether the box is confirmed. */
  box: boolean;
  /** Blank pane rows under the footer. */
  padding?: number;
  /** A live `›` row in the footer: the clear reads down from it. */
  glyphAt?: number;
  /** A `›` row that is not a live one: the check around Enter takes it for the input line. */
  glyphDrawn?: true;
}
const ok = (rows: Row[], over: Partial<Footer> = {}): Footer => ({ rows, box: true, ...over });
const no = (rows: Row[], over: Partial<Footer> = {}): Footer => ({ rows, box: false, ...over });
/** Four rows, three of them footer rows. */
const oneBad = (bad: Row): Footer => no([MODEL, FOLDER, bad, AGENTS]);
const lastBad = (bad: Row): Footer => no([MODEL, FOLDER, TITLE, bad]);
/** Colours with a part missing or out of range, and a sequence with no end. The text is `Approve`. */
const SHORT_RGB: Row = ['  \u001b[38;2;246;226mApprove\u001b[39m', 'Approve'];
const SHORT_256: Row = ['  \u001b[38;5mApprove\u001b[39m', 'Approve'];
const WIDE_256: Row = ['  \u001b[38;5;300mApprove\u001b[39m', 'Approve'];
const SHORT_BACKGROUND: Row = [`  ${YELLOW}\u001b[48;2;1mApprove\u001b[39m`, 'Approve'];
const CUT_CSI: Row = [`  ${YELLOW}Approve\u001b[38;2;1`, 'Approve'];
/** U+1D424, one character and two UTF-16 units. */
const wide = (count: number): string => '\u{1D424}'.repeat(count);

/** Key hints with the rule's colour taken off, for the row right under it. */
const HINTS_FIRST: Row = [`${OFF}${AGENTS[0]}`, AGENTS[1]];
const dim = (text: string): Row => [`  ${DIM}${text}${RESET}`, ''];

export const FOOTERS = {
  // Up to three rows: confirmed whatever they say, as before the fix (1a-1).
  '0 rows': ok([]),
  '1 row, footer': ok([MODEL]),
  '1 row, not footer': ok([[`${OFF}  Approve this change?`, 'Approve this change?']]),
  '2 rows, footer': ok([MODEL, AGENTS]),
  '2 rows, not footer': ok([[`${OFF}  Continue? (y/n)`, 'Continue? (y/n)'], AGENTS]),
  '3 rows, footer': ok([MODEL, FOLDER, AGENTS]),
  '3 rows, not footer': ok([MODEL, plain('Approve this change?'), plain('Continue? (y/n)')]),
  '3 rows, key hints first': ok([HINTS_FIRST, MODEL, FOLDER]),
  '3 rows, blank between': no([MODEL, BLANK, AGENTS]),

  // Four rows or more, every one a footer row (1a-2).
  '4 rows, footer': ok([MODEL, FOLDER, TITLE, AGENTS]),
  '5 rows, footer': ok([MODEL, FOLDER, TITLE, TITLE_2, AGENTS]),
  '4 rows, footer, blank pane rows under it': ok([MODEL, FOLDER, TITLE, AGENTS], { padding: 9 }),
  '4 rows, footer, working': ok([MODEL, FOLDER, TITLE, INTERRUPT]),
  '4 rows, a colour carried over the row end': ok([
    [`${OFF}  ${YELLOW}GPT-6.3-Astra high${OFF} ·`, 'GPT-6.3-Astra high ·'],
    [`  ${GREEN}~/codex-probe-0.179.0/`, '~/codex-probe-0.179.0/'],
    [`  repo${OFF} · ${CYAN}Run sleep…${OFF}`, 'repo · Run sleep…'],
    AGENTS,
  ]),
  '4 rows, a coloured row, then key hints alone': ok([MODEL, AGENTS, INTERRUPT, bold('tab', 'to queue')]),
  '6 rows, every key hint': ok([
    MODEL,
    [`  \u001b[1m←\u001b[0m for agents · \u001b[1m?\u001b[0m for shortcuts`, '← for agents · ? for shortcuts'],
    INTERRUPT,
    bold('esc', 'twice to interrupt'),
    bold('tab', 'to queue'),
    bold('tab', 'to queue message'),
  ]),
  '4 rows, a key of 12 characters': ok([MODEL, FOLDER, TITLE, bold('ctrl+shift+x', 'to interrupt')]),
  '4 rows, a key of 12 characters outside the BMP': ok([MODEL, FOLDER, TITLE, bold(wide(12), 'to interrupt')]),
  '4 rows, every whole form of colour': ok([
    ['\u001b[39m  \u001b[33mGPT-6.3\u001b[39m · \u001b[96mhigh\u001b[39m', 'GPT-6.3 · high'],
    ['  \u001b[38;5;246mrepo\u001b[39m', 'repo'],
    [`  \u001b[1;38;2;0;255;7;48;5;0mRun\u001b[22;39;49m \u001b[48;2;1;2;3;36msleep\u001b[0m`, 'Run sleep'],
    AGENTS,
  ]),
  // The limit of the rule: text that looks like a question, but coloured throughout.
  '4 rows, 限界: Approve? · esc to interrupt, all coloured': ok([
    MODEL,
    FOLDER,
    [`  ${YELLOW}Approve?${OFF} · ${GREEN}esc to interrupt${OFF}`, 'Approve? · esc to interrupt'],
    AGENTS,
  ]),

  // Four rows or more, one of them not a footer row (1a-3).
  '4 rows, default colour: Approve this change?': oneBad(plain('Approve this change?')),
  '4 rows, default colour: Continue? (y/n)': oneBad(plain('Continue? (y/n)')),
  '4 rows, default colour: or esc to interrupt': oneBad(plain('or esc to interrupt')),
  '4 rows, default colour: Approve? · esc to interrupt': oneBad(plain('Approve? · esc to interrupt')),
  '4 rows, default colour: esc to interrupt now': oneBad(plain('esc to interrupt now')),
  '4 rows, dim: Press enter to continue': oneBad([`  ${DIM}Press enter to continue${RESET}`, '']),
  '4 rows, dim and coloured: Press enter to continue': oneBad([`  ${DIM}${YELLOW}Press enter to continue${RESET}`, '']),
  '4 rows, coloured and default colour mixed': oneBad([`  ${YELLOW}Approve${OFF} this change?`, 'Approve this change?']),
  "4 rows, the rule's colour carried into the first": no([['  Approve this change?', 'Approve this change?'], [`${OFF}${FOLDER[0]}`, FOLDER[1]], TITLE, AGENTS]),
  "4 rows, the rule's own colour set again": oneBad([`  ${RULE_SGR}Approve this change?${OFF}`, 'Approve this change?']),
  '4 rows, coloured, indented by one': oneBad([` ${YELLOW}Approve this change?${OFF}`, 'Approve this change?']),
  '4 rows, coloured, column 0': oneBad([`${YELLOW}Approve this change?${OFF}`, 'Approve this change?']),
  '4 rows, a key with a blank in it': oneBad(plain('page down to interrupt')),
  '4 rows, a key of 13 characters': oneBad(plain('ctrl+shift+xy to interrupt')),
  '4 rows, a row of only ·': oneBad(plain('·')),
  '4 rows, the first is not footer': no([[`${OFF}  Approve this change?`, 'Approve this change?'], FOLDER, TITLE, AGENTS]),
  '4 rows, the last is not footer': no([MODEL, FOLDER, TITLE, plain('Continue? (y/n)')]),
  '4 rows, none is footer': no([
    [`${OFF}  Approve this change?`, 'Approve this change?'], plain('It edits one file'), plain('Continue? (y/n)'), plain('Waiting'),
  ]),
  '5 rows, one is not footer': no([MODEL, FOLDER, TITLE, plain('Continue? (y/n)'), AGENTS]),
  '4 rows, footer, blank between': no([MODEL, FOLDER, BLANK, TITLE, AGENTS]),
  // Without the `›` rule the row is a key hint (`<key> for agents`).
  '4 rows, footer, a › row between': no([MODEL, FOLDER, [`${G} for agents`, 'for agents'], AGENTS], { glyphAt: 2 }),
  // The echo of a sent message is a dim `›`; not a live row, and `› to interrupt` is a key hint by its text.
  '4 rows, footer, a dim › row between': no(
    [MODEL, FOLDER, ['\u001b[1;2m› \u001b[0mto interrupt', 'to interrupt'], AGENTS],
    { glyphDrawn: true }
  ),
  '4 rows, footer, an indented › row between': no([MODEL, FOLDER, plain('› to interrupt'), AGENTS], { glyphDrawn: true }),
  '4 rows, a key of 13 characters outside the BMP': oneBad(bold(wide(13), 'to interrupt')),
  '4 rows, RGB with a part missing': oneBad(SHORT_RGB),
  '4 rows, RGB with a part missing, last row': lastBad(SHORT_RGB),
  '4 rows, 256 colours without the number': oneBad(SHORT_256),
  '4 rows, 256 colours without the number, last row': lastBad(SHORT_256),
  '4 rows, 256 colours out of range': oneBad(WIDE_256),
  '4 rows, a background with a part missing': oneBad(SHORT_BACKGROUND),
  '4 rows, a sequence with no end': oneBad(CUT_CSI),
  '4 rows, a sequence with no end, last row': lastBad(CUT_CSI),

  // The row right under the rule is a coloured one, or the box is not confirmed (1a-2, 2026-12-21).
  '4 rows, footer, key hints first': no([HINTS_FIRST, MODEL, FOLDER, TITLE]),
  '4 rows, key hints alone': no([HINTS_FIRST, INTERRUPT, bold('tab', 'to queue'), bold('?', 'for shortcuts')]),
  // 限界: a status bar without its colours (the pane lost the focus, colours turned off).
  '4 rows, 限界: the status bar all dim': no([
    [`${OFF}  ${DIM}GPT-6.3-Astra high · ~/${RESET}`, ''], dim('codex-probe-0.179.0/repo ·'), dim('Run sleep command'), AGENTS,
  ]),

  // No upper limit: every row a footer row, the first of them coloured, is enough.
  '40 rows, footer': ok([[`${OFF}  ${YELLOW}part 0${OFF}`, 'part 0'], ...range(39)]),
  '41 rows, footer': ok([[`${OFF}  ${YELLOW}part 0${OFF}`, 'part 0'], ...range(40)]),
  '2000 rows, footer': ok([[`${OFF}  ${YELLOW}part 0${OFF}`, 'part 0'], ...range(1999)]),
} satisfies Record<string, Footer>;
export type FooterId = keyof typeof FOOTERS;
export const FOOTER_IDS = Object.keys(FOOTERS) as FooterId[];
const footerOf = (id: FooterId): Footer => FOOTERS[id];
export const NEUTRAL_FOOTER: FooterId = '4 rows, footer';
/** The footers under which the box is confirmed: all of them read as the neutral one. */
export const CONFIRMED_FOOTERS = FOOTER_IDS.filter((id) => footerOf(id).box && id !== NEUTRAL_FOOTER);

// ---------------------------------------------------------------------------
// Composed frames: what the composer holds
// ---------------------------------------------------------------------------

interface Content {
  rows: string[];
  /** The typed text of each row. */
  typed: string[];
  blank?: 'ghost' | 'empty';
}
const draft = (...rows: string[]): Content => ({
  rows: rows.map((row, i) => (i === 0 ? `${G} ${row}` : row === '' ? '' : `  ${row}`)),
  typed: rows,
});
const tall = Array.from({ length: 14 }, (_, i) => `line ${i}`);

/** Twenty drafts; the later ones hold wording a dialog or a working codex shows. */
export const CONTENTS = {
  placeholder: { rows: [`${G} ${DIM}Ask Codex to do anything${RESET}`], typed: [''], blank: 'ghost' },
  bare: { rows: [G], typed: [''], blank: 'empty' },
  'one line': draft('hello world'),
  'two lines': draft('hello', 'second line'),
  'one blank row': draft('hello', '', 'after one blank'),
  'two blank rows': draft('hello', '', '', 'after two blanks'),
  'tall, two blank rows': draft('one', ...tall, '', '', 'the tail'),
  'press enter to continue': draft('hello', 'Press enter to continue'),
  'press enter to confirm': draft('hello', 'Press enter to confirm or esc to cancel'),
  'two blank rows, press enter': draft('hello', '', '', 'Press enter to continue'),
  '(y/n)': draft('hello', 'Continue? (y/n)'),
  'numbered options': draft('pick one?', '1. Yes', '2. No'),
  'a › option': draft('pick', '› 1. Yes, proceed (y)', '  2. No'),
  'a whole approval': draft('Would you like to run this?', '1. Yes', '2. No', 'Press enter to confirm or esc to cancel'),
  trust: draft('x', 'Do you trust the files in this folder?'),
  update: draft('x', 'Update now', 'Skip until next version'),
  'hooks review': draft('x', 'Press t to trust all; enter to review hooks; esc to close'),
  pager: draft('x', 'q to quit   esc to edit prev'),
  'a working row': draft('x', '• Working (3s • esc to interrupt)'),
  'an interrupted row': draft('x', '■ Conversation interrupted'),
} satisfies Record<string, Content>;
export type ContentId = keyof typeof CONTENTS;
export const CONTENT_IDS = Object.keys(CONTENTS) as ContentId[];
const contentOf = (id: ContentId): Content => CONTENTS[id];
/** The contents crossed with every footer. The rest are crossed in the state table. */
export const SEND_CONTENTS: ContentId[] = [
  'placeholder',
  'bare',
  'one line',
  'two lines',
  'two blank rows',
  'numbered options',
  'press enter to continue',
];
export const bodyOf = (id: ContentId): string => contentOf(id).typed.join('\n') || ABSENT_BODY;

// ---------------------------------------------------------------------------
// Composed frames: what is above, and the frame
// ---------------------------------------------------------------------------

export const ABOVE = {
  idle: ['\u001b[2m• \u001b[0mreply', ''],
  working: [
    '\u001b[1m\u001b[38;2;200;200;200m•\u001b[0m \u001b[2mWorking\u001b[0m \u001b[2m(7s • \u001b[0;1mesc\u001b[0;2m to interrupt)\u001b[0m',
    '',
  ],
  interrupted: ['■ Conversation interrupted - use /feedback if something went wrong', ''],
} satisfies Record<string, string[]>;
export type AboveId = keyof typeof ABOVE;
export const ABOVE_IDS = Object.keys(ABOVE) as AboveId[];

export function frameOf(above: AboveId, content: ContentId, footer: FooterId): string {
  const { rows, padding = 0 } = footerOf(footer);
  return [
    ...ABOVE[above],
    RULE,
    ...contentOf(content).rows,
    RULE,
    ...rows.map(([raw]) => raw),
    ...Array.from({ length: padding }, () => ''),
  ].join('\n');
}

/** Every reader of the send, for `row.content` over `row.footer`. What is above does not matter. */
export function expectedSend(row: Record<string, unknown>): SendReading {
  const content = contentOf(row.content as ContentId);
  const footer = footerOf(row.footer as FooterId);
  const first = ABOVE[row.above as AboveId].length + 1;
  // The submit check reads the last twelve rows, the `Working` row being the frame's first.
  const outOfReach = first + content.rows.length + 1 + footer.rows.length > 12;
  const generating = row.above === 'working' && !outOfReach ? { enter: 'submitted/A' } : {};
  // Forty rows and more: the `›` row itself is above those twelve.
  const glyphOutOfReach = footer.rows.length >= 40;
  if (footer.box) {
    const reading: Reading = content.blank ? { state: content.blank, text: '' } : typed(...content.typed);
    return {
      ...confirmed(reading, first, first + content.rows.length - 1),
      ...(content.blank && glyphOutOfReach ? { enter: 'submitted/B-absent' } : {}),
      ...generating,
    };
  }
  // Refused: no box, and the clear reads the rule and the rows under it as text.
  const none: Reading = { state: 'no_composer', text: '' };
  const below = footer.rows.map(([, text]) => text);
  const all = footer.glyphAt === undefined ? [...content.typed, DASHES, ...below] : below.slice(footer.glyphAt);
  return {
    extract: none,
    live: none,
    clear: typed(...all),
    box: null,
    clearing: { cleared: false, keys: REFUSED },
    // The body with the rule and the footer after it is more than the body. With a blank row in
    // the body, the frame's last block starts under it and is left out: the body's beginning.
    landed:
      content.blank || footer.glyphAt !== undefined || footer.glyphDrawn ? 'unseen'
      : content.typed.includes('') && !footer.rows.includes(BLANK) ? 'pasting'
      : 'mismatch',
    whole: false,
    enter:
      footer.glyphAt !== undefined || footer.glyphDrawn ? 'submitted/F'
      : !content.blank ? 'pending/D'
      : content.blank === 'ghost' ? 'submitted/F'
      : 'submitted/B-empty',
    ...generating,
  };
}

/** A `›` row among footer rows, however it is drawn: `extract` and `clear` with three rows and with four. */
export const GLYPH_ROWS: Record<string, { row: string; three: [string, string]; four: [string, string] }> = {
  dim: { row: '\u001b[1;2m› \u001b[0mto interrupt', three: ['ghost', 'ghost'], four: ['no_composer', 'content'] },
  bold: { row: '\u001b[1m› \u001b[0mto interrupt', three: ['no_composer', 'content'], four: ['no_composer', 'content'] },
  live: { row: `${G} to interrupt`, three: ['no_composer', 'content'], four: ['no_composer', 'content'] },
  coloured: { row: `${YELLOW}› to interrupt${OFF}`, three: ['no_composer', 'no_composer'], four: ['no_composer', 'no_composer'] },
  indented: { row: '  › to interrupt', three: ['ghost', 'ghost'], four: ['no_composer', 'content'] },
  'indented and coloured': {
    row: `  ${YELLOW}› to interrupt${OFF}`, three: ['ghost', 'no_composer'], four: ['no_composer', 'no_composer'],
  },
};
export const glyphFrame = (row: string, count: 3 | 4): string =>
  [...ABOVE.idle, RULE, ...CONTENTS.placeholder.rows, RULE, MODEL[0], ...(count === 4 ? [FOLDER[0]] : []), row, AGENTS[0]].join('\n');

const PLACEHOLDER = CONTENTS.placeholder.rows[0];
const WRAPPED = [MODEL, FOLDER, TITLE, AGENTS].map(([raw]) => raw);
/** Attributes set above the footer and carried into it; what the clear answers. */
export const CARRIED: Record<string, { rows: string[]; state: Reading['state'] }> = {
  "the last typed row's dim, over the rule and the footer": {
    rows: [...ABOVE.idle, RULE, `${G} ${DIM}Ask Codex to do anything`, RULE, ...WRAPPED],
    state: 'content',
  },
  "the closing rule's colour, set at the end of the row above it": {
    rows: [...ABOVE.idle, RULE, `${PLACEHOLDER}${RULE_SGR}`, DASHES, ...WRAPPED],
    state: 'ghost',
  },
  'the same, and it runs on into the first row under the rule': {
    rows: [...ABOVE.idle, RULE, `${PLACEHOLDER}${RULE_SGR}`, DASHES, '  Approve this change?', ...WRAPPED.slice(1)],
    state: 'content',
  },
};

// An old, empty box above the one in use, of which one or more parts are not drawn: seen in no capture.
const OLD_BOX = [RULE, PLACEHOLDER, `${RULE}${RESET}`];
const TOKEN = '\u001b[38;5;6m[Pasted Content 1590 chars]\u001b[39m';
const HINT_DRAFT = ['  esc to interrupt', '  tab to queue', '  ? for shortcuts'];
const drafted = (count: number): string[] => Array.from({ length: count }, (_, i) => HINT_DRAFT[i % 3]);

/** Its two rules and its `›` row are missing, and every row of the draft reads as key hints. Refused as before the fix. */
export const NO_LIVE_BOX = [1, 12, 13, 36, 37, 50];
export const noLiveBox = (count: number): string =>
  [...ABOVE.idle, ...OLD_BOX, ...drafted(count), MODEL[0], FOLDER[0], AGENTS[0]].join('\n');

/** The same, but the draft begins with a coloured row. 限界: it reads as the footer of the old box. */
export const TOKEN_DRAFT_WITHOUT_BOX = [...ABOVE.idle, ...OLD_BOX, `  ${TOKEN}`, ...drafted(2), ...WRAPPED].join('\n');
/** One part of the box in use is drawn: never an empty composer. */
export const TOKEN_DRAFT_WITH: Record<string, string> = {
  'the opening rule': [...ABOVE.idle, ...OLD_BOX, RULE, `  ${TOKEN}`, ...drafted(2), ...WRAPPED].join('\n'),
  'the › glyph': [...ABOVE.idle, ...OLD_BOX, `${G} ${TOKEN}`, ...drafted(2), ...WRAPPED].join('\n'),
  'the closing rule': [...ABOVE.idle, ...OLD_BOX, `  ${TOKEN}`, ...drafted(2), RULE, ...WRAPPED].join('\n'),
};

/** The closing rule of the box in use is not drawn, and what is under its `›` row could be a footer. */
const REAL_DRAFT = [`${G} REAL`, `  ${TOKEN}`, ...drafted(2)];
export const OLD_RULES: Record<string, string[]> = {
  'an old box right above': [...ABOVE.idle, ...OLD_BOX, RULE, ...REAL_DRAFT, ...WRAPPED],
  'the same, the opening rule not drawn either': [...ABOVE.idle, ...OLD_BOX, ...REAL_DRAFT, ...WRAPPED],
  'the same, fifty rows more': [...ABOVE.idle, ...OLD_BOX, RULE, ...REAL_DRAFT, ...drafted(50), ...WRAPPED],
  'a rule in the reply, in the same colour': [RULE, `${G} old`, inked('reply')[0], RULE, inked('reply')[0], RULE, ...REAL_DRAFT, ...WRAPPED],
  'a rule typed in the draft': [...ABOVE.idle, RULE, `${G} REAL`, DASHES, `  ${TOKEN}`, ...drafted(2), ...WRAPPED],
};

/** `count` live `›` rows, each under a rule, over `rows` rows of a footer whose closing rule is not drawn. */
export const manyRuledRows = (count: number, rows: number): string[] => [
  '',
  ...Array.from({ length: count }, () => [RULE, `${G} text`]).flat(),
  ...range(rows).map(([raw]) => raw),
];

// ---------------------------------------------------------------------------
// The state side: written down from the code before the fix
// ---------------------------------------------------------------------------

export const STATE_FOOTERS: FooterId[] = [
  '3 rows, footer',
  '4 rows, footer',
  '5 rows, footer',
  '4 rows, footer, working',
  '4 rows, default colour: Approve this change?',
];

/**
 * One line per draft, one code per footer of {@link STATE_FOOTERS}:
 * `<status> <dialog> <lifecycle>`, with `*` when the turn is read as active.
 * `run` running/thinking_indicator, `ready` ready/input_prompt.
 */
const STATE_BEFORE: Record<AboveId, Record<ContentId, string[]>> = {
  idle: {
    placeholder: ['run', 'run', 'run', 'run*', 'run'],
    bare: ['run', 'run', 'run', 'run*', 'run'],
    'one line': ['run', 'run', 'run', 'run*', 'run'],
    'two lines': ['run', 'run', 'run', 'run*', 'run'],
    'one blank row': ['run', 'run', 'run', 'run*', 'run'],
    'two blank rows': ['ready', 'run', 'run', 'run*', 'run'],
    'tall, two blank rows': ['ready', 'run', 'run', 'run*', 'run'],
    'press enter to continue': ['run', 'run press-enter', 'run press-enter', 'run* press-enter', 'run press-enter'],
    'press enter to confirm': ['run', 'run', 'run', 'run*', 'run'],
    'two blank rows, press enter': ['ready', 'run press-enter', 'run press-enter', 'run* press-enter', 'run press-enter'],
    '(y/n)': ['run', 'run', 'run', 'run*', 'run'],
    'numbered options': ['run', 'run', 'run', 'run*', 'run'],
    'a › option': ['run', 'run', 'run', 'run*', 'run'],
    'a whole approval': ['run', 'run', 'run', 'run*', 'run'],
    trust: ['run', 'run trust trust', 'run trust trust', 'run* trust trust', 'run trust trust'],
    update: ['run', 'run update update', 'run update update', 'run* update update', 'run update update'],
    'hooks review': ['run', 'run - hooks-list', 'run - hooks-list', 'run* - hooks-list', 'run - hooks-list'],
    pager: ['run', 'run', 'run', 'run*', 'run'],
    'a working row': ['run*', 'run*', 'run*', 'run*', 'run*'],
    'an interrupted row': ['run', 'run', 'run', 'run*', 'run'],
  },
  working: {
    placeholder: ['run*', 'run*', 'run*', 'run*', 'run*'],
    bare: ['run*', 'run*', 'run*', 'run*', 'run*'],
    'one line': ['run*', 'run*', 'run*', 'run*', 'run*'],
    'two lines': ['run*', 'run*', 'run*', 'run*', 'run*'],
    'one blank row': ['run*', 'run*', 'run*', 'run*', 'run*'],
    'two blank rows': ['run*', 'run*', 'run*', 'run*', 'run*'],
    'tall, two blank rows': ['run', 'run', 'run', 'run*', 'run'],
    'press enter to continue': ['run*', 'run* press-enter', 'run* press-enter', 'run* press-enter', 'run* press-enter'],
    'press enter to confirm': ['run*', 'run*', 'run*', 'run*', 'run*'],
    'two blank rows, press enter': ['run*', 'run* press-enter', 'run* press-enter', 'run* press-enter', 'run* press-enter'],
    '(y/n)': ['run*', 'run*', 'run*', 'run*', 'run*'],
    'numbered options': ['run*', 'run*', 'run*', 'run*', 'run*'],
    'a › option': ['run*', 'run*', 'run*', 'run*', 'run*'],
    'a whole approval': ['run*', 'run*', 'run*', 'run*', 'run*'],
    trust: ['run*', 'run* trust trust', 'run* trust trust', 'run* trust trust', 'run* trust trust'],
    update: ['run*', 'run* update update', 'run* update update', 'run* update update', 'run* update update'],
    'hooks review': ['run*', 'run* - hooks-list', 'run* - hooks-list', 'run* - hooks-list', 'run* - hooks-list'],
    pager: ['run*', 'run*', 'run*', 'run*', 'run*'],
    'a working row': ['run*', 'run*', 'run*', 'run*', 'run*'],
    'an interrupted row': ['run*', 'run*', 'run*', 'run*', 'run*'],
  },
  interrupted: {
    placeholder: ['run', 'run', 'run', 'run*', 'run'],
    bare: ['run', 'run', 'run', 'run*', 'run'],
    'one line': ['run', 'run', 'run', 'run*', 'run'],
    'two lines': ['run', 'run', 'run', 'run*', 'run'],
    'one blank row': ['run', 'run', 'run', 'run*', 'run'],
    'two blank rows': ['ready', 'run', 'run', 'run*', 'run'],
    'tall, two blank rows': ['ready', 'run', 'run', 'run*', 'run'],
    'press enter to continue': ['run', 'run press-enter', 'run press-enter', 'run* press-enter', 'run press-enter'],
    'press enter to confirm': ['run', 'run', 'run', 'run*', 'run'],
    'two blank rows, press enter': ['ready', 'run press-enter', 'run press-enter', 'run* press-enter', 'run press-enter'],
    '(y/n)': ['run', 'run', 'run', 'run*', 'run'],
    'numbered options': ['run', 'run', 'run', 'run*', 'run'],
    'a › option': ['run', 'run', 'run', 'run*', 'run'],
    'a whole approval': ['run', 'run', 'run', 'run*', 'run'],
    trust: ['run', 'run trust trust', 'run trust trust', 'run* trust trust', 'run trust trust'],
    update: ['run', 'run update update', 'run update update', 'run* update update', 'run update update'],
    'hooks review': ['run', 'run - hooks-list', 'run - hooks-list', 'run* - hooks-list', 'run - hooks-list'],
    pager: ['run', 'run', 'run', 'run*', 'run'],
    'a working row': ['run*', 'run*', 'run*', 'run*', 'run*'],
    'an interrupted row': ['run', 'run', 'run', 'run*', 'run'],
  },
};

export function expectedState(row: Record<string, unknown>): StateReading {
  const code = STATE_BEFORE[row.above as AboveId][row.content as ContentId][STATE_FOOTERS.indexOf(row.footer as FooterId)];
  const [status, dialog = '', lifecycle = ''] = code.replace('*', '').split(' ');
  return {
    status: status === 'ready' ? READY : RUNNING,
    activePrompt: false,
    dialog: dialog === '' || dialog === '-' ? null : dialog,
    lifecycle: lifecycle === '' ? null : lifecycle,
    interrupted: false,
    turnActive: code.includes('*'),
  };
}

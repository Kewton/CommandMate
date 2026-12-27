/**
 * The screens of Issue #4933 and what each one IS, decided by whoever built it.
 *
 * codex draws its input box, and under it a footer: a status bar that ends in the
 * thread's name, then key hints. A `(y/n)` can stand in the footer (the name, which
 * asks nothing), in the box (a draft, which asks nothing), or under the footer (a
 * shell's question, which is live). Nothing here imports product code: a screen is a
 * real capture with rows added or rewritten at a place this file chooses, and the
 * answer comes from that place.
 *
 * Two lists. {@link RED_SCREENS}: at least one of the three readings is wrong before
 * the fix. {@link CONTROL_SCREENS}: every reading is the same before and after it.
 * Rows marked `known limit` are NOT the right answer: they hold what the product
 * says on a screen where the end of the footer cannot be told, or where a question
 * cannot be told from the footer, so that a change there is seen.
 *
 * Five of them the fix made worse: before it, the reading right before an answer and
 * History's read the question, and now all three miss it. They are the three of
 * {@link missed} and the two of {@link missedUnderRule}.
 *
 * The 24 to 40 column screens with a name and a question are composed: some of their
 * rows are wider than the pane they stand for.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { carried, FORMS, visible } from './quoted-yes-no-4921.oracle';

const FIXTURES = path.resolve(__dirname, '../../fixtures');

// ---------------------------------------------------------------------------
// The five spellings
// ---------------------------------------------------------------------------

export const FORM_NAMES: readonly string[] = FORMS.map(form => form.name);

/** `subject` asked in one spelling, without an indent: `Go? (y/n)`, `Go. Approve?`. */
function asked(form: string, subject: string): string {
  const found = FORMS.find(({ name }) => name === form);
  if (found === undefined) throw new Error(`no spelling ${form}`);
  return found.row(subject).trim();
}

/** The question a reader publishes for {@link asked}. */
const questionOf = (form: string, subject: string): string =>
  (form === 'Approve?' ? `${subject}. Approve?` : `${subject}?`);

const DEFAULTS: Readonly<Record<string, string>> = { '[y/N]': 'no', '[Y/n]': 'yes' };

/** What a shell asks under the box; what the thread is called, or the draft says. */
const LIVE = 'Overwrite the config';
const NAME = 'Ship the notes';

// ---------------------------------------------------------------------------
// What the readers answer
// ---------------------------------------------------------------------------

export interface Answer {
  asks: boolean;
  question: string | null;
  defaultOption: string | null;
}

export interface Observed {
  /** `word` is the status itself, only where the screen pins it ({@link pinsStatus}). */
  status: Answer & { waiting: boolean; word: string | null };
  /** The reading right before an answer is typed. */
  answer: Answer;
  /** The reading History and Auto-Yes share. */
  history: Answer;
}

/** Who takes the screen for a question. `all but status` is always a known limit. */
type Asks = 'all' | 'all but status' | 'none';

interface Expected {
  asks: Asks;
  /** What is asked, without its spelling. */
  subject?: string;
  /** The status word, where it is pinned to what it is today. */
  word?: (form: string) => string;
}

export interface Screen {
  id: string;
  build: (form: string) => string;
  expected: Expected;
}

const SILENT: Answer = { asks: false, question: null, defaultOption: null };

// ---------------------------------------------------------------------------
// The captures
// ---------------------------------------------------------------------------

/** Captures by the name used in the row names; the codex-cli 0.157 ones draw no rules. */
const FILES = {
  'empty start': 'codex-composer-footer-4839/01-composer-empty.ansi',
  'wide idle': 'codex-composer-footer-4839/05-idle-after-turn.ansi',
  'wide draft': 'codex-composer-footer-4839/06-idle-1line.ansi',
  'wide working': 'codex-composer-footer-4839/11-working-early.ansi',
  'w40 idle': 'codex-composer-footer-4839/20-w40-idle.ansi',
  'w40 working': 'codex-composer-footer-4839/22-w40-working-queue3.ansi',
  'w40 draft': 'codex-composer-footer-4839/25-w40-draft-wrap.ansi',
  'w30 idle': 'codex-composer-footer-4839/26-w30-idle-after-interrupt.ansi',
  'w24 idle': 'codex-composer-footer-4839/27-w24-idle-after-interrupt.ansi',
  'warning idle': 'codex-composer-footer-4839/41-reorder-idle.ansi',
  'warning draft': 'codex-composer-footer-4839/42-reorder-draft.ansi',
  'w40 warning working': 'codex-composer-footer-4839/60-w40-noanim-nopath-warn-working.ansi',
  'no bar working': 'codex-composer-footer-4839/50-nobar-working.ansi',
  'no bar idle': 'codex-composer-footer-4839/51-nobar-idle.ansi',
  'no bar, typed bar': 'codex-composer-footer-4839/52-nobar-typed-bar.ansi',
  'no bar, typed option': 'codex-composer-footer-4839/53-nobar-typed-option.ansi',
  'no bar, typed both': 'codex-composer-footer-4839/54-nobar-typed-both.ansi',
  'no rules idle': 'codex-dialogs-0157/idle.txt',
  'no rules working': 'codex-dialogs-0157/running.txt',
} as const;
type Capture = keyof typeof FILES;

const ESC = '\u001b[';
const RESET = `${ESC}0m`;
const OFF = `${ESC}39m`;
const BOLD = `${ESC}1m`;
const DIM = `${ESC}2m`;
const RULE_INK = `${ESC}38;2;128;128;128m`;
const MODEL_INK = `${ESC}38;2;246;226;183m`;
const TOKEN_INK = `${ESC}38;5;6m`;
const BADGE_INK = `${ESC}38;2;203;166;247m`;
const WARNING_INK = `${ESC}38;2;196;167;103m`;
const SHELL_YELLOW = `${ESC}33m`;
const GLYPH = `${BOLD}›${RESET}`;
const AGENTS = `  ${BOLD}←${RESET} for agents`;

/** The thread's name as each capture draws it: its colour, then its text. */
const DRAWN_NAME = {
  'wide idle': [`${ESC}38;2;166;227;161m`, 'Reply ok'],
  'wide draft': [`${ESC}38;2;166;227;161m`, 'Reply ok'],
  'wide working': [`${ESC}38;2;166;227;161m`, 'Reply ok'],
  'w40 idle': [`${ESC}38;2;137;220;235m`, 'Run sleep command'],
  'w40 draft': [`${ESC}38;2;137;220;235m`, 'Run sleep command'],
  'w30 idle': [`${ESC}38;2;137;220;235m`, 'Run sleep command'],
  'w24 idle': [`${ESC}38;2;137;220;235m`, 'Run sleep…'],
  'no rules working': [`${ESC}38;2;249;226;175m`, 'Run shell command'],
} as const satisfies Partial<Record<Capture, readonly [ink: string, text: string]>>;
type Named = keyof typeof DRAWN_NAME;
const inkOf = (capture: Named): string => DRAWN_NAME[capture][0];

/** A capture in four parts. `box` is the two rules and what is between them, or the `›` row and the blank under it. */
interface Parts {
  above: readonly string[];
  box: readonly string[];
  footer: readonly string[];
  below: readonly string[];
}

const isRule = (row: string): boolean => /^─{8,}$/.test(visible(row));

const cuts = new Map<Capture, Parts>();

function partsOf(capture: Capture): Parts {
  const known = cuts.get(capture);
  if (known !== undefined) return known;
  const rows = readFileSync(path.join(FIXTURES, FILES[capture]), 'utf8').split('\n');
  while (rows.length > 0 && visible(rows[rows.length - 1]) === '') rows.pop();
  const ruled = !capture.startsWith('no rules');
  const closing = ruled ? rows.findLastIndex(isRule) : rows.findLastIndex(row => visible(row).startsWith('›')) + 1;
  const top = ruled ? rows.findLastIndex((row, i) => i < closing && isRule(row)) : closing - 1;
  const glyph = visible(rows[ruled ? top + 1 : top] ?? '');
  if (top < 0 || !glyph.startsWith('›') || (!ruled && visible(rows[closing]) !== '') || closing + 1 >= rows.length) {
    throw new Error(`${capture}: no input box with a footer under it`);
  }
  const parts = { above: rows.slice(0, top), box: rows.slice(top, closing + 1), footer: rows.slice(closing + 1), below: [] };
  cuts.set(capture, parts);
  return parts;
}

// ---------------------------------------------------------------------------
// Drawing a screen
// ---------------------------------------------------------------------------

type Place = keyof Parts;
const PLACES: readonly Place[] = ['above', 'box', 'footer', 'below'];
const SPELLED = /(?:\(y\/n\)|\[y\/N\]|\[Y\/n\]|\(yes\/no\)|Approve\?)$/;

/**
 * The pane tmux hands over: `capture` with some of its parts replaced. `spelled` is
 * every row that ends in one of the five spellings, as `place: text`; the finished
 * pane is read back and has to hold those and no others.
 */
function draw(capture: Capture, changes: Partial<Parts>, spelled: readonly string[]): string {
  const parts: Parts = { ...partsOf(capture), ...changes };
  const pane = `${PLACES.flatMap(place => parts[place]).join('\n')}\n${'\n'.repeat(12)}`;
  const ends = PLACES.map((_, i) => PLACES.slice(0, i + 1).reduce((sum, place) => sum + parts[place].length, 0));
  const found = pane.split('\n').flatMap((row, at) =>
    (SPELLED.test(visible(row)) ? [`${PLACES[ends.findIndex(end => at < end)]}: ${visible(row)}`] : []));
  if (JSON.stringify(found) !== JSON.stringify(spelled)) {
    throw new Error(`${capture}: drew ${JSON.stringify(found)}, meant ${JSON.stringify(spelled)}`);
  }
  return pane;
}

/** `rows` with `from` replaced by `to`, which may hold row ends. `from` has to be there exactly once. */
function swapOnce(rows: readonly string[], from: string, to: string): string[] {
  const pieces = rows.join('\n').split(from);
  if (pieces.length !== 2) throw new Error(`${JSON.stringify(from)} is there ${pieces.length - 1} times`);
  return pieces.join(to).split('\n');
}

/** The footer of `capture` with its thread renamed; a name of several rows is folded the way codex folds one. */
function renamed(capture: Named, rows: readonly string[]): string[] {
  const [ink, text] = DRAWN_NAME[capture];
  return swapOnce(partsOf(capture).footer, `${ink}${text}`, `${ink}${rows.join(`${OFF}\n  ${ink}`)}`);
}

/** Rows with their colours gone and `ink` over the whole text; the first one also ends the rule's colour. */
const repaint = (rows: readonly string[], ink: string): string[] => rows.map(row => `${OFF}  ${ink}${visible(row)}${RESET}`);

/** The whole pane without an escape in it. */
// eslint-disable-next-line no-control-regex
const colourless = (pane: string): string => pane.replace(/\x1b\[[0-9;:?]*[ -/]*[@-~]/g, '');

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

/** How a name that ends in a spelling is laid over rows. */
const FOLDS = {
  'on one row': form => [asked(form, NAME)],
  'over two rows': form => ['Ship the', asked(form, 'notes')],
  'over two rows, the choice alone on the second': form => {
    const text = asked(form, NAME);
    const at = text.lastIndexOf(' ');
    return [text.slice(0, at), text.slice(at + 1)];
  },
  'over three rows': form => ['Ship', 'the', asked(form, 'notes')],
} satisfies Record<string, (form: string) => string[]>;
type Fold = keyof typeof FOLDS;

const lastOf = (rows: readonly string[]): string => rows[rows.length - 1];

/** The footer with such a name, and the row it leaves that ends in the spelling. */
function namedFooter(capture: Named, fold: Fold, form: string): { footer: string[]; spelled: string } {
  const footer = renamed(capture, FOLDS[fold](form));
  const row = footer.map(visible).find(text => SPELLED.test(text));
  if (row === undefined) throw new Error(`${capture}: the name ${fold} leaves no spelling at a row end`);
  return { footer, spelled: `footer: ${row}` };
}

const NONE: Expected = { asks: 'none' };
const ALL: Expected = { asks: 'all', subject: LIVE };

/**
 * The status today of a finished turn whose box is confirmed: a bracketed `y/n`
 * under the box keeps it from `ready`; `(yes/no)` and `Approve?` do not.
 */
const idleWord = (form: string): string => (['(y/n)', '[y/N]', '[Y/n]'].includes(form) ? 'running' : 'ready');
const always = (word: string) => (): string => word;

/** known limit: the status misses what the other two readers take for a question, as today. */
const limited = (subject: string, word: (form: string) => string): Expected => ({ asks: 'all but status', subject, word });

// ---------------------------------------------------------------------------
// Wrong before the fix
// ---------------------------------------------------------------------------

/** The row a shell asks in, as most screens draw it: two columns in, no colour. */
const PLAIN = (form: string): string => `  ${asked(form, LIVE)}`;

/** `capture` as it is, with a question under everything. */
const live = (capture: Capture, how: string, row: (form: string) => string, subject: string = LIVE): Screen => ({
  id: `a question under ${capture}${how}`,
  build: form => draw(capture, { below: [row(form)] }, [`below: ${visible(row(form))}`]),
  expected: { asks: 'all', subject },
});

const PLAIN_UNDER: readonly Capture[] = [
  'wide idle', 'wide working', 'w40 idle', 'w40 working', 'w30 idle', 'w24 idle',
  'warning idle', 'warning draft', 'w40 warning working',
  'no bar working', 'no bar idle', 'no bar, typed bar', 'no bar, typed option', 'no bar, typed both',
  'no rules idle', 'no rules working',
];
const COLOURED_UNDER: readonly Capture[] = ['wide idle', 'w40 idle', 'w24 idle', 'no rules working'];
const BAR_SHAPED = 'rm a · ~/x · Go';
const EXIT_ROWS = ['Token usage: total=12', 'To continue this session, run codex resume', '~/repo $'];

/** A question under `capture` among other rows. */
const liveAmong = (capture: Capture, how: string, rows: (question: string) => string[]): Screen => ({
  id: `a question under ${capture}, ${how}`,
  build: form => draw(capture, { below: rows(PLAIN(form)) }, [`below: ${asked(form, LIVE)}`]),
  expected: { asks: 'all', subject: LIVE },
});

const LIVE_SCREENS: readonly Screen[] = [
  ...PLAIN_UNDER.map(capture => live(capture, '', PLAIN)),
  ...COLOURED_UNDER.flatMap(capture => [
    live(capture, ', yellow at column 0', form => `${SHELL_YELLOW}${asked(form, LIVE)}${RESET}`),
    live(capture, ', yellow and indented', form => `  ${SHELL_YELLOW}${asked(form, LIVE)}${RESET}`),
    live(capture, ', shaped like a status bar', form => `  ${asked(form, BAR_SHAPED)}`, BAR_SHAPED),
  ]),
  liveAmong('wide idle', 'after two rows of an exit', question => [...EXIT_ROWS.slice(0, 2), question]),
  liveAmong('wide idle', 'after a blank row', question => ['', question]),
  liveAmong('wide draft', 'over a row whose colour is cut short', question => [question, `  ${ESC}38;2;137;220m~/repo $${RESET}`]),
];

const NAMES: readonly (readonly [Named, Fold])[] = [
  ['wide idle', 'on one row'],
  ['wide working', 'on one row'],
  ['w40 idle', 'on one row'],
  ['w40 idle', 'over two rows'],
  ['w40 idle', 'over two rows, the choice alone on the second'],
  ['w30 idle', 'on one row'],
  ['w30 idle', 'over two rows, the choice alone on the second'],
  ['w24 idle', 'over two rows'],
  ['w24 idle', 'over two rows, the choice alone on the second'],
  ['w24 idle', 'over three rows'],
  ['no rules working', 'on one row'],
  ['no rules working', 'over two rows'],
];

const NAME_SCREENS: readonly Screen[] = NAMES.map(([capture, fold]) => ({
  id: `a name ${fold}, ${capture}`,
  build: form => {
    const { footer, spelled } = namedFooter(capture, fold, form);
    return draw(capture, { footer }, [spelled]);
  },
  expected: NONE,
}));

const SHELL_ROWS = ['~/repo $'];
const WARNING_ROW = `${AGENTS} ⚠ ${WARNING_INK}1 warning${OFF} · ${BOLD}f2${RESET} to view`;

const NAME_ABOVE_ROWS: readonly Screen[] = ([
  ['wide idle', 'on one row'],
  ['w40 idle', 'over two rows'],
  ['w24 idle', 'over two rows'],
] as const).flatMap(([capture, fold]): Screen[] => {
  const over = (what: string, change: (footer: string[]) => Partial<Parts>): Screen => ({
    id: `a name ${fold}, ${capture}, over ${what}`,
    build: form => {
      const { footer, spelled } = namedFooter(capture, fold, form);
      return draw(capture, { footer, ...change(footer) }, [spelled]);
    },
    expected: NONE,
  });
  return [
    over('a shell row', () => ({ below: SHELL_ROWS })),
    over('the rows of an exit', () => ({ below: EXIT_ROWS })),
    over('key hints with a warning', footer => ({ footer: [...footer.slice(0, -1), WARNING_ROW] })),
  ];
});

/** A name that ends in a spelling, and a real question under the footer: the real one is published. */
const nameAndQuestion = (capture: Named, fold: Fold, how: string, row: (form: string) => string): Screen => ({
  id: `a name ${fold}, ${capture}, and a question${how}`,
  build: form => {
    const { footer, spelled } = namedFooter(capture, fold, form);
    return draw(capture, { footer, below: [row(form)] }, [spelled, `below: ${visible(row(form))}`]);
  },
  expected: ALL,
});

const inInk = (ink: string) => (form: string): string => `  ${ink}${asked(form, LIVE)}${OFF}`;

const NAME_AND_QUESTION: readonly Screen[] = [
  nameAndQuestion('wide idle', 'on one row', '', PLAIN),
  nameAndQuestion('w40 idle', 'over two rows', '', PLAIN),
  nameAndQuestion('w30 idle', 'on one row', '', PLAIN),
  nameAndQuestion('w24 idle', 'over three rows', '', PLAIN),
  nameAndQuestion('no rules working', 'on one row', '', PLAIN),
  // These two captures draw no key hints: the question is right under the name.
  nameAndQuestion('wide draft', 'on one row', ' right under it', PLAIN),
  nameAndQuestion('wide draft', 'on one row', ' right under it, yellow and indented', inInk(SHELL_YELLOW)),
  nameAndQuestion('wide draft', 'on one row', ' right under it, in the colour of the model', inInk(MODEL_INK)),
  nameAndQuestion('w40 draft', 'over two rows', ' right under it, in the colour of the model', inInk(MODEL_INK)),
  // Key hints between the two: the colour of the name does not reach over them.
  nameAndQuestion('wide idle', 'on one row', ' in its own colour under the key hints', inInk(inkOf('wide idle'))),
  nameAndQuestion('w40 idle', 'over two rows', ' in its own colour under the key hints', inInk(inkOf('w40 idle'))),
];

/** A numbered list and a finished command in the reply. */
const LISTED = ['• Options:', '  1. Yes', '  2. No', '', '• Ran ls', '  └ a', ''];

const NUMBERS_ABOVE: readonly Screen[] = (['wide idle', 'w24 idle'] as const).map(capture => ({
  id: `a question under ${capture}, a numbered list and a command in the reply`,
  build: form => draw(capture, { above: [...partsOf(capture).above, ...LISTED], below: [PLAIN(form)] }, [
    `below: ${asked(form, LIVE)}`,
  ]),
  expected: ALL,
}));

/** The box of `capture` with other rows between its rules. */
const boxHolding = (capture: Capture, rows: readonly string[]): string[] => {
  const { box } = partsOf(capture);
  return [box[0], ...rows, box[box.length - 1]];
};

/** A draft in a box whose closing rule the send readers cannot confirm: four footer rows or more, one of another kind. */
const draftOver = (what: string, footer: (own: readonly string[]) => string[], held: readonly string[] = []): Screen => ({
  id: `a draft, w30 idle, ${what}`,
  build: form => draw('w30 idle', {
    box: boxHolding('w30 idle', [`${GLYPH} hello`, ...held, `  ${asked(form, NAME)}`]),
    footer: footer(partsOf('w30 idle').footer),
  }, [`box: ${asked(form, NAME)}`]),
  expected: NONE,
});

const DRAFT_SCREENS: readonly Screen[] = [
  draftOver('over a footer whose first row has no colour', own => [`${OFF}  GPT-6.3-Astra high ·`, ...own.slice(1)]),
  draftOver("over a footer whose first row has the rule's colour", own => ['  GPT-6.3-Astra high · ~/', ...own.slice(1)]),
  draftOver('over a footer that begins with key hints', own => [`${OFF}${AGENTS}`, ...own]),
  draftOver('holding a typed rule', own => [...own.slice(0, -1), '  plain'], [`  ${'─'.repeat(28)}`]),
];

/** The name at the head of a row, the `·` before it moved down with it or left on a row of its own. */
const DOT_SCREENS: readonly Screen[] = [
  {
    id: 'a name after a · at the head of its row, w30 idle',
    build: form => draw('w30 idle', { footer: movedDot('w30 idle', form, '· ') }, [`footer: · ${asked(form, NAME)}`]),
    expected: NONE,
  },
  {
    id: 'a name after a · at the head of its row, w40 idle',
    build: form => {
      const ink = inkOf('w40 idle');
      const footer = swapOnce(renamed('w40 idle', FOLDS['on one row'](form)), `${OFF} · ${ink}`, `${OFF}\n  · ${ink}`);
      return draw('w40 idle', { footer }, [`footer: · ${asked(form, NAME)}`]);
    },
    expected: NONE,
  },
  {
    id: 'a name under a row of · alone, w30 idle',
    build: form => draw('w30 idle', { footer: movedDot('w30 idle', form, '·\n  ') }, [`footer: ${asked(form, NAME)}`]),
    expected: NONE,
  },
];

/** The w30 footer, `folder ·` over the name, with the `·` taken off the folder's row and put before the name. */
function movedDot(capture: 'w30 idle', form: string, before: string): string[] {
  const ink = inkOf(capture);
  return swapOnce(renamed(capture, FOLDS['on one row'](form)), `${OFF} ·\n  ${ink}`, `${OFF}\n  ${before}${ink}`);
}

/**
 * The status bar without its colours, the whole name on its one row. The status is pinned
 * to today's; where that is `running`, it is not the right answer: the turn is over.
 */
const oneRowBar = (how: string, ink: string): Screen => ({
  id: `a name on one row, wide idle, the status bar ${how}`,
  build: form => {
    const { footer, spelled } = namedFooter('wide idle', 'on one row', form);
    return draw('wide idle', { footer: [...repaint(footer.slice(0, 1), ink), ...footer.slice(1)] }, [spelled]);
  },
  expected: { asks: 'none', word: idleWord },
});

/** known limit: a real question nobody can tell from the end of the name. All three readers miss it. */
const missed = (capture: Named, what: string, row: (form: string) => string): Screen => ({
  id: `known limit: a question right under the name, ${capture}, ${what}`,
  build: form => draw(capture, { below: [row(form)] }, [`below: ${visible(row(form))}`]),
  expected: { asks: 'none', word: idleWord },
});

/** known limit: no footer is drawn, and a real question with a ` · ` in it stands where the status bar would. */
const missedUnderRule = (what: string, row: (form: string) => string): Screen => ({
  id: `known limit: a question with a · in it right under the rule, wide draft, ${what}`,
  build: form => draw('wide draft', { footer: [], below: [`${OFF}${row(form)}`] }, [`below: ${visible(row(form))}`]),
  expected: { asks: 'none', word: idleWord },
});

/** codex-cli 0.157, which draws no rules: a draft of two rows, and a name that ends in a spelling. */
const NAME_UNDER_OLD_DRAFT: Screen = {
  id: 'a name on one row, no rules working, under a draft of two rows',
  build: form => {
    const { footer, spelled } = namedFooter('no rules working', 'on one row', form);
    return draw('no rules working', { box: [`${GLYPH} hello`, '  world', ''], footer }, [spelled]);
  },
  expected: NONE,
};

export const RED_SCREENS: readonly Screen[] = [
  ...LIVE_SCREENS,
  ...NAME_SCREENS,
  ...NAME_ABOVE_ROWS,
  ...NAME_AND_QUESTION,
  ...NUMBERS_ABOVE,
  ...DRAFT_SCREENS,
  ...DOT_SCREENS,
  oneRowBar('all dim', DIM),
  oneRowBar('without a colour', ''),
  missed('wide draft', 'in its colour', form => inInk(inkOf('wide draft'))(form)),
  missed('w40 draft', 'in its colour', form => inInk(inkOf('w40 draft'))(form)),
  missed('wide draft', 'yellow after a ·', form => `  · ${SHELL_YELLOW}${asked(form, LIVE)}${RESET}`),
  missedUnderRule('shaped like a status bar', form => `  ${asked(form, BAR_SHAPED)}`),
  missedUnderRule('yellow and indented', form => `  ${SHELL_YELLOW}${asked(form, 'Delete a · b')}${RESET}`),
  NAME_UNDER_OLD_DRAFT,
  {
    id: 'a name on one row, no rules working, the whole pane without a colour',
    build: form => {
      const { footer, spelled } = namedFooter('no rules working', 'on one row', form);
      return colourless(draw('no rules working', { footer }, [spelled]));
    },
    expected: { asks: 'none', word: always('running') },
  },
];

// ---------------------------------------------------------------------------
// The same before and after the fix
// ---------------------------------------------------------------------------

const WIDE_BAR = 'GPT-6.3-Astra high · ~/codex-probe-0.179.0/repo';
const BADGE = `   ${BADGE_INK}Plan mode${OFF}`;
const PASTE_TOKEN = `  ${TOKEN_INK}[Pasted Content 1234 chars]${OFF}`;

/** A footer that holds the name, changed by `change`, with rows under it. */
const nameLimit = (
  id: string,
  capture: Named,
  fold: Fold,
  change: (footer: string[], form: string) => string[],
  expected: Expected,
  below: readonly string[] = [],
): Screen => ({
  id: `known limit: ${id}, ${capture}`,
  build: form => {
    const footer = change(renamed(capture, FOLDS[fold](form)), form);
    const spelled = footer.map(visible).filter(row => SPELLED.test(row)).map(row => `footer: ${row}`);
    if (spelled.length !== 1) throw new Error(`${id}: ${spelled.length} rows of the footer end in a spelling`);
    return draw(capture, { footer, below }, spelled);
  },
  expected,
});

/** The bar's rows repainted, the key hints under them left as they are. */
const barIn = (ink: string) => (footer: string[]): string[] => [...repaint(footer.slice(0, -1), ink), lastOf(footer)];

/** The name's own colour replaced where the name is drawn. */
const nameIn = (capture: Named, ink: string) => (footer: string[]): string[] =>
  swapOnce(footer, `${inkOf(capture)}Ship`, `${RESET}${ink}Ship`);

/** `rows` under a footer changed by `change`; the last of them is the question. */
const questionLimit = (
  id: string,
  change: (footer: readonly string[]) => readonly string[],
  below: (form: string) => string[],
  subject: string = LIVE,
): Screen => ({
  id: `known limit: ${id}, wide draft`,
  build: form => draw('wide draft', { footer: change(partsOf('wide draft').footer), below: below(form) }, [
    `below: ${asked(form, subject)}`,
  ]),
  expected: limited(subject, idleWord),
});

const yellow = (subject: string) => (form: string): string[] => [`  ${SHELL_YELLOW}${asked(form, subject)}${RESET}`];

/** The box of codex-cli 0.157: no rules, a blank row under the draft. */
const oldDraft = (id: string, held: readonly string[]): Screen => ({
  id: `known limit: ${id}, no rules idle`,
  build: form => draw('no rules idle', { box: [`${GLYPH} hello`, '', ...held, `  ${asked(form, NAME)}`, ''] }, [
    `box: ${asked(form, NAME)}`,
  ]),
  expected: limited(NAME, always('running')),
});

/**
 * A pane made narrower, 80 columns to 62, whose old rows tmux cut at the new width: the
 * rest of each rule and of the name goes on at column 0, in the attributes it had.
 */
const CUT_RULE = [`${RULE_INK}${'─'.repeat(62)}`, '─'.repeat(18)];
const CUT_BY_TMUX: Screen = {
  id: 'known limit: old rows cut by tmux, the rest of the name at column 0, wide idle',
  build: form => {
    const { box, footer } = partsOf('wide idle');
    return draw('wide idle', {
      box: [...CUT_RULE, ...box.slice(1, -1), ...CUT_RULE],
      footer: swapOnce(footer, DRAWN_NAME['wide idle'][1], `Ship the\n${asked(form, 'notes')}`),
    }, [`footer: ${asked(form, 'notes')}`]);
  },
  expected: limited('notes', idleWord),
};

/** The neutral screen of the control table. */
const PLAIN_RULES: Screen = {
  id: 'known limit: a name on one row, wide idle, the rules without a colour',
  build: form => {
    const { footer, spelled } = namedFooter('wide idle', 'on one row', form);
    const box = partsOf('wide idle').box.map(row => (isRule(row) ? `${RESET}${visible(row)}` : row));
    return draw('wide idle', { box, footer }, [spelled]);
  },
  expected: limited(`${WIDE_BAR} · ${NAME}`, always('running')),
};

const CLAUDE_HINTS: Screen = nameLimit("claude's key hints under the footer", 'wide idle', 'on one row', footer => footer,
  limited(`${WIDE_BAR} · ${NAME}`, always('running')), ['  Esc to cancel · Tab to amend', 'one', 'two', 'three']);

export const CONTROL_SCREENS: readonly Screen[] = [
  PLAIN_RULES,
  CLAUDE_HINTS,
  {
    id: 'a quotation above the box, wide idle',
    build: form => draw('wide idle', { above: [...partsOf('wide idle').above, `  ${asked(form, NAME)}`, ''] }, [
      `above: ${asked(form, NAME)}`,
    ]),
    expected: NONE,
  },
  {
    id: 'a quotation above the box, w24 idle',
    build: form => draw('w24 idle', { above: [...partsOf('w24 idle').above, `  ${asked(form, NAME)}`, ''] }, [
      `above: ${asked(form, NAME)}`,
    ]),
    expected: NONE,
  },

  // The bar has no colour, and the name is past its first row.
  nameLimit('a name over two rows, the bar all dim', 'wide idle', 'over two rows', barIn(DIM), limited('notes', idleWord)),
  nameLimit('a name over two rows, the bar without a colour', 'wide idle', 'over two rows', barIn(''), limited('notes', idleWord)),
  nameLimit('a name on the third row, the bar all dim', 'w30 idle', 'on one row', barIn(DIM), limited(NAME, always('running'))),
  nameLimit('a bar folded before its path, all dim', 'w24 idle', 'over two rows', barIn(DIM), limited('notes', always('ready'))),
  nameLimit('a bar folded before its path, without a colour', 'w24 idle', 'over two rows', barIn(''), limited('notes', always('ready'))),

  // Only the name has no colour, or one that is not a footer's.
  nameLimit('an uncoloured name under a row that ends in ·', 'w30 idle', 'on one row', nameIn('w30 idle', ''),
    limited(NAME, always('running'))),
  nameLimit('an uncoloured name after a · at the head of its row', 'w30 idle', 'on one row',
    (_, form) => swapOnce(movedDot('w30 idle', form, '· '), inkOf('w30 idle'), ''), limited(`· ${NAME}`, always('running'))),
  nameLimit('an uncoloured name after the end of a folded path', 'w40 idle', 'on one row', nameIn('w40 idle', ''),
    limited(`0.179.0/repo · ${NAME}`, idleWord)),
  nameLimit('a dim name after the end of a folded path', 'w40 idle', 'on one row', nameIn('w40 idle', DIM),
    limited(`0.179.0/repo · ${NAME}`, idleWord)),
  nameLimit("a name in the rule's colour after the end of a folded path", 'w40 idle', 'on one row', nameIn('w40 idle', RULE_INK),
    limited(`0.179.0/repo · ${NAME}`, idleWord)),

  // A coloured badge ends the bar's first row, and the bar goes on under it.
  nameLimit('a badge on the first row, the path folded', 'w40 idle', 'on one row',
    ([first, ...rest]) => [`${first}${BADGE}`, ...rest], limited(`0.179.0/repo · ${NAME}`, idleWord)),
  nameLimit('a badge on the first row, the name folded', 'wide idle', 'over two rows',
    ([first, ...rest]) => [`${first}${BADGE}`, ...rest], limited('notes', idleWord)),

  nameLimit('a badge on the second row, the name folded', 'w40 draft', 'over two rows',
    ([first, second, ...rest]) => [first, `${second}${BADGE}`, ...rest], limited('notes', idleWord)),
  nameLimit('a dim badge on the second row of a name over three', 'wide draft', 'over three rows',
    ([first, second, ...rest]) => [first, `${second}   ${DIM}Plan mode${RESET}`, ...rest], limited('notes', idleWord)),
  CUT_BY_TMUX,

  nameLimit('a bar of the name alone', 'wide idle', 'on one row',
    (footer, form) => [`${OFF}  ${inkOf('wide idle')}${asked(form, NAME)}${OFF}`, lastOf(footer)], limited(NAME, idleWord)),

  // Drafts that cannot be told from what is under a box.
  oldDraft('a draft with a blank row', []),
  oldDraft('a draft with a blank row over a paste token', [PASTE_TOKEN]),
  {
    id: 'known limit: a draft without its ›, under an old empty box, wide idle',
    build: form => draw('wide idle', { footer: [], below: [`${OFF}${PASTE_TOKEN}`, `  ${asked(form, NAME)}`] }, [
      `below: ${asked(form, NAME)}`,
    ]),
    expected: limited(NAME, idleWord),
  },
  {
    id: 'known limit: a draft without its ›, two paste tokens at its head, under an old empty box, wide idle',
    build: form => draw('wide idle', {
      footer: [],
      below: [`${OFF}${PASTE_TOKEN} · ${TOKEN_INK}[Pasted Content 99 chars]${OFF}`, `  ${asked(form, NAME)}`],
    }, [`below: ${asked(form, NAME)}`]),
    expected: limited(NAME, idleWord),
  },

  // Real questions the status still misses, as today.
  questionLimit('a question right under the rule', () => [], form => [`${OFF}  ${asked(form, LIVE)}`]),
  questionLimit('a question right under the rule, yellow and indented', () => [],
    form => [`${OFF}  ${SHELL_YELLOW}${asked(form, LIVE)}${RESET}`]),
  questionLimit("a question in the name's colour at column 0, right under the name", footer => footer,
    form => [`${inkOf('wide draft')}${asked(form, LIVE)}${OFF}`]),
  questionLimit('a question under a bar whose colour is cut short', footer =>
    swapOnce(footer, inkOf('wide draft'), `${ESC}38;2;137;220m`), form => [PLAIN(form)]),
  questionLimit('a yellow, indented question shaped like a status bar', footer => footer, yellow(BAR_SHAPED), BAR_SHAPED),
  questionLimit('a yellow, indented question under a bar with a badge', ([first]) => [`${first}${BADGE}`], yellow(LIVE)),
  questionLimit('a question under a bar of the model alone', () => [`${OFF}  ${MODEL_INK}GPT-6.3-Astra high${OFF}`],
    form => [PLAIN(form)]),

  // No colour anywhere.
  {
    id: 'known limit: a name on one row, wide idle, the whole pane without a colour',
    build: form => {
      const { footer, spelled } = namedFooter('wide idle', 'on one row', form);
      return colourless(draw('wide idle', { footer }, [spelled]));
    },
    expected: { asks: 'all', subject: `${WIDE_BAR} · ${NAME}`, word: always('waiting') },
  },
  {
    id: 'a question under wide idle, the whole pane without a colour',
    build: form => colourless(draw('wide idle', { below: [PLAIN(form)] }, [`below: ${asked(form, LIVE)}`])),
    expected: { ...ALL, word: always('waiting') },
  },
  {
    id: 'known limit: a question under no rules idle, the whole pane without a colour',
    build: form => colourless(draw('no rules idle', { below: [PLAIN(form)] }, [`below: ${asked(form, LIVE)}`])),
    expected: limited(LIVE, always('ready')),
  },

  // The box is an old one, left above a dialog's row; a command runs under an answered list.
  {
    id: 'known limit: a question under a › option, an old box above, empty start',
    build: form => draw('empty start', {
      above: ['  1. Yes', '• Working (3s • esc to interrupt)', ''],
      footer: partsOf('empty start').footer.slice(0, 1),
      below: ['', '› 1. Go on', PLAIN(form)],
    }, [`below: ${asked(form, LIVE)}`]),
    expected: limited(LIVE, always('running')),
  },
];

// ---------------------------------------------------------------------------
// The two tables
// ---------------------------------------------------------------------------

const byId = new Map([...RED_SCREENS, ...CONTROL_SCREENS].map(screen => [screen.id, screen]));
if (byId.size !== RED_SCREENS.length + CONTROL_SCREENS.length) throw new Error('two screens have one id');

function screenOf(id: unknown): Screen {
  const screen = byId.get(id as string);
  if (screen === undefined) throw new Error(`no screen ${String(id)}`);
  return screen;
}

export const RED_NEUTRAL = LIVE_SCREENS[0].id;
export const CONTROL_NEUTRAL = PLAIN_RULES.id;

/** The other screens that ask the neutral one's question: their point is that nothing changes. */
export const SAME_AS_RED_NEUTRAL: readonly { value: string; reason: string }[] = RED_SCREENS
  .filter(({ id, expected }) => id !== RED_NEUTRAL && expected.asks === 'all' && expected.subject === LIVE)
  .map(({ id }) => ({ value: id, reason: `the same question, still under the footer: ${id}` }));

export const SAME_AS_CONTROL_NEUTRAL: readonly { value: string; reason: string }[] = [
  { value: CLAUDE_HINTS.id, reason: 'the same name on the same bar; what differs is that the rows under the hints are cut off the reading' },
];

export const frameOf = (row: Record<string, unknown>): string => screenOf(row.screen).build(row.form as string);

/** Whether the row holds the status word itself, and not only that it is not `waiting`. */
export const pinsStatus = (row: Record<string, unknown>): boolean => screenOf(row.screen).expected.word !== undefined;

export function expectedReadings(row: Record<string, unknown>): Observed {
  const form = row.form as string;
  const { asks, subject, word } = screenOf(row.screen).expected;
  const asking: Answer = asks === 'none'
    ? SILENT
    : { asks: true, question: questionOf(form, subject ?? ''), defaultOption: DEFAULTS[form] ?? null };
  const status = asks === 'all' ? asking : SILENT;
  return {
    status: { ...status, waiting: asks === 'all', word: word === undefined ? null : word(form) },
    answer: asking,
    history: asking,
  };
}

// ---------------------------------------------------------------------------
// Everything a question carries, with a name that ends in a spelling above it
// ---------------------------------------------------------------------------

export const CARRYING_SCREENS: readonly string[] = NAME_AND_QUESTION.map(({ id }) => id);
export const CARRYING_NEUTRAL = CARRYING_SCREENS[0];

export const SAME_AS_CARRYING_NEUTRAL: readonly { value: string; reason: string }[] = [
  {
    value: 'a name on one row, wide idle, and a question in its own colour under the key hints',
    reason: 'the same rows; what differs is the colour, which is not carried',
  },
];

/** The whole prompt each reading hands on, and why an answer to it would be refused. */
export interface Handed {
  status: Record<string, unknown> | null;
  answer: Record<string, unknown> | null;
  history: Record<string, unknown> | null;
  refusal: unknown;
}

const handed = (prompt: Record<string, unknown>): Handed =>
  ({ status: prompt, answer: prompt, history: prompt, refusal: null });

const confirmation = (form: string): Record<string, unknown> => ({
  type: 'yes_no',
  question: questionOf(form, LIVE),
  options: ['yes', 'no'],
  status: 'pending',
  ...(DEFAULTS[form] !== undefined && { defaultOption: DEFAULTS[form] }),
});

/**
 * The target begins right under the box's `›` row: at the status bar, or at the second
 * row of a draft of two. What that row begins with is written here for each capture. It
 * is `truncated`: the name in it is a second yes/no, so which rows are the question's
 * cannot be told.
 */
export function expectedHanded(row: Record<string, unknown>): Handed {
  const tops: readonly (readonly [Named, string])[] = [
    ['wide idle', 'GPT-6.3-Astra high'],
    ['wide draft', 'GPT-6.3-Astra high'],
    ['w40 idle', 'GPT-6.3-Astra high'],
    ['w40 draft', 'ok'], // `› a draft that wraps at forty columns`, then `  ok`
    ['w30 idle', 'GPT-6.3-Astra high'],
    ['w24 idle', 'GPT-6.3-Astra high'],
    ['no rules working', 'GPT-6-Sol low'],
  ];
  const top = tops.find(([capture]) => String(row.screen).includes(`, ${capture}, and a question`));
  if (top === undefined) throw new Error(`${String(row.screen)}: where its target begins is not written`);
  return handed({ ...confirmation(row.form as string), ...carried(frameOf(row), [top[1], 'truncated']) });
}

/**
 * One of those screens written out letter by letter, not through `carried()`: a mistake
 * shared by that function and the product would pass everywhere else.
 */
export const WRITTEN_OUT: { row: Record<string, unknown>; expected: Handed } = {
  row: { screen: 'a name over three rows, w24 idle, and a question', form: '(y/n)' },
  expected: handed({
    type: 'yes_no',
    question: 'Overwrite the config?',
    options: ['yes', 'no'],
    status: 'pending',
    instructionText: [
      '• I’ll run sleep 40 and',
      '  wait for it to finish.',
      '    ▸ Running sleep 40',
      '',
      '■ Conversation',
      'interrupted - use /',
      'feedback if something',
      'went wrong',
      '',
      '  1 background terminal',
      '',
      '› Ask Codex to do anyth',
      '',
      '  GPT-6.3-Astra high ·',
      '  ~/codex-probe-0.179.0/',
      '  repo · Ship',
      '  the',
      '  notes? (y/n)',
      '  ← for agents',
      '  Overwrite the config? (y/n)',
    ].join('\n'),
    approvalTarget: [
      'GPT-6.3-Astra high ·',
      '  ~/codex-probe-0.179.0/',
      '  repo · Ship',
      '  the',
      '  notes? (y/n)',
      '  ← for agents',
      '  Overwrite the config? (y/n)',
    ].join('\n'),
    approvalTargetCompleteness: 'truncated',
  }),
};

/** One screen with a question under its box, and the same one without the question's row. */
export const QUESTION_FRAME: string = frameOf({ screen: RED_NEUTRAL, form: '(y/n)' });
export const QUESTION_FRAME_WITHOUT_IT: string = swapOnce([QUESTION_FRAME], `\n${PLAIN('(y/n)')}\n`, '\n').join('\n');

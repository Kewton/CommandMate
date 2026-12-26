/**
 * Issue #4918: codex shows the thread name in its status bar, below the
 * composer. A name that holds the words of a dialog was read as that dialog: a
 * send failed after 15 seconds, and a launch or a send typed an answer into the
 * composer.
 *
 * Real here: `CodexTool` (through `startSession` and `sendMessage` only), the
 * input lock and the screen readers. Faked: tmux and the sender behind them.
 *
 * `[先に赤]` marks a row that fails before the fix, `[対照]` one that holds
 * before and after it.
 *
 * @vitest-environment node
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('@/lib/tmux/tmux', () => ({
  hasSession: vi.fn(),
  createSession: vi.fn(),
  sendKeys: vi.fn(),
  capturePane: vi.fn(),
  killSession: vi.fn(),
  sendSpecialKey: vi.fn(),
  sendSpecialKeys: vi.fn(),
  getSessionWorkingDirectory: vi.fn(),
  reconcileSessionGeometry: vi.fn().mockResolvedValue(false),
}));
vi.mock('@/lib/cli-tools/submit-verified-sender', () => ({
  sendMessageWithSubmitVerification: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/tmux/tmux-capture-cache', () => ({ invalidateCache: vi.fn() }));
vi.mock('@/lib/cli-tools/validation', () => ({ validateSessionName: vi.fn() }));
// No process is started: the launch's `--help` probe finds nothing to run and gives up.
vi.mock('child_process', () => ({ exec: vi.fn() }));
vi.mock('util', async (importOriginal) => {
  const actual = await importOriginal<typeof import('util')>();
  return { ...actual, promisify: () => vi.fn().mockResolvedValue(undefined) };
});

import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';
import { defineTableTest } from '@tests/helpers/table-test';
import { CODEX_UPDATE_DIALOG_ENV_VAR } from '@/config/codex-update-dialog-config';
import { CodexTool } from '@/lib/cli-tools/codex';
import { sendMessageWithSubmitVerification } from '@/lib/cli-tools/submit-verified-sender';
import { detectSessionStatus } from '@/lib/detection/status-detector';
import { CODEX_HOOK_TRUST_ENV_VAR } from '@/lib/hooks/sources/codex/hooks-config';
import { resetInstanceInputLocks, withInstanceInputLock } from '@/lib/session/instance-input-lock';
import { capturePane, getSessionWorkingDirectory, hasSession, sendKeys, sendSpecialKey } from '@/lib/tmux/tmux';
import {
  CODEX_APPROVAL_PANE,
  CODEX_HOOKS_DETAIL_PANE,
  CODEX_HOOKS_LIST_PANE,
  CODEX_HOOKS_REVIEW_PANE,
  CODEX_HOOKS_STUCK_PANE,
  CODEX_TRUST_DIALOG_PANE,
  CODEX_UPDATE_DIALOG_PANE,
} from '../../fixtures/codex-hooks-review-0148';
import {
  BODY,
  COMPOSERS_ABOVE,
  CURSOR_DECLINE_EXPECTED,
  DIALOG_KEYS,
  ENTRIES,
  HOOKS_LAST_ROWS,
  INKS,
  LAUNCH_ONLY_DIALOGS,
  NAMED_CAPTURES,
  NAMES,
  NAME_OF_DIALOG,
  NUMBERED_DRAFT_EXPECTED,
  PANES_UNDER_LOCK,
  REAL_DIALOGS,
  RECHECKED_DIALOGS,
  SCREENS_BELOW,
  TRUSTS,
  UNCONFIRMED_FRAMES,
  WRAPPED_NAMES,
  boldRowUnderRuleOracle,
  hooksBelowComposerOracle,
  realDialogOracle,
  recheckOracle,
  threadNameOracle,
  unconfirmedFrameOracle,
  wrappedNameOracle,
  type ComposerAbove,
  type Entry,
  type HooksLastRow,
  type Ink,
  type Observation,
  type PaneUnderLock,
  type RealDialog,
  type RecheckedDialog,
  type ScreenBelow,
  type ThreadName,
  type Trust,
  type UnconfirmedFrame,
  type WrappedName,
} from './codex-thread-name-dialog-4918.oracle';

const WORKTREE_ID = 'wt-4918';

// ---------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------

const ESCAPES = /\x1b(?:\[[\d;:]*m|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const plain = (text: string): string => text.replace(ESCAPES, '');
const coloursOf = (row: string): string[] => row.match(ESCAPES) ?? [];

const fixture = (path: string): string => readFileSync(join(process.cwd(), 'tests/fixtures', path), 'utf8');
const capture = (name: string): string => fixture(`codex-composer-footer-4839/${name}.ansi`);
const dialog0166 = (name: string): string => fixture(`codex-dialogs-0166/${name}.txt`);

/** The thread names the captures were taken with; the last is cut by the pane's width. */
const CAPTURED_NAMES = ['Reply ok', 'Run sleep command', 'Run sleep…'];
/** The conversation above holds the same words, so the name is looked for this near the bottom only. */
const STATUS_BAR_SEARCH_ROWS = 8;
const NAME_COLOUR = '\x1b[38;2;166;227;161m';

interface NameRow {
  rows: string[];
  index: number;
  captured: string;
}

/** The one status bar row that shows the thread name. Throws when there is not exactly one. */
function findNameRow(screen: string): NameRow {
  const rows = screen.split('\n');
  const found: NameRow[] = [];
  for (let index = Math.max(0, rows.length - STATUS_BAR_SEARCH_ROWS); index < rows.length; index++) {
    const captured = CAPTURED_NAMES.find((name) => rows[index].includes(name));
    if (captured !== undefined) found.push({ rows, index, captured });
  }
  if (found.length !== 1) throw new Error(`expected one status bar row with the name, found ${found.length}`);
  return found[0];
}

/** `screen` with its thread name replaced, checked to differ in that row's words alone. */
function renamed(screen: string, name: string): string {
  const { rows, index, captured } = findNameRow(screen);
  const parts = rows[index].split(captured);
  if (parts.length !== 2) throw new Error('the name is in its row more than once');
  const after = rows.map((row, i) => (i === index ? parts.join(name) : row));
  const changed = after.filter((row, i) => row !== rows[i]).length;
  if (changed !== 1) throw new Error(`expected one changed row, got ${changed}`);
  if (coloursOf(after[index]).join() !== coloursOf(rows[index]).join()) throw new Error('the colours moved');
  if (!plain(after[index]).includes(name)) throw new Error('the name is not on the screen');
  return after.join('\n');
}

/** `screen` with a thread name that wraps onto a row of its own. */
function renamedWrapped(screen: string, name: WrappedName): string {
  const rows = renamed(screen, name.first).split('\n');
  const index = findNameRow(screen).index;
  if (!rows[index].includes(`${NAME_COLOUR}${name.first}`)) throw new Error('the name has another colour');
  rows.splice(index + 1, 0, `  ${NAME_COLOUR}${name.second}\x1b[39m`);
  return rows.join('\n');
}

const IDLE = capture('05-idle-after-turn');
/** 0.157: a composer with colours and no rules. Its status bar shows no name. */
const UNRULED_IDLE = fixture('codex-dialogs-0157/idle.txt');

/** Built before any row runs, so a capture the name cannot be replaced in fails the whole file. */
const NAMED_SCREENS: ReadonlyMap<string, string> = new Map(
  NAMED_CAPTURES.flatMap((name) => {
    const screen = capture(name);
    findNameRow(screen);
    return [
      [`${name}|null`, screen] as [string, string],
      ...NAMES.map((text): [string, string] => [`${name}|${text}`, renamed(screen, text)]),
    ];
  })
);

function namedScreen(captureName: string, text: string | null): string {
  const screen = NAMED_SCREENS.get(`${captureName}|${text}`);
  if (screen === undefined) throw new Error(`no screen for ${captureName} with ${text}`);
  return screen;
}

function unconfirmedScreen(frame: UnconfirmedFrame, name: ThreadName): string {
  if (frame === 'no-colour') return plain(renamed(IDLE, name));
  const rows = UNRULED_IDLE.split('\n');
  const bar = rows.findLastIndex((row) => row.includes('GPT-6-Sol low'));
  rows[bar] += ` · ${NAME_COLOUR}${name}\x1b[39m`;
  return rows.join('\n');
}

function withoutTrailingBlanks(screen: string): string[] {
  const rows = screen.split('\n');
  return rows.slice(0, rows.findLastIndex((row) => plain(row).trim() !== '') + 1);
}

/** A 0.166.0 hooks screen from its title down: the rows above it are the start-up heading. */
function hooks0166(name: string): string[] {
  const rows = withoutTrailingBlanks(dialog0166(name));
  const title = rows.findIndex((row) => /^\s*(?:Hooks|PermissionRequest hooks)$/.test(plain(row)));
  if (title < 0) throw new Error(`no title in ${name}`);
  return rows.slice(title);
}

function screenBelow(below: ScreenBelow, ink: Ink): string[] {
  const rows: Record<ScreenBelow, () => string[]> = {
    '0148-list': () => CODEX_HOOKS_LIST_PANE.split('\n'),
    '0148-detail': () => CODEX_HOOKS_DETAIL_PANE.split('\n'),
    '0148-both': () => [...CODEX_HOOKS_LIST_PANE.split('\n'), ...CODEX_HOOKS_DETAIL_PANE.split('\n')],
    '0166-list': () => hooks0166('hooks-list'),
    '0166-detail': () => hooks0166('hooks-detail'),
  };
  if (ink === 'as-is') return rows[below]();
  return rows[below]().map((row) => (plain(row).trim() === '' ? '' : `\x1b[2m${plain(row)}\x1b[0m`));
}

function hooksBelowComposer(composer: ComposerAbove, below: ScreenBelow, ink: Ink): string {
  if (composer === 'stuck-pane-0148') return CODEX_HOOKS_STUCK_PANE;
  const above = withoutTrailingBlanks(composer === 'ruled' ? IDLE : UNRULED_IDLE);
  return [...above, '', ...screenBelow(below, ink), ''].join('\n');
}

/** Everything under the closing rule replaced by a bold `›` row and the last row of a hooks screen. */
function boldRowUnderRule(lastRow: HooksLastRow): string {
  const rows = IDLE.split('\n');
  const rule = rows.findLastIndex((row) => /^─+$/.test(plain(row)));
  if (rule < 0 || rule !== findNameRow(IDLE).index - 1) throw new Error('no closing rule over the status bar');
  return [...rows.slice(0, rule + 1), '\x1b[1m› PermissionRequest \x1b[0m', lastRow, ''].join('\n');
}

// ---------------------------------------------------------------------------
// The pane
// ---------------------------------------------------------------------------

/** What the pane shows, and the keys that move it on. Any other key changes nothing. */
interface Pane {
  text: string;
  moves: Record<string, Pane>;
}

const still = (text: string): Pane => ({ text, moves: {} });
const READY = still(IDLE);

const DIALOG_SCREENS: Readonly<Record<RealDialog, string>> = {
  trust: CODEX_TRUST_DIALOG_PANE,
  update: CODEX_UPDATE_DIALOG_PANE,
  'press-enter': ['  A new model is available.', '', '  Press enter to continue'].join('\n'),
  'hooks-review': CODEX_HOOKS_REVIEW_PANE,
  'hooks-list': CODEX_HOOKS_LIST_PANE,
  'hooks-detail': CODEX_HOOKS_DETAIL_PANE,
  'hooks-settled': dialog0166('hooks-list-trusted'),
};

/** A real dialog: its own key leads to the composer. */
function dialogPane(dialog: RealDialog, trust: Trust): Pane {
  return { text: DIALOG_SCREENS[dialog], moves: { [DIALOG_KEYS[dialog][trust]]: READY } };
}

interface Scene {
  entry: Entry;
  trust: Trust;
  pane: Pane;
  /** Another writer takes the input lock right after the first poll's read, and the pane becomes this. */
  underLock?: Pane;
}

const ENV_KEYS = ['CODEX_HOME', CODEX_HOOK_TRUST_ENV_VAR, CODEX_UPDATE_DIALOG_ENV_VAR];

/** Run one entry over one scene. Leaves no clock, lock, variable or directory behind. */
async function observe(scene: Scene): Promise<Observation> {
  const { entry, trust } = scene;
  const savedEnv = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  const codexHome = makeTempDir('codex-4918-home-');
  const worktree = makeTempDir('codex-4918-worktree-');
  try {
    // The launch really writes `hooks.json` and the relay there.
    process.env.CODEX_HOME = codexHome;
    delete process.env[CODEX_HOOK_TRUST_ENV_VAR];
    delete process.env[CODEX_UPDATE_DIALOG_ENV_VAR];
    if (trust === 'withheld') {
      mkdirSync(join(worktree, '.codex'));
      writeFileSync(join(worktree, '.codex', 'hooks.json'), '{"hooks":{}}');
    }
    vi.useFakeTimers();
    resetInstanceInputLocks();

    const tool = new CodexTool();
    const session = tool.getSessionName(WORKTREE_ID);
    const keys: string[] = [];
    const sends: string[] = [];
    let current = scene.pane;
    let underLock = scene.underLock;
    let reads = 0;
    let launchLineTyped = false;
    const press = (key: string): void => {
      keys.push(key);
      current = current.moves[key] ?? current;
    };

    vi.mocked(hasSession).mockResolvedValue(entry === 'send');
    vi.mocked(getSessionWorkingDirectory).mockResolvedValue(worktree);
    vi.mocked(capturePane).mockImplementation(async (_session: string, range?: unknown) => {
      reads++;
      const shown = current.text;
      // A poll asks for a number of rows; the liveness probe of a send does not.
      if (underLock !== undefined && typeof range === 'number') {
        const next = underLock;
        underLock = undefined;
        void withInstanceInputLock(session, async () => {
          current = next;
          await new Promise((resolve) => setTimeout(resolve, 100));
        });
      }
      return shown;
    });
    vi.mocked(sendKeys).mockImplementation(async (_session, text, sendEnter = true) => {
      if (entry === 'start' && sendEnter && !launchLineTyped) {
        launchLineTyped = true;
        return;
      }
      press(sendEnter ? `${text}+Enter` : text);
    });
    vi.mocked(sendSpecialKey).mockImplementation(async (_session, key) => {
      press(String(key));
    });
    vi.mocked(sendMessageWithSubmitVerification).mockImplementation((async (options: { message: string }) => {
      sends.push(options.message);
    }) as never);

    const running = entry === 'start' ? tool.startSession(WORKTREE_ID, worktree) : tool.sendMessage(WORKTREE_ID, BODY);
    const settled = running.then(
      () => 'done',
      (error: unknown) => (error instanceof Error ? error.message : String(error))
    );
    await vi.runAllTimersAsync();
    const outcome = await settled;
    if (underLock !== undefined) throw new Error('the other writer never took the lock');
    return { keys, sends, outcome, reads: entry === 'start' ? reads : null };
  } finally {
    resetInstanceInputLocks();
    vi.useRealTimers();
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    removeTempDir(codexHome);
    removeTempDir(worktree);
  }
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

const SAME_COMPOSER = 'the composer is at the bottom, so the thread name must not change the answer';

defineTableTest<Observation>({
  name: 'Issue #4918: a thread name with the words of a dialog, over every capture that shows a name',
  axes: {
    name: {
      values: [null, ...NAMES],
      neutral: null,
      label: (value) => (value === null ? '[対照] as captured' : `[先に赤] ${String(value)}`),
      alike: NAMES.map((value) => ({ value, reason: SAME_COMPOSER })),
    },
    capture: {
      values: NAMED_CAPTURES,
      neutral: NAMED_CAPTURES[0],
      alike: NAMED_CAPTURES.slice(1).map((value) => ({
        value,
        reason: 'idle, working, interrupted or narrow: each shows the composer at the bottom',
      })),
    },
    entry: { values: ENTRIES, neutral: 'start' },
    trust: {
      values: TRUSTS,
      neutral: 'granted',
      alike: [{ value: 'withheld', reason: 'no hooks screen is up, so there is no trust to give or withhold' }],
    },
  },
  oracle: threadNameOracle,
  run: (row) =>
    observe({
      entry: row.entry as Entry,
      trust: row.trust as Trust,
      pane: still(namedScreen(row.capture as string, row.name as string | null)),
    }),
});

defineTableTest<Observation>({
  name: 'Issue #4918: a thread name wrapped onto a second row',
  axes: {
    name: {
      values: WRAPPED_NAMES,
      neutral: WRAPPED_NAMES[0],
      label: (value) => {
        const name = value as WrappedName;
        return `${name.redFirst ? '[先に赤]' : '[対照]'} ${name.first} | ${name.second}`;
      },
      alike: WRAPPED_NAMES.slice(1).map((value) => ({ value, reason: SAME_COMPOSER })),
    },
    entry: { values: ENTRIES, neutral: 'start' },
  },
  oracle: wrappedNameOracle,
  run: (row) =>
    observe({
      entry: row.entry as Entry,
      trust: 'granted',
      pane: still(renamedWrapped(IDLE, row.name as WrappedName)),
    }),
});

defineTableTest<Observation>({
  name: 'Issue #4918: a real dialog keeps its answer',
  axes: {
    dialog: { values: REAL_DIALOGS, neutral: 'trust', label: (value) => `[対照] ${String(value)}` },
    entry: { values: ENTRIES, neutral: 'start' },
    trust: { values: TRUSTS, neutral: 'granted' },
  },
  oracle: realDialogOracle,
  run: (row) => {
    const trust = row.trust as Trust;
    return observe({ entry: row.entry as Entry, trust, pane: dialogPane(row.dialog as RealDialog, trust) });
  },
});

defineTableTest<Observation>({
  name: 'Issue #4918: a hooks screen below the composer that answers to no key',
  axes: {
    composer: {
      values: COMPOSERS_ABOVE,
      neutral: 'ruled',
      label: (value) => `[対照] ${String(value)}`,
      alike: COMPOSERS_ABOVE.slice(1).map((value) => ({
        value,
        reason: 'the hooks screen is what the pane shows, however the composer above it is drawn',
      })),
    },
    below: {
      values: SCREENS_BELOW,
      neutral: '0148-list',
      alike: [{ value: '0166-list', reason: 'the same screen in the wording of 0.166.0' }],
    },
    ink: {
      values: INKS,
      neutral: 'as-is',
      alike: [{ value: 'dim', reason: 'the words name the screen, not their colour' }],
    },
    entry: { values: ENTRIES, neutral: 'start' },
    trust: { values: TRUSTS, neutral: 'granted' },
  },
  exclude: [
    {
      when: (row) => row.composer === 'stuck-pane-0148' && (row.below !== '0148-both' || row.ink !== 'as-is'),
      reason: 'CODEX_HOOKS_STUCK_PANE is one recorded pane: the 0.148.0 list and detail, without colours',
    },
  ],
  oracle: hooksBelowComposerOracle,
  run: (row) =>
    observe({
      entry: row.entry as Entry,
      trust: row.trust as Trust,
      pane: still(hooksBelowComposer(row.composer as ComposerAbove, row.below as ScreenBelow, row.ink as Ink)),
    }),
});

defineTableTest<Observation>({
  name: 'Issue #4918: a bold `›` row and the last row of a hooks screen directly under the closing rule',
  axes: {
    lastRow: {
      values: HOOKS_LAST_ROWS,
      neutral: HOOKS_LAST_ROWS[0],
      label: (value) => `[対照] ${String(value)}`,
      alike: [{ value: HOOKS_LAST_ROWS[3], reason: 'the same list in the wording of 0.148.0' }],
    },
    entry: { values: ENTRIES, neutral: 'start' },
    trust: { values: TRUSTS, neutral: 'granted' },
  },
  oracle: boldRowUnderRuleOracle,
  run: (row) =>
    observe({
      entry: row.entry as Entry,
      trust: row.trust as Trust,
      pane: still(boldRowUnderRule(row.lastRow as HooksLastRow)),
    }),
});

defineTableTest<Observation>({
  name: 'Issue #4918: the pane read again after another writer held the input lock',
  axes: {
    underLock: {
      values: PANES_UNDER_LOCK,
      neutral: 'same-dialog',
      label: (value) =>
        (value as PaneUnderLock) === 'same-dialog'
          ? '[対照] the dialog is still up'
          : '[先に赤] a composer whose thread name says the same',
    },
    dialog: { values: RECHECKED_DIALOGS, neutral: 'hooks-review' },
    entry: { values: ENTRIES, neutral: 'start' },
  },
  exclude: [
    {
      when: (row) => row.entry === 'send' && LAUNCH_ONLY_DIALOGS.includes(row.dialog as string),
      reason: 'a send types no answer to these dialogs, so it never reads them again',
    },
  ],
  oracle: recheckOracle,
  run: (row) => {
    const dialog = row.dialog as RecheckedDialog;
    const pane = dialogPane(dialog, 'granted');
    return observe({
      entry: row.entry as Entry,
      trust: 'granted',
      pane,
      underLock: row.underLock === 'same-dialog' ? pane : still(renamed(IDLE, NAME_OF_DIALOG[dialog])),
    });
  },
});

defineTableTest<Observation>({
  name: 'Issue #4918: limits — without colours or rules the box is not confirmed, and the name still reads as a dialog',
  axes: {
    name: { values: NAMES, neutral: NAMES[0], label: (value) => `[対照] ${String(value)}` },
    frame: {
      values: UNCONFIRMED_FRAMES,
      neutral: 'no-colour',
      alike: [{ value: 'no-rules', reason: 'neither frame has a confirmed closing rule' }],
    },
    entry: { values: ENTRIES, neutral: 'start' },
  },
  oracle: unconfirmedFrameOracle,
  run: (row) =>
    observe({
      entry: row.entry as Entry,
      trust: 'granted',
      pane: still(unconfirmedScreen(row.frame as UnconfirmedFrame, row.name as ThreadName)),
    }),
});

// ---------------------------------------------------------------------------
// Single rows
// ---------------------------------------------------------------------------

describe('Issue #4918: single screens', () => {
  it.each(ENTRIES)('[対照] a draft whose second row is a numbered option is not ready: %s', async (entry) => {
    const observed = await observe({ entry, trust: 'granted', pane: still(capture('54-nobar-typed-both')) });
    expect(observed).toStrictEqual(NUMBERED_DRAFT_EXPECTED[entry]);
  });

  it('[対照] 0.166.0 with trust withheld: moves the cursor to the third row, then confirms it', async () => {
    const onThree = dialog0166('hooks-review-cursor-2')
      .replace('› 2. Trust all', '  2. Trust all')
      .replace('  3. Continue without', '› 3. Continue without');
    expect(plain(onThree)).toContain('› 3. Continue without');
    expect(plain(onThree)).not.toContain('› 2.');
    const pane: Pane = {
      text: dialog0166('hooks-review'),
      moves: { '3': { text: onThree, moves: { Enter: READY } } },
    };
    expect(await observe({ entry: 'start', trust: 'withheld', pane })).toStrictEqual(CURSOR_DECLINE_EXPECTED);
  });
});

describe('Issue #4918: the status reading the real sender asks for sees no open prompt', () => {
  const screens = NAMED_CAPTURES.flatMap((name) => NAMES.map((text) => ({ name, text })));

  it.each(screens)('[対照] $name, $text', ({ name, text }) => {
    expect(detectSessionStatus(namedScreen(name, text), 'codex').hasActivePrompt).toBe(false);
  });

  it('[対照] an approval that is open is seen', () => {
    expect(detectSessionStatus(CODEX_APPROVAL_PANE, 'codex').hasActivePrompt).toBe(true);
  });
});

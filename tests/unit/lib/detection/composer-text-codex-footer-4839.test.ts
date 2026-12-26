/**
 * Issue #4839 PR-1: in a narrow pane codex's status bar wraps, four rows or more lie
 * under the composer's closing rule, and every send was refused although the composer
 * was empty. The box is now confirmed when every one of those rows is a footer row.
 *
 *  - captures: the 45 screens of codex-cli 0.179.0 through every reader of the send,
 *    and the state side. Red before the fix: 26 and 27, nothing else.
 *  - composed frames: what is under the closing rule x what the composer holds. Red
 *    before the fix: the footers of four rows or more that are footer rows throughout.
 *  - the state side (status, reason, dialog, interrupted, turn active) answers as it did
 *    before the fix. Green before and after; it moves with PR-3.
 *  - who asks for the state side's limit: only `tools/codex/live-region.ts`.
 *
 * @vitest-environment node
 */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/tmux/tmux', () => ({
  sendKeys: vi.fn().mockResolvedValue(undefined),
  sendSpecialKeys: vi.fn().mockResolvedValue(undefined),
  capturePane: vi.fn().mockResolvedValue(''),
  clearInputLine: vi.fn().mockResolvedValue(undefined),
  clearComposerLine: vi.fn().mockResolvedValue(undefined),
  clearComposerPasteToken: vi.fn().mockResolvedValue(undefined),
  exactTarget: (name: string) => `=${name}:`,
}));
vi.mock('@/lib/tmux/tmux-capture-cache', () => ({ invalidateCache: vi.fn() }));

import { defineTableTest } from '@tests/helpers/table-test';
import { resolveComposerSpec } from '@/lib/cli-tools/composer-spec';
import { classifyPasteLanded, classifySubmitWithRule } from '@/lib/cli-tools/submit-composer-read';
import { sendMessageWithSubmitVerification } from '@/lib/cli-tools/submit-verified-sender';
import { codexComposerShowsWholeBody } from '@/lib/cli-tools/submit-verified-sender-composer';
import { stripAnsi } from '@/lib/detection/ansi';
import {
  extractComposerText,
  extractLiveComposerText,
  findCodexInputBox,
  findCodexRuleClosingRow,
} from '@/lib/detection/composer-text';
import { detectSessionStatus } from '@/lib/detection/status-detector';
import {
  getCodexActiveDialog,
  getCodexLifecycleDialog,
  isCodexTurnActive,
  isCodexTurnInterruptedFrame,
} from '@/lib/detection/tools/codex/patterns';
import { normalizeFrame } from '@/lib/detection/tools/frame';
import { judgeEnterFallback } from '@/lib/polling/auto-yes-enter-fallback';
import { clearComposer, readClearComposer } from '@/lib/session/composer-clear';
import { capturePane, clearComposerLine, sendKeys, sendSpecialKeys } from '@/lib/tmux/tmux';
import {
  ABOVE_IDS,
  CAPTURES,
  CARRIED,
  CONFIRMED_FOOTERS,
  CONTENT_IDS,
  FOOTER_IDS,
  GLYPH_ROWS,
  NEUTRAL_FOOTER,
  NO_LIVE_BOX,
  OLD_RULES,
  SEND_CONTENTS,
  STATE_FOOTERS,
  TOKEN_DRAFT_WITH,
  TOKEN_DRAFT_WITHOUT_BOX,
  bodyOf,
  captureBody,
  captureOf,
  expectedCapture,
  expectedSend,
  expectedState,
  frameOf,
  glyphFrame,
  manyRuledRows,
  noLiveBox,
  type AboveId,
  type CaptureReading,
  type ContentId,
  type FooterId,
  type Reading,
  type SendReading,
  type StateReading,
} from './composer-text-codex-footer-4839.oracle';

const SPEC = resolveComposerSpec('codex');
const id = (value: unknown): string => String(value);

async function readSend(frame: string, body: string): Promise<SendReading> {
  const rows = frame.split('\n');
  const box = findCodexInputBox(rows);
  const keys: string[] = [];
  const cleared = await clearComposer('s-4839', 'codex', {
    capture: async () => frame,
    sendClear: async () => void keys.push('U'),
    sendClearPasteToken: async () => void keys.push('B'),
    delay: async () => undefined,
  });
  const submit = classifySubmitWithRule(frame, 'codex', body);
  return {
    extract: extractComposerText(frame, 'codex') as Reading,
    live: extractLiveComposerText(frame, 'codex') as Reading,
    clear: readClearComposer(frame, 'codex') as Reading,
    box: box && { first: box.firstRow, last: box.lastRow, closing: findCodexRuleClosingRow(rows, box.firstRow) },
    clearing: { cleared: cleared.cleared, keys: keys.join('') },
    landed: classifyPasteLanded(frame, 'codex', body),
    whole: codexComposerShowsWholeBody(frame, body, SPEC),
    enter: `${submit.state}/${submit.rule}`,
  };
}

function readState(frame: string): StateReading {
  const status = detectSessionStatus(frame, 'codex');
  const normalized = normalizeFrame(frame, 'codex');
  const rows = frame.trimEnd().split('\n');
  return {
    status: `${status.status}/${status.reason}`,
    activePrompt: status.hasActivePrompt,
    dialog: getCodexActiveDialog(normalized),
    lifecycle: getCodexLifecycleDialog(normalized),
    interrupted: isCodexTurnInterruptedFrame(rows.map(stripAnsi)),
    turnActive: isCodexTurnActive(rows, 20),
  };
}

defineTableTest<CaptureReading>({
  name: 'Issue #4839: the 45 screens of codex 0.179.0',
  axes: {
    capture: {
      values: CAPTURES,
      neutral: '01-composer-empty',
      label: id,
      alike: [{ value: '00-startup-recap', reason: 'the same idle composer on the same row' }],
    },
  },
  oracle: expectedCapture,
  run: async (row) => {
    const frame = captureOf(row.capture as string);
    return { ...(await readSend(frame, captureBody(row.capture as string))), state: readState(frame) };
  },
});

defineTableTest<SendReading>({
  name: 'Issue #4839: what is under the closing rule, through every reader of the send',
  axes: {
    footer: {
      values: FOOTER_IDS,
      neutral: NEUTRAL_FOOTER,
      label: id,
      alike: CONFIRMED_FOOTERS.map((value) => ({
        value,
        reason: 'the claim of the row: a confirmed box reads the same whatever is under it',
      })),
    },
    content: { values: SEND_CONTENTS, neutral: 'placeholder', label: id },
    above: { values: ['idle', 'working'], neutral: 'idle', label: id },
  },
  oracle: expectedSend,
  run: (row) =>
    readSend(
      frameOf(row.above as AboveId, row.content as ContentId, row.footer as FooterId),
      bodyOf(row.content as ContentId)
    ),
});

const STATE_ALIKE = 'the record: the state side does not tell this row from the neutral one';
defineTableTest<StateReading>({
  name: 'Issue #4839: the state side answers as before the fix',
  axes: {
    footer: {
      values: STATE_FOOTERS,
      neutral: NEUTRAL_FOOTER,
      label: id,
      alike: ['5 rows, footer', '4 rows, default colour: Approve this change?'].map((value) => ({ value, reason: STATE_ALIKE })),
    },
    content: {
      values: CONTENT_IDS,
      neutral: 'placeholder',
      label: id,
      alike: [
        'bare',
        'one line',
        'two lines',
        'one blank row',
        'press enter to confirm',
        '(y/n)',
        'numbered options',
        'a › option',
        'a whole approval',
        'pager',
        'an interrupted row',
      ].map((value) => ({ value, reason: STATE_ALIKE })),
    },
    above: {
      values: ABOVE_IDS,
      neutral: 'idle',
      label: id,
      alike: [{ value: 'interrupted', reason: STATE_ALIKE }],
    },
  },
  oracle: expectedState,
  run: (row) => readState(frameOf(row.above as AboveId, row.content as ContentId, row.footer as FooterId)),
});

describe('Issue #4839: rows the tables do not cross', () => {
  it.each(['4 rows, footer', '3 rows, footer'] as FooterId[])(
    'a capture without ANSI attributes confirms no box, as before the fix (%s)',
    (footer) => {
      const frame = stripAnsi(frameOf('idle', 'one line', footer));
      const none = { state: 'no_composer', text: '' };
      expect(extractComposerText(frame, 'codex')).toEqual(none);
      expect(extractLiveComposerText(frame, 'codex')).toEqual(none);
      expect(readClearComposer(frame, 'codex')).toEqual(none);
    }
  );

  it('an escape sequence cut short in the footer hides the rows after it: no box', () => {
    const cut = frameOf('idle', 'placeholder', '4 rows, default colour: Approve this change?').replace('repo\u001b[39m ·', 'repo\u001b[39m ·\u001b]8;;');
    expect(cut).toContain('\u001b]8;;\n');
    expect(findCodexInputBox(cut.split('\n'))).toBeNull();
  });

  it('an old box further up is not closed by its own rule over coloured rows and a blank one', () => {
    const [old, live] = [frameOf('idle', 'placeholder', '4 rows, footer'), frameOf('idle', 'one line', '4 rows, dim: Press enter to continue')];
    expect(readClearComposer(`${old}\n\n${live}`, 'codex').state).toBe('content');
  });
});

describe('Issue #4839: a `›` row under the closing rule', () => {
  const states = (frame: string): string[] => [extractComposerText(frame, 'codex').state, readClearComposer(frame, 'codex').state];

  it.each(Object.entries(GLYPH_ROWS))('four rows: never an empty composer (%s)', (_name, { row, four }) => {
    expect(states(glyphFrame(row, 4))).toEqual(four);
  });

  it.each(Object.entries(GLYPH_ROWS))('three rows: as before the fix (%s)', (_name, { row, three }) => {
    expect(states(glyphFrame(row, 3))).toEqual(three);
  });
});

describe('Issue #4839: attributes carried into the footer from above it', () => {
  it.each(Object.entries(CARRIED))('%s', (_name, { rows, state }) => {
    expect(readClearComposer(rows.join('\n'), 'codex').state).toBe(state);
  });
});

describe('Issue #4839: an old, empty box above, and the one in use not drawn whole', () => {
  const states = (frame: string): string[] =>
    [readClearComposer(frame, 'codex'), extractComposerText(frame, 'codex'), extractLiveComposerText(frame, 'codex')].map(
      ({ state }) => state
    );

  it.each(NO_LIVE_BOX)('neither rule nor › row, a draft of %i rows of key hints: refused as before the fix', (count) => {
    expect(states(noLiveBox(count))).toEqual(['content', 'no_composer', 'no_composer']);
  });

  // Allowed by the user on 2026-12-21; composed only, seen in no capture. Before the fix: refused.
  it('限界: the same with a paste token as its first row reads as an empty composer', () => {
    expect(states(TOKEN_DRAFT_WITHOUT_BOX)).toEqual(['ghost', 'ghost', 'ghost']);
  });

  it.each(Object.entries(TOKEN_DRAFT_WITH))('control: with %s drawn it does not', (_name, frame) => {
    for (const state of states(frame)) expect(['content', 'no_composer']).toContain(state);
  });

  it.each(Object.entries(OLD_RULES))('no older rule closes the box of a live › row (%s)', (_name, rows) => {
    const read = readClearComposer(rows.join('\n'), 'codex');
    expect(read.state).toBe('content');
    expect(read.text).toContain('REAL\n');
  });
});

describe('Issue #4839: the way up from the bottom is walked once for a frame', () => {
  it('a rule above the row asked for does not close its box', () => {
    // No `›` row and no blank one stops the climb, so it arrives at the opening rule itself.
    const rows = frameOf('idle', 'placeholder', '1 row, footer').split('\n').filter((row) => !row.includes('›'));
    const opening = rows.findIndex((row) => row.includes('─'));
    const frame = [...rows.slice(0, opening + 1), '  typed', ...rows.slice(opening + 2)];
    expect(findCodexRuleClosingRow(frame, opening + 1)).toBe(-1);
  });

  /** How often a row in the middle of the footer is read. */
  const readsOfFooterRow = (count: number): number => {
    const rows = manyRuledRows(count, 30);
    const watched = String(rows.length - 15);
    let reads = 0;
    findCodexInputBox(
      new Proxy(rows, {
        get(target, key, receiver) {
          if (key === watched) reads++;
          return Reflect.get(target, key, receiver);
        },
      })
    );
    return reads;
  };

  it('fifty › rows under a rule read the footer as often as two', () => {
    expect(readsOfFooterRow(2)).toBeGreaterThan(0);
    expect(readsOfFooterRow(50)).toBe(readsOfFooterRow(2));
  });
});

describe("Issue #4839: Auto-Yes's reading of the Enter fallback", () => {
  // Before the fix: `eligible: true`, `composerState: 'no_composer'`. Nothing sends that Enter (#3821).
  it('capture 26 has its composer on screen, so the fallback is not eligible', () => {
    expect(judgeEnterFallback('codex', captureOf('26-w30-idle-after-interrupt'), { NODE_ENV: 'test' })).toMatchObject({
      eligible: false,
      reason: 'composer-visible',
      composerState: 'ghost',
    });
  });
});

describe('Issue #4839: a send into the 30-column screen that was refused (capture 26)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('the body is typed and submitted, nothing is cleared', async () => {
    const idle = captureOf('26-w30-idle-after-interrupt');
    let pane = idle;
    vi.mocked(capturePane).mockImplementation((async () => pane) as never);
    vi.mocked(sendKeys).mockImplementation((async (_session: string, text: string) => {
      if (text !== '') pane = idle.replace(/\u001b\[2mAsk Codex to do anything\u001b\[0m/, text);
    }) as never);
    vi.mocked(sendSpecialKeys).mockImplementation((async (_session: string, keys: string[]) => {
      if (keys.includes('Enter')) pane = idle;
    }) as never);
    const settled = sendMessageWithSubmitVerification({ sessionName: 'mcbd-codex-4839', message: 'hello world', cliToolId: 'codex' }).then(
      () => null,
      (error: unknown) => error
    );
    await vi.runAllTimersAsync();
    expect(await settled).toBeNull();
    expect(clearComposerLine).not.toHaveBeenCalled();
    expect(vi.mocked(sendKeys).mock.calls.map((call) => call[1])).toContain('hello world');
  });
});

// ---------------------------------------------------------------------------
// Who passes the state side's limit
// ---------------------------------------------------------------------------

const REPO = path.resolve(__dirname, '../../../..');
/** Each function, and how many arguments a caller gives when it takes the default. */
const DEFAULT_ARGS: Record<string, number> = { findCodexInputBox: 1, findCodexRuleClosingRow: 2 };

/**
 * Every use of the two functions under `root`, by file: `<name> <default|"the argument">`
 * for a call, `<name> reference` for any other use than an import, an export or the
 * declaration (an alias would hide a call).
 */
function usesUnder(root: string): Record<string, string[]> {
  const found: Record<string, string[]> = {};
  for (const entry of readdirSync(root, { recursive: true }) as string[]) {
    if (!/\.tsx?$/.test(entry)) continue;
    const text = readFileSync(path.join(root, entry), 'utf8');
    if (!Object.keys(DEFAULT_ARGS).some((name) => text.includes(name))) continue;
    const source = ts.createSourceFile(entry, text, ts.ScriptTarget.Latest, true);
    const uses: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text in DEFAULT_ARGS) {
        const { parent } = node;
        if (ts.isCallExpression(parent) && parent.expression === node) {
          const extra = parent.arguments.slice(DEFAULT_ARGS[node.text]).map((arg) => arg.getText(source));
          uses.push(`${node.text} ${extra.length === 0 ? 'default' : extra.join(', ')}`);
        } else if (
          !(ts.isFunctionDeclaration(parent) && parent.name === node) &&
          !((ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) && parent.propertyName === undefined)
        ) {
          uses.push(`${node.text} reference`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (uses.length > 0) found[entry.split(path.sep).join('/')] = uses.sort();
  }
  return found;
}

describe('Issue #4839: only the state side keeps the limit of three rows', () => {
  let tmp = '';
  afterEach(() => {
    if (tmp !== '') rmSync(tmp, { recursive: true, force: true });
    tmp = '';
  });

  const EXPECTED = {
    'lib/cli-tools/submit-composer-read.ts': [
      'findCodexInputBox default',
      'findCodexInputBox default',
      'findCodexRuleClosingRow default',
      'findCodexRuleClosingRow default',
    ],
    'lib/detection/composer-text.ts': [
      'findCodexInputBox default',
      'findCodexInputBox default',
      // Inside `findCodexInputBox`, which hands on what it was given.
      'findCodexRuleClosingRow default',
      'findCodexRuleClosingRow footerLimit, climb',
      'findCodexRuleClosingRow footerLimit, climb',
    ],
    'lib/detection/tools/codex/live-region.ts': ["findCodexInputBox 'three-rows'"],
    'lib/detection/tools/codex/turn-region.ts': [
      'findCodexInputBox default',
      'findCodexInputBox default',
      'findCodexRuleClosingRow default',
    ],
  };

  it('every call in src/', () => {
    expect(usesUnder(path.join(REPO, 'src'))).toEqual(EXPECTED);
  });

  it('control: one more argument in a copy of a send reader is seen', () => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'cm-4839-'));
    const file = 'lib/cli-tools/submit-composer-read.ts';
    const text = readFileSync(path.join(REPO, 'src', file), 'utf8');
    const changed = text.replace('findCodexInputBox(raw)', "findCodexInputBox(raw, 'three-rows')");
    expect(changed).not.toBe(text);
    mkdirSync(path.join(tmp, path.dirname(file)), { recursive: true });
    writeFileSync(path.join(tmp, file), text);
    expect(usesUnder(tmp)).toEqual({ [file]: EXPECTED[file] });
    writeFileSync(path.join(tmp, file), changed);
    expect(usesUnder(tmp)[file]).toContain("findCodexInputBox 'three-rows'");
  });
});

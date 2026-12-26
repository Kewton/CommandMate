/**
 * Issue #4839 PR-3 — the screen reading of a confirmed codex box without a
 * recorded turn.
 *
 * The tables and materials live in `codex-turn-region-4839.oracle.ts`. This
 * file only hands each material to the same observation mouths the product
 * uses (the state chain, the live region, turn active, abandoned turn and the
 * codex dialog verdict) and holds them to the oracle.
 *
 * Observations never import the new `turn-region.ts`: while the fix is absent
 * they fail on the answer itself, not on a missing module.
 *
 * @vitest-environment node
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loggerMock = vi.hoisted(() => {
  const mock: {
    debug: ReturnType<typeof vi.fn>;
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
    withContext: () => unknown;
  } = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    withContext: () => mock,
  };
  return mock;
});
vi.mock('@/lib/logger', () => ({
  createLogger: () => loggerMock,
  generateRequestId: () => 'test-request-id',
}));

import { defineTableTest } from '@tests/helpers/table-test';
import { walkTree } from '@tests/helpers/tolerant-walk';
import { stripAnsi } from '@/lib/detection/ansi';
import { detectSessionStatus } from '@/lib/detection/status-detector';
import { normalizeFrame } from '@/lib/detection/tools/frame';
import { codexStatusDetector } from '@/lib/detection/tools/codex/detect';
import {
  getCodexActiveDialog,
  getCodexLifecycleDialog,
  isCodexTurnActive,
} from '@/lib/detection/tools/codex/patterns';
import { screenShowsAbandonedHookTurn } from '@/lib/detection/turn-abandoned';
import {
  LOG_FRAMES,
  LOG_THINKING_FRAMES,
  T1_CAPTURES,
  T1_INTERRUPTED_CHANGED,
  T1_STATUS_CHANGED,
  T1_TURN_ACTIVE_CHANGED,
  T2_ALIKE,
  T2_NEUTRAL,
  T2_SCENES,
  T3_NEUTRAL,
  T3_SCENES,
  T4_ALIKE,
  T4_NEUTRAL,
  T4_SCENES,
  T5_ALIKE,
  T5_NEUTRAL,
  T5_SCENES,
  T6_ALIKE,
  T6_NEUTRAL,
  T6_SCREENS,
  expectedT1,
  expectedT2,
  expectedT3,
  expectedT4,
  expectedT5,
  expectedT6,
  frameOfT1,
  frameOfT2,
  frameOfT6Old,
  logCapFrame,
  t1Label,
  type BoxReading,
  type CoreReading,
  type T1Reading,
  type T2Scene,
  type T3Scene,
  type T4Scene,
  type T5Scene,
  type T6Reading,
  type T6Screen,
} from './codex-turn-region-4839.oracle';

function readT1(raw: string): T1Reading {
  const status = detectSessionStatus(raw, 'codex');
  const normalized = normalizeFrame(raw, 'codex');
  const rows = raw.trimEnd().split('\n');
  const { startRow, composerEndRow } = normalized.liveRegion;
  return {
    status: `${status.status}/${status.reason}`,
    activePrompt: status.hasActivePrompt,
    turnActive: isCodexTurnActive(rows, 20),
    interrupted: screenShowsAbandonedHookTurn('codex', raw),
    atBottom: normalized.liveRegion.composerAtBottom,
    dialog: codexStatusDetector.detectDialog(normalized)?.kind ?? null,
    boxDiff: composerEndRow === undefined ? null : composerEndRow - startRow,
  };
}

function readT2(raw: string): BoxReading {
  const status = detectSessionStatus(raw, 'codex');
  const normalized = normalizeFrame(raw, 'codex');
  const rows = raw.trimEnd().split('\n');
  return {
    status: `${status.status}/${status.reason}`,
    activePrompt: status.hasActivePrompt,
    turnActive: isCodexTurnActive(rows, 20),
    interrupted: screenShowsAbandonedHookTurn('codex', raw),
    atBottom: normalized.liveRegion.composerAtBottom,
    dialog: codexStatusDetector.detectDialog(normalized)?.kind ?? null,
    startRow: normalized.liveRegion.startRow,
    endRow: normalized.liveRegion.composerEndRow ?? null,
  };
}

function readCore(raw: string): CoreReading {
  const status = detectSessionStatus(raw, 'codex');
  const normalized = normalizeFrame(raw, 'codex');
  const rows = raw.trimEnd().split('\n');
  return {
    status: `${status.status}/${status.reason}`,
    activePrompt: status.hasActivePrompt,
    turnActive: isCodexTurnActive(rows, 20),
    interrupted: screenShowsAbandonedHookTurn('codex', raw),
    atBottom: normalized.liveRegion.composerAtBottom,
    dialog: codexStatusDetector.detectDialog(normalized)?.kind ?? null,
  };
}

function readT6(raw: string): T6Reading {
  const status = detectSessionStatus(raw, 'codex');
  const normalized = normalizeFrame(raw, 'codex');
  const rows = raw.trimEnd().split('\n');
  return {
    status: `${status.status}/${status.reason}`,
    activePrompt: status.hasActivePrompt,
    atBottom: normalized.liveRegion.composerAtBottom,
    interrupted: screenShowsAbandonedHookTurn('codex', raw),
    turnActive: isCodexTurnActive(rows, 20),
    dialog: getCodexActiveDialog(normalized),
    lifecycle: getCodexLifecycleDialog(normalized),
  };
}

function readTurnBox(raw: string) {
  const status = detectSessionStatus(raw, 'codex');
  const normalized = normalizeFrame(raw, 'codex');
  const rows = raw.trimEnd().split('\n');
  return {
    status: `${status.status}/${status.reason}`,
    turnActive: isCodexTurnActive(rows, 20),
    interrupted: screenShowsAbandonedHookTurn('codex', raw),
    startRow: normalized.liveRegion.startRow,
    composerEndRow: normalized.liveRegion.composerEndRow ?? null,
  };
}

function readBoxRows(raw: string) {
  const normalized = normalizeFrame(raw, 'codex');
  return {
    startRow: normalized.liveRegion.startRow,
    composerEndRow: normalized.liveRegion.composerEndRow ?? null,
  };
}

function frameOfT6(screen: T6Screen): string {
  return screen.kind === 'stripped'
    ? stripAnsi(frameOfT1(screen.source))
    : frameOfT6Old(screen.source);
}

// ---------------------------------------------------------------------------
// T1 — the 45 captures
// ---------------------------------------------------------------------------

defineTableTest<T1Reading>({
  name: 'Issue #4839 PR-3: the 45 captures through every state reader (each row is 先に赤 or 対照)',
  axes: {
    capture: {
      values: T1_CAPTURES,
      neutral: '08-paste-small',
      label: t1Label,
    },
  },
  oracle: expectedT1,
  run: (row) => readT1(frameOfT1(row.capture as string)),
});

describe('Issue #4839 PR-3: the changed-capture lists are hand-pinned', () => {
  it('the three changed columns have the fixed counts and no repeated name in a list', () => {
    expect(T1_STATUS_CHANGED).toHaveLength(26);
    expect(T1_TURN_ACTIVE_CHANGED).toHaveLength(2);
    expect(T1_INTERRUPTED_CHANGED).toHaveLength(12);
    for (const names of [T1_STATUS_CHANGED, T1_TURN_ACTIVE_CHANGED, T1_INTERRUPTED_CHANGED]) {
      expect(new Set(names).size).toBe(names.length);
    }
  });
});

// ---------------------------------------------------------------------------
// T2 — turn x draft x footer (168 rows)
// ---------------------------------------------------------------------------

defineTableTest<BoxReading>({
  name: 'Issue #4839 PR-3: turn state x draft x footer on a confirmed box',
  axes: {
    scene: {
      values: T2_SCENES,
      neutral: T2_NEUTRAL,
      label: (value) => (value as T2Scene).label,
      alike: T2_ALIKE,
    },
  },
  oracle: expectedT2,
  run: (row) => readT2(frameOfT2(row.scene as T2Scene)),
});

// ---------------------------------------------------------------------------
// T3 — W1 shapes and positions
// ---------------------------------------------------------------------------

defineTableTest<CoreReading>({
  name: 'Issue #4839 PR-3: the working-row shape W1 and its look-alikes',
  axes: {
    scene: {
      values: T3_SCENES,
      neutral: T3_NEUTRAL,
      label: (value) => (value as T3Scene).label,
    },
  },
  oracle: expectedT3,
  run: (row) => readCore((row.scene as T3Scene).frame),
});

// ---------------------------------------------------------------------------
// T4 — quoted working / interrupted / Worked for rows
// ---------------------------------------------------------------------------

defineTableTest<CoreReading>({
  name: 'Issue #4839 PR-3: quoted turn text does not move the base reading',
  axes: {
    scene: {
      values: T4_SCENES,
      neutral: T4_NEUTRAL,
      label: (value) => (value as T4Scene).label,
      alike: T4_ALIKE,
    },
  },
  oracle: expectedT4,
  run: (row) => readCore((row.scene as T4Scene).frame),
});

// ---------------------------------------------------------------------------
// T5 — named rows
// ---------------------------------------------------------------------------

defineTableTest<CoreReading>({
  name: 'Issue #4839 PR-3: named rows for W2, E3, compact, confirmation forms and footer limits',
  axes: {
    scene: {
      values: T5_SCENES,
      neutral: T5_NEUTRAL,
      label: (value) => (value as T5Scene).label,
      alike: T5_ALIKE,
    },
  },
  oracle: expectedT5,
  run: (row) => readCore((row.scene as T5Scene).frame),
});

// ---------------------------------------------------------------------------
// T6 — what stays the same: stripped captures and old frames
// ---------------------------------------------------------------------------

defineTableTest<T6Reading>({
  name: 'Issue #4839 PR-3: stripped captures and old screens keep their before-fix readings',
  axes: {
    screen: {
      values: T6_SCREENS,
      neutral: T6_NEUTRAL,
      label: (value) => (value as T6Screen).label,
      alike: T6_ALIKE,
    },
  },
  oracle: expectedT6,
  run: (row) => readT6(frameOfT6(row.screen as T6Screen)),
});

// ---------------------------------------------------------------------------
// The confirmed box's head and end, and sequential reads
// ---------------------------------------------------------------------------

describe('Issue #4839 PR-3: the confirmed box head and end come from the rules', () => {
  it('hands the head and end in hand-written row numbers', () => {
    const baseline = T5_SCENES.find((scene) => scene.key === 'e1-baseline') as T5Scene;
    const baselineRows = baseline.frame.split('\n');
    expect(baselineRows).toHaveLength(6);
    const draftPrefix = baselineRows[2].slice(
      0,
      baselineRows[2].indexOf('\x1b[2mAsk Codex to do anything')
    );
    expect(draftPrefix.length).toBeGreaterThan(0);
    const threeLineDraft = [
      ...baselineRows.slice(0, 2),
      `${draftPrefix}first line`,
      '  › note to self',
      '  last line',
      ...baselineRows.slice(3),
    ].join('\n');
    expect(readBoxRows(threeLineDraft)).toEqual({ startRow: 2, composerEndRow: 4 });

    const confirmation = T5_SCENES.find((scene) => scene.key === 'confirmation|› pick') as T5Scene;
    expect(readBoxRows(confirmation.frame)).toEqual({ startRow: 2, composerEndRow: 2 });
  });

  it('keeps the composer at the bottom when a Claude picker footer row cuts the draft', () => {
    const baseline = T5_SCENES.find((scene) => scene.key === 'e1-baseline') as T5Scene;
    const baselineRows = baseline.frame.split('\n');
    const draftPrefix = baselineRows[2].slice(
      0,
      baselineRows[2].indexOf('\x1b[2mAsk Codex to do anything')
    );
    expect(draftPrefix.length).toBeGreaterThan(0);
    // Four chat rows keep the computed index positive, so a missing alignment
    // check fails the row numbers here instead of at the negative-index guard.
    const frame = [
      '  chat 1',
      '  chat 2',
      '  chat 3',
      '  chat 4',
      baselineRows[0],
      baselineRows[1],
      `${draftPrefix}first line`,
      '  Enter to select · ↑/↓ to navigate · Esc to cancel',
      '  last line',
      ...baselineRows.slice(3),
    ].join('\n');
    expect(readTurnBox(frame)).toEqual({
      status: 'ready/input_prompt',
      turnActive: false,
      interrupted: false,
      startRow: 6,
      composerEndRow: 7,
    });
    expect(normalizeFrame(frame, 'codex').liveRegion.composerAtBottom).toBe(true);
  });

  it('ends the composer above a trailing blank draft row', () => {
    const baseline = T5_SCENES.find((scene) => scene.key === 'e1-baseline') as T5Scene;
    const baselineRows = baseline.frame.split('\n');
    const draftPrefix = baselineRows[2].slice(
      0,
      baselineRows[2].indexOf('\x1b[2mAsk Codex to do anything')
    );
    expect(draftPrefix.length).toBeGreaterThan(0);
    const frame = [
      baselineRows[0],
      baselineRows[1],
      `${draftPrefix}first line`,
      '  second line',
      '',
      ...baselineRows.slice(3),
    ].join('\n');
    expect(readBoxRows(frame)).toEqual({ startRow: 2, composerEndRow: 3 });
  });
});

describe('Issue #4839 PR-3: two screens read in a row keep their own answers', () => {
  it('reads a capture pair and a single-character pair A, B, A, B', () => {
    const captureA = {
      status: 'ready/input_prompt',
      turnActive: false,
      interrupted: false,
      startRow: 16,
      composerEndRow: 16,
    };
    const captureB = {
      status: 'running/thinking_indicator',
      turnActive: true,
      interrupted: false,
      startRow: 32,
      composerEndRow: 32,
    };
    const captures = [frameOfT1('05-idle-after-turn'), frameOfT1('11-working-early')];
    const captureExpected = [captureA, captureB, captureA, captureB];
    const captureOrder = [captures[0], captures[1], captures[0], captures[1]];
    for (const [index, raw] of captureOrder.entries()) {
      expect(readTurnBox(raw), `capture read ${index + 1}`).toEqual(captureExpected[index]);
    }

    const baseline = (T5_SCENES.find((scene) => scene.key === 'e1-baseline') as T5Scene).frame;
    const lower = baseline.replace('Worked for', 'worked for');
    expect(lower).not.toBe(baseline);
    expect([...lower].filter((char, index) => char !== baseline[index])).toHaveLength(1);
    const e1Expected = [
      { status: 'ready/input_prompt', turnActive: false, interrupted: false, startRow: 2, composerEndRow: 2 },
      { status: 'running/thinking_indicator', turnActive: true, interrupted: false, startRow: 2, composerEndRow: 2 },
      { status: 'ready/input_prompt', turnActive: false, interrupted: false, startRow: 2, composerEndRow: 2 },
      { status: 'running/thinking_indicator', turnActive: true, interrupted: false, startRow: 2, composerEndRow: 2 },
    ];
    const e1Order = [baseline, lower, baseline, lower];
    for (const [index, raw] of e1Order.entries()) {
      expect(readTurnBox(raw), `single-character read ${index + 1}`).toEqual(e1Expected[index]);
    }
  });
});

// ---------------------------------------------------------------------------
// Structure: one place looks for the box
// ---------------------------------------------------------------------------

const REPO = path.resolve(__dirname, '../../../..');
const BOX_FUNCTIONS = ['findCodexInputBox', 'findCodexRuleClosingRow'] as const;

/**
 * Every use of the two box finders under `root`: `<name> call` or
 * `<name> reference`. Plain imports, exports and declarations are skipped.
 * This catches an accidentally added call or a function passed as a value.
 */
function boxUsesUnder(root: string): Record<string, string[]> {
  const found: Record<string, string[]> = {};
  walkTree(root, (full, name, stat) => {
    if (stat.isDirectory()) return;
    if (!/\.tsx?$/.test(name)) return;
    const text = readFileSync(full, 'utf8');
    if (!BOX_FUNCTIONS.some((fn) => text.includes(fn))) return;
    const source = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true);
    const uses: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && (BOX_FUNCTIONS as readonly string[]).includes(node.text)) {
        const { parent } = node;
        if (ts.isCallExpression(parent) && parent.expression === node) {
          uses.push(`${node.text} call`);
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
    if (uses.length > 0) {
      found[path.relative(root, full).split(path.sep).join('/')] = uses.sort();
    }
  });
  return found;
}

function filesContainingUnder(root: string, needle: string): string[] {
  const hits: string[] = [];
  walkTree(root, (full, name, stat) => {
    if (stat.isDirectory()) return;
    if (!/\.tsx?$/.test(name)) return;
    if (readFileSync(full, 'utf8').includes(needle)) {
      hits.push(path.relative(root, full).split(path.sep).join('/'));
    }
  });
  return hits.sort();
}

describe('Issue #4839 PR-3: the box is looked for in one place', () => {
  let tmp = '';
  afterEach(() => {
    if (tmp !== '') rmSync(tmp, { recursive: true, force: true });
    tmp = '';
  });

  it('only turn-region.ts under tools/codex/ uses findCodexInputBox or findCodexRuleClosingRow', () => {
    expect(Object.keys(boxUsesUnder(path.join(REPO, 'src/lib/detection/tools/codex')))).toEqual(['turn-region.ts']);
  });

  it('control: one reference added to a copy of detect.ts is found', () => {
    // The scan finds an accidentally added reference; deliberate aliasing or
    // hiding is outside what this static check claims.
    tmp = mkdtempSync(path.join(os.tmpdir(), 'cm-4839-box-'));
    const dir = path.join(tmp, 'tools/codex');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'detect.ts');
    const original = readFileSync(path.join(REPO, 'src/lib/detection/tools/codex/detect.ts'), 'utf8');
    writeFileSync(file, original);
    expect(boxUsesUnder(tmp)).toEqual({});
    writeFileSync(file, `${original}\nexport const accidentalBoxReader = findCodexInputBox;\n`);
    expect(Object.keys(boxUsesUnder(tmp))).toEqual(['tools/codex/detect.ts']);
  });

  it("the legacy 'three-rows' footer limit is gone from src/", () => {
    expect(filesContainingUnder(path.join(REPO, 'src'), 'three-rows')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Logging: a working-shaped row without dim is not evidence
// ---------------------------------------------------------------------------

const WORKING_ROW_LOG = 'codexWorkingRowWithoutDim';

describe('Issue #4839 PR-3: a working-shaped row without dim is logged once', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('logs once for a non-dim working row and never for the dim row or a draft line', () => {
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      detectSessionStatus(LOG_FRAMES.nonDim, 'codex');
      detectSessionStatus(LOG_FRAMES.nonDim, 'codex');

      const nonDimWarns = loggerMock.warn.mock.calls.filter((call) => call[0] === WORKING_ROW_LOG);
      expect(nonDimWarns).toHaveLength(1);

      loggerMock.warn.mockClear();
      detectSessionStatus(LOG_FRAMES.dim, 'codex');
      detectSessionStatus(LOG_FRAMES.draft, 'codex');
      expect(loggerMock.warn.mock.calls.filter((call) => call[0] === WORKING_ROW_LOG)).toHaveLength(0);
      expect(consoleLog).not.toHaveBeenCalled();
    } finally {
      consoleLog.mockRestore();
    }
  });

  it('logs once across the elapsed seconds of a non-dim Thinking row', () => {
    for (const frame of LOG_THINKING_FRAMES) detectSessionStatus(frame, 'codex');
    const warns = loggerMock.warn.mock.calls.filter((call) => call[0] === WORKING_ROW_LOG);
    expect(warns).toHaveLength(1);
  });

  it('bounds the remembered lines', () => {
    for (let i = 0; i < 80; i++) detectSessionStatus(logCapFrame(i), 'codex');
    const warns = loggerMock.warn.mock.calls.filter((call) => call[0] === WORKING_ROW_LOG);
    expect(warns.length).toBeGreaterThan(0);
    expect(warns.length).toBeLessThanOrEqual(64);
  });
});

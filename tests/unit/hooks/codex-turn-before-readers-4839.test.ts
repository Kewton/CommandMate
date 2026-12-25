/**
 * Issue #4839 (PR-2b-1, before the readers) — the fixes to make before any reader
 * imports `turn-record`: B (U/P times ahead of now), C (a marks table only
 * `parseCodexTurnMarks` can make), D (a time in a file name that does not exist or
 * is too far ahead).
 *
 * The B and D tables register through `defineTableTest`; each row's name ends in
 * 先に赤 (red before the fix) or 対照 (a control, green before and after). C is
 * judged by `tsc` alone: vitest does not type-check, so the C test stays green in
 * vitest both before and after the fix and the `@ts-expect-error` line is what
 * turns red before it.
 *
 * @vitest-environment node
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { isDeepStrictEqual } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import {
  judgeCodexTurn,
  parseCodexTurnMarks,
  readCodexTurn,
  resetCodexTurnRecords,
  type CodexTurnQuery,
} from '@/lib/hooks/sources/codex/turn-record';
import {
  buildTable,
  createVitestRegister,
  defineTableTest,
  type TableRegister,
  type TableRow,
} from '../../helpers/table-test';
import {
  beforeCodexTurnOracle,
  beforeDCodexTurnOracle,
  B_PENDING_LABELS,
  B_PENDING_VALUES,
  B_RECORD_LABELS,
  B_RECORD_VALUES,
  codexTurnOracle,
  dCodexTurnOracle,
  D_NAMES,
  D_NAME_VALUES,
  D_NOW,
  D_OLD_FILE_READING,
  D_OLD_LABELS,
  D_OLD_VALUES,
  D_OLD_TIME,
  NOW,
  pendingAt,
  type BeforeReadersReading,
  type BRecordKind,
  type BPendingKind,
  type DNameKey,
  type DOldKind,
} from './codex-turn-before-readers-4839.oracle';

/** The time-in-name boundary is pinned in UTC so a local-time or UTC parser reads it alike. */
const ORIGINAL_TZ = process.env.TZ;
process.env.TZ = 'UTC';
afterAll(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

/** Appends `[先に赤]` or `[対照]` to each row's name without touching the table's shape. */
function markedRegister(markers: ReadonlyMap<string, string>): TableRegister {
  return createVitestRegister({
    describe: (name, body) => {
      describe(name, body);
    },
    it: (name, fn) => {
      const marker = markers.get(name);
      it(marker === undefined ? name : `${name} [${marker}]`, fn);
    },
  });
}

function markerOf(
  after: BeforeReadersReading,
  before: BeforeReadersReading
): '先に赤' | '対照' {
  return isDeepStrictEqual(after, before) ? '対照' : '先に赤';
}

// ---------------------------------------------------------------------------
// Lines of a synthetic record
// ---------------------------------------------------------------------------

function startLine(turnId: string, writtenAt: number, startedAt = writtenAt): string {
  return JSON.stringify({
    timestamp: new Date(writtenAt).toISOString(),
    type: 'event_msg',
    payload: {
      type: 'task_started',
      turn_id: turnId,
      root_turn_id: turnId,
      started_at: Math.floor(startedAt / 1000),
    },
  });
}

function namelessStartLine(writtenAt: number): string {
  return JSON.stringify({
    timestamp: new Date(writtenAt).toISOString(),
    type: 'event_msg',
    payload: { type: 'task_started' },
  });
}

function endLine(turnId: string, writtenAt: number): string {
  return JSON.stringify({
    timestamp: new Date(writtenAt).toISOString(),
    type: 'event_msg',
    payload: { type: 'task_complete', turn_id: turnId },
  });
}

function contentLine(writtenAt: number, kind = 'reasoning'): string {
  return JSON.stringify({
    timestamp: new Date(writtenAt).toISOString(),
    type: 'response_item',
    payload: { type: kind },
  });
}

const asText = (lines: readonly string[]): string => `${lines.join('\n')}\n`;
const CUT_RAW = '{"timestamp":"2027-01-15T07:00:00.000Z","type":"event_msg","payl';

/**
 * The six records of the B table:
 * - no_file: no record at all;
 * - closed: S(A) E(A), 300 s and 200 s ago;
 * - open: S(A), 300 s ago;
 * - unread: S(A) E(A), a cut line, then a readable line written 1 s after now
 *   (the newest line is a future time and must stay the basis for waiting, K3);
 * - nameless: S(A) E(A), then a start that names no turn, 120 s ago;
 * - tail: only the end of the file was read and it holds turn content, no mark.
 */
function marksOf(kind: BRecordKind): ReturnType<typeof parseCodexTurnMarks> | null {
  switch (kind) {
    case 'no_file':
      return null;
    case 'closed':
      return parseCodexTurnMarks(
        asText([
          startLine('A', NOW - 300_000, NOW - 300_000),
          endLine('A', NOW - 200_000),
        ]),
        true
      );
    case 'open':
      return parseCodexTurnMarks(asText([startLine('A', NOW - 300_000, NOW - 300_000)]), true);
    case 'unread':
      return parseCodexTurnMarks(
        asText([
          startLine('A', NOW - 300_000, NOW - 300_000),
          endLine('A', NOW - 200_000),
          CUT_RAW,
          contentLine(NOW + 1_000),
        ]),
        true
      );
    case 'nameless':
      return parseCodexTurnMarks(
        asText([
          startLine('A', NOW - 300_000, NOW - 300_000),
          endLine('A', NOW - 200_000),
          namelessStartLine(NOW - 120_000),
        ]),
        true
      );
    case 'tail':
      return parseCodexTurnMarks(asText([contentLine(NOW - 5_000)]), false);
    default:
      return null;
  }
}

const B_NAME = '[#4839 B] record × U × P: a time later than now is no basis for waiting (K3, K4)';

const bAxes = {
  record: {
    values: B_RECORD_VALUES,
    neutral: 'closed',
    label: (value: unknown) => B_RECORD_LABELS[value as BRecordKind],
  },
  u: {
    values: B_PENDING_VALUES,
    neutral: 'none',
    label: (value: unknown) => B_PENDING_LABELS[value as BPendingKind],
    alike: [
      { value: 'plus1ms', reason: '1 ミリ秒先は待っているの根拠にならないので、U が無いと同じ答え（K3）' },
      { value: 'plus1h', reason: '1 時間先も待っているの根拠にならないので、U が無いと同じ答え（K3）' },
    ],
  },
  p: {
    values: B_PENDING_VALUES,
    neutral: 'none',
    label: (value: unknown) => B_PENDING_LABELS[value as BPendingKind],
    alike: [
      { value: 'plus1ms', reason: '1 ミリ秒先は待っているの根拠にならないので、P が無いと同じ答え（K3）' },
      { value: 'plus1h', reason: '1 時間先も待っているの根拠にならないので、P が無いと同じ答え（K3）' },
    ],
  },
};

const bRun = (row: TableRow): BeforeReadersReading => {
  const marks = marksOf(row.record as BRecordKind);
  const uAt = pendingAt(row.u as BPendingKind);
  const pAt = pendingAt(row.p as BPendingKind);
  const query: CodexTurnQuery = {
    conversationId: null,
    prompt: uAt === null ? null : { turnId: 'B', at: uAt },
    inputAt: pAt,
  };
  return judgeCodexTurn(marks, query, NOW);
};

const bBuilt = buildTable({ name: B_NAME, axes: bAxes, oracle: codexTurnOracle, run: bRun });
const bMarkers = new Map(
  bBuilt.rows.map((row, index) => [
    bBuilt.names[index],
    markerOf(codexTurnOracle(row), beforeCodexTurnOracle(row)),
  ])
);

defineTableTest(
  { name: B_NAME, axes: bAxes, oracle: codexTurnOracle, run: bRun },
  markedRegister(bMarkers)
);

describe('[#4839 B K4][対照] the fix changes only waiting → no_record, and no open answer moves', () => {
  it('every differing row was waiting and becomes no_record; the open rows are untouched', () => {
    const changed = bBuilt.rows.filter(
      (row) => !isDeepStrictEqual(codexTurnOracle(row), beforeCodexTurnOracle(row))
    );
    expect(changed).toHaveLength(16);
    for (const row of changed) {
      expect(beforeCodexTurnOracle(row).answer).toBe('waiting');
      expect(codexTurnOracle(row)).toEqual({ answer: 'no_record', turnId: null, startedAt: null });
    }

    const openRows = bBuilt.rows.filter((row) => codexTurnOracle(row).answer === 'open');
    expect(openRows).toHaveLength(50);
    for (const row of openRows) {
      expect(codexTurnOracle(row)).toStrictEqual(beforeCodexTurnOracle(row));
    }
  });
});

// ---------------------------------------------------------------------------
// C: the marks table cannot be hand-built (tsc only)
// ---------------------------------------------------------------------------

describe('[#4839 C] only parseCodexTurnMarks can make a marks table (K5)', () => {
  it('[#4839 C][先に赤] a hand-built marks table is rejected by tsc (vitest does not type-check)', () => {
    const handBuilt = {
      turns: new Map<
        string,
        { startedAt: number | null; ended: boolean; settlesPrompt: boolean; settlesBefore: number | null }
      >(),
      last: null,
      unsettledFrom: null,
      whole: true,
      unreadable: false,
      contentOnlyTail: false,
    };
    // @ts-expect-error Issue #4839 K5: CodexTurnMarks must not be constructible outside turn-record (tsc fails here before the fix; vitest strips types and never sees it).
    const reading = judgeCodexTurn(handBuilt, { prompt: null, inputAt: null }, NOW);
    expect(reading).toEqual({ answer: 'no_record', turnId: null, startedAt: null });
  });
});

// ---------------------------------------------------------------------------
// D: the time in a file's name
// ---------------------------------------------------------------------------

const D_CONV = 'conv-d-4839';

function rolloutPath(home: string, time: string, conversationId: string): string {
  const path = join(
    home,
    'sessions',
    ...time.slice(0, 10).split('-'),
    `rollout-${time}-${conversationId}.jsonl`
  );
  mkdirSync(dirname(path), { recursive: true });
  return path;
}

function writeRollout(
  home: string,
  time: string,
  conversationId: string,
  text: string
): void {
  writeFileSync(rolloutPath(home, time, conversationId), text);
}

/** The newer file (if usable) holds an open turn B; the older one holds a closed A. */
const D_OPEN_B = asText([startLine('B', D_NOW - 1_000, D_NOW - 1_000)]);
const D_CLOSED_A = asText([
  startLine('A', D_NOW - 300_000, D_NOW - 300_000),
  endLine('A', D_NOW - 200_000),
]);
/** U(B) is 2 s before now: if the older file were read it would answer waiting A. */
const D_QUERY: CodexTurnQuery = {
  conversationId: D_CONV,
  prompt: { turnId: 'B', at: D_NOW - 2_000 },
  inputAt: null,
};

const D_NAME = '[#4839 D] the time in a file name must exist and be within now + 24 h (K6)';

const dAxes = {
  name: {
    values: D_NAME_VALUES,
    neutral: 'normal',
    label: (value: unknown) => D_NAMES[value as DNameKey].label,
    alike: [
      {
        value: 'plus24h',
        reason: '今 + 24 時間ちょうどはまだ先すぎないので、ふつうの名前と同じく新しいファイルが選ばれる（K6）',
      },
    ],
  },
  old: {
    values: D_OLD_VALUES,
    neutral: 'none',
    label: (value: unknown) => D_OLD_LABELS[value as DOldKind],
    alike: [
      {
        value: 'present',
        reason: '古いファイルの有無では答えは変わらない: 新しい名が選ばれる時は選ばれ、弾かれる時は古い方へ戻らない（K6）',
      },
    ],
  },
};

const dRun = async (row: TableRow): Promise<BeforeReadersReading> => {
  const key = row.name as DNameKey;
  const withOld = row.old === 'present';
  const home = mkdtempSync(join(tmpdir(), 'cm4839-before-d-'));
  try {
    resetCodexTurnRecords();
    writeRollout(home, D_NAMES[key].time, D_CONV, D_OPEN_B);
    if (withOld) writeRollout(home, D_OLD_TIME, D_CONV, D_CLOSED_A);
    return await readCodexTurn(D_QUERY, { codexHome: home, now: D_NOW });
  } finally {
    resetCodexTurnRecords();
    rmSync(home, { recursive: true, force: true });
  }
};

const dBuilt = buildTable({ name: D_NAME, axes: dAxes, oracle: dCodexTurnOracle, run: dRun });
const dMarkers = new Map(
  dBuilt.rows.map((row, index) => [
    dBuilt.names[index],
    markerOf(dCodexTurnOracle(row), beforeDCodexTurnOracle(row)),
  ])
);

defineTableTest(
  { name: D_NAME, axes: dAxes, oracle: dCodexTurnOracle, run: dRun },
  markedRegister(dMarkers)
);

describe('[#4839 D] a rejected name does not block the older file forever', () => {
  it('[#4839 D][先に赤] the file that was rejected is gone: the older file is read again', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cm4839-before-d-gone-'));
    try {
      resetCodexTurnRecords();
      writeRollout(home, D_OLD_TIME, D_CONV, D_CLOSED_A);
      const rejected = rolloutPath(home, D_NAMES.plus24h1s.time, D_CONV);
      writeFileSync(rejected, D_OPEN_B);

      expect(await readCodexTurn(D_QUERY, { codexHome: home, now: D_NOW })).toEqual({
        answer: 'no_record',
        turnId: null,
        startedAt: null,
      });

      rmSync(rejected);
      expect(await readCodexTurn(D_QUERY, { codexHome: home, now: D_NOW + 5_000 })).toEqual(
        D_OLD_FILE_READING
      );
    } finally {
      resetCodexTurnRecords();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

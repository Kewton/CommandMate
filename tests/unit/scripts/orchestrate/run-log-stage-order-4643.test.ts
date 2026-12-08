/**
 * The run order puts the formal verification after the review and its findings
 * (Issue #4643 PR-A1, human decision 2026-12-07 question 9 plan A).
 *
 * S12 remedy 4 says "verify once, after the review's findings are closed".
 * `STAGES` still read `contract, send, verify, review, findings, …`, so
 * `run-log.mjs status` sent a run that fell over back to `verify` right after
 * the send. The table below holds `summarize` to the reference reading
 * (run-log-stage-order-4643.oracle.ts) for every combination of the review (R),
 * findings (F), verify (V) and precheck (P) on one HEAD.
 *
 * What must not move (the gates): REQUIRED_RECORDS and its order,
 * ENV_BOUND_STAGES, what `missingRecords` reports (as a set), and publish-pr's
 * exit code — they are pinned by the atomic tests after the table.
 *
 * Every file is under os.tmpdir() and removed in afterEach.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertRow, defineTableTest, type TableRow } from '@tests/helpers/table-test';
import { STAGES, appendRecord, makeRecord, readRecords, summarize } from '../../../../scripts/orchestrate/run-log.mjs';
import { ENV_BOUND_STAGES, REQUIRED_RECORDS, missingRecords } from '../../../../scripts/orchestrate/pr-common.mjs';
import { main as publishMain } from '../../../../scripts/orchestrate/publish-pr.mjs';
import { fakeGit } from './pr-fake';
import {
  ORACLE_STAGES,
  ROW_HEAD,
  type Resume,
  type StageRow,
  resumeOracle,
  stageOrderOracle,
  wrongAnswers,
} from './run-log-stage-order-4643.oracle';

const SCRIPT = path.resolve(__dirname, '../../../../scripts/orchestrate/run-log.mjs');
const HEAD_A = ROW_HEAD;
const HEAD_B = 'b'.repeat(40);
const ISSUE = 4643;

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-run-log-order-4643-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const at = (minute: number) => new Date(Date.UTC(2026, 11, 8, 0, minute));
const record = (stage: string, result: string, minute: number, head?: string) =>
  makeRecord({ issue: ISSUE, stage, result, head }, at(minute));

/**
 * The records a row stands for, all on HEAD_A, written in the order the old
 * run wrote them (verify first): the order of the lines must not matter.
 */
function recordsOf(row: StageRow) {
  const records = [record('send', 'ok', 0, HEAD_A)];
  const states: Array<[string, string]> = [
    ['verify', row.V],
    ['review', row.R],
    ['findings', row.F],
    ['precheck', row.P],
  ];
  states.forEach(([stage, state], i) => {
    if (state !== 'none') records.push(record(stage, state, i + 1, HEAD_A));
  });
  return records;
}

function resumeOf(records: ReturnType<typeof record>[]): Resume {
  const [unit] = summarize(records);
  // summarize returns the stage names as strings; the row compares them as the oracle's names.
  return { reached: unit.reached as Resume['reached'], next: unit.next as Resume['next'], reason: unit.reason };
}

const table = defineTableTest<Resume>({
  name: 'status resumes at the first unmet stage of contract, send, review, findings, verify, precheck, … (#4643)',
  axes: {
    R: {
      values: ['ok', 'skip', 'none', 'fail'],
      neutral: 'ok',
      label: (value) => String(value),
      alike: [{ value: 'skip', reason: 'I7: review を skip で記録した Issue は review を満たす（ok と同じ答えが正しい）' }],
    },
    F: { values: ['ok', 'none', 'fail'], neutral: 'ok', label: (value) => String(value) },
    V: { values: ['ok', 'none', 'fail'], neutral: 'ok', label: (value) => String(value) },
    P: { values: ['ok', 'none'], neutral: 'ok', label: (value) => String(value) },
  },
  oracle: stageOrderOracle,
  run: (row: TableRow) => resumeOf(recordsOf(row as unknown as StageRow)),
});

describe('the judging side of the table rejects every wrong answer (negative control)', () => {
  const oracle = stageOrderOracle;

  it('the comparison takes the right answer of every row', async () => {
    for (const row of table.rows) await assertRow(() => oracle(row), oracle, row);
  });

  it('the comparison rejects (1) next / (2) reached replaced, (3) swapped, (4) done, in every row', async () => {
    /** Pinned exceptions: (row, kind, answer) that are not wrong in that row. None. */
    const PINNED: Array<{ row: string; kind: string; answer: string }> = [];
    const accepted: Array<{ row: string; kind: string; answer: string }> = [];
    let tried = 0;
    for (const [index, row] of table.rows.entries()) {
      for (const wrong of wrongAnswers(oracle(row))) {
        tried++;
        let passed = true;
        try {
          await assertRow(() => wrong.answer, oracle, row);
        } catch {
          passed = false;
        }
        if (passed) accepted.push({ row: table.names[index], kind: wrong.kind, answer: JSON.stringify(wrong.answer) });
      }
    }
    // Per row: (1) the 8 other stages as next, (2) the 8 other stages and null as reached, (3) swap, (4) done.
    expect(tried).toBe(table.rows.length * ((ORACLE_STAGES.length - 1) + ORACLE_STAGES.length + 2));
    for (const row of table.rows) {
      const right = oracle(row);
      expect(right.reached).not.toBeNull();
      expect(wrongAnswers(right).filter((wrong) => wrong.kind === 'reached' && wrong.answer.reached === null)).toHaveLength(1);
    }
    expect(accepted).toEqual(PINNED);
  });
});

describe('the stage order and the gates around it (#4643)', () => {
  it('T1: STAGES is the new run order, the same as the reference reading', () => {
    expect(STAGES).toEqual(['contract', 'send', 'review', 'findings', 'verify', 'precheck', 'pr', 'ci', 'merge']);
    expect(STAGES).toEqual([...ORACLE_STAGES]);
  });

  it('T6: after R, F, V passed on H, a send on HEAD Y re-opens the review first', () => {
    const unit = resumeOf([
      record('send', 'ok', 0, HEAD_A),
      record('review', 'ok', 1, HEAD_A),
      record('findings', 'ok', 2, HEAD_A),
      record('verify', 'ok', 3, HEAD_A),
      record('send', 'ok', 4, HEAD_B),
    ]);
    expect(unit.next).toBe('review');
    expect(unit.reason).toBe('review: no result for bbbbbbb');
  });

  it('T7: a passed precheck does not stand in for a missing verify', () => {
    const unit = resumeOf([
      record('send', 'ok', 0, HEAD_A),
      record('review', 'ok', 1, HEAD_A),
      record('findings', 'ok', 2, HEAD_A),
      record('precheck', 'ok', 3, HEAD_A),
    ]);
    expect(unit).toEqual({ reached: 'findings', next: 'verify', reason: 'verify: no result for aaaaaaa' });
  });

  it('a merged Issue is done whatever the order (the early return)', () => {
    const unit = resumeOf([record('send', 'ok', 0, HEAD_A), record('merge', 'ok', 1, HEAD_A)]);
    expect(unit).toEqual({ reached: 'merge', next: null, reason: null });
  });

  it('T9: missingRecords reports the unmet stages of R, F, V as a set, in all 8 combinations', () => {
    for (const R of ['ok', 'none'] as const) {
      for (const F of ['ok', 'none'] as const) {
        for (const V of ['ok', 'none'] as const) {
          const records = recordsOf({ R, F, V, P: 'ok' });
          const missing = missingRecords(records, ISSUE, { head: HEAD_A, workHead: HEAD_A }, null) as string[];
          const stages = new Set(missing.map((line) => line.split(':')[0]));
          const expected = new Set(
            ([['review', R], ['findings', F], ['verify', V]] as const).filter(([, s]) => s === 'none').map(([stage]) => stage)
          );
          expect(stages, `R=${R} F=${F} V=${V}`).toEqual(expected);
        }
      }
    }
  });

  it('T10: REQUIRED_RECORDS keeps its stages, reasons and order', () => {
    expect(REQUIRED_RECORDS).toEqual([
      { stage: 'verify', why: '3-3 / 5-1' },
      { stage: 'review', why: '5-2b' },
      { stage: 'findings', why: '5-3' },
      { stage: 'precheck', why: '6-1-1' },
    ]);
  });

  it('T11: ENV_BOUND_STAGES is unchanged', () => {
    expect(ENV_BOUND_STAGES).toEqual(['verify', 'precheck']);
  });

  it('T12: lines of the current shape and of the shape before #3884 are read, and resume by the new order', () => {
    const runDir = path.join(tmp, 'runs');
    fs.mkdirSync(runDir, { recursive: true });
    const base = { issue: ISSUE, taskId: null, contract: null, agent: null, model: null, durationSec: null, note: null };
    const lines = [
      { ...base, stage: 'send', result: 'ok', head: HEAD_A, at: at(0).toISOString() },
      // before #3884: no timing fields
      { ...base, stage: 'verify', result: 'ok', head: HEAD_A, at: at(1).toISOString() },
      // the current shape: timing fields
      { ...base, stage: 'review', result: 'ok', head: HEAD_A, queueSec: 1, mutexSec: 2, runSec: 3, at: at(2).toISOString() },
    ];
    fs.writeFileSync(path.join(runDir, `run-${ISSUE}.jsonl`), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
    const { records, skipped } = readRecords(runDir, String(ISSUE));
    expect(skipped).toEqual([]);
    expect(resumeOf(records)).toEqual(resumeOracle({ R: 'ok', F: 'none', V: 'ok', P: 'none' }));
    expect(resumeOf(records).next).toBe('findings');
  });

  it('T13: status lists the stages in STAGES order, whatever order they were written in', () => {
    const runDir = path.join(tmp, 'runs');
    for (const stage of ['send', 'verify', 'review', 'findings']) {
      appendRecord(runDir, String(ISSUE), { issue: ISSUE, stage, result: 'ok', head: HEAD_A }, at(0));
    }
    const result = spawnSync(process.execPath, [SCRIPT, 'status', '--run-dir', runDir, '--issues', String(ISSUE)], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      `#${ISSUE}\treached=verify\tnext=precheck\thead=${HEAD_A}\tsend=ok review=ok findings=ok verify=ok`
    );
  });

  describe('T15: publish-pr exits as before (I4)', () => {
    let worktree: string;
    let runDir: string;
    beforeEach(() => {
      runDir = path.join(tmp, 'runs');
      worktree = path.join(tmp, 'wt');
      fs.mkdirSync(path.join(worktree, 'dev-reports', 'module-reference'), { recursive: true });
      fs.writeFileSync(path.join(worktree, 'dev-reports', 'module-reference', 'issue-3477.md'), '追記なし\n');
    });
    const publish = () => {
      const err: string[] = [];
      const code = publishMain(['--run-dir', runDir, '--issues', '3477', '--issue', '3477', '--worktree', worktree], {
        run: fakeGit().run,
        log: () => {},
        error: (line: string) => err.push(line),
      });
      return { code, err: err.join('\n') };
    };
    const ready = (stages: string[]) => {
      for (const stage of stages) appendRecord(runDir, '3477', { issue: 3477, stage, result: 'ok', head: HEAD_A });
    };

    it('exits 0 with R, F, V and precheck in the new order', () => {
      ready(['review', 'findings', 'verify', 'precheck']);
      expect(publish().code).toBe(0);
    });

    it('exits 1 with a verify: line when only V is missing', () => {
      ready(['review', 'findings', 'precheck']);
      const { code, err } = publish();
      expect(code).toBe(1);
      expect(err).toContain('verify: no result for aaaaaaa');
    });
  });
});

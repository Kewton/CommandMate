/**
 * scripts/orchestrate/run-log.mjs — the resumable /orchestrate run record (Issue #3477).
 *
 * Every file here is under os.tmpdir(); the script calls nothing external.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  STAGES,
  appendRecord,
  findLatest,
  headsOf,
  latestByStage,
  main,
  makeRecord,
  readRecords,
  runLogPath,
  summarize,
  unmetStage,
} from '../../../../scripts/orchestrate/run-log.mjs';

const SCRIPT = path.resolve(__dirname, '../../../../scripts/orchestrate/run-log.mjs');
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);

let runDir: string;
beforeEach(() => {
  runDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-orchestrate-runlog-')), '2026-10-09');
});
afterEach(() => {
  fs.rmSync(path.dirname(runDir), { recursive: true, force: true });
});

const at = (minute: number) => new Date(Date.UTC(2026, 9, 9, 0, minute));

describe('runLogPath', () => {
  it('names the file after the run’s Issue range', () => {
    expect(runLogPath('/r', '3477-3481')).toBe(path.join('/r', 'run-3477-3481.jsonl'));
    expect(runLogPath('/r', '3477,3480')).toBe(path.join('/r', 'run-3477,3480.jsonl'));
  });

  it.each(['', '../x', '3477/..', 'all'])('rejects %j', (issues) => {
    expect(() => runLogPath('/r', issues)).toThrow(/--issues/);
  });
});

describe('makeRecord', () => {
  it('gives every record the same keys', () => {
    const record = makeRecord({ issue: '3477', stage: 'send', result: 'ok' }, at(0));
    expect(record).toEqual({
      issue: 3477,
      stage: 'send',
      result: 'ok',
      head: null,
      taskId: null,
      contract: null,
      agent: null,
      model: null,
      durationSec: null,
      note: null,
      at: '2026-10-09T00:00:00.000Z',
    });
  });

  it.each([
    [{ issue: 1, stage: 'deploy', result: 'ok' }, /stage/],
    [{ issue: 1, stage: 'send', result: 'done' }, /result/],
    [{ issue: 0, stage: 'send', result: 'ok' }, /issue/],
    [{ issue: 1, stage: 'send', result: 'ok', head: 'HEAD' }, /head/],
    [{ issue: 1, stage: 'send', result: 'ok', durationSec: '-1' }, /duration/],
    // A check is only reusable for the HEAD it ran on, so it must say which.
    [{ issue: 1, stage: 'verify', result: 'ok' }, /head: required for verify/],
    [{ issue: 1, stage: 'review', result: 'skip' }, /head: required for review/],
  ])('rejects %j', (input, message) => {
    expect(() => makeRecord(input)).toThrow(message);
  });
});

describe('append and read back', () => {
  it('appends one JSON line per call and reads them back in order', () => {
    appendRecord(runDir, '3477', { issue: 3477, stage: 'send', result: 'ok', head: HEAD_A, taskId: 't-1' }, at(0));
    appendRecord(runDir, '3477', { issue: 3477, stage: 'verify', result: 'ok', head: HEAD_B, durationSec: '600' }, at(10));
    const text = fs.readFileSync(path.join(runDir, 'run-3477.jsonl'), 'utf8');
    expect(text.split('\n')).toHaveLength(3); // two lines + the trailing newline
    const { records, skipped } = readRecords(runDir, '3477');
    expect(skipped).toEqual([]);
    expect(records.map((r: { stage: string }) => r.stage)).toEqual(['send', 'verify']);
    expect(records[1]).toMatchObject({ head: HEAD_B, durationSec: 600 });
  });

  it('does not touch another run’s file in the same directory', () => {
    fs.mkdirSync(runDir, { recursive: true });
    const other = path.join(runDir, 'run-3400-3405.jsonl');
    fs.writeFileSync(other, 'other run\n');
    appendRecord(runDir, '3477', { issue: 3477, stage: 'send', result: 'ok' });
    expect(fs.readFileSync(other, 'utf8')).toBe('other run\n');
  });

  it('survives a line torn by a crash: the next append starts on a new line', () => {
    appendRecord(runDir, '3477', { issue: 3477, stage: 'send', result: 'ok' }, at(0));
    fs.appendFileSync(path.join(runDir, 'run-3477.jsonl'), '{"issue":3477,"stage":"ver');
    appendRecord(runDir, '3477', { issue: 3477, stage: 'verify', result: 'ok', head: HEAD_A }, at(5));
    const { records, skipped } = readRecords(runDir, '3477');
    expect(records.map((r: { stage: string }) => r.stage)).toEqual(['send', 'verify']);
    expect(skipped).toEqual([2]);
  });

  it('reads a run that has not started as empty', () => {
    expect(readRecords(runDir, '3477')).toMatchObject({ records: [], skipped: [] });
  });
});

describe('summarize: where to resume', () => {
  function record(issue: number, stage: string, result: string, minute: number, head?: string) {
    return makeRecord({ issue, stage, result, head }, at(minute));
  }

  it('reports the furthest passed stage and the next one, per Issue', () => {
    const summary = summarize([
      record(3477, 'send', 'ok', 0, HEAD_A),
      record(3480, 'send', 'ok', 1),
      record(3477, 'verify', 'ok', 20, HEAD_B),
      record(3480, 'verify', 'fail', 25, HEAD_A),
    ]);
    // 5-2b: the consistency review comes right after the send; verify runs once after it (and 5-3), before the PR.
    expect(summary.map((s) => [s.issue, s.reached, s.next, s.head])).toEqual([
      [3477, 'send', 'review', HEAD_B],
      [3480, 'send', 'review', HEAD_A],
    ]);
  });

  it('counts skip as passed and a later fail as not passed', () => {
    const [item] = summarize([
      record(1, 'send', 'ok', 0),
      record(1, 'verify', 'ok', 1, HEAD_A),
      record(1, 'review', 'skip', 2, HEAD_A),
      record(1, 'verify', 'fail', 3, HEAD_A),
    ]);
    expect(item.stages.verify.result).toBe('fail');
    expect(item.stages.review.result).toBe('skip');
    expect(item.reached).toBe('review');
    expect(item.next).toBe('findings');
  });

  it('says done after merge', () => {
    const [item] = summarize(STAGES.map((stage: string, i: number) => record(1, stage, 'ok', i, HEAD_A)));
    expect(item.reached).toBe('merge');
    expect(item.next).toBeNull();
  });

  it('goes back to a stage that failed after later stages passed (verify=ok → precheck=ok → verify=fail)', () => {
    const [item] = summarize([
      record(1, 'send', 'ok', 0, HEAD_A),
      record(1, 'verify', 'ok', 1, HEAD_A),
      record(1, 'review', 'ok', 2, HEAD_A),
      record(1, 'findings', 'ok', 3, HEAD_A),
      record(1, 'precheck', 'ok', 4, HEAD_A),
      record(1, 'verify', 'fail', 5, HEAD_A),
    ]);
    expect(item.next).toBe('verify');
    expect(item.reached).toBe('findings');
    expect(item.reason).toMatch(/verify: fail at aaaaaaa/);
  });

  it('re-runs every HEAD-bound check when the HEAD moves', () => {
    const [item] = summarize([
      record(1, 'send', 'ok', 0, HEAD_A),
      record(1, 'verify', 'ok', 1, HEAD_A),
      record(1, 'review', 'ok', 2, HEAD_A),
      record(1, 'findings', 'ok', 3, HEAD_A),
      record(1, 'precheck', 'ok', 4, HEAD_A),
      record(1, 'pr', 'ok', 5),
      // A re-instruction moved the branch; only verify has run on the new HEAD.
      record(1, 'verify', 'ok', 6, HEAD_B),
    ]);
    expect(item.head).toBe(HEAD_B);
    expect(item.next).toBe('review');
    expect(item.reason).toMatch(/review: no result for bbbbbbb/);
  });

  it('does not let a passed later stage stand in for a missing earlier one', () => {
    const [item] = summarize([
      record(1, 'send', 'ok', 0, HEAD_A),
      record(1, 'verify', 'ok', 1, HEAD_A),
      record(1, 'precheck', 'ok', 2, HEAD_A),
      record(1, 'pr', 'ok', 3),
    ]);
    expect(item.next).toBe('review');
  });

  it('keeps the PR order of 5-2b / 5-3 / 6-1-1: review, findings, precheck, pr, ci, merge', () => {
    expect(STAGES).toEqual(['contract', 'send', 'review', 'findings', 'verify', 'precheck', 'pr', 'ci', 'merge']);
  });

  it('takes a send as the contract having been made', () => {
    const [item] = summarize([record(1, 'send', 'ok', 0, HEAD_A)]);
    expect(item.reached).toBe('send');
    expect(item.next).toBe('review');
  });

  it('findLatest matches on issue, stage, head and result', () => {
    const records = [record(1, 'verify', 'ok', 0, HEAD_A), record(1, 'verify', 'fail', 1, HEAD_B)];
    expect(findLatest(records, { issue: 1, stage: 'verify', result: 'ok' })?.head).toBe(HEAD_A);
    expect(findLatest(records, { issue: 1, stage: 'verify', head: HEAD_B })?.result).toBe('fail');
    expect(findLatest(records, { issue: 1, stage: 'verify', head: HEAD_B, result: 'ok' })).toBeNull();
  });
});

describe('CLI: stop half-way, re-run, continue', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  const common = () => ['--run-dir', runDir, '--issues', '3477'];

  it('records stages and status tells where to pick up', () => {
    expect(run('append', ...common(), '--issue', '3477', '--stage', 'send', '--result', 'ok', '--head', HEAD_A, '--task', 't-1', '--agent', 'claude', '--model', 'opus', '--contract', '.commandmate/tasks/issue-3477.yaml').status).toBe(0);

    // "the session died here" — a fresh process reads the record back.
    const first = run('status', ...common(), '--json');
    expect(first.status).toBe(0);
    const [item] = JSON.parse(first.stdout).summary;
    expect(item).toMatchObject({ issue: 3477, reached: 'send', next: 'review', head: HEAD_A });
    expect(item.stages.send).toMatchObject({ taskId: 't-1', agent: 'claude', model: 'opus' });

    expect(run('append', ...common(), '--issue', '3477', '--stage', 'verify', '--result', 'ok', '--head', HEAD_B, '--duration-sec', '900').status).toBe(0);
    const second = run('status', ...common());
    expect(second.stdout).toContain(`#3477\treached=send\tnext=review\thead=${HEAD_B}\tsend=ok verify=ok`);
  });

  it('says so when nothing is recorded yet', () => {
    expect(run('status', ...common()).stdout).toContain('no records in');
  });

  it('exits 1 on an invalid record and writes nothing', () => {
    const result = run('append', ...common(), '--issue', '3477', '--stage', 'deploy', '--result', 'ok');
    expect(result.status).toBe(1);
    expect(fs.existsSync(path.join(runDir, 'run-3477.jsonl'))).toBe(false);
  });

  it('exits 2 without --run-dir or --issues', () => {
    expect(run('status', '--issues', '3477').status).toBe(2);
    expect(run('append', '--run-dir', runDir).status).toBe(2);
  });
});

describe('the work HEAD and the published HEAD (#3477 review of PR 3, 3c-5)', () => {
  const HEAD_M = 'c'.repeat(40);
  const rec = (stage: string, result: string, minute: number, head?: string, workHead?: string) =>
    makeRecord({ issue: 1, stage, result, head, workHead }, at(minute));

  it('records workHead only when the published HEAD is not the work itself', () => {
    expect(rec('pr', 'ok', 0, HEAD_M, HEAD_A).workHead).toBe(HEAD_A);
    expect('workHead' in rec('pr', 'ok', 0, HEAD_A, HEAD_A)).toBe(false);
    expect(() => makeRecord({ issue: 1, stage: 'pr', result: 'ok', workHead: HEAD_A })).toThrow(/work-head/);
    expect(() => makeRecord({ issue: 1, stage: 'pr', result: 'ok', head: HEAD_M, workHead: 'x' })).toThrow(/work-head/);
  });

  it('resumes at ci after a refresh, judging verify / review / findings on the work HEAD (positive control)', () => {
    const records = [
      rec('send', 'ok', 0, HEAD_A),
      rec('verify', 'ok', 1, HEAD_A),
      rec('review', 'ok', 2, HEAD_A),
      rec('findings', 'ok', 3, HEAD_A),
      rec('precheck', 'ok', 4, HEAD_A),
      rec('precheck', 'ok', 5, HEAD_M, HEAD_A),
      rec('pr', 'ok', 6, HEAD_M, HEAD_A),
      rec('ci', 'fail', 7, HEAD_M, HEAD_A),
    ];
    const [item] = summarize(records);
    expect(item).toMatchObject({ head: HEAD_M, workHead: HEAD_A, next: 'ci', reached: 'pr' });
    expect(headsOf(records, 1)).toEqual({ head: HEAD_M, workHead: HEAD_A });
  });

  it('still needs a precheck of the published HEAD itself', () => {
    const [item] = summarize([
      rec('send', 'ok', 0, HEAD_A),
      rec('verify', 'ok', 1, HEAD_A),
      rec('review', 'ok', 2, HEAD_A),
      rec('findings', 'ok', 3, HEAD_A),
      rec('precheck', 'ok', 4, HEAD_A),
      rec('merge', 'fail', 5, HEAD_M, HEAD_A),
    ]);
    expect(item.next).toBe('precheck');
    expect(item.reason).toMatch(/precheck: no result for ccccccc/);
  });

  it('a new worker commit is its own work HEAD again', () => {
    const records = [rec('send', 'ok', 0, HEAD_A), rec('pr', 'ok', 0, HEAD_M, HEAD_A), rec('verify', 'ok', 1, HEAD_B)];
    expect(headsOf(records, 1)).toEqual({ head: HEAD_B, workHead: HEAD_B });
    expect(summarize(records)[0].next).toBe('review');
  });

  it('judges a stage by the same function the publishing scripts use', () => {
    expect(unmetStage('verify', rec('verify', 'ok', 0, HEAD_A), { head: HEAD_M, workHead: HEAD_A })).toBeNull();
    expect(unmetStage('precheck', rec('precheck', 'ok', 0, HEAD_A), { head: HEAD_M, workHead: HEAD_A })).toMatch(/no result for ccccccc/);
    expect(unmetStage('verify', rec('verify', 'skip', 0, HEAD_A), { head: HEAD_A, workHead: HEAD_A })).toMatch(/verify: skip/);
    expect(unmetStage('review', rec('review', 'skip', 0, HEAD_A), { head: HEAD_A, workHead: HEAD_A })).toBeNull();
  });

  it('makeRecord (used by other scripts) still takes a short sha (#3664)', () => {
    expect(makeRecord({ issue: 1, stage: 'review', result: 'fail', head: 'abcdef1' }).head).toBe('abcdef1');
  });

  it('rejects a short --work-head on the command line with exit 2 (#3664)', () => {
    expect(main(['append', '--run-dir', runDir, '--issues', '1', '--issue', '1', '--stage', 'pr', '--result', 'ok', '--head', HEAD_M, '--work-head', 'abcdef1'])).toBe(2);
    expect(readRecords(runDir, '1').records).toEqual([]);
  });

  it('rejects a short --head on the command line with exit 2 and records nothing (#3664)', () => {
    expect(main(['append', '--run-dir', runDir, '--issues', '1', '--issue', '1', '--stage', 'pr', '--result', 'ok', '--head', 'abcdef1'])).toBe(2);
    expect(readRecords(runDir, '1').records).toEqual([]);
  });

  it('keeps reading a 7-digit head that was recorded before (#3664)', () => {
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(runLogPath(runDir, '1'), `${JSON.stringify({ issue: 1, stage: 'verify', result: 'ok', head: 'abcdef1', at: at(0).toISOString() })}\n`);
    const { records } = readRecords(runDir, '1');
    expect(headsOf(records, 1)).toEqual({ head: 'abcdef1', workHead: 'abcdef1' });
  });

  it('takes --work-head on the command line', () => {
    expect(main(['append', '--run-dir', runDir, '--issues', '1', '--issue', '1', '--stage', 'pr', '--result', 'ok', '--head', HEAD_M, '--work-head', HEAD_A])).toBe(0);
    expect(readRecords(runDir, '1').records[0]).toMatchObject({ head: HEAD_M, workHead: HEAD_A });
  });
});

describe('the work items of one Issue are resumed on their own (#3883 H-9)', () => {
  const rec = (stage: string, head: string | null, item?: string, result = 'ok') =>
    makeRecord({ issue: 3883, stage, result, head, ...(item ? { item } : {}) }, at(0));
  const passedUpTo = (head: string, item?: string) =>
    ['contract', 'send', 'verify', 'review', 'findings', 'precheck', 'pr', 'ci'].map((stage) => rec(stage, head, item));

  it('PR d1 merged does not finish PR d2, and PR d2’s HEAD does not re-open PR d1’s checks', () => {
    const records = [...passedUpTo(HEAD_A, 'd1'), rec('merge', HEAD_A, 'd1'), rec('contract', null, 'd2'), rec('send', HEAD_B, 'd2')];
    const summary = summarize(records);
    expect(summary.map((s) => [s.issue, s.item, s.next, s.head])).toEqual([
      [3883, 'd1', null, HEAD_A],
      [3883, 'd2', 'review', HEAD_B],
    ]);
    expect(headsOf(records, 3883, 'd1')).toEqual({ head: HEAD_A, workHead: HEAD_A });
    expect(latestByStage(records, 3883, 'd2').merge).toBeUndefined();
  });

  it('without work items an Issue resumes exactly as before (negative control)', () => {
    const records = [...passedUpTo(HEAD_A), rec('merge', HEAD_A)];
    const [item] = summarize(records);
    expect(item).toMatchObject({ issue: 3883, reached: 'merge', next: null });
    expect('item' in item).toBe(false);
    expect('item' in records[0]).toBe(false);
    expect('key' in records[0]).toBe(false);
  });

  it('records written before #3883 (no item) are the Issue’s own; any-item lookups still see every record', () => {
    const records = [rec('verify', HEAD_A), rec('verify', HEAD_B, 'd2', 'fail')];
    expect(latestByStage(records, 3883).verify.head).toBe(HEAD_B);
    expect(latestByStage(records, 3883, null).verify.head).toBe(HEAD_A);
    expect(findLatest(records, { issue: 3883, stage: 'verify', item: null })?.head).toBe(HEAD_A);
    expect(findLatest(records, { issue: 3883, stage: 'verify', item: 'd2' })?.result).toBe('fail');
    expect(findLatest(records, { issue: 3883, stage: 'verify' })?.head).toBe(HEAD_B);
  });

  it('rejects an item that cannot name a file', () => {
    expect(() => makeRecord({ issue: 1, stage: 'send', result: 'ok', item: '../x' })).toThrow(/item/);
  });

  it('CLI: append --item --key, and status names the work item', () => {
    const cli = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
    const common = ['--run-dir', runDir, '--issues', '3883'];
    expect(cli('append', ...common, '--issue', '3883', '--stage', 'send', '--result', 'ok', '--item', 'd1', '--key', '3883:3883-d1:t-1:a1').status).toBe(0);
    expect(cli('append', ...common, '--issue', '3883', '--stage', 'send', '--result', 'ok').status).toBe(0);
    const [record] = readRecords(runDir, '3883').records;
    expect(record).toMatchObject({ item: 'd1', key: '3883:3883-d1:t-1:a1' });
    const status = cli('status', ...common).stdout;
    expect(status).toContain('#3883\treached=send');
    expect(status).toContain('#3883/d1\treached=send');
  });
});

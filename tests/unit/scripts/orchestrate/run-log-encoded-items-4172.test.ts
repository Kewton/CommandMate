/**
 * Issue #4172 の 3・4・6 と #4292 の 1・4（scope-b2-4172-4292）:
 *   3. 古い記録の `%20` が、復号で別の名前に変わる
 *   4. uat-fix-loop の衝突の手順（rebase / force push をやめる）
 *   6. 実際に失敗した契約は、記録に残った出力をそのまま試験の入力に使う
 *   #4292-1. merge-pr の exit 3 の説明を実装に合わせる
 *   #4292-4. 直すファイルを、画面・コマンドの入口から import を辿って確かめる
 *
 * 実リポジトリのファイルは書き換えない。記録は os.tmpdir() の下。
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendRecord,
  envCleanItemsNote,
  envCleanShared,
  formatEnvCleanShared,
  readRecords,
  summarize,
  unmetStage,
} from '../../../../scripts/orchestrate/run-log.mjs';
import { passedGates } from '../../../../scripts/orchestrate/precheck.mjs';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const HEAD = 'a'.repeat(40);
const OLD_ITEM = 'home-entries:+100%20x';
type Rec = { issue: number; stage: string; result: string; head?: string | null; note?: string | null; item?: string; workHead?: string };
const verify = (issue: number, note: string, result = 'fail'): Rec => ({ issue, stage: 'verify', result, head: HEAD, note });
const verdictOf = (records: Rec[]) =>
  summarize(records).map(({ issue, item, reached, next, reason, head, workHead }: { issue: number; item?: string; reached: string | null; next: string | null; reason: string | null; head: string | null; workHead: string | null }) => ({ issue, item, reached, next, reason, head, workHead }));

let tmp: string;
let runDir: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-run-log-4172-'));
  runDir = path.join(tmp, 'runs', '2026-12-22');
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('old key env-clean-items= is read as written', () => {
  it('keeps %20 in a name: decoding it would turn 100%20x into 100 x (positive control)', () => {
    const old = `exit=20(failed) env-clean-items=${OLD_ITEM},home-entries:+.s185h`;
    const shared = envCleanShared([verify(1, old), verify(2, old)]);
    const items = shared.map((entry: { item: string }) => entry.item);
    expect(items).toEqual([OLD_ITEM, 'home-entries:+.s185h']);
    expect(items).not.toContain('home-entries:+100 x');
    expect(formatEnvCleanShared(shared[0])).toContain(OLD_ITEM);
  });

  it('keeps %2C in a name as one item: decoding it would split it at the comma', () => {
    const old = 'exit=20(failed) env-clean-items=home-entries:+a%2Cb';
    expect(envCleanShared([verify(1, old), verify(2, old)]).map((entry: { item: string }) => entry.item)).toEqual(['home-entries:+a%2Cb']);
  });
});

describe('new key env-clean-items-enc= is decoded', () => {
  const NAMES = [
    'home-entries:+My Tests',
    'home-entries:+a,b',
    'home-entries:+x=ok',
    'home-entries:+100%',
    'home-entries:+100%20x',
    'home-entries:+日本語',
  ];

  it('round-trips spaces, commas, =, % and a name that itself holds %20', () => {
    const note = envCleanItemsNote(NAMES);
    expect(note).toContain('env-clean-items-enc=');
    expect(note).not.toContain('My Tests');
    expect(note).toContain('100%2520x');
    const shared = envCleanShared([verify(1, note), verify(2, note)]);
    expect(shared.map((entry: { item: string }) => entry.item)).toEqual(NAMES);
    expect(formatEnvCleanShared(shared[0])).toContain('home-entries:+My Tests');
  });

  it('decodes a name that holds %20 exactly once (negative control for decoding twice)', () => {
    const note = envCleanItemsNote(['home-entries:+100%20x']);
    expect(envCleanShared([verify(1, note), verify(2, note)])[0].item).toBe('home-entries:+100%20x');
  });

  it('reads the new key only when one record holds both keys', () => {
    const both = 'exit=20(failed) env-clean-items=home-entries:+old env-clean-items-enc=home-entries:+new';
    expect(envCleanShared([verify(1, both), verify(2, both)])).toEqual([{ item: 'home-entries:+new', workItems: ['#1', '#2'] }]);
  });

  it('lists nothing for an empty env-clean-items-enc= value', () => {
    const empty = 'exit=20(failed) env-clean-items-enc=';
    expect(envCleanShared([verify(1, empty), verify(2, empty)])).toEqual([]);
    expect(envCleanShared([verify(1, `${empty} `), verify(2, `${empty} `)])).toEqual([]);
  });
});

describe('a record with the new key is still the same verdict', () => {
  const HEAD_A = HEAD;
  const base = [
    { issue: 4172, stage: 'send', result: 'ok', head: HEAD_A, note: null },
    { issue: 4172, stage: 'review', result: 'ok', head: HEAD_A, note: null },
    { issue: 4172, stage: 'findings', result: 'ok', head: HEAD_A, note: null },
    { issue: 4172, stage: 'precheck', result: 'fail', head: HEAD_A, note: 'exit=1' },
  ];

  // note を読まない関数の守り: 鍵や項目が変わっても summarize の裁定と unmetStage は同じ。
  it('unmetStage and status next are the same as with a plain note', () => {
    const items = envCleanItemsNote(['home-entries:+My Tests', 'home-entries:+a,b']);
    const withItems = [...base, verify(4172, `exit=0(passed) passed=lint failed=- ${items}`, 'ok')];
    const plain = [...base, verify(4172, 'exit=0(passed) passed=lint failed=-', 'ok')];
    expect(verdictOf(withItems)).toEqual(verdictOf(plain));
    expect(verdictOf(withItems)[0]).toMatchObject({ reached: 'verify', next: 'precheck', reason: 'precheck: fail at aaaaaaa' });
    expect(unmetStage('verify', withItems.at(-1), { head: HEAD_A, workHead: HEAD_A })).toBeNull();
  });

  it('passedGates returns the same for the new key, the old key, no items and a name holding passed=unit', () => {
    const plain = { result: 'ok', note: 'exit=0(passed) passed=lint,typecheck failed=-' };
    const expected = ['lint', 'typecheck'];
    expect(passedGates(plain)).toEqual(expected);
    expect(passedGates({ result: 'ok', note: `${plain.note} ${envCleanItemsNote(['home-entries:+My Tests'])}` })).toEqual(expected);
    expect(passedGates({ result: 'ok', note: `${plain.note} env-clean-items=home-entries:+My Tests` })).toEqual(expected);
    expect(passedGates({ result: 'ok', note: `${plain.note} ${envCleanItemsNote(['home-entries:+x passed=unit'])}` })).toEqual(expected);
    const held = `exit=0(passed) failed=- ${envCleanItemsNote(['home-entries:+x passed=unit'])}`;
    expect(passedGates({ result: 'ok', note: held })).toEqual(passedGates({ result: 'ok', note: 'exit=0(passed) failed=-' }));
    expect(held).not.toMatch(/\spassed=unit/);
  });

  it('a failed verify on two work items keeps its verdict and names the env-clean candidate', () => {
    const items = envCleanItemsNote(['home-entries:+My Tests']);
    const failed = verify(4172, `exit=20(failed) passed=lint failed=- ${items}`, 'fail');
    expect(unmetStage('verify', failed, { head: HEAD_A, workHead: HEAD_A })).toBe('verify: fail at aaaaaaa');
    expect(envCleanShared([failed, { ...failed, item: 'b' }])).toEqual([
      { item: 'home-entries:+My Tests', workItems: ['#4172', '#4172/b'] },
    ]);
  });

  it('writes the new key to the run file and reads the same candidate back', () => {
    const items = envCleanItemsNote(['home-entries:+My Tests']);
    appendRecord(runDir, '4172', { issue: 4172, stage: 'verify', result: 'fail', head: HEAD, note: `exit=20(failed) ${items}` });
    appendRecord(runDir, '4172', { issue: 4172, stage: 'verify', result: 'fail', head: HEAD, item: 'b', note: `exit=20(failed) ${items}` });
    const read = readRecords(runDir, '4172');
    expect(read.records.at(-1)?.note).toContain('env-clean-items-enc=home-entries:+My%20Tests');
    expect(envCleanShared(read.records)).toEqual([{ item: 'home-entries:+My Tests', workItems: ['#4172', '#4172/b'] }]);
  });
});

describe('uat-fix-loop.md describes the conflict procedure and merge-pr exit 3', () => {
  const loop = fs.readFileSync(path.join(REPO_ROOT, '.claude/commands/uat-fix-loop.md'), 'utf8');

  it('takes develop in with git merge, not git rebase or a force push', () => {
    expect(loop).not.toContain('git rebase');
    expect(loop).not.toContain('--force-with-lease');
    expect(loop).toContain('git fetch origin develop && git merge origin/develop');
    expect(loop).toContain('publish-pr.mjs');
  });

  it('leaves the push to publish-pr.mjs, not to the worker', () => {
    expect(loop).not.toContain('git push');
  });

  it('restarts from 4-1 with the resolved HEAD after a conflict', () => {
    const outcome = loop.split('\n').find((l) => l.includes('解消した HEAD で')) ?? '';
    expect(outcome).toContain('4-1');
    expect(outcome).toContain('rebase と force push はしない');
    expect(outcome).toContain('push はワーカーにさせない');
  });

  it('says exit 3 is the precheck lock wait when develop is not taken in', () => {
    const line = loop.split('\n').find((l) => l.startsWith('echo "exit=$?"') && l.includes('3 →')) ?? '';
    expect(line).toContain('保留');
    expect(line).toContain('取り込まない時');
    expect(line).not.toContain('取り込み後');
  });
});

describe('docs/orchestrate instructions', () => {
  const contract = fs.readFileSync(path.join(REPO_ROOT, 'docs/orchestrate/contract.md'), 'utf8');
  const exitCodes = fs.readFileSync(path.join(REPO_ROOT, 'docs/orchestrate/exit-codes.md'), 'utf8');

  it('contract.md already carries the recorded-output rule in its own section and adds no duplicate (#4172-6)', () => {
    const start = contract.indexOf('## 2-4 Issue と契約にコードを載せるとき');
    const end = contract.indexOf('## 2-4 ', start + 1);
    expect(start).toBeGreaterThan(-1);
    expect(contract.slice(start, end)).not.toContain('記録に残った出力を、語を変えずに試験の入力に使う');
    const existing = contract.indexOf('## 2-4 実際に起きた失敗を直す契約');
    expect(existing).toBeGreaterThan(-1);
    expect(contract.slice(existing, contract.indexOf('\n## ', existing + 1))).toContain('run の記録・ログに残った出力をそのまま fixture にする');
  });

  it('contract.md tells the drafter to follow imports from the entry point and look for a namesake (#4292-4)', () => {
    expect(contract).not.toContain('## 2-4 起案の前の洗い出し');
    const start = contract.indexOf('## 2-4 委任の前に本文の前提を確かめる');
    expect(start).toBeGreaterThan(-1);
    const section = contract.slice(start, contract.indexOf('\n## ', start + 1));
    const bullet = section.split('\n').find((l) => l.includes('定義・すべての生産者・すべての消費者')) ?? '';
    expect(bullet).toContain('画面・コマンドの入口から import を辿って確かめる');
    expect(bullet).toContain('Tooltip');
    expect(bullet).toContain('#4256');
  });

  it('exit-codes.md names the new key env-clean-items-enc= for the verify record', () => {
    expect(exitCodes).toContain('env-clean-items-enc=');
    expect(exitCodes).toContain('env-clean-items=');
  });
});

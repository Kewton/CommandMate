/**
 * The copies of the run order in orchestrate.md follow run-log.mjs STAGES (Issue #4643 PR-A1).
 *
 * The order of the stages lives in `scripts/orchestrate/run-log.mjs` STAGES; orchestrate.md
 * repeats it in three places an LLM reads while running:
 *   D1 6-1-1's `# 段の順:` line (the stages from the review on),
 *   D2 1-5's list of the stages of the run record,
 *   D3 1-5's `status` example, whose `reached=` / `next=` must be what `summarize` says of the
 *      stage results the example shows.
 * docs/orchestrate/run-log.md repeats one more:
 *   D4 the #4085 sentence `status` の `next` は M の `<stage>` を指す, which must be summarize's `next`
 *      when merge-pr stopped on its refresh M and M has no record of the work stages.
 * docs/module-reference.md repeats them in its `scripts/orchestrate/` row:
 *   D5 `段の順は …` lists STAGES and the stages it calls HEAD-bound are the set HEAD_BOUND_STAGES,
 *      and the #4085 sentence names M's review (the first work stage before verify).
 * Each is read from STAGES (both sides turn red), and each has a positive control: the text
 * before #4643, written here as a fixture string (not read from git), fails the same check.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HEAD_BOUND_STAGES, STAGES, makeRecord, summarize } from '../../../scripts/orchestrate/run-log.mjs';

const orchestrate = fs.readFileSync(path.resolve(__dirname, '../../../.claude/commands/orchestrate.md'), 'utf8');
const runLogDoc = fs.readFileSync(path.resolve(__dirname, '../../../docs/orchestrate/run-log.md'), 'utf8');
const lines = orchestrate.split('\n');
const moduleReferenceLines = fs.readFileSync(path.resolve(__dirname, '../../../docs/module-reference.md'), 'utf8').split('\n');

const lineStarting = (prefix: string): string => {
  const found = lines.filter((line) => line.startsWith(prefix));
  expect(found, `exactly one line starting with ${prefix}`).toHaveLength(1);
  return found[0];
};

/** D1: `# 段の順: review（5-2b）→ … → merge` → the stage names. */
function orderLine(line: string): string[] {
  return line
    .replace(/^# 段の順:\s*/, '')
    .split('→')
    .map((part) => part.trim().split(/[（\s]/)[0].toLowerCase());
}

/** D2: the backquoted stage names of `**run の記録**（#3477）: 各 Issue の段（…。` up to the first `。`. */
function listedStages(line: string): string[] {
  const head = line.slice(0, line.indexOf('。'));
  return [...head.matchAll(/`([a-z]+)`/g)].map((m) => m[1]);
}

const HEAD = 'a'.repeat(40);

/** D3: `# → #<N>  reached=X  next=Y  head=<sha>  s=r s=r  (…)` → what it says, and what summarize says of its stages. */
function exampleResume(line: string): { says: { reached: string; next: string }; computed: { reached: string | null; next: string | null }; stageOrder: string[] } {
  const reached = /reached=(\S+)/.exec(line)?.[1] ?? '';
  const next = /next=(\S+)/.exec(line)?.[1] ?? '';
  const results = [...line.replace(/\(.*$/, '').matchAll(/\b([a-z]+)=(ok|fail|skip)\b/g)].map((m) => [m[1], m[2]] as const);
  expect(results.length, `no stage results in ${line}`).toBeGreaterThan(0);
  const records = results.map(([stage, result], i) =>
    makeRecord({ issue: 1, stage, result, head: HEAD }, new Date(Date.UTC(2026, 11, 8, 0, i)))
  );
  const [unit] = summarize(records);
  return { says: { reached, next }, computed: { reached: unit.reached, next: unit.next }, stageOrder: results.map(([stage]) => stage) };
}

const OLD_ORDER_LINE = '# 段の順: verify（3-3）→ review（5-2b）→ findings（5-3）→ precheck → PR → CI（残りのゲートと並走）→ merge';
const OLD_LIST_LINE =
  '**run の記録**（#3477）: 各 Issue の段（`contract` / `send` / `verify` / `review`（5-2b）/ `findings`（5-3）/ `precheck` / `pr` / `ci` / `merge`。';
const OLD_EXAMPLE_LINE = '# → #<N>  reached=verify  next=review  head=<sha>  send=ok verify=ok  (review: no result for <sha>)   （次に行う段が next）';

const OLD_REFRESH_SENTENCE =
  'そのとき `merge=fail` を refresh の HEAD（M）で記録し、計算した作業の HEAD も書く（M 自身なら書かない。衝突しない refresh なら W のまま）ので、`status` の `next` は M の `verify` を指す（#4085）。';

/** D4: the stage the #4085 sentence names (`status` の `next` は M の `<stage>` を指す). */
function refreshStage(text: string): string[] {
  return [...text.matchAll(/`status` の `next` は M の `([a-z]+)` を指す（#4085）/g)].map((m) => m[1]);
}

/** D4: summarize's `next` after the work passed on W and merge-pr recorded `merge=fail` on its refresh M. */
function refreshNext(): string | null {
  const W = 'a'.repeat(40);
  const M = '5'.repeat(40);
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 8, 0, minute));
  const records = [
    makeRecord({ issue: 1, stage: 'send', result: 'ok', head: W }, at(0)),
    ...['review', 'findings', 'verify', 'precheck'].map((stage, i) => makeRecord({ issue: 1, stage, result: 'ok', head: W }, at(i + 1))),
    makeRecord({ issue: 1, stage: 'pr', result: 'ok' }, at(5)),
    makeRecord({ issue: 1, stage: 'merge', result: 'fail', head: M }, at(6)),
  ];
  const [unit] = summarize(records);
  expect(unit.head).toBe(M);
  expect(unit.workHead).toBe(M);
  return unit.next;
}

const AFTER_SEND = (STAGES as string[]).slice((STAGES as string[]).indexOf('send') + 1);

describe('orchestrate.md copies of the run order follow STAGES (#4643)', () => {
  it('D1: 6-1-1 の「段の順:」は STAGES の send より後の順', () => {
    expect(orderLine(lineStarting('# 段の順:'))).toEqual(AFTER_SEND);
  });

  it('D1 positive control: the line before #4643 does not pass', () => {
    expect(orderLine(OLD_ORDER_LINE)).not.toEqual(AFTER_SEND);
  });

  it('D2: 1-5 の段の列挙は STAGES', () => {
    expect(listedStages(lineStarting('**run の記録**'))).toEqual(STAGES);
  });

  it('D2 positive control: the list before #4643 does not pass', () => {
    expect(listedStages(OLD_LIST_LINE)).not.toEqual(STAGES);
  });

  it('D3: the status example says what summarize says of its stages, listed in STAGES order', () => {
    const { says, computed, stageOrder } = exampleResume(lineStarting('# → #<N>'));
    expect(says).toEqual(computed);
    expect(stageOrder).toEqual((STAGES as string[]).filter((stage) => stageOrder.includes(stage)));
  });

  it('D3 positive control: the example before #4643 does not pass', () => {
    const { says, computed } = exampleResume(OLD_EXAMPLE_LINE);
    expect(says).not.toEqual(computed);
  });

  it('D4: run-log.md の #4085 の文は、M に作業の段の記録が無いときの summarize の next を名指す', () => {
    const next = refreshNext();
    expect(next).toBe((STAGES as string[]).find((stage) => ['review', 'findings', 'verify'].includes(stage)));
    expect(refreshStage(runLogDoc)).toEqual([next]);
  });

  it('D4 positive control: the sentence before #4643 does not pass', () => {
    expect(refreshStage(OLD_REFRESH_SENTENCE)).toHaveLength(1);
    expect(refreshStage(OLD_REFRESH_SENTENCE)).not.toEqual([refreshNext()]);
  });
});

/** The one line of module-reference.md's table with this row key. */
function rowStartingIn(source: string[], prefix: string): string {
  const found = source.filter((line) => line.startsWith(prefix));
  expect(found, `exactly one line starting with ${prefix}`).toHaveLength(1);
  return found[0];
}

/**
 * D5: `段の順は A/B/… で、HEAD つきでしか記録できないのは X/Y/…。` → the stages it lists in
 * run order, and the stages it calls HEAD-bound. The older wording `verify 以降は HEAD つきで
 * しか記録できない` is read as "from that stage on in the listed order", so it can only pass if
 * that happens to be the set — it does not, because `pr` follows `precheck`.
 */
function stageOrderRow(line: string): { order: string[]; headBound: string[] } {
  const order = /段の順は\s*([a-z/]+)\s*で、/.exec(line)?.[1].split('/') ?? [];
  const named = /HEAD つきでしか記録できないのは\s*([a-z/]+)。/.exec(line)?.[1];
  const from = /([a-z]+) 以降は HEAD つきでしか記録できない。/.exec(line)?.[1];
  const headBound = named ? named.split('/') : from && order.includes(from) ? order.slice(order.indexOf(from)) : [];
  return { order, headBound };
}

/** D5: the stage the row's #4085 sentence names (`run-log status` の next が M の `<stage>` を指す). */
function moduleRefreshStage(line: string): string[] {
  return [...line.matchAll(/`run-log status` の next が M の `?([a-z]+)`? を指す/g)].map((m) => m[1]);
}

// 出どころ: 5bfd51996:docs/module-reference.md:365（基点の行の一字一句。試験の中で git は使わない）
const OLD_STAGE_ORDER_SENTENCE =
  '段の順は contract/send/verify/review/findings/precheck/pr/ci/merge で、verify 以降は HEAD つきでしか記録できない。';
// 出どころ: 5bfd51996:docs/module-reference.md:365（基点の行の一字一句。試験の中で git は使わない）
const OLD_MODULE_M_SENTENCE = '`run-log status` の next が M の verify を指す。';

describe('module-reference.md copies of the run order follow STAGES (#4643 D5)', () => {
  it('D5: module-reference.md の scripts/orchestrate/ の行の段の順は STAGES、HEAD つきの段は HEAD_BOUND_STAGES、next は summarize の next', () => {
    const row = rowStartingIn(moduleReferenceLines, '| `scripts/orchestrate/` |');
    const { order, headBound } = stageOrderRow(row);
    expect(order).toEqual(STAGES);
    expect(headBound).toHaveLength(HEAD_BOUND_STAGES.length);
    expect([...new Set(headBound)].sort()).toEqual([...new Set(HEAD_BOUND_STAGES as string[])].sort());
    expect(moduleRefreshStage(row)).toEqual([refreshNext()]);
  });

  it('D5 positive control: the sentences before #4643 do not pass', () => {
    const { order, headBound } = stageOrderRow(OLD_STAGE_ORDER_SENTENCE);
    expect(order).not.toEqual(STAGES);
    expect(headBound).not.toHaveLength(HEAD_BOUND_STAGES.length);
    expect([...new Set(headBound)].sort()).not.toEqual([...new Set(HEAD_BOUND_STAGES as string[])].sort());
    expect(moduleRefreshStage(OLD_MODULE_M_SENTENCE)).not.toEqual([refreshNext()]);
  });
});

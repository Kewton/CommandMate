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
 * Each is read from STAGES (both sides turn red), and each has a positive control: the text
 * before #4643, written here as a fixture string (not read from git), fails the same check.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { STAGES, makeRecord, summarize } from '../../../scripts/orchestrate/run-log.mjs';

const orchestrate = fs.readFileSync(path.resolve(__dirname, '../../../.claude/commands/orchestrate.md'), 'utf8');
const runLogDoc = fs.readFileSync(path.resolve(__dirname, '../../../docs/orchestrate/run-log.md'), 'utf8');
const lines = orchestrate.split('\n');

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

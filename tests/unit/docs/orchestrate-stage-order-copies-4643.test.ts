/**
 * The copies of the run order in orchestrate.md follow run-log.mjs STAGES (Issue #4643 PR-A1).
 *
 * The order of the stages lives in `scripts/orchestrate/run-log.mjs` STAGES; orchestrate.md
 * repeats it in three places an LLM reads while running:
 *   D1 6-1-1's `# 段の順:` line (the stages from the review on),
 *   D2 1-5's list of the stages of the run record,
 *   D3 1-5's `status` example, whose `reached=` / `next=` must be what `summarize` says of the
 *      stage results the example shows.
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
});

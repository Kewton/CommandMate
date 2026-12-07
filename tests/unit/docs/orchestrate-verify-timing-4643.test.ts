/**
 * When the formal verification runs, in the runbook body and the role canon (Issue #4643 PR-A2).
 *
 * The canon of the timing is `docs/orchestrate/verify-queue.md`「正式な検証は最後に 1 回」:
 * a round trip (a review finding being fixed, a re-instruction) uses only the
 * leader's reproduction, and the formal verify/precheck runs once, on the HEAD
 * after the review's disposal is closed. 3-3 of `.claude/commands/orchestrate.md`
 * already says so, but 3-4 (the verdict after a re-instruction), 4-3 (applying a
 * design fix) and 5-1 (the verification gate) did not say when to run, so they
 * read as "run the formal verification in the middle of the round trip". The
 * role canon's verdict line (`dev-leader.md`) had the same gap, and the work item
 * template of `run-log.md` started the 3-3 block without the same reminder.
 *
 * This pins:
 * - D4a / D4b / D4c: 3-4, 4-3 and 5-1 each carry `verify-queue.md#…` and the
 *   words 「処分が閉じた後」.
 * - D5: 4-3 still carries `--task` (negative control: the two-step verdict is not
 *   changed by this Issue).
 * - D6: the canon's 裁定 line (the one with `wait-verify.mjs`) carries the same
 *   words and the pointer.
 * - D7: dev-leader.md stays within MAX_ROLE_BODY_BYTES, and the body within
 *   108,000 bytes (the target of orchestrate-size-headroom-4276, not raised).
 * - D9: the 3-3 block of the work item template in run-log.md says the run
 *   follows 5-2b's disposal.
 * - Dm: the two lines moved out of 3-4 are in `workers.md` verbatim, gone from
 *   the body, and the body keeps a one-line pointer.
 *
 * The controls build the pre-change texts under `os.tmpdir()` (removed in
 * `afterEach`) and run the same function the real files go through, so a check
 * that always says "fine" cannot pass. Nothing under the repository is written.
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_ROLE_BODY_BYTES } from '../../../src/types/agent-roles';
import { githubSlug } from './orchestrate-doc-links-3481.test';

const REPO_ROOT = path.resolve(__dirname, '../../..');

export const BODY = '.claude/commands/orchestrate.md';
export const DEV_LEADER = 'docs/orchestrate/roles/dev-leader.md';
export const RUN_LOG = 'docs/orchestrate/run-log.md';
export const WORKERS = 'docs/orchestrate/workers.md';

/** The canon of the timing: the heading 正式な検証は最後に 1 回 of verify-queue.md. */
export const TIMING_ANCHOR = 'docs/orchestrate/verify-queue.md#正式な検証は最後に-1-回';
/** The same pointer as the role canon writes it (repo-independent: a relative link to verify-queue.md). */
export const CANON_POINTER = 'verify-queue.md#正式な検証は最後に-1-回';
/** The sentence 3-4, 4-3 and 5-1 each gain (the same words, the same pointer). */
export const TIMING_SENTENCE = `review の段がある Issue は処分が閉じた後の 1 回だけ流す（${TIMING_ANCHOR}）。`;
/** The `wait-verify.mjs` line of dev-leader.md gains these words. */
export const TIMING_WORDS = '処分が閉じた後の 1 回だけ流す';
/** The destination heading in workers.md. */
export const WORKERS_HEADING = '3-4 失敗したゲートの読み方';
/** The two lines of 3-4 moved into workers.md verbatim. */
export const MOVED_LINES: ReadonlyArray<string> = [
  '`wait --verify` のログの `GATE <id> FAIL` 行で失敗したゲートを読んでもよい。',
  '`--task` を付けずに `verify "$WT"` を再実行すると、task に紐づかない別の run になり、全ゲートが走る（scope は SKIP・env-clean は「ベースライン無し」）ので、ここでは再実行しない。',
];
/** The one line the body keeps in place of the moved paragraph. */
export const POINTER = `失敗したゲートの読み方は docs/orchestrate/workers.md#${githubSlug(WORKERS_HEADING)} を読む。`;
/** The note the 3-3 block of the work item template gains. */
export const RUNLOG_NOTE = '5-2b の処分が閉じた後に流す';

/** The body of `### <id>. …`, up to the next `### ` heading. */
export function section(text: string, id: string): string | undefined {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`### ${id}.`));
  if (start === -1) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('### '));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n');
}

/** The lines of the `## <heading>` section (heading excluded), to the next heading of the same or a higher level. */
export function sectionLines(markdown: string, heading: string): string[] | undefined {
  const lines = markdown.split('\n');
  const start = lines.findIndex((line) => /^#{1,6} /.test(line) && line.replace(/^#{1,6} /, '') === heading);
  if (start === -1) return undefined;
  const level = /^#+/.exec(lines[start])?.[0].length ?? 0;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => {
    const m = /^(#{1,6}) /.exec(line);
    return m !== null && m[1].length <= level;
  });
  return end === -1 ? rest : rest.slice(0, end);
}

/** The first ```bash block that carries `needle`, or undefined. */
export function bashBlock(markdown: string, needle: string): string | undefined {
  return [...markdown.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]).find((block) => block.includes(needle));
}

/** Every check of this Issue, as `where: why` strings — empty when all hold. */
export function problemsOf(root: string): string[] {
  const read = (relative: string): string => fs.readFileSync(path.join(root, relative), 'utf8');
  const body = read(BODY);
  const devLeader = read(DEV_LEADER);
  const runLog = read(RUN_LOG);
  const workers = read(WORKERS);
  const problems: string[] = [];

  for (const id of ['3-4', '4-3', '5-1']) {
    const bodySection = section(body, id);
    if (bodySection === undefined) {
      problems.push(`orchestrate.md: no \`### ${id}.\` heading`);
      continue;
    }
    if (!bodySection.includes(TIMING_ANCHOR)) problems.push(`orchestrate.md ${id}: no ${TIMING_ANCHOR}`);
    if (!bodySection.includes('処分が閉じた後')) problems.push(`orchestrate.md ${id}: no 処分が閉じた後`);
  }

  // D5: the two-step verdict of 4-3 is not touched (a negative control against a reword).
  const fourThree = section(body, '4-3');
  if (fourThree !== undefined && !fourThree.includes('--task')) {
    problems.push('orchestrate.md 4-3: no --task');
  }

  // Dm: the moved paragraph is in workers.md once, gone from the body, with a pointer.
  const workersSection = sectionLines(workers, WORKERS_HEADING);
  if (workersSection === undefined) {
    problems.push(`workers.md: no heading "${WORKERS_HEADING}"`);
  } else {
    for (const moved of MOVED_LINES) {
      const count = workersSection.filter((line) => line === moved).length;
      if (count !== 1) problems.push(`workers.md "${WORKERS_HEADING}": moved line is ${count} (expected 1): ${moved.slice(0, 30)}`);
    }
  }
  for (const moved of MOVED_LINES) {
    if (body.includes(moved)) problems.push(`orchestrate.md: the moved line is still there: ${moved.slice(0, 30)}`);
  }
  const pointerLines = body.split('\n').filter((line) => line === POINTER);
  if (pointerLines.length !== 1) problems.push(`orchestrate.md: the pointer line appears ${pointerLines.length} times (expected 1)`);
  const anchor = githubSlug(WORKERS_HEADING);
  if (!body.split('\n').some((line) => line.includes(`docs/orchestrate/workers.md#${anchor}`))) {
    problems.push(`orchestrate.md: no line points at workers.md#${anchor}`);
  }

  // D6: the canon's 裁定 line carries the timing and the pointer.
  const verdict = devLeader.split('\n').find((line) => line.includes('wait-verify.mjs'));
  if (verdict === undefined) {
    problems.push('dev-leader.md: no line with wait-verify.mjs');
  } else {
    if (!verdict.includes(TIMING_WORDS)) problems.push(`dev-leader.md: the 裁定 line does not carry ${TIMING_WORDS}`);
    if (!verdict.includes(CANON_POINTER)) problems.push(`dev-leader.md: the 裁定 line does not point at ${CANON_POINTER}`);
  }

  // D9: the 3-3 block of the work item template says it follows 5-2b's disposal.
  const block = bashBlock(runLog, 'wait-verify.mjs');
  if (block === undefined) {
    problems.push('run-log.md: no bash block with wait-verify.mjs');
  } else if (!block.includes(RUNLOG_NOTE)) {
    problems.push(`run-log.md: the 3-3 block does not say ${RUNLOG_NOTE}`);
  }

  return problems;
}

const real = (relative: string): string => fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8');

describe('#4643 PR-A2: this repository', () => {
  it('has the registry (anti-vacuity): the texts differ from the pre-change ones and are non-empty', () => {
    expect(TIMING_SENTENCE).toContain(TIMING_ANCHOR);
    expect(TIMING_SENTENCE).toContain('処分が閉じた後');
    expect(TIMING_WORDS).toContain('処分が閉じた後');
    expect(MOVED_LINES).toHaveLength(2);
    expect(POINTER).toContain(`workers.md#${githubSlug(WORKERS_HEADING)}`);
    expect(RUNLOG_NOTE).toContain('5-2b');
  });

  it('the body and the canon hold together', () => {
    expect(problemsOf(REPO_ROOT)).toEqual([]);
  });

  it('D4a: 3-4 says the formal verification runs after the review is disposed of, and points at the canon', () => {
    expect(section(real(BODY), '3-4') as string).toContain(TIMING_SENTENCE);
  });

  it('D4b: 4-3 says the same', () => {
    expect(section(real(BODY), '4-3') as string).toContain(TIMING_SENTENCE);
  });

  it('D4c: 5-1 says the same', () => {
    expect(section(real(BODY), '5-1') as string).toContain(TIMING_SENTENCE);
  });

  it('D5: 4-3 keeps the two-step verdict (`--task`)', () => {
    expect(section(real(BODY), '4-3') as string).toContain('--task');
  });

  it('D6: the canon’s 裁定 line carries the timing and the pointer', () => {
    const verdict = real(DEV_LEADER).split('\n').find((line) => line.includes('wait-verify.mjs')) as string;
    expect(verdict).toContain(TIMING_WORDS);
    expect(verdict).toContain(CANON_POINTER);
  });

  it('D7: dev-leader.md and the body stay within their byte limits', () => {
    expect(fs.statSync(path.join(REPO_ROOT, DEV_LEADER)).size).toBeLessThanOrEqual(MAX_ROLE_BODY_BYTES);
    expect(fs.statSync(path.join(REPO_ROOT, BODY)).size).toBeLessThanOrEqual(108000);
  });

  it('D9: the 3-3 block of the work item template says it follows 5-2b’s disposal', () => {
    expect(bashBlock(real(RUN_LOG), 'wait-verify.mjs') as string).toContain(RUNLOG_NOTE);
  });

  it('Dm: the moved paragraph is in workers.md once, gone from the body, with the pointer', () => {
    expect(sectionLines(real(WORKERS), WORKERS_HEADING), `workers.md has no heading "${WORKERS_HEADING}"`).toBeDefined();
    const workersSection = sectionLines(real(WORKERS), WORKERS_HEADING) as string[];
    for (const moved of MOVED_LINES) {
      expect(workersSection.filter((line) => line === moved)).toHaveLength(1);
      expect(real(BODY)).not.toContain(moved);
    }
    expect(real(BODY).split('\n').filter((line) => line === POINTER)).toHaveLength(1);
  });
});

describe('#4643 PR-A2: controls (fixtures under os.tmpdir(), removed in afterEach)', () => {
  let root: string | undefined;

  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  /** The three sections of the body, each as this Issue writes it (`sentence` per section). */
  const fixedBody = (sentence = TIMING_SENTENCE): string =>
    [
      '# 手順',
      '',
      '### 3-4. exit code 分岐',
      '',
      POINTER,
      '',
      sentence,
      '',
      '### 4-3. 問題がある場合',
      '',
      '反映は 3-4 の同じ手順（`wait` → `verify --task "$TASK_ID"`）で裁定する。',
      '',
      sentence,
      '',
      '### 5-1. 検証ゲートの実行',
      '',
      'そのワーカーの品質は既に裁定済みなので飛ばしてよい。',
      '',
      sentence,
      '',
    ].join('\n');

  const oldBody = (): string =>
    [
      '# 手順',
      '',
      '### 3-4. exit code 分岐',
      '',
      ...MOVED_LINES,
      '',
      '### 4-3. 問題がある場合',
      '',
      '反映は 3-4 の同じ手順（`wait` → `verify --task "$TASK_ID"`）で裁定する。',
      '',
      '### 5-1. 検証ゲートの実行',
      '',
      'そのワーカーの品質は既に裁定済みなので飛ばしてよい。',
      '',
    ].join('\n');

  const fixedWorkers = (): string => ['# ワーカー', '', `## ${WORKERS_HEADING}`, '', ...MOVED_LINES, ''].join('\n');
  const oldWorkers = (): string => ['# ワーカー', '', '## 3-3 合格の記録を再利用しない理由', '', '本文。', ''].join('\n');

  const fixedDev = (): string =>
    `# 開発リーダー\n\n- 裁定は正式な検証で行う（例: \`wait-verify.mjs\` の \`verify --task\`）。${TIMING_WORDS}（${CANON_POINTER}）。\n`;
  const oldDev = (): string => '# 開発リーダー\n\n- 裁定は正式な検証で行う。`wait-verify.mjs` の `verify --task`。\n';

  const fixedRunLog = (): string =>
    ['# run-log', '', '```bash', `# 3-3: 待機と検証。${RUNLOG_NOTE}`, 'node scripts/orchestrate/wait-verify.mjs --issue 1', '```', ''].join('\n');
  const oldRunLog = (): string =>
    ['# run-log', '', '```bash', '# 3-3: 待機と検証。', 'node scripts/orchestrate/wait-verify.mjs --issue 1', '```', ''].join('\n');

  /** Writes the four texts under a fresh sandbox and returns its root. */
  const sandbox = (texts: { body: string; devLeader: string; runLog: string; workers: string }): string => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestrate-verify-timing-4643-'));
    for (const [relative, text] of [
      [BODY, texts.body],
      [DEV_LEADER, texts.devLeader],
      [RUN_LOG, texts.runLog],
      [WORKERS, texts.workers],
    ] as const) {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
    return root;
  };

  const fixed = (): { body: string; devLeader: string; runLog: string; workers: string } => ({
    body: fixedBody(),
    devLeader: fixedDev(),
    runLog: fixedRunLog(),
    workers: fixedWorkers(),
  });

  it('negative control: the texts as this Issue writes them pass', () => {
    expect(problemsOf(sandbox(fixed()))).toEqual([]);
  });

  it('positive control: the pre-change texts are all reported', () => {
    expect(
      problemsOf(sandbox({ body: oldBody(), devLeader: oldDev(), runLog: oldRunLog(), workers: oldWorkers() })),
    ).toEqual([
      `orchestrate.md 3-4: no ${TIMING_ANCHOR}`,
      'orchestrate.md 3-4: no 処分が閉じた後',
      `orchestrate.md 4-3: no ${TIMING_ANCHOR}`,
      'orchestrate.md 4-3: no 処分が閉じた後',
      `orchestrate.md 5-1: no ${TIMING_ANCHOR}`,
      'orchestrate.md 5-1: no 処分が閉じた後',
      `workers.md: no heading "${WORKERS_HEADING}"`,
      `orchestrate.md: the moved line is still there: ${MOVED_LINES[0].slice(0, 30)}`,
      `orchestrate.md: the moved line is still there: ${MOVED_LINES[1].slice(0, 30)}`,
      'orchestrate.md: the pointer line appears 0 times (expected 1)',
      `orchestrate.md: no line points at workers.md#${githubSlug(WORKERS_HEADING)}`,
      `dev-leader.md: the 裁定 line does not carry ${TIMING_WORDS}`,
      `dev-leader.md: the 裁定 line does not point at ${CANON_POINTER}`,
      `run-log.md: the 3-3 block does not say ${RUNLOG_NOTE}`,
    ]);
  });

  it.each(['3-4', '4-3', '5-1'])('positive control: %s without the sentence is reported (D4)', (id) => {
    const lines = fixedBody().split('\n');
    const start = lines.findIndex((line) => line.startsWith(`### ${id}.`));
    const end = lines.findIndex((line, index) => index > start && line.startsWith('### '));
    for (let i = start; i < (end === -1 ? lines.length : end); i += 1) {
      if (lines[i] === TIMING_SENTENCE) lines[i] = '';
    }
    expect(problemsOf(sandbox({ ...fixed(), body: lines.join('\n') }))).toEqual([
      `orchestrate.md ${id}: no ${TIMING_ANCHOR}`,
      `orchestrate.md ${id}: no 処分が閉じた後`,
    ]);
  });

  it('positive control: a reworded moved line in workers.md is reported (Dm)', () => {
    const workers = fixedWorkers().replace('ここでは再実行しない。', 'ここでは再実行しない');
    expect(problemsOf(sandbox({ ...fixed(), workers }))).toEqual([
      `workers.md "${WORKERS_HEADING}": moved line is 0 (expected 1): ${MOVED_LINES[1].slice(0, 30)}`,
    ]);
  });

  it('positive control: the pointer removed is reported (Dm)', () => {
    const body = fixedBody().replace(`${POINTER}\n`, '');
    expect(problemsOf(sandbox({ ...fixed(), body }))).toEqual([
      'orchestrate.md: the pointer line appears 0 times (expected 1)',
      `orchestrate.md: no line points at workers.md#${githubSlug(WORKERS_HEADING)}`,
    ]);
  });

  it('positive control: the canon line without the pointer is reported (D6)', () => {
    const devLeader = fixedDev().replace(`（${CANON_POINTER}）`, '');
    expect(problemsOf(sandbox({ ...fixed(), devLeader }))).toEqual([
      `dev-leader.md: the 裁定 line does not point at ${CANON_POINTER}`,
    ]);
  });

  it('positive control: the run-log note removed is reported (D9)', () => {
    expect(problemsOf(sandbox({ ...fixed(), runLog: oldRunLog() }))).toEqual([
      `run-log.md: the 3-3 block does not say ${RUNLOG_NOTE}`,
    ]);
  });

  it('D7 control: MAX_ROLE_BODY_BYTES is inclusive, one byte over is not', () => {
    const atLimit = 'a'.repeat(MAX_ROLE_BODY_BYTES);
    const over = 'a'.repeat(MAX_ROLE_BODY_BYTES + 1);
    expect(Buffer.byteLength(atLimit, 'utf8')).toBeLessThanOrEqual(MAX_ROLE_BODY_BYTES);
    expect(Buffer.byteLength(over, 'utf8')).toBeGreaterThan(MAX_ROLE_BODY_BYTES);
  });
});

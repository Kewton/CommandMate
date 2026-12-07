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
 * role canon's verdict line (`dev-leader.md`) and the copy of 4-3 in
 * `workers.md` had the same gap, and the work item template of `run-log.md`
 * started the 3-3 block without the same reminder.
 *
 * This pins:
 * - D4a / D4b / D4c: 3-4, 4-3 and 5-1 each carry `verify-queue.md#…` and the
 *   words 「処分が閉じた後」.
 * - D4d: the copy of 4-3 in workers.md carries the same sentence and pointer.
 * - D5: 4-3 still carries `--task` (negative control: the two-step verdict is not
 *   changed by this Issue).
 * - D6: the canon's 裁定 line (the one with `wait-verify.mjs`) carries the
 *   condition and the object (「review の段がある Issue は、レビューの処分が閉じた後の…」)
 *   and the pointer, as a relative link the repository does not fix.
 * - D7: dev-leader.md stays within MAX_ROLE_BODY_BYTES, and the body within
 *   108,000 bytes (the target of orchestrate-size-headroom-4276, not raised).
 * - D9: the 3-3 block of the work item template in run-log.md says the run
 *   follows 5-2b's disposal.
 * - Dm: the two lines moved out of 3-4 are in `workers.md` verbatim, gone from
 *   the body, and the body keeps a one-line pointer.
 *
 * The pre-change texts of the controls (the OLD_* constants) are the lines of
 * the base commit 2132d77bd (this PR's base) verbatim, not paraphrases; they
 * were read with `git show 2132d77bd:<path>` and are the text of that commit.
 * The reference is the fixed sha, not `origin/develop`: once this PR lands,
 * `origin/develop` no longer has the old lines, and a test that read it would go
 * red in every fetched worktree. When that object is absent (a shallow CI
 * checkout, `git cat-file -e 2132d77bd` non-zero), the word-for-word check is
 * skipped; elsewhere a one-character change to a constant goes red.
 * The fixtures are written under `os.tmpdir()` (removed in `afterEach`);
 * nothing under the repository is written.
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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
/** The sentence 3-4, 4-3 (both copies) and 5-1 each gain. */
export const TIMING_SENTENCE = `review の段がある Issue は処分が閉じた後の 1 回だけ流す（${TIMING_ANCHOR}）。`;
/** The canon's 裁定 line gains this wording: the condition (review の段がある Issue) and the object (レビューの処分). */
export const CANON_WORDS = 'review の段がある Issue は、レビューの処分が閉じた後の 1 回だけ流す';
/** The destination heading in workers.md for the moved 3-4 details. */
export const WORKERS_HEADING = '3-4 失敗したゲートの読み方';
/** The section of workers.md that is the copy of 4-3. */
export const WORKERS_43_HEADING = '4-3 設計の修正指示の send';
/** The two lines of 3-4 moved into workers.md verbatim (also 2132d77bd's 852-853). */
export const MOVED_LINES: ReadonlyArray<string> = [
  '`wait --verify` のログの `GATE <id> FAIL` 行で失敗したゲートを読んでもよい。',
  '`--task` を付けずに `verify "$WT"` を再実行すると、task に紐づかない別の run になり、全ゲートが走る（scope は SKIP・env-clean は「ベースライン無し」）ので、ここでは再実行しない。',
];
/** The one line the body keeps in place of the moved paragraph. */
export const POINTER = `失敗したゲートの読み方は docs/orchestrate/workers.md#${githubSlug(WORKERS_HEADING)} を読む。`;
/** The note the 3-3 block of the work item template gains (same condition as the four other places). */
export const RUNLOG_NOTE = 'review の段がある Issue は 5-2b の処分が閉じた後に流す';
/** The body's target (orchestrate-size-headroom-4276); not raised by this Issue. */
export const BODY_TARGET_BYTES = 108000;

// ---------------------------------------------------------------------------
// The pre-change lines, verbatim from the base commit 2132d77bd, read with:
//   git show 2132d77bd:docs/orchestrate/roles/dev-leader.md   (line 64)
//   git show 2132d77bd:docs/orchestrate/run-log.md            (line 104)
//   git show 2132d77bd:.claude/commands/orchestrate.md        (lines 852-853, 947, 959-960)
//   git show 2132d77bd:docs/orchestrate/workers.md            (lines 305-307)
// ---------------------------------------------------------------------------

/** dev-leader.md:64 at the base commit 2132d77bd — the 裁定 line before this Issue. */
export const DEV_LEADER_DEVELOP =
  '- ワーカーの完了は、契約の自己確認と完了の合図（例: `IMPL_COMPLETED`）で受け、裁定はリポジトリの手順の正式な検証（例: CommandMate は `wait-verify.mjs` の `verify --task`。契約の全ゲート）で行う。ワーカーの「通りました」で合格にしない。ゲートの定義（契約の `gates`・マージの条件）は変えない';
/** run-log.md:104 at the base commit 2132d77bd — the 3-3 comment before this Issue. */
export const RUN_LOG_DEVELOP = '# 3-3: 待機と検証。ログは runs/$DATE/wait-<issue>[-<item>].log';
/** orchestrate.md:947 at the base commit 2132d77bd — 4-3 before this Issue. */
export const BODY_43_DEVELOP =
  'この send は `launch-worker.mjs` を通さず、契約も作り直さない（1 往復の指示）。反映は 3-4 の同じ手順（`wait` → `verify --task "$TASK_ID"`）で裁定する。';
/** orchestrate.md:959-960 at the base commit 2132d77bd — 5-1 before this Issue. */
export const BODY_51_DEVELOP: ReadonlyArray<string> = [
  'Phase 3 の `scripts/orchestrate/wait-verify.mjs`（3-3）が exit 0 を返し、run の記録にその HEAD の `verify=ok` があれば',
  '（`run-log.mjs status` で確かめる）、そのワーカーの品質は**既に裁定済み**なのでこのフェーズは飛ばしてよい。',
];
/** workers.md:305-307 at the base commit 2132d77bd — the 3-1 heading, its blank line and its first bullet. */
export const WORKERS_31_DEVELOP: ReadonlyArray<string> = ['## 3-1 モデルの確認結果ごとの扱い', '', '- `model ok`: そのまま 3-2 へ'];

/** The base commit this Issue branched from; the controls read it, never the moving `origin/develop` (see the header). */
export const BASE_SHA = '2132d77bd';

/**
 * The pre-change lines with the file each comes from. This is what the controls
 * put back into a copy of today's files; each is a whole line of the base
 * commit 2132d77bd (checked word for word by `git show`, see below).
 */
export const OLD_LINES: ReadonlyArray<{ text: string; file: string }> = [
  { text: DEV_LEADER_DEVELOP, file: DEV_LEADER },
  { text: RUN_LOG_DEVELOP, file: RUN_LOG },
  { text: BODY_43_DEVELOP, file: BODY },
  ...BODY_51_DEVELOP.map((text) => ({ text, file: BODY })),
  ...MOVED_LINES.map((text) => ({ text, file: BODY })),
  ...WORKERS_31_DEVELOP.filter((text) => text !== '').map((text) => ({ text, file: WORKERS })),
];

/** Whether the base commit object is present (`git cat-file -e 2132d77bd`; false in a shallow CI checkout). */
export function baseCommitPresent(): boolean {
  return spawnSync('git', ['cat-file', '-e', BASE_SHA], { cwd: REPO_ROOT }).status === 0;
}

/** The text of a file at the base commit 2132d77bd, or undefined when that object is absent. */
export function baseText(file: string): string | undefined {
  const result = spawnSync('git', ['show', `${BASE_SHA}:${file}`], { cwd: REPO_ROOT, encoding: 'utf8' });
  return result.status === 0 ? result.stdout : undefined;
}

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

  // D4a/D4b/D4c: the same sentence in 3-4, 4-3 and 5-1.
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

  // D4d: the copy of 4-3 in workers.md carries the same sentence and pointer.
  const workers43 = sectionLines(workers, WORKERS_43_HEADING);
  if (workers43 === undefined) {
    problems.push(`workers.md: no heading "${WORKERS_43_HEADING}"`);
  } else if (!workers43.some((line) => line.includes(TIMING_SENTENCE))) {
    problems.push(`workers.md "${WORKERS_43_HEADING}": no ${TIMING_SENTENCE}`);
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

  // D6: the canon's 裁定 line carries the condition, the object and the pointer.
  const verdict = devLeader.split('\n').find((line) => line.includes('wait-verify.mjs'));
  if (verdict === undefined) {
    problems.push('dev-leader.md: no line with wait-verify.mjs');
  } else {
    if (!verdict.includes(CANON_WORDS)) problems.push(`dev-leader.md: the 裁定 line does not carry ${CANON_WORDS}`);
    if (!verdict.includes(CANON_POINTER)) problems.push(`dev-leader.md: the 裁定 line does not point at ${CANON_POINTER}`);
  }

  // D9: the 3-3 block of the work item template says it follows 5-2b's disposal.
  const block = bashBlock(runLog, 'wait-verify.mjs');
  if (block === undefined) {
    problems.push('run-log.md: no bash block with wait-verify.mjs');
  } else if (!block.includes(RUNLOG_NOTE)) {
    problems.push(`run-log.md: the 3-3 block does not say ${RUNLOG_NOTE}`);
  }

  // D7: the two byte limits (dev-leader.md and the body).
  const devBytes = fs.statSync(path.join(root, DEV_LEADER)).size;
  if (devBytes > MAX_ROLE_BODY_BYTES) problems.push(`dev-leader.md: ${devBytes} bytes exceeds ${MAX_ROLE_BODY_BYTES}`);
  const bodyBytes = fs.statSync(path.join(root, BODY)).size;
  if (bodyBytes > BODY_TARGET_BYTES) problems.push(`orchestrate.md: ${bodyBytes} bytes exceeds ${BODY_TARGET_BYTES}`);

  return problems;
}

const real = (relative: string): string => fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8');
const sorted = (items: ReadonlyArray<string>): string[] => [...items].sort();

describe('#4643 PR-A2: this repository', () => {
  it('has the registry (anti-vacuity): the new texts are non-empty and differ from the pre-change ones', () => {
    expect(TIMING_SENTENCE).toContain(TIMING_ANCHOR);
    expect(TIMING_SENTENCE).toContain('処分が閉じた後');
    expect(CANON_WORDS).toContain('レビューの処分が閉じた後');
    expect(CANON_POINTER).toContain('verify-queue.md#');
    expect(MOVED_LINES).toHaveLength(2);
    expect(POINTER).toContain(`workers.md#${githubSlug(WORKERS_HEADING)}`);
    expect(RUNLOG_NOTE).toContain('5-2b');
    expect(OLD_LINES.length).toBeGreaterThanOrEqual(4);
  });

  it('the OLD_* controls are the base commit 2132d77bd lines word for word (a paraphrase would be red)', () => {
    // Read the fixed base sha, not the moving origin/develop: once this PR lands, origin/develop loses the old lines
    // and a test reading it would go red in every fetched worktree. Skip only when the object is absent (shallow CI).
    if (baseCommitPresent()) {
      const base = new Map<string, string | undefined>([
        [BODY, baseText(BODY)],
        [DEV_LEADER, baseText(DEV_LEADER)],
        [RUN_LOG, baseText(RUN_LOG)],
        [WORKERS, baseText(WORKERS)],
      ]);
      expect([...base.values()].every((text) => text !== undefined)).toBe(true);
      for (const { text, file } of OLD_LINES) {
        expect(base.get(file) as string, `${file} at ${BASE_SHA}`).toContain(`${text}\n`);
      }
    }
    // The base commit's 3-1 heading form (heading, blank line, first bullet) is in today's workers.md (point 3 of re-instruction 1).
    const workers = real(WORKERS).split('\n');
    const headingAt = workers.indexOf(WORKERS_31_DEVELOP[0]);
    expect(headingAt).toBeGreaterThanOrEqual(0);
    expect(workers.slice(headingAt, headingAt + WORKERS_31_DEVELOP.length)).toEqual([...WORKERS_31_DEVELOP]);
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

  it('D4d: the 4-3 copy in workers.md carries the same sentence and pointer', () => {
    const copy = sectionLines(real(WORKERS), WORKERS_43_HEADING) as string[];
    expect(copy.some((line) => line.includes(TIMING_SENTENCE))).toBe(true);
    expect(copy.some((line) => line.includes(TIMING_ANCHOR))).toBe(true);
  });

  it('D5: 4-3 keeps the two-step verdict (`--task`)', () => {
    expect(section(real(BODY), '4-3') as string).toContain('--task');
  });

  it('D6: the canon’s 裁定 line carries the condition, the object and the pointer', () => {
    const verdict = real(DEV_LEADER).split('\n').find((line) => line.includes('wait-verify.mjs')) as string;
    expect(verdict).toContain(CANON_WORDS);
    expect(verdict).toContain(CANON_POINTER);
  });

  it('D7: dev-leader.md and the body stay within their byte limits', () => {
    expect(fs.statSync(path.join(REPO_ROOT, DEV_LEADER)).size).toBeLessThanOrEqual(MAX_ROLE_BODY_BYTES);
    expect(fs.statSync(path.join(REPO_ROOT, BODY)).size).toBeLessThanOrEqual(BODY_TARGET_BYTES);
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
      sentence,
      '',
      'Phase 3 の `scripts/orchestrate/wait-verify.mjs`（3-3）が exit 0 を返し、そのワーカーの品質は既に裁定済みなので飛ばしてよい。',
      '',
    ].join('\n');

  /** The body as it was at the base commit 2132d77bd: the moved lines in 3-4, and the develop lines of 4-3 and 5-1. */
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
      BODY_43_DEVELOP,
      '',
      '### 5-1. 検証ゲートの実行',
      '',
      ...BODY_51_DEVELOP,
      '',
    ].join('\n');

  const fixedWorkers = (): string =>
    [
      '# ワーカー',
      '',
      `## ${WORKERS_HEADING}`,
      '',
      ...MOVED_LINES,
      '',
      `## ${WORKERS_43_HEADING}`,
      '',
      `指示の反映は、3-4 の同じ手順（\`wait\` → \`verify --task "$TASK_ID"\`）で裁定する。${TIMING_SENTENCE}`,
      '',
    ].join('\n');

  /** The workers.md as it was at the base commit 2132d77bd: the 3-1 section with its blank line, no 3-4 heading and no 4-3 copy. */
  const oldWorkers = (): string => ['# ワーカー', '', ...WORKERS_31_DEVELOP, ''].join('\n');

  const fixedDev = (): string =>
    `# 開発リーダー\n\n- ワーカーの完了は、契約の自己確認と完了の合図（例: \`IMPL_COMPLETED\`）で受け、裁定はリポジトリの手順の正式な検証（例: CommandMate は \`wait-verify.mjs\` の \`verify --task\`。契約の全ゲート）で行う。${CANON_WORDS}（例: [verify-queue.md](../${CANON_POINTER})）。\n`;
  /** dev-leader.md as it was at the base commit 2132d77bd. */
  const oldDev = (): string => `# 開発リーダー\n\n${DEV_LEADER_DEVELOP}\n`;

  const fixedRunLog = (): string =>
    ['# run-log', '', '```bash', `# 3-3: 待機と検証。${RUNLOG_NOTE}`, 'node scripts/orchestrate/wait-verify.mjs --issue 1', '```', ''].join('\n');
  /** run-log.md as it was at the base commit 2132d77bd. */
  const oldRunLog = (): string =>
    ['# run-log', '', '```bash', RUN_LOG_DEVELOP, 'node scripts/orchestrate/wait-verify.mjs --issue 1', '```', ''].join('\n');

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

  it('positive control: the base-commit texts are all reported', () => {
    expect(
      sorted(problemsOf(sandbox({ body: oldBody(), devLeader: oldDev(), runLog: oldRunLog(), workers: oldWorkers() }))),
    ).toEqual(
      sorted([
        `orchestrate.md 3-4: no ${TIMING_ANCHOR}`,
        'orchestrate.md 3-4: no 処分が閉じた後',
        `orchestrate.md 4-3: no ${TIMING_ANCHOR}`,
        'orchestrate.md 4-3: no 処分が閉じた後',
        `orchestrate.md 5-1: no ${TIMING_ANCHOR}`,
        'orchestrate.md 5-1: no 処分が閉じた後',
        `workers.md: no heading "${WORKERS_43_HEADING}"`,
        `workers.md: no heading "${WORKERS_HEADING}"`,
        `orchestrate.md: the moved line is still there: ${MOVED_LINES[0].slice(0, 30)}`,
        `orchestrate.md: the moved line is still there: ${MOVED_LINES[1].slice(0, 30)}`,
        'orchestrate.md: the pointer line appears 0 times (expected 1)',
        `orchestrate.md: no line points at workers.md#${githubSlug(WORKERS_HEADING)}`,
        `dev-leader.md: the 裁定 line does not carry ${CANON_WORDS}`,
        `dev-leader.md: the 裁定 line does not point at ${CANON_POINTER}`,
        `run-log.md: the 3-3 block does not say ${RUNLOG_NOTE}`,
      ]),
    );
  });

  it.each(['3-4', '4-3', '5-1'])('positive control: %s without the sentence is reported (D4)', (id) => {
    const lines = fixedBody().split('\n');
    const start = lines.findIndex((line) => line.startsWith(`### ${id}.`));
    const end = lines.findIndex((line, index) => index > start && line.startsWith('### '));
    for (let i = start; i < (end === -1 ? lines.length : end); i += 1) {
      if (lines[i] === TIMING_SENTENCE) lines[i] = '';
    }
    expect(sorted(problemsOf(sandbox({ ...fixed(), body: lines.join('\n') })))).toEqual(
      sorted([`orchestrate.md ${id}: no ${TIMING_ANCHOR}`, `orchestrate.md ${id}: no 処分が閉じた後`]),
    );
  });

  it('positive control: the 4-3 copy in workers.md without the sentence is reported (D4d)', () => {
    const workers = fixedWorkers().replace(TIMING_SENTENCE, '');
    expect(problemsOf(sandbox({ ...fixed(), workers }))).toEqual([`workers.md "${WORKERS_43_HEADING}": no ${TIMING_SENTENCE}`]);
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
    const devLeader = fixedDev().replace(`（例: [verify-queue.md](../${CANON_POINTER})）`, '');
    expect(problemsOf(sandbox({ ...fixed(), devLeader }))).toEqual([
      `dev-leader.md: the 裁定 line does not point at ${CANON_POINTER}`,
    ]);
  });

  it('positive control: the canon line without the condition and object is reported (D6)', () => {
    const devLeader = fixedDev().replace(CANON_WORDS, '処分が閉じた後の 1 回だけ流す');
    expect(problemsOf(sandbox({ ...fixed(), devLeader }))).toEqual([
      `dev-leader.md: the 裁定 line does not carry ${CANON_WORDS}`,
    ]);
  });

  it('positive control: the run-log note removed is reported (D9)', () => {
    expect(problemsOf(sandbox({ ...fixed(), runLog: oldRunLog() }))).toEqual([
      `run-log.md: the 3-3 block does not say ${RUNLOG_NOTE}`,
    ]);
  });

  it('D7 control: dev-leader.md one byte over MAX_ROLE_BODY_BYTES is reported', () => {
    const base = fixedDev();
    const devLeader = `${base}\n${'a'.repeat(MAX_ROLE_BODY_BYTES + 1 - Buffer.byteLength(base, 'utf8') - 1)}`;
    const bytes = Buffer.byteLength(devLeader, 'utf8');
    expect(bytes).toBe(MAX_ROLE_BODY_BYTES + 1);
    expect(problemsOf(sandbox({ ...fixed(), devLeader }))).toEqual([
      `dev-leader.md: ${bytes} bytes exceeds ${MAX_ROLE_BODY_BYTES}`,
    ]);
  });

  it('D7 control: dev-leader.md at MAX_ROLE_BODY_BYTES passes (the cap is inclusive)', () => {
    const base = fixedDev();
    const devLeader = `${base}\n${'a'.repeat(MAX_ROLE_BODY_BYTES - Buffer.byteLength(base, 'utf8') - 1)}`;
    expect(Buffer.byteLength(devLeader, 'utf8')).toBe(MAX_ROLE_BODY_BYTES);
    expect(problemsOf(sandbox({ ...fixed(), devLeader }))).toEqual([]);
  });
});

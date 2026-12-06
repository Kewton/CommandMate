/**
 * 6-2's merge block names its canon, and the MISSING paragraph lives in workers.md (Issue #4692).
 *
 * The runbook body sits at the 108,000-byte target of orchestrate-size-headroom-4276,
 * so two small changes go together: the comment on the `merge-pr.mjs` call in 6-2
 * names the canon of the wait (`ci-merge.md 6-2`), and the one-line paragraph about
 * a `task MISSING` send moves verbatim to docs/orchestrate/workers.md, leaving a
 * pointer. The +26 bytes of the comment alone would put the body at 108,024.
 *
 * This pins both, so that a later edit cannot drop the pointer, reword the moved
 * paragraph, or lose the canon's name:
 *
 * - M1: the bash block of 6-2 that calls merge-pr.mjs carries the comment
 *   `# 全チェックを待つ（--last も同じ。正本: ci-merge.md 6-2）。閉じないときは --close -`.
 * - M2: the moved paragraph is a line of the destination heading's section of
 *   docs/orchestrate/workers.md exactly once, and `send-init-*.err` and
 *   `composer NOT CLEAN` are both in it.
 * - M3: the paragraph is gone from the body, which keeps the pointer line
 *   naming `docs/orchestrate/workers.md#<the slug of the heading>`.
 * - M4: the pointer's anchor is the GitHub slug of the destination heading.
 *
 * The controls build old and new versions of both texts; the real files are only
 * read.
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { githubSlug, headingAnchors } from './orchestrate-doc-links-3481.test';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const BODY = '.claude/commands/orchestrate.md';
const WORKERS = 'docs/orchestrate/workers.md';

/** The heading the paragraph moved under. */
export const HEADING = '3-1 送信の結果が MISSING や失敗のとき';

/** The paragraph, verbatim from the body before the move. */
export const MOVED =
  '`task MISSING` が出たら、その Issue は送れていない。exit 40〜44 は下の「モデルの確認結果」、それ以外は `send-<issue>[.a<n>].err` を読み、3-1 の「冷間起動の失敗」に従って再送する。exit 1 で `send-init-*.err` に `composer NOT CLEAN` があれば、再送の前に人が入力欄を確かめて消す（再送の停止で kill され消える。#4476、workers.md の launch-worker の exit の表）。';

/** The pointer the body keeps in its place. */
export const POINTER =
  '`task MISSING` や送信の失敗が出たら docs/orchestrate/workers.md#3-1-送信の結果が-missing-や失敗のとき を読み、その手順に従う。';

/** The comment of the merge-pr call in 6-2. */
export const MERGE_COMMENT = '# 全チェックを待つ（--last も同じ。正本: ci-merge.md 6-2）。閉じないときは --close -';

/** The lines of `## <heading> …` up to the next heading of level 2 or higher. */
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

/** The ```bash block of `### <id>.` that calls `script`, or null. */
export function bashBlockOf(body: string, id: string, script: string): string | null {
  const lines = body.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`### ${id}.`));
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('### '));
  const section = (end === -1 ? rest : rest.slice(0, end)).join('\n');
  return [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]).find((b) => b.includes(`node ${script} `)) ?? null;
}

/**
 * Everything this Issue pins, as `where: why` strings — empty when all hold.
 * `heading`, `text` and `pointer` are parameters so the controls can feed old texts.
 */
export function problemsOf(
  body: string,
  workers: string,
  moved: { heading: string; text: string; pointer: string; comment: string } = {
    heading: HEADING,
    text: MOVED,
    pointer: POINTER,
    comment: MERGE_COMMENT,
  },
): string[] {
  const problems: string[] = [];

  const merge = bashBlockOf(body, '6-2', 'scripts/orchestrate/merge-pr.mjs');
  if (merge === null) problems.push('6-2: no bash block calls scripts/orchestrate/merge-pr.mjs');
  else if (!merge.split('\n').some((line) => line.trimEnd().endsWith(moved.comment))) {
    problems.push('6-2: the merge block does not carry the comment naming ci-merge.md 6-2');
  }

  const section = sectionLines(workers, moved.heading);
  if (section === undefined) {
    problems.push(`workers.md: no heading "${moved.heading}"`);
  } else {
    const count = section.filter((line) => line === moved.text).length;
    if (count !== 1) problems.push(`workers.md "${moved.heading}": the moved paragraph is ${count} lines (expected 1)`);
    for (const needle of ['`send-init-*.err`', '`composer NOT CLEAN`']) {
      if (!section.some((line) => line.includes(needle))) {
        problems.push(`workers.md "${moved.heading}": no line carries ${needle}`);
      }
    }
  }

  const anchor = githubSlug(moved.heading);
  if (body.includes(moved.text)) problems.push('orchestrate.md: the moved paragraph is still there');
  const pointerLines = body.split('\n').filter((line) => line === moved.pointer);
  if (pointerLines.length !== 1) problems.push(`orchestrate.md: the pointer line appears ${pointerLines.length} times (expected 1)`);
  if (!body.split('\n').some((line) => line.startsWith('`task MISSING`') && line.includes(`docs/orchestrate/workers.md#${anchor}`))) {
    problems.push(`orchestrate.md: no \`task MISSING\` line names workers.md#${anchor}`);
  }
  if (!headingAnchors(workers).has(anchor)) problems.push(`workers.md: no heading with the anchor ${anchor}`);

  return problems;
}

// ---------------------------------------------------------------------------
// Controls: old (before this Issue) and new texts, built here, never written
// ---------------------------------------------------------------------------

const FIXTURE_MERGE_OLD = [
  '### 6-2. マージ',
  '',
  '```bash',
  'node scripts/orchestrate/merge-pr.mjs --run-dir "$RUN_DIR" --issues "$RUN_ISSUES" \\',
  '  --issue "$issue" --worktree "$WT_DIR"            # 全チェックを待つ（--last も同じ）。閉じないときは --close -',
  '```',
  '',
].join('\n');

const FIXTURE_BODY_OLD = [
  '# 手順',
  '',
  '### 3-1. 送信',
  '',
  MOVED,
  '',
  FIXTURE_MERGE_OLD.trimEnd(),
  '',
].join('\n');

const FIXTURE_BODY_NEW = [
  '# 手順',
  '',
  '### 3-1. 送信',
  '',
  POINTER,
  '',
  FIXTURE_MERGE_OLD.replace(
    '# 全チェックを待つ（--last も同じ）。閉じないときは --close -',
    MERGE_COMMENT,
  ).trimEnd(),
  '',
].join('\n');

const FIXTURE_WORKERS_OLD = ['# ワーカー', '', '## 3-1 モデルの確認結果ごとの扱い', '', '本文。', ''].join('\n');

const FIXTURE_WORKERS_NEW = [
  '# ワーカー',
  '',
  '## 3-1 モデルの確認結果ごとの扱い',
  '',
  '本文。',
  '',
  `## ${HEADING}`,
  '',
  '（本文中の「下」「3-1」は orchestrate.md の節）',
  '',
  MOVED,
  '',
].join('\n');

describe('orchestrate 6-2 names ci-merge.md 6-2, and the MISSING paragraph is in workers.md (#4692)', () => {
  const body = fs.readFileSync(path.join(REPO_ROOT, BODY), 'utf8');
  const workers = fs.readFileSync(path.join(REPO_ROOT, WORKERS), 'utf8');

  it('has a non-empty registry (anti-vacuity)', () => {
    expect(MOVED).toContain('`send-init-*.err`');
    expect(MOVED).toContain('`composer NOT CLEAN`');
    expect(githubSlug(HEADING)).toBe('3-1-送信の結果が-missing-や失敗のとき');
  });

  it('M1: the 6-2 merge block names ci-merge.md 6-2 in its comment', () => {
    const merge = bashBlockOf(body, '6-2', 'scripts/orchestrate/merge-pr.mjs');
    expect(merge).not.toBeNull();
    expect((merge as string).split('\n').some((line) => line.trimEnd().endsWith(MERGE_COMMENT))).toBe(true);
  });

  it('M2: the moved paragraph is one line of the destination heading, with both markers', () => {
    const section = sectionLines(workers, HEADING);
    expect(section).toBeDefined();
    expect((section as string[]).filter((line) => line === MOVED)).toHaveLength(1);
    expect((section as string[]).some((line) => line.includes('`send-init-*.err`'))).toBe(true);
    expect((section as string[]).some((line) => line.includes('`composer NOT CLEAN`'))).toBe(true);
  });

  it('M3/M4: the body keeps the pointer and no longer carries the paragraph', () => {
    expect(body).not.toContain(MOVED);
    expect(body.split('\n').filter((line) => line === POINTER)).toHaveLength(1);
    expect(headingAnchors(workers).has(githubSlug(HEADING))).toBe(true);
    expect(POINTER).toContain(`docs/orchestrate/workers.md#${githubSlug(HEADING)}`);
  });

  it('the real files pass every check', () => {
    expect(problemsOf(body, workers)).toEqual([]);
  });
});

describe('controls on texts built here (#4692)', () => {
  it('positive: the old body and old workers.md are reported (the change is what fixes them)', () => {
    const problems = problemsOf(FIXTURE_BODY_OLD, FIXTURE_WORKERS_OLD);
    expect(problems).toEqual([
      '6-2: the merge block does not carry the comment naming ci-merge.md 6-2',
      `workers.md: no heading "${HEADING}"`,
      'orchestrate.md: the moved paragraph is still there',
      'orchestrate.md: the pointer line appears 0 times (expected 1)',
      `orchestrate.md: no \`task MISSING\` line names workers.md#${githubSlug(HEADING)}`,
      `workers.md: no heading with the anchor ${githubSlug(HEADING)}`,
    ]);
  });

  it('negative: the new body and new workers.md pass', () => {
    expect(problemsOf(FIXTURE_BODY_NEW, FIXTURE_WORKERS_NEW)).toEqual([]);
  });

  it('negative: a reworded moved paragraph in workers.md is reported', () => {
    const workers = FIXTURE_WORKERS_NEW.replace('その Issue は送れていない。', 'その Issue は送れていない');
    expect(problemsOf(FIXTURE_BODY_NEW, workers)).toEqual([
      `workers.md "${HEADING}": the moved paragraph is 0 lines (expected 1)`,
    ]);
  });

  it('negative: a pointer to another heading is reported', () => {
    const body = FIXTURE_BODY_NEW.replace(`workers.md#${githubSlug(HEADING)}`, 'workers.md#3-1-send-とワーカーの起動の-exit-code');
    expect(problemsOf(body, FIXTURE_WORKERS_NEW)).toEqual([
      'orchestrate.md: the pointer line appears 0 times (expected 1)',
      `orchestrate.md: no \`task MISSING\` line names workers.md#${githubSlug(HEADING)}`,
    ]);
  });
});

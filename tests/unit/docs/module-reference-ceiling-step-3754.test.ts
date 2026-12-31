/**
 * Issue #3754 (condition 3): the /orchestrate 6-4 step says module-reference.md
 * has a ceiling and that an addition which does not fit deletes older text,
 * without copying the numbers (it points at the size guard test). The note on
 * where publish-pr.mjs keeps the fragments moves verbatim to ci-merge.md's
 * "6-4 一本化で表を壊さない" section, and 6-4 still points there.
 *
 * The controls build old and new texts under os.tmpdir(); the real files are
 * only read.
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { githubSlug, headingAnchors } from './orchestrate-doc-links-3481.test';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const BODY_REL = '.claude/commands/orchestrate.md';
const CI_MERGE_REL = 'docs/orchestrate/ci-merge.md';
const GUARD_TEST = 'tests/unit/docs/module-reference-size-guard-3754.test.ts';
const SIZE_TARGET = 108_000;

/** The 6-4 step of the body. */
export const STEP_HEADING = '6-4. module-reference の断片を本体へ一本化する（オーケストレーターの仕事）';
/** The destination section of ci-merge.md. */
export const DEST_HEADING = '6-4 一本化で表を壊さない';
/** The moved note, verbatim from the body before the move. */
export const MOVED_NOTE =
  'publish-pr.mjs が PR を出すときに run のディレクトリへ控えている（dev-reports/ は worktree と一緒に消える）';
/** The pointer the body keeps. */
export const POINTER = `docs/orchestrate/ci-merge.md#${githubSlug(DEST_HEADING)}`;

/** The lines of `## <heading> …` up to the next heading of the same or a higher level (outside fences). */
export function sectionLines(markdown: string, heading: string): string[] | undefined {
  const lines = markdown.split('\n');
  const inFence: boolean[] = [];
  let fenced = false;
  for (const line of lines) {
    inFence.push(fenced);
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
  }
  const start = lines.findIndex(
    (line, index) => !inFence[index] && /^#{1,6} /.test(line) && line.replace(/^#{1,6} /, '') === heading,
  );
  if (start === -1) return undefined;
  const level = /^#+/.exec(lines[start])?.[0].length ?? 0;
  const rest = lines.slice(start + 1);
  const restFence = inFence.slice(start + 1);
  const end = rest.findIndex((line, index) => {
    if (restFence[index]) return false;
    const m = /^(#{1,6}) /.exec(line);
    return m !== null && m[1].length <= level;
  });
  return end === -1 ? rest : rest.slice(0, end);
}

/** What the body's 6-4 step lacks for the ceiling rule. */
export function ceilingProblems(step: string): string[] {
  const problems: string[] = [];
  if (!step.includes(GUARD_TEST)) problems.push('body 6-4: does not name the guard test');
  if (!step.includes('上限')) problems.push('body 6-4: does not say there is a ceiling');
  if (!step.includes('古い記述を削る')) problems.push('body 6-4: does not say to delete old text when over');
  if (!step.includes(POINTER)) problems.push('body 6-4: does not point at ci-merge.md 6-4 一本化で表を壊さない');
  for (const value of ['2,200,000', '2_200_000', '2200000', '26,300', '26_300', '26300']) {
    if (step.includes(value)) problems.push(`body 6-4: copies the ceiling value ${value}`);
  }
  return problems;
}

/** What ci-merge.md's 6-4 一本化で表を壊さない section lacks for the moved note. */
export function destinationProblems(ciMerge: string): string[] {
  const problems: string[] = [];
  const section = sectionLines(ciMerge, DEST_HEADING);
  if (section === undefined) {
    problems.push(`ci-merge.md: no heading "${DEST_HEADING}"`);
  } else {
    const count = section.filter((line) => line === MOVED_NOTE).length;
    if (count !== 1) problems.push(`ci-merge.md 6-4: the moved note appears ${count} times (expected 1)`);
  }
  if (!headingAnchors(ciMerge).has(githubSlug(DEST_HEADING))) {
    problems.push(`ci-merge.md: the anchor "${githubSlug(DEST_HEADING)}" is not a heading`);
  }
  return problems;
}

/** Everything this Issue pins, as `where: why` strings — empty when all hold. */
export function problemsOf(body: string, ciMerge: string): string[] {
  const problems: string[] = [];
  const step = sectionLines(body, STEP_HEADING);
  if (step === undefined) {
    problems.push(`body: no heading "${STEP_HEADING}"`);
  } else {
    problems.push(...ceilingProblems(step.join('\n')));
  }
  if (body.includes(MOVED_NOTE)) problems.push('body: the moved note is still present');
  problems.push(...destinationProblems(ciMerge));
  return problems;
}

const read = (root: string, relative: string): string => fs.readFileSync(path.join(root, relative), 'utf8');

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixtureRoot(body: string, ciMerge: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-3754-ceiling-'));
  tmpDirs.push(root);
  for (const [relative, content] of [
    [BODY_REL, body],
    [CI_MERGE_REL, ciMerge],
  ]) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return root;
}

const OLD_STEP = [
  `### ${STEP_HEADING}`,
  '',
  '```bash',
  '# module-reference: 行キーごとに既存行の注記セルへ追記（行を増やさない）。',
  `# ${MOVED_NOTE}`,
  '```',
  '',
].join('\n');

const NEW_STEP = [
  `### ${STEP_HEADING}`,
  '',
  '```bash',
  '# module-reference: 行キーごとに既存行の注記セルへ追記（行を増やさない）。',
  `# 上限は ${GUARD_TEST}。超えたら古い記述を削る。${POINTER}`,
  '```',
  '',
].join('\n');

const OLD_DEST = [`## ${DEST_HEADING}`, '', '- **衝突は行単位で統合する**: 行ごとに当て直す', ''].join('\n');
const NEW_DEST = [`## ${DEST_HEADING}`, '', MOVED_NOTE, '', '- **衝突は行単位で統合する**: 行ごとに当て直す', ''].join('\n');

describe('Issue #3754 condition 3: ceiling step and moved note', () => {
  it('6-4 states the ceiling and deleting old text, names the guard test, copies no value, and points at ci-merge.md', () => {
    const body = read(REPO_ROOT, BODY_REL);
    const step = sectionLines(body, STEP_HEADING);
    expect(step).toBeDefined();
    expect(ceilingProblems((step as string[]).join('\n'))).toEqual([]);
  });

  it('the note moved verbatim to ci-merge.md "6-4 一本化で表を壊さない" and is gone from the body', () => {
    expect(destinationProblems(read(REPO_ROOT, CI_MERGE_REL))).toEqual([]);
    expect(read(REPO_ROOT, BODY_REL)).not.toContain(MOVED_NOTE);
  });

  it('the body stays within the 108000-byte target', () => {
    expect(fs.statSync(path.join(REPO_ROOT, BODY_REL)).size).toBeLessThanOrEqual(SIZE_TARGET);
  });

  it('positive control: the pre-fix body and ci-merge fail', () => {
    const root = fixtureRoot(OLD_STEP, OLD_DEST);
    expect(problemsOf(read(root, BODY_REL), read(root, CI_MERGE_REL))).not.toEqual([]);
  });

  it('negative control: the fixed body and ci-merge pass', () => {
    const root = fixtureRoot(NEW_STEP, NEW_DEST);
    expect(problemsOf(read(root, BODY_REL), read(root, CI_MERGE_REL))).toEqual([]);
  });
});

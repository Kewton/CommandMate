/**
 * The release guide's manual quality gate must match release/SKILL.md Phase 2-3 (Issue #4528).
 *
 * The skill is the source of truth: `npm run lint` and `npx tsc --noEmit` are the only
 * commands run by hand, and the whole unit suite / E2E / build are decided by the release
 * PR's CI (never `npm run build` in the primary checkout). The guide used to keep
 * `npm run test:unit` and `npm run build` in its Preparation step, contradicting both the
 * skill and its own "do not build in the primary checkout" section.
 *
 * The expected commands are parsed out of the skill rather than restated here, so the two
 * documents cannot drift while this test stays green. The prose conditions are checked by
 * the same sentences the skill uses (paragraph text, whitespace-normalised).
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../..');

const SKILL_MD = '.claude/skills/release/SKILL.md';
const GUIDE_JA = 'docs/release-guide.md';
const GUIDE_EN = 'docs/en/release-guide.md';

function read(relative: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8');
}

/** The slice from `start` to `end` (the markers themselves included). */
function sectionBetween(content: string, start: string, end: string): string {
  const from = content.indexOf(start);
  const to = content.indexOf(end, from + start.length);
  if (from < 0) throw new Error(`section marker not found: ${start}`);
  if (to < 0) throw new Error(`section end not found: ${end}`);
  return content.slice(from, to);
}

/** Every ```bash fenced block in `section`, as trimmed non-empty command lines. */
function bashBlocks(section: string): string[][] {
  const blocks: string[][] = [];
  for (const match of section.matchAll(/```bash\n([\s\S]*?)```/g)) {
    const lines = match[1]
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length > 0) blocks.push(lines);
  }
  return blocks;
}

/** The single bash fence of a section, or fail loudly (0 or 2+ is a broken source). */
function singleBashBlock(section: string, label: string): string[] {
  const blocks = bashBlocks(section);
  expect(blocks.length, `${label} must have exactly one bash fence`).toBe(1);
  return blocks[0];
}

/**
 * Collapse whitespace and drop emphatic marks: line wrapping, alignment padding and
 * bold/code styling carry no meaning for the sentence comparison.
 */
function normalize(text: string): string {
  return text.replace(/[`*]/g, '').replace(/\s+/g, ' ').trim();
}

function commandsOf(content: string, start: string, end: string): string[] {
  return singleBashBlock(sectionBetween(content, start, end), start).map(normalize);
}

/** For prose: line wrapping and every space are layout, so none of them may matter. */
function squash(text: string): string {
  return normalize(text).replace(/\s+/g, '');
}

const SKILL_GATES = sectionBetween(
  read(SKILL_MD),
  '### 2-3. 品質ゲート',
  '### 2-4. コミット',
);

const JA_SECTION = sectionBetween(
  read(GUIDE_JA),
  '3. **品質チェックが全てパスすることを確認**',
  '4. **main に未反映の変更が実際にあることを確認**',
);

const EN_SECTION = sectionBetween(
  read(GUIDE_EN),
  '3. **Confirm all quality checks pass**',
  '4. **Confirm there are actually changes not yet on main**',
);

/** The 2-3 conditions, copied from the skill; each must also exist in the skill itself. */
const JA_CONDITIONS = [
  '**手動で以下の 2 つを回す。`npm run build` も `npm run test:unit`（unit 全体）も含めない。**',
  '**unit 全体の合否は、手元ではなくリリース PR の CI で裁定する。**',
  'unit の全 shard と E2E の両 shard（shard 1/2・2/2）を含む全チェックが success であることを確かめる。',
  '1 つでも fail・cancel・未完なら、リリースの可否は出さない（関門は弱めない。手元の lint・typecheck の合格で CI の赤を覆さない）。',
  '**build の検証は CI に委ねる。**',
  'どうしても手元で build を確認したい場合は**linked worktree を作ってそこで回す**（primary checkout では絶対に回さない）。',
];

describe('release guide quality gates match release/SKILL.md (#4528)', () => {
  it('G1: the skill declares at least one manual command', () => {
    const expected = singleBashBlock(SKILL_GATES, 'SKILL.md 2-3').map(normalize);
    expect(expected.length).toBeGreaterThan(0);
    expect(expected).toEqual([
      'npm run lint > /tmp/rel-lint.log 2>&1; echo "LINT=$?"',
      'npx tsc --noEmit > /tmp/rel-tsc.log 2>&1; echo "TSC=$?"',
    ]);
  });

  it('G2: the JA guide runs the same commands, in the same order', () => {
    const expected = singleBashBlock(SKILL_GATES, 'SKILL.md 2-3').map(normalize);
    expect(commandsOf(read(GUIDE_JA), '3. **品質チェックが全てパスすることを確認**',
      '4. **main に未反映の変更が実際にあることを確認**')).toEqual(expected);
  });

  it('G2: the EN guide runs the same commands, in the same order', () => {
    const expected = singleBashBlock(SKILL_GATES, 'SKILL.md 2-3').map(normalize);
    expect(commandsOf(read(GUIDE_EN), '3. **Confirm all quality checks pass**',
      '4. **Confirm there are actually changes not yet on main**')).toEqual(expected);
  });

  it('G3: the JA guide fence no longer runs build or the whole unit suite', () => {
    const commands = singleBashBlock(JA_SECTION, 'docs/release-guide.md item 3');
    expect(commands.join('\n')).not.toMatch(/npm run build/);
    expect(commands.join('\n')).not.toMatch(/npm run test:unit/);
  });

  it('G3: the EN guide fence no longer runs build or the whole unit suite', () => {
    const commands = singleBashBlock(EN_SECTION, 'docs/en/release-guide.md item 3');
    expect(commands.join('\n')).not.toMatch(/npm run build/);
    expect(commands.join('\n')).not.toMatch(/npm run test:unit/);
  });

  it('G4: the JA guide carries the skill conditions verbatim', () => {
    const skill = squash(SKILL_GATES);
    const guide = squash(JA_SECTION);
    for (const condition of JA_CONDITIONS) {
      // The comparison text must exist in the skill, or the golden has gone stale.
      expect(skill).toContain(squash(condition));
      expect(guide).toContain(squash(condition));
    }
  });

  it('G5: the EN guide keeps the CI / linked worktree / primary checkout conditions', () => {
    const en = squash(EN_SECTION);
    expect(en).toMatch(/allchecksaresuccess/i);
    expect(en).toMatch(/shard/i);
    expect(en).toMatch(/E2E/);
    expect(en).toMatch(/linkedworktree/i);
    expect(en).toMatch(/primarycheckout/i);
  });
});

describe('extraction controls (#4528)', () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('positive control: the old four-command fence fails the comparison', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-guide-4528-'));
    const file = path.join(dir, 'old-guide.md');
    fs.writeFileSync(
      file,
      [
        '3. **品質チェックが全てパスすることを確認**',
        '',
        '   ```bash',
        '   npm run lint',
        '   npx tsc --noEmit',
        '   npm run test:unit',
        '   npm run build',
        '   ```',
        '',
        '4. **main に未反映の変更が実際にあることを確認**',
        '',
      ].join('\n'),
    );

    const extracted = commandsOf(
      fs.readFileSync(file, 'utf8'),
      '3. **品質チェックが全てパスすることを確認**',
      '4. **main に未反映の変更が実際にあることを確認**',
    );
    const expected = singleBashBlock(SKILL_GATES, 'SKILL.md 2-3').map(normalize);

    expect(extracted).not.toEqual(expected);
    expect(extracted).toHaveLength(4);
    expect(extracted).toContain('npm run test:unit');
    expect(extracted).toContain('npm run build');
  });

  it('negative control: the skill-shaped fence passes the comparison', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-guide-4528-'));
    const file = path.join(dir, 'new-guide.md');
    const expected = singleBashBlock(SKILL_GATES, 'SKILL.md 2-3');
    fs.writeFileSync(
      file,
      [
        '3. **品質チェックが全てパスすることを確認**',
        '',
        '   ```bash',
        ...expected.map((line) => `   ${line}`),
        '   ```',
        '',
        '4. **main に未反映の変更が実際にあることを確認**',
        '',
      ].join('\n'),
    );

    const extracted = commandsOf(
      fs.readFileSync(file, 'utf8'),
      '3. **品質チェックが全てパスすることを確認**',
      '4. **main に未反映の変更が実際にあることを確認**',
    );

    expect(extracted).toEqual(expected.map(normalize));
  });
});

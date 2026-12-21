/**
 * The release guide's manual quality gate must match release/SKILL.md Phase 2-3 (Issue #4528).
 *
 * The skill is the source of truth: `npm run lint` and `npx tsc --noEmit` are the only
 * commands run by hand; the whole unit suite / E2E / build are decided by the release
 * PR's CI (never `npm run build` in the primary checkout), and `commandmate verify` is
 * unusable from the primary checkout (it skips every gate and exits 99). The guide's
 * Preparation step 3 and its landing-page step (Step 3a) used to contradict that.
 *
 * The expected commands are never restated here: they are parsed out of the skill's
 * 2-3 bash fence, and the prose conditions are the skill's own sentences (compared after
 * dropping whitespace and emphasis marks). The guide must carry them; the skill must
 * carry them too, so a stale golden fails instead of passing.
 *
 * Fences are counted by marker, not by language tag (`bash`, `sh`, no info, `~~~` all
 * count as fences), so a guide cannot slip a second fence past the "exactly one bash
 * fence" claim by relabelling it.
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

interface Fence {
  /** The info string as written (`bash`, `sh`, `html`, ...); empty when untagged. */
  info: string;
  /** The body lines, untouched. */
  lines: string[];
}

/** Every fenced block in `markdown`, whatever its info string or marker (``` or ~~~). */
function parseFences(markdown: string): Fence[] {
  const lines = markdown.split('\n');
  const fences: Fence[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^\s*(`{3,}|~{3,})(.*)$/.exec(lines[i]);
    if (!open) continue;
    const marker = open[1];
    const char = marker[0];
    const info = open[2].trim();
    const body: string[] = [];
    i++;
    while (i < lines.length) {
      const close = /^\s*(`{3,}|~{3,})\s*$/.exec(lines[i]);
      if (close && close[1][0] === char && close[1].length >= marker.length) break;
      body.push(lines[i]);
      i++;
    }
    fences.push({ info, lines: body });
  }
  return fences;
}

/** The non-empty, trimmed command lines of a fence. */
function commandLines(fence: Fence): string[] {
  return fence.lines.map((line) => line.trim()).filter((line) => line.length > 0);
}

/**
 * The single fence of `section` that is tagged `bash`.
 *
 * The skill's 2-3 also carries an untagged sample-output block, so only the bash fences
 * are candidates here; two bash fences would still be a broken source.
 */
function bashFence(section: string, label: string): Fence {
  const bash = parseFences(section).filter((fence) => fence.info.split(/\s+/)[0] === 'bash');
  expect(bash.length, `${label} must have exactly one bash fence`).toBe(1);
  return bash[0];
}

/**
 * The only fence in `section`, which must be bash.
 *
 * Every fence is counted whatever its marker or info string, so a guide section cannot
 * hide a command fence behind `sh`, no info, or `~~~`; 0 or 2+ fences fails loudly.
 */
function onlyBashFence(section: string, label: string): Fence {
  const fences = parseFences(section);
  expect(fences.length, `${label} must have exactly one fence`).toBe(1);
  expect(fences[0].info.split(/\s+/)[0], `${label} fence must be bash`).toBe('bash');
  return fences[0];
}

/** Collapse whitespace and drop emphatic marks from one line (commands). */
function normalize(text: string): string {
  return text.replace(/[`*]/g, '').replace(/\s+/g, ' ').trim();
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

const JA_ITEM3_START = '3. **品質チェックが全てパスすることを確認**';
const JA_ITEM3_END = '4. **main に未反映の変更が実際にあることを確認**';
const EN_ITEM3_START = '3. **Confirm all quality checks pass**';
const EN_ITEM3_END = '4. **Confirm there are actually changes not yet on main**';

const JA_SECTION = sectionBetween(read(GUIDE_JA), JA_ITEM3_START, JA_ITEM3_END);
const EN_SECTION = sectionBetween(read(GUIDE_EN), EN_ITEM3_START, EN_ITEM3_END);

const JA_STEP3A = sectionBetween(
  read(GUIDE_JA),
  '### Step 3a: LP の版行',
  '### Step 3b:',
);
const EN_STEP3A = sectionBetween(
  read(GUIDE_EN),
  '### Step 3a: The landing page',
  '### Step 3b:',
);

/** The 2-3 conditions, copied from the skill; each must also exist in the skill itself. */
const JA_CONDITIONS = [
  '**`commandmate verify` もここでは使えない。**',
  '`options.skipInPrimaryCheckout: true` は build だけを外すのではなく、**worktreePath がサーバプロセスの cwd と一致する場合に宣言ゲートをすべてスキップする run 単位のオプション**である（実測）:',
  'したがって develop で `verify` を叩くと**何も検証されないまま exit 99 が返る**。',
  '**手動で以下の 2 つを回す。`npm run build` も `npm run test:unit`（unit 全体）も含めない。**',
  '`> ファイル 2>&1; echo $?` の形を崩さないこと。`| grep` に繋ぐと exit code が grep のものに化け、失敗を成功として読む。',
  '2 つとも 0 であること。1 つでも落ちたら修正してから進む（3 回失敗で中断）。',
  '**unit 全体の合否は、手元ではなくリリース PR の CI で裁定する。**',
  '`ci-pr.yml` の `Unit Tests` は同じ全体を 12 分割（shard 1/12〜12/12）で流し、別マシンで走るので稼働サーバに影響しない。',
  '手元で全体を回すと同じマシンのほかの検証と負荷で食い合う。',
  'PR を作った後、3-2 で **unit の全 shard と E2E の全 shard（shard 1/3〜3/3）を含む全チェックが success** であることを確かめる。',
  '1 つでも fail・cancel・未完なら、リリースの可否は出さない（関門は弱めない。手元の lint・typecheck の合格で CI の赤を覆さない）。',
  '**build の検証は CI に委ねる。**',
  'リリース PR の `ci-pr.yml` に Build ジョブがあり、別マシンで実行されるので稼働サーバに影響しない。',
  'どうしても手元で build を確認したい場合は **linked worktree を作ってそこで回す**（primary checkout では絶対に回さない）。',
];

describe('release guide quality gates match release/SKILL.md (#4528)', () => {
  it('G1: the skill declares at least one manual command', () => {
    const extracted = commandLines(bashFence(SKILL_GATES, 'SKILL.md 2-3'));
    expect(extracted.length).toBeGreaterThan(0);
  });

  it('G2: the JA guide runs the same commands, in the same order', () => {
    const expected = commandLines(bashFence(SKILL_GATES, 'SKILL.md 2-3')).map(normalize);
    expect(effectiveCommands(JA_SECTION, JA_ITEM3_START)).toEqual(expected);
  });

  it('G2: the EN guide runs the same commands, in the same order', () => {
    const expected = commandLines(bashFence(SKILL_GATES, 'SKILL.md 2-3')).map(normalize);
    expect(effectiveCommands(EN_SECTION, EN_ITEM3_START)).toEqual(expected);
  });

  it('G3: the JA guide fence no longer runs build or the whole unit suite', () => {
    const fence = onlyBashFence(JA_SECTION, 'docs/release-guide.md item 3');
    expect(fence.lines.join('\n')).not.toMatch(/npm run build/);
    expect(fence.lines.join('\n')).not.toMatch(/npm run test:unit/);
  });

  it('G3: the EN guide fence no longer runs build or the whole unit suite', () => {
    const fence = onlyBashFence(EN_SECTION, 'docs/en/release-guide.md item 3');
    expect(fence.lines.join('\n')).not.toMatch(/npm run build/);
    expect(fence.lines.join('\n')).not.toMatch(/npm run test:unit/);
  });

  it('G3: neither guide runs the whole unit suite anywhere', () => {
    for (const doc of [GUIDE_JA, GUIDE_EN]) {
      for (const fence of parseFences(read(doc))) {
        expect(fence.lines.join('\n'), `${doc} fence tagged '${fence.info}'`).not.toMatch(
          /npm run test:unit/,
        );
      }
    }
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
    expect(en).toMatch(/fail,cancel,orunfinished/i);
    expect(en).toMatch(/linkedworktree/i);
    expect(en).toMatch(/never.{0,40}primarycheckout/i);
    expect(en).toMatch(/commandmateverify/i);
    expect(en).toMatch(/exit99/i);
  });

  it('G6: the landing-page step points at CI and never at a local unit run', () => {
    for (const section of [JA_STEP3A, EN_STEP3A]) {
      expect(squash(section)).toMatch(/UnitTests/);
      expect(section).not.toContain('npm run test:unit');
    }
  });
});

/** The command list of a guide section, ignoring how the fence is tagged. */
function effectiveCommands(section: string, label: string): string[] {
  return commandLines(onlyBashFence(section, label)).map(normalize);
}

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
        JA_ITEM3_START,
        '',
        '   ```bash',
        '   npm run lint',
        '   npx tsc --noEmit',
        '   npm run test:unit',
        '   npm run build',
        '   ```',
        '',
        JA_ITEM3_END,
        '',
      ].join('\n'),
    );

    const extracted = effectiveCommands(
      sectionBetween(fs.readFileSync(file, 'utf8'), JA_ITEM3_START, JA_ITEM3_END),
      JA_ITEM3_START,
    );
    const expected = commandLines(bashFence(SKILL_GATES, 'SKILL.md 2-3')).map(normalize);

    expect(extracted).not.toEqual(expected);
    expect(extracted).toHaveLength(4);
    expect(extracted).toContain('npm run test:unit');
    expect(extracted).toContain('npm run build');
  });

  it('negative control: the skill-shaped fence passes the comparison', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-guide-4528-'));
    const file = path.join(dir, 'new-guide.md');
    const expected = commandLines(bashFence(SKILL_GATES, 'SKILL.md 2-3'));
    fs.writeFileSync(
      file,
      [
        JA_ITEM3_START,
        '',
        '   ```bash',
        ...expected.map((line) => `   ${line}`),
        '   ```',
        '',
        JA_ITEM3_END,
        '',
      ].join('\n'),
    );

    const extracted = effectiveCommands(
      sectionBetween(fs.readFileSync(file, 'utf8'), JA_ITEM3_START, JA_ITEM3_END),
      JA_ITEM3_START,
    );

    expect(extracted).toEqual(expected.map(normalize));
  });

  it('counts untagged and `~~~` fences too, and rejects a non-bash fence', () => {
    const sh = parseFences('```sh\nnpm run lint\n```\n');
    expect(sh).toHaveLength(1);
    expect(sh[0].info).toBe('sh');

    const untagged = parseFences('```\nnpm run lint\n```\n');
    expect(untagged).toHaveLength(1);
    expect(untagged[0].info).toBe('');

    const tilde = parseFences('~~~bash\nnpm run lint\n~~~\n');
    expect(tilde).toHaveLength(1);
    expect(tilde[0].info).toBe('bash');
  });
});

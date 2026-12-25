/**
 * scripts/orchestrate/contract.mjs — the /orchestrate contract generator (Issue #3477).
 *
 * The generated YAML is parsed with the real contract parser, so a shape the
 * server would reject fails here rather than at `send --contract`. The script
 * calls nothing external (no gh / commandmatedev / git); every file it touches
 * here is under os.tmpdir().
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  ContractConfigError,
  FRAGMENT_RULES_TEMPLATE,
  REPLACED_AGENTS,
  GOAL_TEMPLATE,
  MAX_GOAL_LENGTH,
  REFACTOR_DEFAULT_GATES,
  REFACTOR_RULES_TEMPLATE,
  SECOND_WORK_ITEM_SECTION,
  SONNET_RULE,
  buildContract,
  contractPath,
  contractYaml,
  isolationRules,
  namesOneFile,
  normalizeConfig,
  readTemplate,
  writeContract,
} from '../../../../scripts/orchestrate/contract.mjs';
import { MAX_PATTERN_LENGTH, MAX_TITLE_LENGTH, parseTaskContract } from '@/lib/tasks/contract-parser';
import { ScopeMatcher } from '@/lib/verification/scope-gate';
import { parseFragment } from '../../../../scripts/changelog-fragments.mjs';

const SCRIPT = path.resolve(__dirname, '../../../../scripts/orchestrate/contract.mjs');

/**
 * The last line of a generated goal (#4532): the turn ends with a return line,
 * not with a bare `IMPL_COMPLETED`. The orchestrator waits on `DONE:` and treats
 * `IMPL_COMPLETED` as a shape-outside ending, which it reports rather than
 * accepting — so the goal must end with this instruction, pinned verbatim.
 */
const RETURN_LINE_TAIL = '手番の最後の行は `DONE: #3477 <sha> verify exit <n>` に固定する（止まるときだけ `STOP: <理由>` を書き、`WAIT:` は使わない — 待つ側の wait-verify.mjs は DONE の行しか読まず、`WAIT:` はリーダー → PM の間だけ。`IMPL_COMPLETED` だけの行は終わりの形にしない。待つ側は `IMPL_COMPLETED` を「形の外の終わり方」として検出して知らせる）。';

const base = {
  issue: 3477,
  title: 'orchestrate のスクリプトをリポジトリに入れる',
  kind: 'feature',
  agent: 'claude',
  model: 'opus',
  scope: ['scripts/orchestrate/**', 'tests/unit/scripts/orchestrate/**'],
};

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-orchestrate-contract-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('contract shape', () => {
  it('is a v1 contract the real parser accepts', () => {
    const text = contractYaml(normalizeConfig(base));
    const contract = parseTaskContract(text, 'generated');
    expect(contract.title).toBe('Issue #3477: orchestrate のスクリプトをリポジトリに入れる');
    expect(contract.goal.startsWith('https://github.com/Kewton/CommandMate/issues/3477 を実装する（機能追加）。')).toBe(true);
  });

  it('always requires a commit, work evidence and a clean scope', () => {
    const doc = parseYaml(contractYaml(normalizeConfig(base)));
    expect(doc.success).toEqual({ requireWorkEvidence: true, requireCommit: true, requireScopeClean: true });
  });

  it('defaults the gates to lint / typecheck / unit-related and defines unit-related', () => {
    const doc = buildContract(normalizeConfig(base));
    expect(doc.verify.gates).toEqual(['lint', 'typecheck', 'unit-related']);
    expect(doc.verify.gateDefinitions).toEqual([
      {
        id: 'unit-related',
        command: 'node scripts/run-related-unit-tests.mjs --base origin/develop',
        timeoutSec: 5400,
        mutex: 'cpu.heavy',
      },
    ]);
  });

  it('omits gateDefinitions when unit-related is not a gate', () => {
    const doc = buildContract(normalizeConfig({ ...base, gates: ['lint', 'typecheck', 'unit'], unitReason: { kind: 'rename', why: '試験の模型: omits gateDefinitions when unit-related is not a gate' } }));
    expect(doc.verify).toEqual({ gates: ['lint', 'typecheck', 'unit'], runBy: 'sender' });
  });

  it('writes the goal as a literal block', () => {
    expect(contractYaml(normalizeConfig(base))).toMatch(/^goal: \|/m);
  });
});

describe('scope', () => {
  it('adds the CHANGELOG fragment of the Issue', () => {
    const doc = buildContract(normalizeConfig(base));
    expect(doc.scope.allow).toEqual([
      'scripts/orchestrate/**',
      'tests/unit/scripts/orchestrate/**',
      'changelog.d/3477.md',
    ]);
    expect(doc.scope.deny).toEqual([]);
  });

  it('does not add the fragment twice', () => {
    const doc = buildContract(normalizeConfig({ ...base, scope: [...base.scope, 'changelog.d/3477.md'] }));
    expect(doc.scope.allow.filter((p: string) => p === 'changelog.d/3477.md')).toHaveLength(1);
  });

  it('keys the fragment by the Issue number, not the contract key', () => {
    const config = normalizeConfig({ ...base, key: '3477-opus' });
    expect(buildContract(config).scope.allow).toContain('changelog.d/3477.md');
    expect(contractPath('/wt', config)).toBe(path.join('/wt', '.commandmate', 'tasks', 'issue-3477-opus.yaml'));
  });

  it.each(['CHANGELOG.md', 'docs/module-reference.md'])('rejects the shared file %s', (shared) => {
    expect(() => normalizeConfig({ ...base, scope: [...base.scope, shared] })).toThrow(ContractConfigError);
  });

  it('rejects an empty scope', () => {
    expect(() => normalizeConfig({ ...base, scope: [] })).toThrow(/scope: at least one path/);
  });
});

describe('CHANGELOG section', () => {
  const sectionLine = (config: Record<string, unknown>) =>
    buildContract(normalizeConfig(config)).goal.split('\n').find((line: string) => line.includes('この Issue の断片は'));

  it('defaults from the kind', () => {
    expect(sectionLine(base)).toContain('`<!-- ### Added -->`');
    expect(sectionLine({ ...base, kind: 'bug' })).toContain('`<!-- ### Fixed -->`');
  });

  it('is overridden by changelog.section', () => {
    expect(sectionLine({ ...base, kind: 'bug', changelog: { section: 'Security' } })).toContain('`<!-- ### Security -->`');
  });

  it('rejects a section changelog-fragments.mjs does not know', () => {
    expect(() => normalizeConfig({ ...base, changelog: { section: 'Misc' } })).toThrow(/changelog.section/);
  });

  it('carries the minimum-version declaration only when one is given', () => {
    expect(buildContract(normalizeConfig(base)).goal).not.toContain('<!-- bump:');
    const goal = buildContract(normalizeConfig({ ...base, changelog: { bump: 'minor' } })).goal;
    expect(goal).toContain('`<!-- bump: minor -->`');
    expect(() => normalizeConfig({ ...base, changelog: { bump: 'patch' } })).toThrow(/changelog.bump/);
  });
});

describe('goal', () => {
  it('fills every placeholder and drops the template notes', () => {
    const goal = buildContract(normalizeConfig({ ...base, decisions: ['PR 1 だけ'], issueBody: '## 目的\n本文' })).goal;
    expect(goal).not.toMatch(/\{\{[A-Z_]+\}\}/);
    expect(goal).not.toMatch(/^#!/m);
    expect(goal).not.toContain('<N>');
    expect(goal).toContain('## この契約での決定（Issue の「決めること」への答え。これに従う）\n- PR 1 だけ');
    expect(goal).toContain('## Issue 本文\n## 目的\n本文');
  });

  it('leaves no empty lines where the optional blocks were', () => {
    const goal = buildContract(normalizeConfig(base)).goal;
    expect(goal).not.toContain('## この契約での決定');
    expect(goal).not.toContain('## Issue 本文');
    expect(goal).not.toMatch(/\n{3,}/);
    // The rules list stays one list.
    expect(goal).toMatch(/「本文に無い指摘」として報告する。\n- tmux セッション/);
  });

  it('carries the 2-4-1 fragment rules for the Issue', () => {
    const goal = buildContract(normalizeConfig(base)).goal;
    expect(goal).toContain('`changelog.d/3477.md` は**実装と同じコミットに含めます**');
    expect(goal).toContain('dev-reports/module-reference/issue-3477.md');
    expect(goal).toContain("grep -n '^| \\`<path>\\`' docs/module-reference.md");
  });

  it('names the commit message prefix from commit.type / commit.scope', () => {
    expect(buildContract(normalizeConfig(base)).goal).toContain('メッセージは `feat: <要約> (#3477)`');
    const scoped = buildContract(normalizeConfig({ ...base, commit: { type: 'fix', scope: 'orchestrate' } })).goal;
    expect(scoped).toContain('メッセージは `fix(orchestrate): <要約> (#3477)`');
  });

  it('adds the escape-hatch line for sonnet only', () => {
    expect(buildContract(normalizeConfig({ ...base, model: 'sonnet' })).goal).toContain(`- ${SONNET_RULE}`);
    expect(buildContract(normalizeConfig(base)).goal).not.toContain(SONNET_RULE);
    expect(buildContract(normalizeConfig({ ...base, agent: 'command-code', model: '-' })).goal).not.toContain(SONNET_RULE);
  });

  it('ends with the return line and forbids the full suite', () => {
    const goal = buildContract(normalizeConfig(base)).goal;
    expect(goal).toContain('テスト全体（`npm run test:unit`）は実行しないこと。全体は検証ゲートか CI が実行する。');
    expect(goal.trimEnd().endsWith(RETURN_LINE_TAIL)).toBe(true);
    expect(goal).toContain('`DONE: #3477 <sha> verify exit <n>`');
    // The old ending is gone: IMPL_COMPLETED is not a terminal shape (#4532).
    expect(goal).not.toContain('最後に `IMPL_COMPLETED` とだけ出力する');
  });

  it(`fails generation above ${MAX_GOAL_LENGTH} characters`, () => {
    const config = normalizeConfig({ ...base, issueBody: 'あ'.repeat(MAX_GOAL_LENGTH) });
    expect(() => buildContract(config)).toThrow(/exceeds 8000/);
  });

  it('reads issueBodyFile relative to the config', () => {
    fs.writeFileSync(path.join(tmp, 'body.md'), '## 背景\n事実');
    const config = normalizeConfig({ ...base, issueBodyFile: 'body.md' }, { baseDir: tmp });
    expect(buildContract(config).goal).toContain('## Issue 本文\n## 背景\n事実');
  });
});

describe('config validation', () => {
  it('rejects a model for an antigravity worker', () => {
    expect(() => normalizeConfig({ ...base, agent: 'antigravity', model: 'opus' })).toThrow(/only a claude worker/);
  });

  it('defaults a claude worker to opus', () => {
    expect(normalizeConfig({ ...base, model: undefined }).model).toBe('opus');
  });

  it('collects every problem at once', () => {
    try {
      normalizeConfig({ issue: 'x', kind: 'chore', scope: [] });
      expect.unreachable();
    } catch (error) {
      expect((error as ContractConfigError).problems.length).toBeGreaterThanOrEqual(4);
    }
  });
});

describe('the second work item of an Issue (Issue #4212)', () => {
  // The sentence docs/orchestrate/run-log.md 1-5 says the 2nd contract's goal carries.
  const RUN_LOG = fs.readFileSync(path.resolve(__dirname, '../../../../docs/orchestrate/run-log.md'), 'utf8');
  const FOLD = 'develop に `changelog.d/3477.md` があれば、新しいファイルを作らず、その既存の 1 項目へ統合して両方の変更を残す';
  const goalOf = (config: Record<string, unknown>) => buildContract(normalizeConfig(config)).goal;
  /** The goal lines from the fragment rules up to the section line (the fragment block). */
  const fragmentBlock = (goal: string) => {
    const lines = goal.split('\n');
    const start = lines.findIndex((line) => line.includes('**`CHANGELOG.md` と `docs/module-reference.md` を編集しないでください**'));
    const end = lines.findIndex((line) => line.includes('この Issue の断片は'));
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    return lines.slice(start, end).join('\n');
  };

  it('a config with item: the fragment block tells the worker to fold into the existing entry', () => {
    const block = fragmentBlock(goalOf({ ...base, item: 'd2' }));
    expect(block).toContain(FOLD);
    expect(block).toContain('1 本目の文を消さない');
    expect(block).not.toContain('<N>');
    expect(block).not.toMatch(/^#!/m);
  });

  it('negative control: a key with a suffix and no item (a restacked contract of the same PR) does not', () => {
    for (const key of ['3477-opus', '3477-b']) {
      const config = { ...base, key };
      expect(goalOf(config)).not.toContain('既存の 1 項目へ統合');
      expect(normalizeConfig(config)).toMatchObject({ key, item: null, secondWorkItem: false });
    }
  });

  it('a key with a suffix and an item (the second PR, contract upgraded) carries it', () => {
    expect(fragmentBlock(goalOf({ ...base, key: '3477-d2-opus', item: 'd2' }))).toContain(FOLD);
  });

  it('negative control: the first work item (no item, the key is the Issue number) does not', () => {
    for (const config of [base, { ...base, key: '3477' }]) {
      const goal = goalOf(config);
      expect(goal).not.toContain('既存の 1 項目へ統合');
      expect(fragmentBlock(goal)).toContain('**実装と同じ commit の時点で書くこと。**');
    }
    expect(normalizeConfig(base)).toMatchObject({ item: null, secondWorkItem: false });
  });

  it('rejects an item the run scripts would not take as --item', () => {
    for (const item of ['d/2', '-d2', 'x'.repeat(33), '']) {
      expect(() => normalizeConfig({ ...base, item })).toThrow(/item:/);
    }
  });

  it('says what run-log.md 1-5 says the second contract gets', () => {
    expect(RUN_LOG).toContain(FOLD.replace('3477', '<N>'));
    expect(readTemplate(FRAGMENT_RULES_TEMPLATE, { include: [SECOND_WORK_ITEM_SECTION] })).toContain(FOLD.replace('3477', '<N>'));
  });
});

describe('templates', () => {
  it('owns the 2-4-1 block and the 2-4-2 goal', () => {
    expect(readTemplate(FRAGMENT_RULES_TEMPLATE)).toContain('**実装と同じ commit の時点で書くこと。**');
    expect(readTemplate(GOAL_TEMPLATE)).toContain('`IMPL_COMPLETED`');
    expect(fs.readFileSync(GOAL_TEMPLATE, 'utf8')).toMatch(/^#! /m);
    expect(readTemplate(GOAL_TEMPLATE)).not.toMatch(/^#!/m);
  });
});

describe('writeContract / CLI', () => {
  function writeConfig(config: Record<string, unknown>, name = 'issue-3477.yaml'): string {
    const file = path.join(tmp, name);
    fs.writeFileSync(file, JSON.stringify(config));
    return file;
  }

  it('writes .commandmate/tasks/issue-<key>.yaml in the worktree, and a rerun is a no-op', () => {
    const configFile = writeConfig(base);
    const worktree = path.join(tmp, 'wt');
    const first = writeContract({ configFile, worktree });
    expect(first).toEqual({ path: path.join(worktree, '.commandmate/tasks/issue-3477.yaml'), status: 'written' });
    expect(writeContract({ configFile, worktree }).status).toBe('unchanged');
  });

  it('keeps a different contract already in place unless --force', () => {
    const worktree = path.join(tmp, 'wt');
    writeContract({ configFile: writeConfig(base), worktree });
    const changed = writeConfig({ ...base, decisions: ['変えた'] }, 'changed.yaml');
    expect(() => writeContract({ configFile: changed, worktree })).toThrow(/already exists/);
    expect(writeContract({ configFile: changed, worktree, force: true }).status).toBe('written');
  });

  it('accepts a YAML config from the command line', () => {
    const file = path.join(tmp, 'issue.yaml');
    fs.writeFileSync(file, 'issue: 3477\ntitle: t\nscope:\n  - "scripts/orchestrate/**"\n');
    const out = path.join(tmp, 'contract.yaml');
    const result = spawnSync(process.execPath, [SCRIPT, 'generate', '--config', file, '--out', out], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(parseTaskContract(fs.readFileSync(out, 'utf8'), out).scope.allow).toContain('changelog.d/3477.md');
  });

  it('exits 1 with the problems on an invalid config', () => {
    const result = spawnSync(process.execPath, [SCRIPT, 'generate', '--config', writeConfig({ issue: 1 }), '--stdout'], {
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('title: required');
  });

  it('exits 2 on a usage error', () => {
    expect(spawnSync(process.execPath, [SCRIPT, 'nope'], { encoding: 'utf8' }).status).toBe(2);
  });
});

describe('the generator rejects exactly what the contract parser rejects', () => {
  /** Generator verdict and parser verdict for the same config. */
  function verdicts(config: Record<string, unknown>) {
    let generated: string | null = null;
    let generatorAccepts = true;
    try {
      generated = contractYaml(normalizeConfig(config));
    } catch {
      generatorAccepts = false;
    }
    // What the parser says about the same contract, built without the generator's checks.
    const unchecked = {
      version: 1,
      title: `Issue #${config.issue}: ${config.title}`,
      goal: 'g',
      scope: { allow: [...(config.scope as string[]), `changelog.d/${config.issue}.md`], deny: [] },
      verify: { gates: config.gates ?? ['lint'] },
      success: { requireWorkEvidence: true, requireCommit: true, requireScopeClean: true },
    };
    let parserAccepts = true;
    try {
      parseTaskContract(generated ?? JSON.stringify(unchecked), 'contract');
    } catch {
      parserAccepts = false;
    }
    return { generatorAccepts, parserAccepts };
  }

  const prefix = 'Issue #3477: '.length;

  it.each([
    ['a title at the 200-character limit', { title: 'あ'.repeat(MAX_TITLE_LENGTH - prefix) }, true],
    ['a title one over the limit', { title: 'あ'.repeat(MAX_TITLE_LENGTH - prefix + 1) }, false],
    ['a duplicated gate', { gates: ['lint', 'lint'] }, false],
    ['a gate id the runner cannot resolve', { gates: ['Lint'] }, false],
    ['an empty gate list', { gates: [] }, false],
    ['an absolute scope path', { scope: ['/etc/**'] }, false],
    ['a scope that leaves the worktree', { scope: ['src/../../x'] }, false],
    ['a scope pattern over 200 characters', { scope: [`src/${'a'.repeat(MAX_PATTERN_LENGTH)}`] }, false],
    ['a scope with a NUL byte', { scope: ['src/\0x'] }, false],
    ['an ordinary scope', { scope: ['src/lib/**', 'tests/unit/**'] }, true],
  ])('%s', (_name, override, accepted) => {
    const result = verdicts({ ...base, ...override });
    expect(result.parserAccepts).toBe(accepted);
    expect(result.generatorAccepts).toBe(accepted);
  });
});

describe('isolated live checks (2-5 / 2-6)', () => {
  const BAN = 'tmux セッション、サーバー、バックグラウンドプロセスを起動しない。';
  const orchestrate = fs.readFileSync(path.resolve(__dirname, '../../../../.claude/commands/orchestrate.md'), 'utf8');

  it('bans starting processes by default', () => {
    expect(buildContract(normalizeConfig(base)).goal).toContain(BAN);
  });

  it.each([
    [['tmux'], ['2-5'], ['2-6']],
    [['server'], ['2-6'], ['2-5']],
    [['server', 'tmux'], ['2-5', '2-6'], []],
  ])('isolatedLiveCheck %j replaces the ban with the isolation rules', (kinds, present, absent) => {
    const goal = buildContract(normalizeConfig({ ...base, isolatedLiveCheck: kinds })).goal;
    expect(goal).not.toContain(BAN);
    expect(goal).toContain('`$HOME` 配下にファイルを作らない');
    const rules = isolationRules(orchestrate);
    for (const id of present) expect(goal).toContain(rules[id]);
    for (const id of absent) expect(goal).not.toContain(rules[id]);
  });

  it('takes the rules from orchestrate.md, the one owner', () => {
    const rules = isolationRules(orchestrate);
    expect(rules['2-5']).toContain('tmux -L <専用socket>');
    expect(rules['2-6']).toContain('CM_DB_PATH');
  });

  it('rejects an unknown kind', () => {
    expect(() => normalizeConfig({ ...base, isolatedLiveCheck: ['docker'] })).toThrow(/isolatedLiveCheck/);
  });
});

describe('moved without losing a word (2-4-2 before #3477)', () => {
  const goal = () => buildContract(normalizeConfig(base)).goal;

  it('allows the scope and the two fragment files', () => {
    expect(goal()).toContain(
      '- 変更してよいのは scope.allow の範囲（このメッセージの先頭「実行契約」の「変更してよいのは次のパスのみ」の行に並ぶパス）と、下の 2 つの断片ファイル（`changelog.d/3477.md` と `dev-reports/module-reference/issue-3477.md`）だけ。'
    );
    expect(buildContract(normalizeConfig(base)).scope.allow).toEqual([
      'scripts/orchestrate/**',
      'tests/unit/scripts/orchestrate/**',
      'changelog.d/3477.md',
    ]);
  });

  it('says where to do the checks instead', () => {
    expect(goal()).toContain('確認は `os.tmpdir()` 配下に作った一時ディレクトリ（private HOME など）の中で行う。');
  });

  it('routes a needed test change to the out-of-body report', () => {
    expect(goal()).toMatch(/既存の `it\(\.\.\.\)` \/ `describe\(\.\.\.\)` を消したり名前を変えたりしない.*本文に無い指摘として報告する。/);
  });
});

describe('fragment line numbers follow the minimum-version declaration (#3480)', () => {
  it('says line 2 and "line 3 onwards" without a declaration', () => {
    const goal = buildContract(normalizeConfig(base)).goal;
    expect(goal).toContain('（2 行目。先頭は');
    expect(goal).toContain('`check` も 3 行目以降に空行以外があると不合格にします');
    expect(goal).not.toMatch(/\{\{[A-Z_]+\}\}/);
  });

  it('says line 3 and "line 4 onwards" with one', () => {
    const goal = buildContract(normalizeConfig({ ...base, changelog: { bump: 'minor' } })).goal;
    expect(goal).toContain('（3 行目。2 行目は最低の版の宣言 `<!-- bump: minor -->`。先頭は');
    expect(goal).toContain('`check` も 4 行目以降に空行以外があると不合格にします');
    expect(goal).not.toContain('（2 行目。先頭は');
  });

  it('matches what changelog-fragments.mjs actually accepts', () => {
    const entry = '- **feat(orchestrate): x** (#3477): y';
    expect(parseFragment('3477.md', `<!-- ### Added -->\n<!-- bump: minor -->\n${entry}\n`).errors).toEqual([]);
    expect(parseFragment('3477.md', `<!-- ### Added -->\n<!-- bump: minor -->\n${entry}\nmore\n`).errors).toHaveLength(1);
    expect(parseFragment('3477.md', `<!-- ### Added -->\n${entry}\nmore\n`).errors).toHaveLength(1);
  });
});

describe('refactor rules (2-4-3, moved to templates/refactor-rules.md)', () => {
  const refactor = { ...base, kind: 'refactor', scope: ['src/lib/x/**'], refactor: { mergesCopies: true } };
  const SHORTSTAT = '- **`git diff --shortstat` で、消した行が足した行より多くならないなら、採用しない。**';

  it('puts the rules into a refactor goal only, with the Issue number', () => {
    const goal = buildContract(normalizeConfig(refactor)).goal;
    expect(goal).toContain('- **振る舞いを変えない。**');
    expect(goal).toContain('`dev-reports/refactor/issue-3477.md` に書いて、最後に `IMPL_BLOCKED` とだけ出力して終わる。');
    expect(goal).not.toContain('<N>');
    expect(goal).not.toMatch(/^#!/m);
    expect(goal).not.toMatch(/\n{3,}/);
    expect(buildContract(normalizeConfig(base)).goal).not.toContain('振る舞いを変えない');
  });

  it('sits in the work rules, after the test rule and before the fragment rules', () => {
    const goal = buildContract(normalizeConfig(refactor)).goal;
    const tests = goal.indexOf('既存の `it(...)` / `describe(...)` を消したり');
    const rules = goal.indexOf('- **振る舞いを変えない。**');
    const fragments = goal.indexOf('- **`CHANGELOG.md` と `docs/module-reference.md` を編集しないでください**');
    expect(goal.indexOf('## 作業ルール（厳守）')).toBeLessThan(tests);
    expect(tests).toBeLessThan(rules);
    expect(rules).toBeLessThan(fragments);
  });

  it('carries the shortstat rule only for a step that merges copies', () => {
    expect(buildContract(normalizeConfig(refactor)).goal).toContain(SHORTSTAT);
    const split = buildContract(normalizeConfig({ ...refactor, refactor: { mergesCopies: false } })).goal;
    expect(split).not.toContain('git diff --shortstat');
    // The rules after it are still there.
    expect(split).toContain('- **数え方を変えない。**');
    expect(split).toContain('- **どう届いたかを書く。**');
  });

  it('requires refactor.mergesCopies for a refactor, and rejects it elsewhere', () => {
    expect(() => normalizeConfig({ ...refactor, refactor: undefined })).toThrow(/refactor.mergesCopies: required/);
    expect(() => normalizeConfig({ ...refactor, refactor: { mergesCopies: 'yes' } })).toThrow(/refactor.mergesCopies/);
    expect(() => normalizeConfig({ ...base, refactor: { mergesCopies: true } })).toThrow(/refactor: only for kind refactor/);
  });

  it('names test files one by one: a glob under tests/ is rejected', () => {
    expect(() => normalizeConfig({ ...refactor, scope: ['src/lib/x/**', 'tests/**'] })).toThrow(/names test files one by one/);
    expect(() => normalizeConfig({ ...refactor, scope: ['tests/unit/x/*.test.ts'] })).toThrow(/names test files one by one/);
    expect(normalizeConfig({ ...refactor, scope: ['src/lib/x/**', 'tests/unit/x/a.test.ts'] }).scope).toContain('tests/unit/x/a.test.ts');
    // Other kinds keep tests/** (2-4).
    expect(normalizeConfig({ ...base, scope: ['tests/**'] }).scope).toContain('tests/**');
  });

  it('defaults a refactor to lint / typecheck (the full suite runs in the PR CI)', () => {
    const contract = buildContract(normalizeConfig(refactor));
    expect(REFACTOR_DEFAULT_GATES).toEqual(['lint', 'typecheck']);
    expect(contract.verify).toEqual({ gates: ['lint', 'typecheck'], runBy: 'sender' });
    expect(buildContract(normalizeConfig({ ...refactor, gates: ['lint', 'typecheck', 'unit'], unitReason: { kind: 'rename', why: '試験の模型: defaults a refactor to lint / typecheck (the full suite runs in the PR CI)' } })).verify.gates).toEqual([
      'lint',
      'typecheck',
      'unit',
    ]);
  });

  it('keeps every rule of the 2-4-3 block (before #3477)', () => {
    const text = readTemplate(REFACTOR_RULES_TEMPLATE, { include: ['merges-copies-only'] });
    const leads = [
      '- **振る舞いを変えない。**',
      '- **`tests/` の下のファイルは変えない**',
      '- **写しをまとめるときは、新しいモジュール（新しいファイル）に置く。**',
      '- **新しいモジュールは、元のモジュールを直接も間接も import しない（循環を作らない）。**',
      '- **コメントは一緒に、書き換えずに移す。**',
      '- **`await` を足さない。**',
      '- **見つけた食い違いや不具合は直さない。**',
      '- **テストを変えずには通らないと分かったら、無理に通さない。**',
      SHORTSTAT,
      '- **数え方を変えない。**',
      '- **計測の陰性対照に、無関係な関数の実測値を固定しない。**',
      '- **どう届いたかを書く。**',
    ];
    expect(text.split('\n').filter((line) => line.startsWith('- **'))).toEqual(
      leads.map((lead) => expect.stringContaining(lead))
    );
    expect(text.trimEnd().split('\n')).toHaveLength(19);
  });

  it('the orchestrate.md section points at the template instead of carrying the block', () => {
    const orchestrate = fs.readFileSync(path.resolve(__dirname, '../../../../.claude/commands/orchestrate.md'), 'utf8');
    const start = orchestrate.indexOf('### 2-4-3.');
    const section = orchestrate.slice(start, orchestrate.indexOf('\n### ', start + 4));
    expect(section).toContain('scripts/orchestrate/templates/refactor-rules.md');
    expect(section.split('\n').filter((line) => line.startsWith('> - **'))).toEqual([]);
  });

  it('readTemplate refuses an unclosed section', () => {
    const file = path.join(tmp, 'broken.md');
    fs.writeFileSync(file, 'a\n#! >>> merges-copies-only\nb\n');
    expect(() => readTemplate(file)).toThrow(/has no "#! <<< merges-copies-only"/);
    expect(readTemplate(file, { include: ['merges-copies-only'] })).toBe('a\nb\n');
  });
});

describe('refactor scope: a file, not a directory (#3477 review 6)', () => {
  const refactor = { ...base, kind: 'refactor', scope: ['src/lib/x/**'], refactor: { mergesCopies: true } };
  const NAMED = 'tests/unit/x/a.test.ts';
  const SIBLING = 'tests/unit/x/b.test.ts';
  const admits = (pattern: string, file: string) => !new ScopeMatcher({ allow: [pattern], deny: [] }).isViolation(file);

  it.each([
    ['tests/unit', SIBLING],
    ['tests/unit/', SIBLING],
    ['tests/unit/x', SIBLING],
    ['tests', SIBLING],
    ['tests/unit/x/*.test.ts', SIBLING],
    ['tests/unit/{x,y}/a.test.ts', 'tests/unit/y/a.test.ts'],
    ['**/*.test.ts', SIBLING],
  ])('rejects %j — the scope gate admits a second test (%s) through it', (pattern, second) => {
    expect(() => normalizeConfig({ ...refactor, scope: ['src/lib/x/**', pattern] })).toThrow(/names test files one by one/);
    expect(namesOneFile(pattern)).toBe(false);
    expect(admits(pattern, NAMED) || pattern.includes('{')).toBe(true);
    expect(admits(pattern, second)).toBe(true);
  });

  it('rejects a last segment that is not a file name', () => {
    expect(namesOneFile('tests/unit/x/.hidden')).toBe(false);
    expect(namesOneFile('tests/unit/x/fixtures')).toBe(false);
  });

  it.each([NAMED, 'tests/unit/proxy/[...path]/route.test.ts'])('accepts %j — the scope gate admits that file and no sibling', (pattern) => {
    expect(normalizeConfig({ ...refactor, scope: ['src/lib/x/**', pattern] }).scope).toContain(pattern);
    expect(namesOneFile(pattern)).toBe(true);
    expect(admits(pattern, pattern)).toBe(true);
    expect(admits(pattern, pattern.replace(/[^/]+$/, 'other.test.ts'))).toBe(false);
    expect(admits(pattern, `${pattern}/nested.test.ts`)).toBe(true); // a file has nothing beneath it in git
  });

  it('leaves other kinds alone', () => {
    expect(normalizeConfig({ ...base, scope: ['tests/unit'] }).scope).toContain('tests/unit');
  });
});

describe('the easy tier is Command Code, not Antigravity (Issue #4238)', () => {
  const commandCode = { ...base, agent: 'command-code', model: undefined };

  it('generates a contract for agent: command-code, with no model and the return line in the goal', () => {
    const config = normalizeConfig(commandCode);
    expect(config).toMatchObject({ agent: 'command-code', model: null });
    const { goal } = buildContract(config);
    expect(goal.trimEnd().endsWith(RETURN_LINE_TAIL)).toBe(true);
    expect(goal).not.toContain('最後に `IMPL_COMPLETED` とだけ出力する');
    expect(goal).not.toContain(SONNET_RULE);
    expect(parseTaskContract(contractYaml(config), 'generated').goal.trimEnd()).toBe(goal.trimEnd());
  });

  it('accepts "-" as no model for command-code, and refuses a Claude model for it', () => {
    expect(normalizeConfig({ ...commandCode, model: '-' }).model).toBeNull();
    expect(() => normalizeConfig({ ...commandCode, model: 'sonnet' })).toThrow(/only a claude worker/);
  });

  it('agent: antigravity generates nothing and says what replaced it (positive control)', () => {
    expect(REPLACED_AGENTS).toEqual({ antigravity: 'command-code' });
    expect(() => normalizeConfig({ ...base, agent: 'antigravity', model: undefined })).toThrow(
      /agent: antigravity was replaced by command-code .*\(#4238\)/
    );
    const file = path.join(tmp, 'agy.yaml');
    fs.writeFileSync(file, 'issue: 3477\ntitle: t\nagent: antigravity\nscope:\n  - "scripts/orchestrate/**"\n');
    const out = path.join(tmp, 'contract.yaml');
    const result = spawnSync(process.execPath, [SCRIPT, 'generate', '--config', file, '--out', out], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('replaced by command-code');
    expect(fs.existsSync(out)).toBe(false);
  });

  it('an unknown agent is still the plain "must be one of" (negative control)', () => {
    expect(() => normalizeConfig({ ...base, agent: 'codex' })).toThrow(/agent: must be one of claude \/ command-code \/ opencode-v2 \(got codex\)/);
  });

  it('claude stays as it was (negative control)', () => {
    expect(normalizeConfig(base)).toMatchObject({ agent: 'claude', model: 'opus' });
  });
});

describe('opencode-v2 is a worker a contract can be generated for (Issue #4878)', () => {
  const v2 = { ...base, agent: 'opencode-v2', model: undefined };
  const accepted: [string, string, string | null][] = [
    ['claude', 'opus', 'opus'],
    ['command-code', '-', null],
    ['opencode-v2', '-', null],
  ];
  const rejected: [string, RegExp][] = [
    ['codex', /agent: must be one of claude \/ command-code \/ opencode-v2 \(got codex\)/],
    ['opencode', /agent: must be one of claude \/ command-code \/ opencode-v2 \(got opencode\)/],
    ['opencode-v3', /agent: must be one of claude \/ command-code \/ opencode-v2 \(got opencode-v3\)/],
    ['opencode-v2-2', /agent: must be one of claude \/ command-code \/ opencode-v2 \(got opencode-v2-2\)/],
    [
      'antigravity',
      /agent: antigravity was replaced by command-code for the easy tier \(#4238\); write agent: command-code \(no contract generated\)/,
    ],
  ];

  it.each(accepted)('agent: %s generates a contract the parser accepts (positive control)', (agent, model, configModel) => {
    const config = normalizeConfig({ ...base, agent, model });
    expect(config).toMatchObject({ agent, model: configModel });
    const contract = buildContract(config);
    const parsed = parseTaskContract(contractYaml(config), 'generated');
    expect(parsed.title).toBe(contract.title);
    expect(parsed.goal.trimEnd()).toBe(contract.goal.trimEnd());
    expect(parsed.scope).toEqual(contract.scope);
    expect(contract.goal.trimEnd().endsWith(RETURN_LINE_TAIL)).toBe(true);
  });

  it('builds the opencode-v2 goal with the command-code goal, byte for byte', () => {
    const goalOf = (config: Record<string, unknown>) => buildContract(normalizeConfig(config)).goal;
    const commandCode = { ...base, agent: 'command-code', model: '-' };
    expect(goalOf(v2)).toBe(goalOf(commandCode));
    expect(goalOf(v2)).not.toContain(SONNET_RULE);
    expect(goalOf(v2)).not.toContain('最後に `IMPL_COMPLETED` とだけ出力する');
  });

  it('refuses a model for opencode-v2, as for command-code', () => {
    expect(normalizeConfig({ ...v2, model: '-' }).model).toBeNull();
    expect(() => normalizeConfig({ ...v2, model: 'sonnet' })).toThrow(
      /only a claude worker has a model \(got sonnet for opencode-v2\)/
    );
    expect(() => normalizeConfig({ ...v2, model: 'opus' })).toThrow(
      /only a claude worker has a model \(got opus for opencode-v2\)/
    );
  });

  it('claude generates its contract as before (negative control)', () => {
    expect(normalizeConfig(base)).toMatchObject({ agent: 'claude', model: 'opus' });
    expect(buildContract(normalizeConfig(base)).goal).toContain('`DONE: #3477 <sha> verify exit <n>`');
    expect(buildContract(normalizeConfig({ ...base, model: 'sonnet' })).goal).toContain(`- ${SONNET_RULE}`);
  });

  it.each(rejected)('agent: %s generates no contract (negative control)', (agent, expected) => {
    expect(() => normalizeConfig({ ...base, agent, model: undefined })).toThrow(expected);
  });
});

/**
 * scripts/orchestrate/contract.mjs — the goal template does not copy `scope.allow`
 * into the goal (Issue #4626).
 *
 * The 8,000-character goal bound stays as it is: the scope list lives in the
 * contract's `scope.allow` and in the send-time preamble
 * (`src/lib/tasks/contract-message.ts` `composeContractMessage`), which lists
 * the same paths. Writing the list a second time in `templates/goal.md` made
 * every template growth push long-scope contracts over the bound.
 *
 * Everything here reads or builds in memory; the only files written are under
 * `os.tmpdir()` and removed in `afterEach`.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GOAL_TEMPLATE,
  MAX_GOAL_LENGTH,
  MAX_PATTERN_LENGTH,
  MAX_SCOPE_PATTERNS,
  buildContract,
  contractYaml,
  normalizeConfig,
} from '../../../../scripts/orchestrate/contract.mjs';
import {
  MAX_GOAL_LENGTH as PARSER_MAX_GOAL_LENGTH,
  parseTaskContract,
  type TaskContract,
} from '@/lib/tasks/contract-parser';
import {
  composeContractMessage,
  validateContractAgainstVerifyConfig,
} from '@/lib/tasks/contract-message';
import { loadVerifyConfig, type VerifyConfig } from '@/lib/verification/verify-config';

const REPO = path.resolve(__dirname, '../../../..');
const ISSUE = 4626;
const TASK_HEADING = '\n\n## タスク\n';

const base = {
  issue: ISSUE,
  title: '契約の goal に scope の一覧を写さない',
  kind: 'bug',
  agent: 'claude',
  model: 'opus',
  scope: ['docs/4626/one.md'],
};

/** The one-pattern scope of I1. */
const ONE_SCOPE = ['docs/4626/one.md'];

/** Paths of the count limit, each at the 200-character pattern limit. */
function nearlyMaxPaths(): string[] {
  const prefix = 'docs/4626/';
  const suffix = '.md';
  const filler = 'x'.repeat(MAX_PATTERN_LENGTH - prefix.length - 4 - suffix.length);
  return Array.from(
    { length: MAX_SCOPE_PATTERNS - 1 },
    (_, index) => `${prefix}${String(index).padStart(3, '0')}-${filler}${suffix}`
  );
}

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-orchestrate-contract-goal-scope-4626-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function normalized(config: Record<string, unknown>) {
  const options = { baseDir: tmp, worktree: tmp };
  return normalizeConfig(config, options);
}

function built(config: Record<string, unknown>) {
  return buildContract(normalized(config));
}

function goalOf(config: Record<string, unknown>): string {
  return built(config).goal;
}

function contractOf(config: Record<string, unknown>): TaskContract {
  return parseTaskContract(contractYaml(normalized(config)), `issue-${ISSUE}.yaml`);
}

function verifyConfig(): VerifyConfig {
  const config = loadVerifyConfig(REPO);
  if (!config) throw new Error(`${REPO}/.commandmate/verify.yaml is missing`);
  return config;
}

function messageOf(contract: TaskContract): string {
  const config = verifyConfig();
  expect(validateContractAgainstVerifyConfig(contract, config)).toEqual([]);
  return composeContractMessage(contract, config);
}

/** The sentence the #4626 goal template points at instead of copying the scope list. */
const SCOPE_POINTER = 'このメッセージの先頭「実行契約」の「変更してよいのは次のパスのみ」の行に並ぶパス';
const SCOPE_MARKER = '__SCOPE_LIST__';

/** A copy of goal.md that writes the scope list (`SCOPE_MARKER`) into the goal, as the pre-#4626 template did. */
function oldShapeTemplateText(): string {
  const template = fs.readFileSync(GOAL_TEMPLATE, 'utf8');
  const copyText = template.includes(SCOPE_POINTER)
    ? template.replace(SCOPE_POINTER, SCOPE_MARKER)
    : template.replace('{{SCOPE}}', SCOPE_MARKER);
  expect(copyText).toContain(SCOPE_MARKER);
  return copyText;
}

/** Run `render` with GOAL_TEMPLATE read from a tmp copy that has `scopeList` written into the goal. */
function withOldShapeTemplate<T>(scopeList: string, render: () => T): T {
  const copyText = oldShapeTemplateText().replace(SCOPE_MARKER, scopeList);
  const file = path.join(tmp, 'goal-old-shape.md');
  fs.writeFileSync(file, copyText);
  const content = fs.readFileSync(file, 'utf8');
  const realRead = fs.readFileSync.bind(fs);
  const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((
    target: fs.PathOrFileDescriptor,
    ...args: unknown[]
  ) => {
    if (target === GOAL_TEMPLATE) return content;
    return (realRead as (...readArgs: unknown[]) => unknown)(target, ...args);
  }) as typeof fs.readFileSync);
  try {
    return render();
  } finally {
    spy.mockRestore();
  }
}

/** The property I1 holds to: the goal text is the same for one scope and for the count limit. */
function goalIsIndependentOfScope(
  goalFor: (scope: string[]) => string,
  oneScope: string[] = ONE_SCOPE,
  manyScope: string[] = nearlyMaxPaths()
): boolean {
  return goalFor(oneScope) === goalFor(manyScope);
}

describe('#4626 I1: the goal does not change with the scope count or length', () => {
  it('is the same text for one scope and for the longest scope at the count limit', () => {
    const many = nearlyMaxPaths();
    expect(many[0]).toHaveLength(MAX_PATTERN_LENGTH);
    expect(many.every((pattern) => pattern.length === MAX_PATTERN_LENGTH)).toBe(true);
    expect(normalized({ ...base, scope: many }).scope).toHaveLength(MAX_SCOPE_PATTERNS);
    const goalFor = (scope: string[]) => goalOf({ ...base, scope });
    expect(goalIsIndependentOfScope(goalFor)).toBe(true);
  });

  it('positive control: a copy of the template that writes the scope list into the goal turns I1 red', () => {
    const oldShapeGoalFor = (scope: string[]) =>
      withOldShapeTemplate(scope.join(', '), () => goalOf({ ...base, scope }));
    // Two short paths keep the pre-#4626 shape inside 8000 characters, so the
    // control shows the difference itself rather than the bound.
    const twoScopes = [ONE_SCOPE[0], 'docs/4626/two.md'];
    expect(goalIsIndependentOfScope(oldShapeGoalFor, ONE_SCOPE, twoScopes)).toBe(false);
  });
});

describe('#4626 I2: the message carries scope.allow in the preamble, not in the goal', () => {
  const PROBES = [
    'docs/4626/probe-a.md',
    'docs/4626/probe-b.md',
    'docs/4626/probe-c.test.ts',
  ];

  it('lists every scope.allow pattern in order in the leading line of the message', () => {
    const contract = contractOf({ ...base, scope: PROBES });
    const message = messageOf(contract);
    const at = message.indexOf(TASK_HEADING);
    expect(at).toBeGreaterThan(0);
    const preamble = message.slice(0, at);
    const prefix = '- 変更してよいのは次のパスのみ: ';
    const listed = preamble.split('\n').find((line) => line.startsWith(prefix));
    expect(listed).toBeDefined();
    expect(listed!.slice(prefix.length).split(', ')).toEqual(contract.scope.allow);
    expect(contract.scope.allow).toEqual([...PROBES, `changelog.d/${ISSUE}.md`]);
  });

  it('names none of the test paths on the goal side', () => {
    const contract = contractOf({ ...base, scope: PROBES });
    const message = messageOf(contract);
    const at = message.indexOf(TASK_HEADING);
    expect(at).toBeGreaterThan(0);
    const goalSide = message.slice(at + TASK_HEADING.length);
    expect(goalSide).toBe(contract.goal);
    expect(PROBES.filter((probe) => goalSide.includes(probe))).toEqual([]);
  });
});

describe('#4626 I3: the words the goal points to exist in the message preamble', () => {
  it('has the heading and the row the two 「」 words on the work-rules line name', () => {
    const contract = contractOf(base);
    const message = messageOf(contract);
    const line = contract.goal
      .split('\n')
      .find((candidate) => candidate.startsWith('- 変更してよいのは scope.allow の範囲'));
    expect(line).toBeDefined();
    const words = [...line!.matchAll(/「([^」]+)」/g)].map((match) => match[1]);
    expect(words).toHaveLength(2);
    const preamble = message.slice(0, message.indexOf(TASK_HEADING));
    const lines = preamble.split('\n');
    expect(lines).toContain(`## ${words[0]}`);
    expect(lines.some((candidate) => candidate.startsWith(`- ${words[1]}: `))).toBe(true);
  });
});

describe('#4626 I4: the 8000-character limit stays', () => {
  it('is 8000 in the generator and the parser, and still rejects a long issueBody with a short scope', () => {
    expect(MAX_GOAL_LENGTH).toBe(8000);
    expect(PARSER_MAX_GOAL_LENGTH).toBe(8000);
    const config = normalized({
      ...base,
      scope: ONE_SCOPE,
      issueBody: 'あ'.repeat(MAX_GOAL_LENGTH),
    });
    expect(() => buildContract(config)).toThrow(new RegExp(`exceeds ${MAX_GOAL_LENGTH}`));
  });
});

describe('#4626 I5: everything but the goal stays as it is', () => {
  it('keeps the scope, verify and success values whole', () => {
    const scope = ['scripts/orchestrate/**', 'tests/unit/scripts/orchestrate/**'];
    const contract = built({ ...base, scope });
    expect(Object.keys(contract)).toEqual(['version', 'title', 'goal', 'scope', 'verify', 'success']);
    expect(contract.version).toBe(1);
    expect(contract.title).toBe(`Issue #${ISSUE}: ${base.title}`);
    expect(contract.scope).toEqual({
      allow: [...scope, `changelog.d/${ISSUE}.md`],
      deny: [],
    });
    expect(contract.verify).toEqual({
      gates: ['lint', 'typecheck', 'unit-related'],
      gateDefinitions: [
        {
          id: 'unit-related',
          command: 'node scripts/run-related-unit-tests.mjs --base origin/develop',
          timeoutSec: 5400,
          mutex: 'cpu.heavy',
        },
      ],
      runBy: 'sender',
    });
    expect(contract.success).toEqual({
      requireWorkEvidence: true,
      requireCommit: true,
      requireScopeClean: true,
    });
  });

  it('only the pointer sentence changed: restoring the scope list matches the old-shape template YAML', () => {
    const scopes = [
      ONE_SCOPE,
      [ONE_SCOPE[0], 'docs/4626/two.md', 'docs/4626/three.md'],
    ];
    for (const scope of scopes) {
      const config = normalized({ ...base, scope });
      const yaml = contractYaml(config);
      expect(yaml.split(SCOPE_POINTER).length - 1).toBe(1);
      const restored = yaml.replace(SCOPE_POINTER, config.scope.join(', '));
      const oldShapeYaml = withOldShapeTemplate(config.scope.join(', '), () => contractYaml(config));
      expect(restored).toBe(oldShapeYaml);
    }
  });
});

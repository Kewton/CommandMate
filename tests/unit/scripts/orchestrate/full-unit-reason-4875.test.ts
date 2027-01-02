/**
 * Issue #4875 — a contract that selects the full `unit` gate must say why, and
 * wait-verify must stop when the task's contract and its contract file differ
 * (or when a task carries `unit` without the goal's reason line).
 *
 * The table and its oracle are written from the specification
 * (`full-unit-reason-4875.oracle.ts` imports nothing from the product):
 *
 * - contract generation (S1〜S5): gates × unitReason × scope, plus the incident
 *   configs of runs 3922・3933 and the unit-related control of 3923;
 * - wait-verify (S6〜S8): the task fixture × `--task`, through `main` with the
 *   existing dependency injection — no real verify and no server;
 * - invariants I1〜I5 and the docs lines S9.
 *
 * Every file and worktree is under os.tmpdir() and removed in afterEach.
 *
 * @vitest-environment node
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import {
  ContractConfigError,
  buildContract,
  contractYaml,
  normalizeConfig,
} from '../../../../scripts/orchestrate/contract.mjs';
import * as waitVerifyModule from '../../../../scripts/orchestrate/wait-verify.mjs';
import { main as waitVerifyMain, parseArgs } from '../../../../scripts/orchestrate/wait-verify.mjs';
import {
  J0_CLASSIFICATION,
  type ContractObservation,
  type J0KouObservation,
  type J0Observation,
  type J1SequenceObservation,
  type R3ProductObservation,
  type WaitObservation,
  type W2WhyLineObservation,
  type WhyAgreementObservation,
  type WhyLineSeparatorObservation,
  contractOracle,
  edgeContractOracle,
  incidentOracle,
  invariantOracle,
  j0KouOracle,
  j0OtsuOracle,
  j1ManifestOracle,
  j1Oracle,
  j1SequenceOracle,
  j1SleepOracle,
  r3LaterStartOracle,
  r3ProductOracle,
  r3ShapeOracle,
  taskAcquisitionOracle,
  w2WhyLineOracle,
  waitOracle,
  whyAgreementOracle,
  whyLineSeparatorOracle,
} from './full-unit-reason-4875.oracle';
import { parseTaskContract } from '@/lib/tasks/contract-parser';

const REPO = path.resolve(__dirname, '../../../..');
const FLAGS = (waitVerifyModule as { FLAGS?: Record<string, string> }).FLAGS as Record<string, string>;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

// ----------------------------------------------------------------------------- contract generation

const CONTRACT_BASE = {
  issue: 4875,
  title: 't',
  kind: 'feature',
  agent: 'claude',
  model: 'opus',
};

const CONTRACT_SCOPES: Record<string, string[]> = {
  scripts: ['scripts/orchestrate/**'],
  'tests-setup': ['tests/setup.ts'],
  'helpers-glob': ['tests/helpers/**'],
  'helpers-path': ['tests/helpers/foo.ts'],
  'vitest-config': ['vitest.config.ts'],
};

function contractRawFor(row: TableRow): Record<string, unknown> {
  const raw: Record<string, unknown> = {
    ...CONTRACT_BASE,
    scope: CONTRACT_SCOPES[row.scope as string],
  };
  if (row.gates === 'unit') raw.gates = ['lint', 'typecheck', 'unit'];
  else if (row.gates === 'no-unit') raw.gates = ['lint', 'typecheck'];
  switch (row.reason) {
    case 'setup':
      raw.unitReason = { kind: 'setup', why: 'テストの共通設定を変える' };
      break;
    case 'rename':
      raw.unitReason = { kind: 'rename', why: '広い rename で import の関係が変わる' };
      break;
    case 'shared-meaning':
      raw.unitReason = { kind: 'shared-meaning', why: '共有の型の意味を変える' };
      break;
    case 'blank-why':
      raw.unitReason = { kind: 'rename', why: '   ' };
      break;
    case 'bad-kind':
      raw.unitReason = { kind: 'other', why: '理由' };
      break;
    case 'not-mapping':
      raw.unitReason = 'setup: テストの共通設定を変える';
      break;
    default:
      break;
  }
  return raw;
}

function incidentRaw(incident: string): Record<string, unknown> {
  if (incident === 'run-3922') {
    return {
      issue: 4856,
      title: 'vite の devDependency を上げる',
      kind: 'bug',
      agent: 'claude',
      model: 'opus',
      gates: ['lint', 'lint-sh', 'typecheck', 'build', 'unit', 'integration'],
      scope: ['package.json', 'package-lock.json'],
    };
  }
  if (incident === 'run-3933') {
    return {
      issue: 4354,
      title: '二重の検知の一致の規則を純粋な関数にする',
      kind: 'feature',
      agent: 'claude',
      model: 'opus',
      gates: ['lint', 'lint-sh', 'typecheck', 'unit'],
      scope: ['src/lib/promote/prior-record.ts', 'tests/unit/lib/promote/prior-record.test.ts'],
    };
  }
  return {
    issue: 4354,
    title: '二重の検知の一致の規則を純粋な関数にする',
    kind: 'feature',
    agent: 'claude',
    model: 'opus',
    gates: ['lint', 'typecheck', 'unit-related'],
    scope: ['src/lib/promote/prior-record.ts', 'tests/unit/lib/promote/prior-record.test.ts'],
  };
}

function observeContract(raw: Record<string, unknown>): ContractObservation {
  try {
    const config = normalizeConfig(raw);
    const doc = buildContract(config);
    const lines = doc.goal.split('\n') as string[];
    const heading = '## この契約での決定（Issue の「決めること」への答え。これに従う）';
    const start = lines.indexOf(heading);
    const decisionLines: string[] = [];
    if (start !== -1) {
      for (const line of lines.slice(start + 1)) {
        if (line.startsWith('## ')) break;
        if (line.startsWith('- ')) decisionLines.push(line);
      }
    }
    return {
      exit: 0,
      problems: [],
      unitLines: lines.filter((line: string) => line.includes('【全体の unit】')),
      decisionLines,
      gateDefinitions: doc.verify.gateDefinitions ?? [],
    };
  } catch (error) {
    if (error instanceof ContractConfigError) {
      // #15: `exit: 1` is this test's mapping of ContractConfigError; the CLI's own
      // non-zero exit for a problem config is covered by contract.test.ts.
      return {
        exit: 1,
        problems: (error as ContractConfigError & { problems: string[] }).problems,
        unitLines: [],
        decisionLines: [],
        gateDefinitions: [],
      };
    }
    throw error;
  }
}

defineTableTest<ContractObservation>({
  name: 'S1〜S5 contract generation: gates × unitReason × scope',
  axes: {
    gates: { values: ['default', 'unit', 'no-unit'], neutral: 'default' },
    reason: {
      values: ['none', 'setup', 'rename', 'shared-meaning', 'blank-why', 'bad-kind', 'not-mapping'],
      neutral: 'none',
    },
    scope: {
      values: ['scripts', 'tests-setup', 'helpers-glob', 'helpers-path', 'vitest-config'],
      neutral: 'scripts',
    },
  },
  oracle: contractOracle,
  run: (row: TableRow) => observeContract(contractRawFor(row)),
});

// #15: the incident rows model the gates/scope of runs 3922・3933 (and 3923's
// fixed unit-related config) as hand-written values, not copies of
// tasks.contract_json; L2 checked the comparison against the real tasks
// 75ec73ad・ebd506dd・0ef09042.
defineTableTest<ContractObservation>({
  name: 'S2 incident configs: run 3922・3933 are refused, 3923\'s fixed unit-related config passes',
  axes: {
    incident: {
      values: ['control-unit-related', 'run-3922', 'run-3933'],
      neutral: 'control-unit-related',
    },
  },
  oracle: incidentOracle,
  run: (row: TableRow) => observeContract(incidentRaw(row.incident as string)),
});

const EDGE_CONTRACTS: Record<string, Record<string, unknown>> = {
  'newline-why': {
    ...CONTRACT_BASE,
    scope: ['scripts/orchestrate/**'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'rename', why: '旧名の参照を確認。\n外部の参照も確認。' },
  },
  'kind-object': {
    ...CONTRACT_BASE,
    scope: ['scripts/orchestrate/**'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: { toString: null }, why: '理由' },
  },
  'why-number': {
    ...CONTRACT_BASE,
    scope: ['scripts/orchestrate/**'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'rename', why: 7 },
  },
  'why-undefined': {
    ...CONTRACT_BASE,
    scope: ['scripts/orchestrate/**'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'rename' },
  },
  'unknown-key': {
    ...CONTRACT_BASE,
    scope: ['scripts/orchestrate/**'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'rename', why: '理由', extra: 'x' },
  },
  'trimmed-why': {
    ...CONTRACT_BASE,
    scope: ['scripts/orchestrate/**'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'rename', why: '  理由  ' },
  },
  'brace-setup': {
    ...CONTRACT_BASE,
    scope: ['{tests/helpers/frozen-clock.ts,src/types/theme.ts}'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
  'globstar-setup': {
    ...CONTRACT_BASE,
    scope: ['tests/**/frozen-clock.ts'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
  'globstar-mock-api': {
    ...CONTRACT_BASE,
    scope: ['tests/**/mock-api.ts'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
  'brace-globstar-mock-api': {
    ...CONTRACT_BASE,
    scope: ['{**,src}/tests/helpers/mock-api.ts'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
  'double-slash-mock-api': {
    ...CONTRACT_BASE,
    scope: ['tests/**/helpers//mock-api.ts'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
  'star-brace-setup': {
    ...CONTRACT_BASE,
    scope: ['*{*,src}/tests/helpers/mock-api.ts'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
  'brace-dot-segments-setup': {
    ...CONTRACT_BASE,
    scope: ['tests/**/helpers/{.,..}/mock-api.ts'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
  'dot-segment-setup': {
    ...CONTRACT_BASE,
    scope: ['tests/./helpers/mock-api.ts'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
  'helpers-trailing-slash-setup': {
    ...CONTRACT_BASE,
    scope: ['tests/helpers/'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
  'helpers-double-slash-setup': {
    ...CONTRACT_BASE,
    scope: ['tests//helpers/x.ts'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
  'helpers-x-setup': {
    ...CONTRACT_BASE,
    scope: ['tests/helpers/x.ts'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
  'tests-setup-globstar-slash': {
    ...CONTRACT_BASE,
    scope: ['tests/setup.ts/**/'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
  'tests-setup-globstar': {
    ...CONTRACT_BASE,
    scope: ['tests/setup.ts/**'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
  'helpers-star-setup': {
    ...CONTRACT_BASE,
    scope: ['tests/helpers/*.ts'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
  'helpers-globstar-slash': {
    ...CONTRACT_BASE,
    scope: ['tests/helpers/**/'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
  'helpers-globstar-child': {
    ...CONTRACT_BASE,
    scope: ['tests/helpers/**/x.ts'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
  'helper-direct-mock-api': {
    ...CONTRACT_BASE,
    scope: ['tests/helpers/mock-api.ts'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
  'unit-scope-near-miss': {
    ...CONTRACT_BASE,
    scope: ['tests/unit/**'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
  'helpers-old-near-miss': {
    ...CONTRACT_BASE,
    scope: ['tests/helpers-old/**'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
  'setup-test-near-miss': {
    ...CONTRACT_BASE,
    scope: ['tests/setup.test.ts'],
    gates: ['lint', 'typecheck', 'unit'],
    unitReason: { kind: 'setup', why: 'テストの共通設定を変える' },
  },
};

const edgeTable = defineTableTest<ContractObservation>({
  name: 'S1〜S5 edge cases from the review dispositions',
  axes: {
    edge: { values: Object.keys(EDGE_CONTRACTS), neutral: 'trimmed-why' },
  },
  oracle: edgeContractOracle,
  run: (row: TableRow) => observeContract(EDGE_CONTRACTS[row.edge as string]),
});

// ----------------------------------------------------------------------------- wait-verify

const HEAD = 'a'.repeat(40);
const T0 = Date.UTC(2026, 11, 19, 1, 0);
const iso = (minute: number) => new Date(T0 + minute * 60_000).toISOString();
const WAIT_LOG = 'Waiting: wt-1 (status=running)\nCompleted: wt-1 (basis=hook_stop)\n';
const VERIFY_LOG = [
  'Verifying: wt-1 (run 12)',
  'GATE work-evidence PASS (commits=1, uncommitted=0)',
  'GATE scope PASS (exit=0, 0.1s)',
  'GATE lint PASS (exit=0, 30.0s)',
  'RESULT passed',
  '',
].join('\n');
const WAIT_TASK_ID = 't-4875';
const GOAL_PLAIN = 'Issue #4875: t を実装する（機能追加）。';
const GOAL_WITH_UNIT_LINE =
  `${GOAL_PLAIN}\n\n## この契約での決定（Issue の「決めること」への答え。これに従う）\n` +
  '- 【全体の unit】setup: テストの共通設定を変える（ci-merge.md 6-1-1）';
const GOAL_WITH_UNIT_LINE_NO_DASH =
  `${GOAL_PLAIN}\n\n## この契約での決定（Issue の「決めること」への答え。これに従う）\n` +
  '【全体の unit】setup: テストの共通設定を変える（ci-merge.md 6-1-1）';
const GOAL_MARKER_ONLY = `${GOAL_PLAIN}\n\n【全体の unit】\n`;
const GOAL_MARKER_QUOTED = `${GOAL_PLAIN}\n\n規則の「【全体の unit】」を確認する\n`;
const GOAL_PLACEHOLDER = `${GOAL_PLAIN}\n\n【全体の unit】<kind>: <why>（ci-merge.md 6-1-1）\n`;
const GOAL_UNKNOWN_KIND = `${GOAL_PLAIN}\n\n【全体の unit】other: 理由（ci-merge.md 6-1-1）\n`;
const GOAL_EMPTY_WHY = `${GOAL_PLAIN}\n\n【全体の unit】setup: \n`;
const GOAL_EMPTY_WHY_SUFFIXED = `${GOAL_PLAIN}\n\n【全体の unit】setup: （ci-merge.md 6-1-1）\n`;
const GOAL_WHY_PLACEHOLDER = `${GOAL_PLAIN}\n\n【全体の unit】setup: <why>（ci-merge.md 6-1-1）\n`;
const GOAL_FULLWIDTH_SPACE_WHY = `${GOAL_PLAIN}\n\n【全体の unit】setup:\u3000テストの共通設定を変える\n`;
const VERIFY_YAML_WITH_UNIT = JSON.stringify({
  version: 1,
  gates: [
    { id: 'lint', command: 'true', timeoutSec: 60 },
    { id: 'unit', command: 'true', timeoutSec: 5400 },
  ],
});
const VERIFY_YAML_NO_UNIT = JSON.stringify({
  version: 1,
  gates: [{ id: 'lint', command: 'true', timeoutSec: 60 }],
});

interface WaitFixture {
  task: Record<string, unknown>;
  yamlPath: string | null;
  yamlText: string | null;
  verifyYamlText: string | null;
  symlink: { kind: 'file' | 'parent'; outsideYaml: string } | null;
}

function waitFixture(state: string): WaitFixture {
  const baseScope = { allow: ['src/lib/a.ts'], deny: [] };
  const defaultPath = '.commandmate/tasks/issue-4875.yaml';
  let gates: string[] | null = ['lint', 'typecheck', 'unit-related'];
  const taskScope = baseScope;
  let goal = GOAL_PLAIN;
  let contractPath: string | null = defaultPath;
  let yamlGates: string[] | null = gates;
  let yamlScope: { allow: string[]; deny: string[] } = baseScope;
  let verifyYamlText: string | null = null;
  let symlink: { kind: 'file' | 'parent'; outsideYaml: string } | null = null;
  let gateDefinitions: Array<Record<string, unknown>> = [];

  if (state === 'consistent-unit-goal-present') {
    gates = ['lint', 'typecheck', 'unit'];
    goal = GOAL_WITH_UNIT_LINE;
    yamlGates = gates;
  } else if (state === 'goal-valid-no-dash') {
    gates = ['lint', 'typecheck', 'unit'];
    goal = GOAL_WITH_UNIT_LINE_NO_DASH;
    yamlGates = gates;
  } else if (state === 'goal-marker-only') {
    gates = ['lint', 'typecheck', 'unit'];
    goal = GOAL_MARKER_ONLY;
    yamlGates = gates;
  } else if (state === 'goal-marker-quoted') {
    gates = ['lint', 'typecheck', 'unit'];
    goal = GOAL_MARKER_QUOTED;
    yamlGates = gates;
  } else if (state === 'goal-placeholder') {
    gates = ['lint', 'typecheck', 'unit'];
    goal = GOAL_PLACEHOLDER;
    yamlGates = gates;
  } else if (state === 'goal-unknown-kind') {
    gates = ['lint', 'typecheck', 'unit'];
    goal = GOAL_UNKNOWN_KIND;
    yamlGates = gates;
  } else if (state === 'goal-empty-why') {
    gates = ['lint', 'typecheck', 'unit'];
    goal = GOAL_EMPTY_WHY;
    yamlGates = gates;
  } else if (state === 'goal-empty-why-suffixed') {
    gates = ['lint', 'typecheck', 'unit'];
    goal = GOAL_EMPTY_WHY_SUFFIXED;
    yamlGates = gates;
  } else if (state === 'goal-why-placeholder') {
    gates = ['lint', 'typecheck', 'unit'];
    goal = GOAL_WHY_PLACEHOLDER;
    yamlGates = gates;
  } else if (state === 'goal-fullwidth-space-why') {
    gates = ['lint', 'typecheck', 'unit'];
    goal = GOAL_FULLWIDTH_SPACE_WHY;
    yamlGates = gates;
  } else if (state === 'mismatch-gates-3923') {
    gates = ['lint', 'typecheck', 'unit'];
    yamlGates = ['lint', 'typecheck', 'unit-related'];
  } else if (
    state === 'mismatch-scope' ||
    state === 'symlink-worktree-absolute-mismatch' ||
    state === 'list-missing-mismatch'
  ) {
    yamlScope = { allow: ['src/lib/b.ts'], deny: [] };
  } else if (state === 'mismatch-scope-trailing') {
    yamlScope = { allow: ['src/lib/a.ts '], deny: [] };
  } else if (state === 'mismatch-gates-whitespace') {
    gates = ['lint', 'typecheck', 'unit'];
    goal = GOAL_WITH_UNIT_LINE;
    yamlGates = ['lint', 'typecheck', 'unit '];
  } else if (state === 'mismatch-deny') {
    yamlScope = { allow: ['src/lib/a.ts'], deny: ['src/lib/b.ts'] };
  } else if (state === 'unit-goal-missing') {
    gates = ['lint', 'typecheck', 'unit'];
    yamlGates = gates;
  } else if (state === 'unreadable-contract') {
    contractPath = '.commandmate/tasks/missing-4875.yaml';
  } else if (state === 'not-yaml-contract') {
    contractPath = '.commandmate/tasks/broken-4875.yaml';
  } else if (state === 'no-contract-path') {
    contractPath = null;
  } else if (state === 'omitted-gates-unit-missing') {
    gates = null;
    yamlGates = null;
    verifyYamlText = VERIFY_YAML_WITH_UNIT;
  } else if (state === 'omitted-gates-no-unit-declared') {
    gates = null;
    yamlGates = null;
    verifyYamlText = VERIFY_YAML_NO_UNIT;
  } else if (state === 'omitted-gates-task-unit-definition') {
    gates = null;
    yamlGates = null;
    verifyYamlText = VERIFY_YAML_NO_UNIT;
    gateDefinitions = [{ id: 'unit', command: 'true', timeoutSec: 5400 }];
  } else if (state === 'empty-gates-vs-omitted') {
    gates = [];
    yamlGates = null;
  } else if (state === 'unreadable-unit-goal-missing') {
    gates = ['lint', 'typecheck', 'unit'];
    yamlGates = gates;
    contractPath = '.commandmate/tasks/missing-4875.yaml';
  } else if (state === 'symlink-contract-outside' || state === 'symlink-parent-outside') {
    symlink = {
      kind: state === 'symlink-contract-outside' ? 'file' : 'parent',
      outsideYaml: JSON.stringify({
        version: 1,
        title: 'outside',
        goal: GOAL_PLAIN,
        scope: baseScope,
        verify: { gates: ['lint', 'typecheck', 'unit'] },
      }),
    };
  }

  let yamlText: string | null = null;
  if (state === 'not-yaml-contract') {
    yamlText = 'not: [yaml\n';
  } else if (
    state === 'unreadable-contract' ||
    state === 'unreadable-unit-goal-missing' ||
    state === 'no-contract-path' ||
    symlink !== null
  ) {
    yamlText = null;
  } else if (contractPath !== null) {
    yamlText = JSON.stringify({
      version: 1,
      title: 'Issue #4875: t',
      goal,
      scope: yamlScope,
      verify: yamlGates === null ? {} : { gates: yamlGates },
    });
  }

  const task: Record<string, unknown> = {
    id: WAIT_TASK_ID,
    cliToolId: 'claude',
    instanceId: 'claude',
    title: 'Issue #4875: t',
    goal,
    contractPath,
    contract: {
      version: 1,
      title: 'Issue #4875: t',
      goal,
      scope: taskScope,
      verify: { gates, gateDefinitions },
      autoYes: { mode: null, allowPromptTypes: [], denyPatterns: [] },
      success: { requireWorkEvidence: true, requireCommit: true, requireScopeClean: true },
    },
    createdAt: iso(-10),
    status: 'running',
  };
  return {
    task,
    yamlPath: contractPath,
    yamlText,
    verifyYamlText,
    symlink,
  };
}

function runWaitScenario(state: string, withTask: boolean): WaitObservation {
  const dir = tempDir('cm-full-unit-4875-');
  const realWorktree = path.join(dir, 'wt');
  const runDir = path.join(dir, 'runs');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(realWorktree, '.commandmate'), { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const fixture = waitFixture(state);
  let worktree = realWorktree;
  if (state === 'symlink-worktree-absolute-mismatch' || state === 'symlink-worktree-absolute-match') {
    const alias = path.join(dir, 'wt-alias');
    fs.symlinkSync(realWorktree, alias, 'dir');
    worktree = alias;
    fixture.task.contractPath = path.join(alias, '.commandmate', 'tasks', 'issue-4875.yaml');
  }
  if (fixture.symlink) {
    if (fixture.symlink.kind === 'file') {
      fs.mkdirSync(path.join(worktree, '.commandmate', 'tasks'), { recursive: true });
      const outside = path.join(dir, 'outside-contract.yaml');
      fs.writeFileSync(outside, fixture.symlink.outsideYaml);
      fs.symlinkSync(outside, path.join(worktree, fixture.yamlPath as string));
    } else {
      const outsideDir = path.join(dir, 'outside-tasks');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'issue-4875.yaml'), fixture.symlink.outsideYaml);
      fs.symlinkSync(outsideDir, path.join(worktree, '.commandmate', 'tasks'), 'dir');
    }
  } else if (fixture.yamlPath !== null && fixture.yamlText !== null) {
    const file = path.join(worktree, fixture.yamlPath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, fixture.yamlText);
  }
  if (fixture.verifyYamlText !== null) {
    fs.writeFileSync(path.join(worktree, '.commandmate', 'verify.yaml'), fixture.verifyYamlText);
  }

  const errors: string[] = [];
  const spawned: string[][] = [];
  const taskShowArgs: string[][] = [];
  const task = fixture.task;
  const contractlessTask = () => {
    const copy = { ...task };
    delete copy.contract;
    return copy;
  };

  const deps = {
    spawnToLog: (_command: string, args: string[], { logFile }: { logFile: string }) => {
      spawned.push(args);
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.writeFileSync(logFile, args[0] === 'verify' ? VERIFY_LOG : WAIT_LOG);
      return 0;
    },
    run: (command: string, args: string[]) => {
      const ok = (stdout: string) => ({ status: 0, stdout, stderr: '' });
      if (command === 'git') {
        const sub = args.slice(2);
        if (sub[0] === 'rev-parse') return ok(`${HEAD}\n`);
        if (sub[0] === 'log') return ok(`${iso(3)}\n`);
        if (sub[0] === 'status') return ok('');
        throw new Error(`unexpected git ${sub.join(' ')}`);
      }
      if (args[0] === 'task' && args[1] === 'list') {
        return ok(JSON.stringify(state === 'list-missing-mismatch' || state === 'list-missing-match' ? [] : [task]));
      }
      if (args[0] === 'task' && args[1] === 'show') {
        taskShowArgs.push(args);
        if (state === 'task-show-fail') return { status: 1, stdout: '', stderr: 'Error: task not found' };
        if (state === 'task-show-bad-json') return ok('not json');
        if (state === 'task-show-id-mismatch') {
          return ok(JSON.stringify({ task: { ...task, id: 'another-task' }, lastVerificationRun: null }));
        }
        if (state === 'task-show-recovers' && taskShowArgs.length === 1) {
          return { status: 1, stdout: '', stderr: 'HTTP 503' };
        }
        if (state === 'list-missing-mismatch' || state === 'list-missing-match') {
          if (taskShowArgs.length === 1) return { status: 1, stdout: '', stderr: 'Error: task not found' };
          return ok(JSON.stringify({ task, lastVerificationRun: null }));
        }
        if (state === 'contractless-always') {
          return ok(JSON.stringify({ task: contractlessTask(), lastVerificationRun: null }));
        }
        if (state === 'contractless-recovers' && taskShowArgs.length === 1) {
          return ok(JSON.stringify({ task: contractlessTask(), lastVerificationRun: null }));
        }
        return ok(JSON.stringify({ task, lastVerificationRun: null }));
      }
      if (args[0] === 'capture' && args.includes('--json')) {
        return ok(JSON.stringify({ lastStopEventAt: T0 + 4 * 60_000, autoYes: { enabled: false } }));
      }
      if (args[0] === 'auto-yes') return ok('');
      if (args[0] === 'verify' && args[1] === 'show') {
        return ok(
          JSON.stringify({
            run: { id: Number(args[2]), worktreeId: 'wt-1', status: 'passed', startedAt: iso(5) },
          })
        );
      }
      throw new Error(`unexpected ${command} ${args.join(' ')}`);
    },
    resolveTarget: () => ({ instanceId: 'claude', cliToolId: 'claude' }),
    sleep: () => {},
    now: () => new Date(T0),
    home,
    log: () => {},
    error: (line: string) => errors.push(line),
  };

  const argv = [
    '--run-dir',
    runDir,
    '--issues',
    '4875',
    '--issue',
    '4875',
    '--wt',
    'wt-1',
    '--worktree',
    worktree,
    '--instance',
    'claude',
    ...(withTask ? ['--task', WAIT_TASK_ID] : []),
  ];
  const exit = waitVerifyMain(argv, deps);
  const verifyArgs = spawned.find((args) => args[0] === 'verify') ?? null;
  const taskFlag = verifyArgs === null ? -1 : verifyArgs.indexOf('--task');
  return {
    exit,
    errors,
    spawned,
    taskShowArgs,
    verifyTaskArg: taskFlag === -1 ? null : verifyArgs?.[taskFlag + 1] ?? null,
  };
}

defineTableTest<WaitObservation>({
  name: 'S6〜S8 wait-verify before verify: task contract × --task',
  axes: {
    taskState: {
      values: [
        'consistent-unit-related',
        'consistent-unit-goal-present',
        'mismatch-gates-3923',
        'mismatch-scope',
        'unit-goal-missing',
        'unreadable-contract',
        'not-yaml-contract',
        'no-contract-path',
        'omitted-gates-unit-missing',
        'omitted-gates-no-unit-declared',
        'empty-gates-vs-omitted',
        'goal-marker-only',
        'goal-marker-quoted',
        'goal-placeholder',
        'goal-unknown-kind',
        'goal-empty-why',
        'goal-valid-no-dash',
        'mismatch-scope-trailing',
        'mismatch-gates-whitespace',
        'symlink-contract-outside',
        'symlink-parent-outside',
        'mismatch-deny',
        'unreadable-unit-goal-missing',
        'task-show-fail',
        'task-show-bad-json',
        'task-show-id-mismatch',
        'task-show-recovers',
        'omitted-gates-task-unit-definition',
        'goal-empty-why-suffixed',
        'goal-why-placeholder',
        'goal-fullwidth-space-why',
        'symlink-worktree-absolute-mismatch',
        'symlink-worktree-absolute-match',
      ],
      neutral: 'consistent-unit-related',
      alike: [
        {
          value: 'consistent-unit-goal-present',
          reason: 'positive control: a unit task with the reason line passes as a unit-related task does',
        },
        {
          value: 'omitted-gates-no-unit-declared',
          reason: 'negative control: omitted gates do not select unit when verify.yaml does not declare it',
        },
        {
          value: 'goal-valid-no-dash',
          reason: 'positive control: the reason line without a leading dash passes',
        },
        {
          value: 'goal-fullwidth-space-why',
          reason: 'positive control: a fullwidth space after the colon still leaves the reason text',
        },
        {
          value: 'symlink-worktree-absolute-match',
          reason: 'positive control: an absolute contractPath under the worktree alias is compared and matches',
        },
      ],
    },
    call: {
      values: ['with-task', 'without-task'],
      neutral: 'with-task',
      alike: [{ value: 'without-task', reason: 'どちらの呼び方も同じ番号で照らす（#4891）' }],
    },
  },
  oracle: waitOracle,
  run: (row: TableRow) => runWaitScenario(row.taskState as string, row.call === 'with-task'),
});

defineTableTest<WaitObservation>({
  name: 'r2-1 task show at the verify start, independent of the opening list',
  axes: {
    scenario: {
      values: ['list-missing-mismatch', 'list-missing-match', 'contractless-always', 'contractless-recovers'],
      neutral: 'list-missing-mismatch',
    },
  },
  oracle: taskAcquisitionOracle,
  run: (row: TableRow) => runWaitScenario(row.scenario as string, true),
});

const BUSY_LOG =
  "Error: A verification run is already in progress for 'wt-1' (run 7). Wait for it to finish, then retry.\n";
const MUTEX_SKIP_LOG =
  'Verifying: wt-1 (run 12)\nGATE lint PASS (exit=0, 30.0s)\n' +
  'GATE unit-related SKIP (reason=mutex-wait waited=5400.0s) [contract]\nRESULT error\n';
const PASS_LOG_13 = VERIFY_LOG.replace('(run 12)', '(run 13)');
const MUTEX_RUN_VIEW = {
  id: 12,
  worktreeId: 'wt-1',
  status: 'error',
  startedAt: iso(5),
  gates: [
    {
      gateId: 'lint',
      status: 'passed',
      logTail: 'ok\n[timing] queue=0.0s mutex=1.0s run=30.0s',
      durationMs: 30_000,
    },
    {
      gateId: 'unit-related',
      status: 'skipped',
      logTail: 'reason=mutex-wait waited=5400.0s\n[timing] queue=5.0s mutex=5400.0s run=0.0s',
      durationMs: null,
    },
  ],
};

interface J1RunOptions {
  changed?: boolean;
  manifestMutateAt?: number;
  sleepMutate?: 'list-backoff' | 'busy' | 'task-show';
  trackEvents?: boolean;
  secondStartShow?: 'all-fail' | 'all-contractless' | 'ok';
}

interface J1RunResult {
  observation: WaitObservation;
  events: string[];
}

/** J1: one run through one of the five paths that start `verify --task`. */
function runJ1Case(pathName: string, options: J1RunOptions = {}): J1RunResult {
  const changed = options.changed ?? false;
  const dir = tempDir('cm-full-unit-4875-j1-');
  const worktree = path.join(dir, 'wt');
  const runDir = path.join(dir, 'runs');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(worktree, '.commandmate', 'tasks'), { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const baseScope = { allow: ['src/lib/a.ts'], deny: [] };
  const writeContractFile = (scope: { allow: string[]; deny: string[] }) =>
    fs.writeFileSync(
      path.join(worktree, '.commandmate', 'tasks', 'issue-4875.yaml'),
      JSON.stringify({
        version: 1,
        title: 'Issue #4875: t',
        goal: GOAL_PLAIN,
        scope,
        verify: { gates: ['lint', 'typecheck', 'unit-related'] },
      })
    );
  writeContractFile(baseScope);
  const mutate = () => writeContractFile({ allow: ['src/lib/b.ts'], deny: [] });

  const task: Record<string, unknown> = {
    id: WAIT_TASK_ID,
    cliToolId: 'claude',
    instanceId: 'claude',
    title: 'Issue #4875: t',
    goal: GOAL_PLAIN,
    contractPath: '.commandmate/tasks/issue-4875.yaml',
    contract: {
      version: 1,
      title: 'Issue #4875: t',
      goal: GOAL_PLAIN,
      scope: baseScope,
      verify: { gates: ['lint', 'typecheck', 'unit-related'], gateDefinitions: [] },
      autoYes: { mode: null, allowPromptTypes: [], denyPatterns: [] },
      success: { requireWorkEvidence: true, requireCommit: true, requireScopeClean: true },
    },
    createdAt: iso(-10),
    status: 'running',
  };

  const errors: string[] = [];
  const spawned: string[][] = [];
  const taskShowArgs: string[][] = [];
  const events: string[] = [];
  const track = (tag: string) => {
    if (options.trackEvents) events.push(tag);
  };
  let clock = T0;
  let verifySpawns = 0;
  let gitLogCalls = 0;
  let listCalls = 0;
  let busyRunPolls = 0;
  let mutatedDuringHeavy = false;
  let sleepMutated = false;

  const deps = {
    spawnToLog: (_command: string, args: string[], { logFile }: { logFile: string }) => {
      spawned.push(args);
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      if (args[0] === 'wait') {
        track('wait');
        fs.writeFileSync(logFile, WAIT_LOG);
        if (pathName === 'initial' && changed) mutate();
        return 0;
      }
      track('spawn');
      verifySpawns += 1;
      clock = Math.max(clock, T0 + verifySpawns * 10 * 60_000);
      if (pathName === 'after-409' && verifySpawns === 1) {
        fs.writeFileSync(logFile, BUSY_LOG);
        if (changed) mutate();
        return 99;
      }
      if (pathName === 'after-mutex' && verifySpawns === 1) {
        fs.writeFileSync(logFile, MUTEX_SKIP_LOG);
        if (changed) mutate();
        return 99;
      }
      if (pathName === 'after-reverify' && verifySpawns === 1) {
        fs.writeFileSync(logFile, VERIFY_LOG);
        if (changed) mutate();
        return 0;
      }
      fs.writeFileSync(logFile, verifySpawns === 1 ? VERIFY_LOG : PASS_LOG_13);
      return 0;
    },
    run: (command: string, args: string[]) => {
      const ok = (stdout: string) => ({ status: 0, stdout, stderr: '' });
      const runTag =
        args[0] === 'task' && args[1] === 'show'
          ? 'task-show'
          : args[0] === 'task' && args[1] === 'list'
            ? 'task-list'
            : args[0] === 'verify' && args[1] === 'show'
              ? 'verify-show'
              : `run:${args[0]}`;
      track(runTag);
      if (command === 'git') {
        const sub = args.slice(2);
        if (sub[0] === 'rev-parse') return ok(`${HEAD}\n`);
        if (sub[0] === 'log') {
          gitLogCalls += 1;
          return ok(`${pathName === 'after-reverify' && gitLogCalls === 1 ? iso(6) : iso(3)}\n`);
        }
        if (sub[0] === 'status') return ok('');
        throw new Error(`unexpected git ${sub.join(' ')}`);
      }
      if (args[0] === 'task' && args[1] === 'list') {
        listCalls += 1;
        if (options.sleepMutate === 'list-backoff' && listCalls === 1) {
          return { status: 1, stdout: '', stderr: 'HTTP 503' };
        }
        return ok(JSON.stringify([task]));
      }
      if (args[0] === 'task' && args[1] === 'show') {
        taskShowArgs.push(args);
        if (options.secondStartShow && verifySpawns >= 1) {
          if (options.secondStartShow === 'all-fail') {
            return { status: 1, stdout: '', stderr: 'HTTP 503' };
          }
          if (options.secondStartShow === 'all-contractless') {
            return ok(JSON.stringify({ task: { ...task, contract: null }, lastVerificationRun: null }));
          }
        }
        if (options.sleepMutate === 'task-show' && taskShowArgs.length === 2) {
          return { status: 1, stdout: '', stderr: 'HTTP 503' };
        }
        return ok(JSON.stringify({ task, lastVerificationRun: null }));
      }
      if (args[0] === 'capture' && args.includes('--json')) {
        return ok(JSON.stringify({ lastStopEventAt: T0 + 4 * 60_000, autoYes: { enabled: false } }));
      }
      if (args[0] === 'auto-yes') return ok('');
      if (args[0] === 'verify' && args[1] === 'show') {
        const id = Number(args[2]);
        if (options.sleepMutate === 'busy' && id === 7) {
          busyRunPolls += 1;
          if (busyRunPolls === 1) {
            return ok(JSON.stringify({ run: { id: 7, worktreeId: 'wt-1', status: 'running', startedAt: iso(5) } }));
          }
        }
        if (id === 12 && pathName === 'after-mutex') return ok(JSON.stringify({ run: MUTEX_RUN_VIEW }));
        return ok(
          JSON.stringify({
            run: { id, worktreeId: 'wt-1', status: 'passed', startedAt: iso(5) },
          })
        );
      }
      throw new Error(`unexpected ${command} ${args.join(' ')}`);
    },
    resolveTarget: () => ({ instanceId: 'claude', cliToolId: 'claude' }),
    sleep: () => {
      track('sleep');
      if (options.sleepMutate && !sleepMutated) {
        sleepMutated = true;
        mutate();
      }
    },
    now: () => new Date(clock),
    home,
    log: () => {},
    error: (line: string) => errors.push(line),
    waitHeavy: () => {
      track('heavy');
      if (pathName === 'after-heavy' && changed && !mutatedDuringHeavy) {
        mutatedDuringHeavy = true;
        mutate();
      }
    },
  };

  const manifestFile = path.join(home, '.claude', 'settings.json');
  let manifestCalls = 0;
  const realReadFileSync = fs.readFileSync;
  let spy: { mockRestore: () => void } | null = null;
  if (options.trackEvents || options.manifestMutateAt !== undefined) {
    spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (String(file) === manifestFile) {
        manifestCalls += 1;
        track('manifest');
        if (options.manifestMutateAt === manifestCalls) mutate();
      }
      return (realReadFileSync as (...args: unknown[]) => unknown).call(fs, file, ...rest);
    }) as typeof fs.readFileSync);
  }

  let exit: number;
  try {
    exit = waitVerifyMain(
      [
        '--run-dir',
        runDir,
        '--issues',
        '4875',
        '--issue',
        '4875',
        '--wt',
        'wt-1',
        '--worktree',
        worktree,
        '--instance',
        'claude',
        '--task',
        WAIT_TASK_ID,
      ],
      deps
    );
  } finally {
    spy?.mockRestore();
  }
  const verifyArgs = spawned.find((args) => args[0] === 'verify') ?? null;
  const taskFlag = verifyArgs === null ? -1 : verifyArgs.indexOf('--task');
  return {
    observation: {
      exit,
      errors,
      spawned,
      taskShowArgs,
      verifyTaskArg: taskFlag === -1 ? null : verifyArgs?.[taskFlag + 1] ?? null,
    },
    events,
  };
}

function runJ1Scenario(pathName: string, changed: boolean): WaitObservation {
  return runJ1Case(pathName, { changed }).observation;
}

function runJ1Sequence(pathName: string): J1SequenceObservation {
  const { events } = runJ1Case(pathName, { trackEvents: true });
  const spawnIndexes = events.flatMap((event, index) => (event === 'spawn' ? [index] : []));
  return {
    spawns: spawnIndexes.length,
    prefixes: spawnIndexes.map((index) => events.slice(Math.max(0, index - 2), index + 1)),
  };
}

defineTableTest<WaitObservation>({
  name: 'J1 every verify --task start is checked immediately before starting',
  axes: {
    path: {
      values: ['initial', 'after-heavy', 'after-409', 'after-mutex', 'after-reverify'],
      neutral: 'initial',
      alike: [
        {
          value: 'after-heavy',
          reason: 'the same observation as initial (match passes, change stops); the mutation happens during the heavy wait instead of the wait',
        },
      ],
    },
    outcome: { values: ['match', 'changed'], neutral: 'match' },
  },
  oracle: j1Oracle,
  run: (row: TableRow) => runJ1Scenario(row.path as string, row.outcome === 'changed'),
});

defineTableTest<WaitObservation>({
  name: "r2-2 the contract file changes during the manifest taken before the start",
  axes: {
    path: {
      values: ['initial', 'after-heavy', 'after-409', 'after-mutex', 'after-reverify'],
      neutral: 'initial',
      alike: [
        {
          value: 'after-heavy',
          reason: 'same observation as initial; the manifest before the first start is the same turn',
        },
      ],
    },
  },
  oracle: j1ManifestOracle,
  run: (row: TableRow) => {
    const pathName = row.path as string;
    return runJ1Case(pathName, { manifestMutateAt: pathName === 'initial' || pathName === 'after-heavy' ? 2 : 3 })
      .observation;
  },
});

defineTableTest<WaitObservation>({
  name: 'r2-7 the contract file changes during deps.sleep before the start',
  axes: {
    path: {
      values: ['initial', 'after-heavy', 'after-409', 'after-mutex', 'after-reverify'],
      neutral: 'initial',
      alike: [
        {
          value: 'after-heavy',
          reason: 'same observation as initial; the backoff sleep happens during the opening list read',
        },
      ],
    },
  },
  oracle: j1SleepOracle,
  run: (row: TableRow) => {
    const pathName = row.path as string;
    const sleepMutate =
      pathName === 'after-409' ? 'busy' : pathName === 'after-mutex' || pathName === 'after-reverify' ? 'task-show' : 'list-backoff';
    return runJ1Case(pathName, { sleepMutate }).observation;
  },
});

defineTableTest<J1SequenceObservation>({
  name: "J1' every verify spawn is immediately preceded by task show then manifest",
  axes: {
    path: {
      values: ['initial', 'after-heavy', 'after-409', 'after-mutex', 'after-reverify'],
      neutral: 'initial',
      alike: [
        {
          value: 'after-heavy',
          reason: 'same spawn count and prefix as initial',
        },
      ],
    },
  },
  oracle: j1SequenceOracle,
  run: (row: TableRow) => runJ1Sequence(row.path as string),
});

// ----------------------------------------------------------------------------- r3-1 / r3-3

type R3RunResult = { status: number; stdout: string; stderr: string };

const R3_TASK_GATES = ['lint', 'typecheck', 'unit-related'];
const R3_MISMATCH_GATES = ['lint', 'typecheck', 'unit'];
const R3_DEFAULT_PATH = '.commandmate/tasks/issue-4875.yaml';

function r3Task(): Record<string, unknown> {
  return {
    id: WAIT_TASK_ID,
    cliToolId: 'claude',
    instanceId: 'claude',
    title: 'Issue #4875: t',
    goal: GOAL_PLAIN,
    contractPath: R3_DEFAULT_PATH,
    contract: {
      version: 1,
      title: 'Issue #4875: t',
      goal: GOAL_PLAIN,
      scope: { allow: ['src/lib/a.ts'], deny: [] },
      verify: { gates: [...R3_TASK_GATES], gateDefinitions: [] },
      autoYes: { mode: null, allowPromptTypes: [], denyPatterns: [] },
      success: { requireWorkEvidence: true, requireCommit: true, requireScopeClean: true },
    },
    createdAt: iso(-10),
    status: 'running',
  };
}

function r3ContractlessTask(): Record<string, unknown> {
  return { ...r3Task(), contract: null };
}

function r3OkTask(task: Record<string, unknown>): R3RunResult {
  return { status: 0, stdout: JSON.stringify({ task, lastVerificationRun: null }), stderr: '' };
}

function r3StartShowKind(baseline: string): 'none' | 'ok' | 'fail' | 'contractless' {
  switch (baseline) {
    case 'listed-contract':
    case 'listed-contractless':
    case 'unreadable-then-listed-contract':
    case 'unreadable-then-listed-contractless':
      return 'none';
    case 'unlisted-show-ok':
      return 'ok';
    case 'unlisted-show-fail':
    case 'unreadable-then-unlisted-show-fail':
      return 'fail';
    case 'unlisted-show-contractless':
      return 'contractless';
    default:
      throw new Error(`unknown r3 baseline ${baseline}`);
  }
}

function r3ListTasks(baseline: string): Record<string, unknown>[] {
  switch (baseline) {
    case 'listed-contract':
    case 'unreadable-then-listed-contract':
      return [r3Task()];
    case 'listed-contractless':
    case 'unreadable-then-listed-contractless':
      return [r3ContractlessTask()];
    case 'unlisted-show-ok':
    case 'unlisted-show-fail':
    case 'unlisted-show-contractless':
    case 'unreadable-then-unlisted-show-fail':
      return [];
    default:
      throw new Error(`unknown r3 baseline ${baseline}`);
  }
}

interface R3FixtureOptions {
  baseline: string;
  fileGates: string[];
  fileScope: { allow: string[]; deny: string[] };
  respondBeforeShow: (attempt: number) => R3RunResult;
}

function runR3Fixture(options: R3FixtureOptions): {
  observation: R3ProductObservation;
  events: string[];
} {
  const dir = tempDir('cm-full-unit-4875-r3-');
  const worktree = path.join(dir, 'wt');
  const runDir = path.join(dir, 'runs');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(worktree, '.commandmate', 'tasks'), { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    path.join(worktree, R3_DEFAULT_PATH),
    JSON.stringify({
      version: 1,
      title: 'Issue #4875: t',
      goal: GOAL_PLAIN,
      scope: options.fileScope,
      verify: { gates: options.fileGates },
    })
  );

  const errors: string[] = [];
  const events: Array<{ tag: string; ms?: number }> = [];
  const startTaskShowArgs: string[][] = [];
  const beforeTaskShowArgs: string[][] = [];
  let verifySpawns = 0;
  let listCalls = 0;
  let listCallsBeforeWait = 0;
  let waitSpawned = false;
  let startListReadable = false;
  let startListContract: boolean | null = null;
  const startShowKind = r3StartShowKind(options.baseline);
  let startShowsLeft = startShowKind === 'none' ? 0 : 1;
  const unreadableStart = options.baseline.startsWith('unreadable-then-');

  const deps = {
    spawnToLog: (_command: string, args: string[], { logFile }: { logFile: string }) => {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      if (args[0] === 'wait') {
        waitSpawned = true;
        events.push({ tag: 'wait-spawn' });
        fs.writeFileSync(logFile, WAIT_LOG);
        return 0;
      }
      verifySpawns += 1;
      events.push({ tag: 'verify-spawn' });
      fs.writeFileSync(logFile, VERIFY_LOG);
      return 0;
    },
    run: (command: string, args: string[]): R3RunResult => {
      const ok = (stdout: string): R3RunResult => ({ status: 0, stdout, stderr: '' });
      if (command === 'git') {
        const sub = args.slice(2);
        if (sub[0] === 'rev-parse') return ok(`${HEAD}\n`);
        if (sub[0] === 'log') return ok(`${iso(3)}\n`);
        if (sub[0] === 'status') return ok('');
        throw new Error(`unexpected git ${sub.join(' ')}`);
      }
      if (args[0] === 'task' && args[1] === 'list') {
        listCalls += 1;
        if (!waitSpawned) listCallsBeforeWait += 1;
        if (unreadableStart && listCalls <= 3) {
          return { status: 1, stdout: '', stderr: 'HTTP 503' };
        }
        const tasks = r3ListTasks(options.baseline);
        if (!waitSpawned) startListReadable = true;
        if (startListContract === null && tasks.length > 0) startListContract = Boolean(tasks[0].contract);
        return ok(JSON.stringify(tasks));
      }
      if (args[0] === 'task' && args[1] === 'show') {
        if (startShowsLeft > 0) {
          startShowsLeft -= 1;
          startTaskShowArgs.push(args);
          events.push({ tag: 'task-show-start' });
          if (startShowKind === 'fail') {
            return { status: 1, stdout: '', stderr: 'Error: task not found' };
          }
          return r3OkTask(startShowKind === 'contractless' ? r3ContractlessTask() : r3Task());
        }
        beforeTaskShowArgs.push(args);
        events.push({ tag: 'task-show-before' });
        return options.respondBeforeShow(beforeTaskShowArgs.length);
      }
      if (args[0] === 'capture' && args.includes('--json')) {
        return ok(JSON.stringify({ lastStopEventAt: T0 + 4 * 60_000, autoYes: { enabled: false } }));
      }
      if (args[0] === 'auto-yes') return ok('');
      if (args[0] === 'verify' && args[1] === 'show') {
        return ok(
          JSON.stringify({
            run: { id: Number(args[2]), worktreeId: 'wt-1', status: 'passed', startedAt: iso(5) },
          })
        );
      }
      throw new Error(`unexpected ${command} ${args.join(' ')}`);
    },
    resolveTarget: () => ({ instanceId: 'claude', cliToolId: 'claude' }),
    sleep: (ms: number) => {
      events.push({ tag: 'sleep', ms });
    },
    now: () => new Date(T0),
    home,
    log: () => {},
    error: (line: string) => errors.push(line),
  };

  const manifestFile = path.join(home, '.claude', 'settings.json');
  const realReadFileSync = fs.readFileSync;
  const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (String(file) === manifestFile) events.push({ tag: 'manifest' });
    return (realReadFileSync as (...args: unknown[]) => unknown).call(fs, file, ...rest);
  }) as typeof fs.readFileSync);
  let exit: number;
  try {
    exit = waitVerifyMain(
      [
        '--run-dir',
        runDir,
        '--issues',
        '4875',
        '--issue',
        '4875',
        '--wt',
        'wt-1',
        '--worktree',
        worktree,
        '--instance',
        'claude',
        '--task',
        WAIT_TASK_ID,
      ],
      deps
    );
  } finally {
    spy.mockRestore();
  }
  const waitIndex = events.findIndex((event) => event.tag === 'wait-spawn');
  const firstVerifyIndex = events.findIndex(
    (event, index) => index > waitIndex && event.tag === 'verify-spawn'
  );
  const verifyManifest = events.some(
    (event, index) =>
      event.tag === 'manifest' &&
      index > waitIndex &&
      (firstVerifyIndex === -1 || index < firstVerifyIndex)
  );
  const beforeIndexes = events.flatMap((event, index) => (event.tag === 'task-show-before' ? [index] : []));
  const beforeTaskShowSleeps =
    beforeIndexes.length < 2
      ? []
      : events
          .slice(beforeIndexes[0], beforeIndexes[beforeIndexes.length - 1] + 1)
          .filter((event) => event.tag === 'sleep')
          .map((event) => event.ms ?? -1);
  return {
    observation: {
      exit,
      errors,
      verifySpawns,
      verifyManifest,
      startTaskShowArgs,
      beforeTaskShowArgs,
      beforeTaskShowSleeps,
      listCalls: listCallsBeforeWait,
      startListReadable,
      startListContract,
    },
    events: events.map((event) => event.tag),
  };
}

const R3_SHOW_SEQUENCES: Record<string, Array<'ok' | 'fail' | 'contractless'>> = {
  ok: ['ok'],
  'all-fail': ['fail', 'fail', 'fail'],
  'all-contractless': ['contractless', 'contractless', 'contractless'],
  recovers: ['fail', 'ok'],
  'recovers-3rd': ['fail', 'fail', 'ok'],
  'contractless-then-ok': ['contractless', 'ok'],
  mixed: ['fail', 'contractless', 'fail'],
};

function runR3ProductCase(baseline: string, show: string, mismatch: string): R3ProductObservation {
  const sequence = R3_SHOW_SEQUENCES[show];
  if (!sequence) throw new Error(`unknown r3 show column ${show}`);
  return runR3Fixture({
    baseline,
    fileGates: mismatch === 'gates-mismatch' ? [...R3_MISMATCH_GATES] : [...R3_TASK_GATES],
    fileScope: { allow: ['src/lib/a.ts'], deny: [] },
    respondBeforeShow: (attempt) => {
      const kind = sequence[Math.min(attempt - 1, sequence.length - 1)];
      if (kind === 'fail') return { status: 1, stdout: '', stderr: 'Error: task not found' };
      return r3OkTask(kind === 'ok' ? r3Task() : r3ContractlessTask());
    },
  }).observation;
}

const R3_SHAPES = [
  'exit-nonzero',
  'bad-json',
  'id-mismatch',
  'throws',
  'contract-null',
  'contract-missing',
  'contract-array',
  'contract-string',
  'contract-number',
  'contract-boolean',
  'contract-object',
];

function r3ShapeResponse(shape: string): R3RunResult {
  if (shape === 'exit-nonzero') return { status: 1, stdout: '', stderr: 'Error: task not found' };
  if (shape === 'bad-json') return { status: 0, stdout: 'not json', stderr: '' };
  if (shape === 'id-mismatch') {
    return r3OkTask({ ...r3Task(), id: 'another-task' });
  }
  const task = r3Task();
  switch (shape) {
    case 'contract-null':
      return r3OkTask({ ...task, contract: null });
    case 'contract-missing': {
      const copy = { ...task };
      delete copy.contract;
      return r3OkTask(copy);
    }
    case 'contract-array':
      return r3OkTask({ ...task, contract: [] });
    case 'contract-string':
      return r3OkTask({ ...task, contract: 'x' });
    case 'contract-number':
      return r3OkTask({ ...task, contract: 7 });
    case 'contract-boolean':
      return r3OkTask({ ...task, contract: true });
    case 'contract-object':
      return r3OkTask({ ...task, contract: {} });
    default:
      throw new Error(`unknown r3 shape ${shape}`);
  }
}

function runR3ShapeCase(baseline: string, shape: string): R3ProductObservation {
  return runR3Fixture({
    baseline,
    fileGates: [...R3_TASK_GATES],
    fileScope: { allow: [], deny: [] },
    respondBeforeShow: () => {
      if (shape === 'throws') {
        throw Object.assign(new Error('spawnSync commandmatedev ETIMEDOUT'), { code: 'ETIMEDOUT' });
      }
      return r3ShapeResponse(shape);
    },
  }).observation;
}

const R3_BASELINE_VALUES = [
  'listed-contract',
  'listed-contractless',
  'unlisted-show-ok',
  'unlisted-show-fail',
  'unlisted-show-contractless',
  'unreadable-then-listed-contract',
  'unreadable-then-listed-contractless',
  'unreadable-then-unlisted-show-fail',
];
const R3_SHOW_VALUES = [
  'ok',
  'all-fail',
  'all-contractless',
  'recovers',
  'recovers-3rd',
  'contractless-then-ok',
  'mixed',
];
const R3_MISMATCH_VALUES = ['match', 'gates-mismatch'];

// 待ちの後の照会の回数は J1'-r3 が定めない実装の細部。PM 12-20
const r3ProductTable = defineTableTest<R3ProductObservation>({
  name: 'r3-1 baseline × task show before start × gate match (full product)',
  axes: {
    baseline: {
      values: R3_BASELINE_VALUES,
      neutral: 'listed-contract',
    },
    show: { values: R3_SHOW_VALUES, neutral: 'ok' },
    mismatch: { values: R3_MISMATCH_VALUES, neutral: 'match' },
  },
  oracle: r3ProductOracle,
  run: (row: TableRow) =>
    runR3ProductCase(row.baseline as string, row.show as string, row.mismatch as string),
});

const r3ShapeTable = defineTableTest<R3ProductObservation>({
  name: 'r3-1 G7 repeated task-show response shape × baseline',
  axes: {
    shape: { values: R3_SHAPES, neutral: 'contract-object' },
    baseline: { values: ['listed-contract', 'unlisted-show-fail'], neutral: 'listed-contract' },
  },
  oracle: r3ShapeOracle,
  run: (row: TableRow) => runR3ShapeCase(row.baseline as string, row.shape as string),
});

const r3LaterStartTable = defineTableTest<WaitObservation>({
  name: 'r3-1 G5 the second verify start on 409, mutex requeue and re-verification',
  axes: {
    path: {
      values: ['after-409', 'after-mutex', 'after-reverify'],
      neutral: 'after-409',
      alike: [
        {
          value: 'after-mutex',
          reason: 'the path only reaches the second start differently; the before-start show check is the same',
        },
        {
          value: 'after-reverify',
          reason: 'the path only reaches the second start differently; the before-start show check is the same',
        },
      ],
    },
    secondShow: { values: ['all-fail', 'all-contractless', 'ok'], neutral: 'ok' },
  },
  oracle: r3LaterStartOracle,
  run: (row: TableRow) =>
    runJ1Case(row.path as string, {
      secondStartShow: row.secondShow as 'all-fail' | 'all-contractless' | 'ok',
    }).observation,
});

function generationWhyProblems(why: string): string[] {
  try {
    buildContract(
      normalizeConfig({
        ...CONTRACT_BASE,
        scope: ['scripts/orchestrate/**'],
        gates: ['lint', 'typecheck', 'unit'],
        unitReason: { kind: 'rename', why },
      })
    );
    return [];
  } catch (error) {
    if (error instanceof ContractConfigError) {
      return (error as ContractConfigError & { problems: string[] }).problems;
    }
    throw error;
  }
}

function runS7Why(why: string): 'pass' | 'fail' {
  const dir = tempDir('cm-full-unit-4875-s7-');
  const worktree = path.join(dir, 'wt');
  const runDir = path.join(dir, 'runs');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(worktree, '.commandmate', 'tasks'), { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const goal =
    `${GOAL_PLAIN}\n\n## この契約での決定（Issue の「決めること」への答え。これに従う）\n` +
    `- 【全体の unit】rename: ${why}（ci-merge.md 6-1-1）`;
  const scope = { allow: ['src/lib/a.ts'], deny: [] };
  const gates = ['lint', 'typecheck', 'unit'];
  fs.writeFileSync(
    path.join(worktree, R3_DEFAULT_PATH),
    JSON.stringify({ version: 1, title: 'Issue #4875: t', goal, scope, verify: { gates } })
  );
  const task = {
    id: WAIT_TASK_ID,
    cliToolId: 'claude',
    instanceId: 'claude',
    title: 'Issue #4875: t',
    goal,
    contractPath: R3_DEFAULT_PATH,
    contract: {
      version: 1,
      title: 'Issue #4875: t',
      goal,
      scope,
      verify: { gates, gateDefinitions: [] },
      autoYes: { mode: null, allowPromptTypes: [], denyPatterns: [] },
      success: { requireWorkEvidence: true, requireCommit: true, requireScopeClean: true },
    },
    createdAt: iso(-10),
    status: 'running',
  };
  const deps = {
    spawnToLog: (_command: string, args: string[], { logFile }: { logFile: string }) => {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.writeFileSync(logFile, args[0] === 'verify' ? VERIFY_LOG : WAIT_LOG);
      return 0;
    },
    run: (command: string, args: string[]): R3RunResult => {
      const ok = (stdout: string): R3RunResult => ({ status: 0, stdout, stderr: '' });
      if (command === 'git') {
        const sub = args.slice(2);
        if (sub[0] === 'rev-parse') return ok(`${HEAD}\n`);
        if (sub[0] === 'log') return ok(`${iso(3)}\n`);
        if (sub[0] === 'status') return ok('');
        throw new Error(`unexpected git ${sub.join(' ')}`);
      }
      if (args[0] === 'task' && args[1] === 'list') return ok(JSON.stringify([task]));
      if (args[0] === 'task' && args[1] === 'show') {
        return ok(JSON.stringify({ task, lastVerificationRun: null }));
      }
      if (args[0] === 'capture' && args.includes('--json')) {
        return ok(JSON.stringify({ lastStopEventAt: T0 + 4 * 60_000, autoYes: { enabled: false } }));
      }
      if (args[0] === 'auto-yes') return ok('');
      if (args[0] === 'verify' && args[1] === 'show') {
        return ok(
          JSON.stringify({
            run: { id: Number(args[2]), worktreeId: 'wt-1', status: 'passed', startedAt: iso(5) },
          })
        );
      }
      throw new Error(`unexpected ${command} ${args.join(' ')}`);
    },
    resolveTarget: () => ({ instanceId: 'claude', cliToolId: 'claude' }),
    sleep: () => {},
    now: () => new Date(T0),
    home,
    log: () => {},
    error: () => {},
  };
  const exit = waitVerifyMain(
    [
      '--run-dir',
      runDir,
      '--issues',
      '4875',
      '--issue',
      '4875',
      '--wt',
      'wt-1',
      '--worktree',
      worktree,
      '--instance',
      'claude',
      '--task',
      WAIT_TASK_ID,
    ],
    deps
  );
  return exit === 0 ? 'pass' : 'fail';
}

const R3_WHY_SEPARATOR_LABELS = ['U+2028', 'U+2029', 'U+0085'];
const r3SeparatorNamedByProblems = (problems: string[]): string | null => {
  const text = problems.join('\n');
  return R3_WHY_SEPARATOR_LABELS.find((label) => text.includes(label)) ?? null;
};

const R3_WHY_INPUTS = [
  '<why>',
  '<a> <b>',
  '<why><why>',
  '（）',
  '（ci-merge.md 6-1-1）',
  '（ci-merge.md\u30006-1-1）',
  '（ci-merge.md 6-1-1「テスト全体と unit-related の分け方」）',
  '\u3000テストの共通設定を変える',
  'テストの共通設定を変える',
  '\u2028旧名の参照を確認する',
  '旧名の参照を確認する\u2028',
  '\u2029旧名の参照を確認する',
  '旧名の参照を確認する\u2029',
  '「ci-merge.md\u30006-1-1」',
  '『ci-merge.md 6-1-1』',
  '"ci-merge.md 6-1-1"',
  '「実文」（ci-merge.md 6-1-1）',
];

const whyAgreementTable = defineTableTest<WhyAgreementObservation>({
  name: 'r3-3 why body passes or stops the same in generation and S7',
  axes: {
    why: {
      values: R3_WHY_INPUTS,
      neutral: 'テストの共通設定を変える',
      alike: [
        {
          value: '\u3000テストの共通設定を変える',
          reason: 'same pass as a real sentence: a leading fullwidth space still leaves the body',
        },
        {
          value: '「実文」（ci-merge.md 6-1-1）',
          reason: 'same pass as a real sentence: a quoted body with a reference still leaves text',
        },
      ],
    },
  },
  oracle: whyAgreementOracle,
  run: (row: TableRow) => {
    const why = row.why as string;
    const problems = generationWhyProblems(why);
    return {
      generation: problems.length === 0 ? 'pass' : 'fail',
      s7: runS7Why(why),
      namedSeparator: r3SeparatorNamedByProblems(problems),
    };
  },
});

const R3_WHY_LINE_SEPARATORS: Record<string, string> = {
  'U+2028': '\u2028',
  'U+2029': '\u2029',
  'U+0085': '\u0085',
};

const whyLineSeparatorTable = defineTableTest<WhyLineSeparatorObservation>({
  name: 'r4-2 why with a Unicode line separator is refused by generation',
  axes: {
    separator: {
      values: Object.keys(R3_WHY_LINE_SEPARATORS),
      neutral: 'U+2028',
    },
  },
  oracle: whyLineSeparatorOracle,
  run: (row: TableRow) => {
    const problems = generationWhyProblems(
      `旧名の参照を確認。${R3_WHY_LINE_SEPARATORS[row.separator as string]}外部参照も確認。`
    );
    return {
      generation: problems.length === 0 ? 'pass' : 'fail',
      namedSeparator: r3SeparatorNamedByProblems(problems),
    };
  },
});

const W2_WHY_LINE_ENDINGS: Record<string, string> = {
  none: '',
  'U+2028': '\u2028',
  'U+2029': '\u2029',
};

/** r6-1 / W2: S7 reads a hand-written goal line ending with a separator and generation names it. */
function runW2WhyLine(ending: string): W2WhyLineObservation {
  const separator = W2_WHY_LINE_ENDINGS[ending];
  if (separator === undefined) throw new Error(`unknown W2 why ending ${ending}`);
  const why = `理由${separator}`;
  const dir = tempDir('cm-full-unit-4875-w2-');
  const worktree = path.join(dir, 'wt');
  const runDir = path.join(dir, 'runs');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(worktree, '.commandmate', 'tasks'), { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const goal =
    `${GOAL_PLAIN}\n\n## この契約での決定（Issue の「決めること」への答え。これに従う）\n` +
    `【全体の unit】rename: ${why}`;
  const scope = { allow: ['src/lib/a.ts'], deny: [] };
  const gates = ['lint', 'typecheck', 'unit'];
  fs.writeFileSync(
    path.join(worktree, R3_DEFAULT_PATH),
    JSON.stringify({ version: 1, title: 'Issue #4875: t', goal, scope, verify: { gates } })
  );
  const task = {
    id: WAIT_TASK_ID,
    cliToolId: 'claude',
    instanceId: 'claude',
    title: 'Issue #4875: t',
    goal,
    contractPath: R3_DEFAULT_PATH,
    contract: {
      version: 1,
      title: 'Issue #4875: t',
      goal,
      scope,
      verify: { gates, gateDefinitions: [] },
      autoYes: { mode: null, allowPromptTypes: [], denyPatterns: [] },
      success: { requireWorkEvidence: true, requireCommit: true, requireScopeClean: true },
    },
    createdAt: iso(-10),
    status: 'running',
  };
  let verifySpawns = 0;
  const deps = {
    spawnToLog: (_command: string, args: string[], { logFile }: { logFile: string }) => {
      if (args[0] === 'verify') verifySpawns += 1;
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.writeFileSync(logFile, args[0] === 'verify' ? VERIFY_LOG : WAIT_LOG);
      return 0;
    },
    run: (command: string, args: string[]): R3RunResult => {
      const ok = (stdout: string): R3RunResult => ({ status: 0, stdout, stderr: '' });
      if (command === 'git') {
        const sub = args.slice(2);
        if (sub[0] === 'rev-parse') return ok(`${HEAD}\n`);
        if (sub[0] === 'log') return ok(`${iso(3)}\n`);
        if (sub[0] === 'status') return ok('');
        throw new Error(`unexpected git ${sub.join(' ')}`);
      }
      if (args[0] === 'task' && args[1] === 'list') return ok(JSON.stringify([task]));
      if (args[0] === 'task' && args[1] === 'show') {
        return ok(JSON.stringify({ task, lastVerificationRun: null }));
      }
      if (args[0] === 'capture' && args.includes('--json')) {
        return ok(JSON.stringify({ lastStopEventAt: T0 + 4 * 60_000, autoYes: { enabled: false } }));
      }
      if (args[0] === 'auto-yes') return ok('');
      if (args[0] === 'verify' && args[1] === 'show') {
        return ok(
          JSON.stringify({
            run: { id: Number(args[2]), worktreeId: 'wt-1', status: 'passed', startedAt: iso(5) },
          })
        );
      }
      throw new Error(`unexpected ${command} ${args.join(' ')}`);
    },
    resolveTarget: () => ({ instanceId: 'claude', cliToolId: 'claude' }),
    sleep: () => {},
    now: () => new Date(T0),
    home,
    log: () => {},
    error: () => {},
  };
  const exit = waitVerifyMain(
    [
      '--run-dir',
      runDir,
      '--issues',
      '4875',
      '--issue',
      '4875',
      '--wt',
      'wt-1',
      '--worktree',
      worktree,
      '--instance',
      'claude',
      '--task',
      WAIT_TASK_ID,
    ],
    deps
  );
  const problems = generationWhyProblems(why);
  return {
    generation: problems.length === 0 ? 'pass' : 'fail',
    namedSeparator: r3SeparatorNamedByProblems(problems),
    s7Exit: exit,
    s7VerifySpawns: verifySpawns,
  };
}

const w2WhyLineTable = defineTableTest<W2WhyLineObservation>({
  name: 'r6-1 / W2 a hand-written goal line ending with a separator stops S7 without verify',
  axes: {
    ending: {
      values: Object.keys(W2_WHY_LINE_ENDINGS),
      neutral: 'none',
    },
  },
  oracle: w2WhyLineOracle,
  run: (row: TableRow) => runW2WhyLine(row.ending as string),
});

const J0_FLAG_KEYS = FLAGS === undefined ? Object.keys(J0_CLASSIFICATION) : Object.keys(FLAGS);
const J0_KOU_FLAGS = J0_FLAG_KEYS.filter(
  (flag) => J0_CLASSIFICATION[flag as keyof typeof J0_CLASSIFICATION]?.kind === '甲'
);
const J0_OTSU_FLAGS = J0_FLAG_KEYS.filter(
  (flag) => J0_CLASSIFICATION[flag as keyof typeof J0_CLASSIFICATION]?.kind === '乙'
);
const J0_VALUES = ['', ' '];

function j0Argv(flag: string, value: string, runDir: string, worktree: string): string[] {
  const base: Array<[string, string]> = [
    ['--run-dir', runDir],
    ['--issues', '4875'],
    ['--issue', '4875'],
    ['--wt', 'wt-1'],
    ['--worktree', worktree],
    ['--instance', 'claude'],
    ['--task', WAIT_TASK_ID],
  ];
  const args = base.filter(([name]) => name !== flag).flatMap(([name, val]) => [name, val]);
  if (flag === '--signal-since') args.push('--after-reinstruct');
  args.push(flag, value);
  return args;
}

function runJ0CaseCore(flag: string, value: string): { observation: J0Observation; errorMessage: string | null } {
  const dir = tempDir('cm-full-unit-4875-j0-');
  const worktree = path.join(dir, 'wt');
  const runDir = path.join(dir, 'runs');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(worktree, '.commandmate', 'tasks'), { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    path.join(worktree, R3_DEFAULT_PATH),
    JSON.stringify({
      version: 1,
      title: 'Issue #4875: t',
      goal: GOAL_PLAIN,
      scope: { allow: ['src/lib/a.ts'], deny: [] },
      verify: { gates: R3_TASK_GATES },
    })
  );
  const argv = j0Argv(flag, value, runDir, worktree);
  const parsed = parseArgs(argv);
  let taskShow = false;
  let wait = false;
  let verify = false;
  const deps = {
    spawnToLog: (_command: string, args: string[], { logFile }: { logFile: string }) => {
      if (args[0] === 'wait') wait = true;
      if (args[0] === 'verify') verify = true;
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.writeFileSync(logFile, args[0] === 'verify' ? VERIFY_LOG : WAIT_LOG);
      return 0;
    },
    run: (command: string, args: string[]): R3RunResult => {
      const ok = (stdout: string): R3RunResult => ({ status: 0, stdout, stderr: '' });
      if (command === 'git') {
        const sub = args.slice(2);
        if (sub[0] === 'rev-parse') return ok(`${HEAD}\n`);
        if (sub[0] === 'log') return ok(`${iso(3)}\n`);
        if (sub[0] === 'status') return ok('');
        throw new Error(`unexpected git ${sub.join(' ')}`);
      }
      if (args[0] === 'task' && args[1] === 'list') return ok(JSON.stringify([r3Task()]));
      if (args[0] === 'task' && args[1] === 'show') {
        taskShow = true;
        return r3OkTask(r3Task());
      }
      if (args[0] === 'capture' && args.includes('--json')) {
        return ok(JSON.stringify({ lastStopEventAt: T0 + 4 * 60_000, autoYes: { enabled: false } }));
      }
      if (args[0] === 'auto-yes') return ok('');
      if (args[0] === 'verify' && args[1] === 'show') {
        return ok(
          JSON.stringify({
            run: { id: Number(args[2]), worktreeId: 'wt-1', status: 'passed', startedAt: iso(5) },
          })
        );
      }
      throw new Error(`unexpected ${command} ${args.join(' ')}`);
    },
    resolveTarget: () => ({ instanceId: 'claude', cliToolId: 'claude' }),
    sleep: () => {},
    now: () => new Date(T0),
    home,
    log: () => {},
    error: () => {},
  };
  const previous = process.cwd();
  let exit: number;
  try {
    process.chdir(dir);
    exit = waitVerifyMain(argv, deps);
  } catch {
    exit = -1;
  } finally {
    process.chdir(previous);
  }
  const errorMessage = typeof parsed.error === 'string' ? parsed.error : null;
  return {
    observation: { parseError: Boolean(parsed.error), exit, taskShow, wait, verify },
    errorMessage,
  };
}

function runJ0Case(flag: string, value: string): J0Observation {
  return runJ0CaseCore(flag, value).observation;
}

function runJ0KouCase(flag: string, value: string): J0KouObservation {
  const { observation, errorMessage } = runJ0CaseCore(flag, value);
  return { ...observation, errorMessage };
}

const j0KouTable = defineTableTest<J0KouObservation>({
  name: 'J0 甲 12 options are refused for empty and blank values',
  axes: {
    flag: { values: J0_KOU_FLAGS, neutral: J0_KOU_FLAGS[0] },
    value: {
      values: J0_VALUES,
      neutral: '',
      alike: [{ value: ' ', reason: 'both empty and blank are refused for 甲' }],
    },
  },
  oracle: j0KouOracle,
  run: (row: TableRow) => runJ0KouCase(row.flag as string, row.value as string),
});

const j0OtsuTable = defineTableTest<J0Observation>({
  name: 'J0 乙 3 options keep their current handling for empty and blank values',
  axes: {
    flag: {
      values: J0_OTSU_FLAGS,
      neutral: '--model',
      alike: [{ value: '--log', reason: 'the same pass as --model for both empty and blank values' }],
    },
    value: { values: J0_VALUES, neutral: '' },
  },
  oracle: j0OtsuOracle,
  run: (row: TableRow) => runJ0Case(row.flag as string, row.value as string),
});

// ----------------------------------------------------------------------------- invariants and docs

const sha256 = (value: crypto.BinaryLike) => crypto.createHash('sha256').update(value).digest('hex');

function workflowFiles(): string[] {
  const root = path.join(REPO, '.github', 'workflows');
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) found.push(path.relative(REPO, full).split(path.sep).join('/'));
    }
  };
  walk(root);
  return found.sort();
}

function ciMergeSection(): string[] {
  const lines = fs.readFileSync(path.join(REPO, 'docs/orchestrate/ci-merge.md'), 'utf8').split('\n');
  const start = lines.findIndex((line) => line.startsWith('## 6-1-1 テスト全体と unit-related の分け方'));
  if (start === -1) throw new Error('ci-merge.md has no 6-1-1 section');
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('## '));
  return end === -1 ? rest : rest.slice(0, end);
}

/**
 * The bullet of 2ce2c7dbe up to the end of the text before its last sentence.
 * J2'' binds the diff to that last sentence, so this matches byte for byte.
 */
const J2_BULLET_PREFIX_2CE2C7DBE = [
  '- `verify.gates` を絞ると**絞ったゲートしか裁定しない**。`unit-related` は、変更に関係するテストと、',
  '  リポジトリのファイルを読むテストだけを実行する（`scripts/run-related-unit-tests.mjs`。import されない',
  '  ファイルが変わってもテスト全体に切り替わらない。#4467）。テスト全体の合否は CI の `Unit Tests` で見るので、',
  '  `unit-related` で裁定した PR は 6-2 の例外に従う。',
].join('\n');
const J2_SENTENCE_BOUNDARY = '従う。';

/** J2'' (r3-5/r3-6): the bullet differs from 2ce2c7dbe only in its exact last sentence. */
function orchestrateDocObservation(): unknown {
  const file = path.join(REPO, '.claude/commands/orchestrate.md');
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const start = lines.findIndex((line) => line.startsWith('- `verify.gates`') && line.includes('絞ると'));
  const bulletLines: string[] = [];
  if (start !== -1) {
    bulletLines.push(lines[start]);
    for (let i = start + 1; i < lines.length && lines[i].startsWith('  '); i++) bulletLines.push(lines[i]);
  }
  const bullet = bulletLines.join('\n');
  const boundaryAt = bullet.indexOf(J2_SENTENCE_BOUNDARY);
  const beforeLastSentence =
    boundaryAt === -1 ? bullet : bullet.slice(0, boundaryAt + J2_SENTENCE_BOUNDARY.length);
  const lastSentence = boundaryAt === -1 ? '' : bullet.slice(boundaryAt + J2_SENTENCE_BOUNDARY.length);
  const size = fs.statSync(file).size;
  return {
    diffRange: beforeLastSentence === J2_BULLET_PREFIX_2CE2C7DBE ? 'last-sentence-only' : 'outside-last-sentence',
    lastSentence,
    size: size <= 108000 ? '<=108000' : String(size),
  };
}

/** r4-7 / r3-7 / J1' (static): every process API and wrapper call in wait-verify.mjs, with its function. */
function waitVerifySpawnSitesObservation(): unknown {
  const source = fs.readFileSync(path.join(REPO, 'scripts/orchestrate/wait-verify.mjs'), 'utf8');
  const sf = ts.createSourceFile('wait-verify.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const tracked = new Set([
    'spawn',
    'spawnSync',
    'execFile',
    'execFileSync',
    'exec',
    'execSync',
    'spawnToLog',
    'defaultSpawnToLog',
    'run',
  ]);
  const regexIdentifiers = new Set<string>();
  const aliases = new Map<string, string>();
  const collectBindings = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isRegularExpressionLiteral(node.initializer) ||
        (ts.isNewExpression(node.initializer) && node.initializer.expression.getText(sf) === 'RegExp') ||
        (ts.isCallExpression(node.initializer) &&
          ts.isIdentifier(node.initializer.expression) &&
          node.initializer.expression.text === 'buildDoneLineRe'))
    ) {
      regexIdentifiers.add(node.name.text);
    }
    if (ts.isObjectBindingPattern(node)) {
      for (const element of node.elements) {
        if (!ts.isIdentifier(element.name)) continue;
        const propertyName = element.propertyName
          ? ts.isIdentifier(element.propertyName) || ts.isStringLiteralLike(element.propertyName)
            ? element.propertyName.text
            : null
          : element.name.text;
        if (propertyName && tracked.has(propertyName) && element.name.text !== propertyName) {
          aliases.set(element.name.text, propertyName);
        }
      }
    }
    if (ts.isImportSpecifier(node)) {
      const imported = node.propertyName ? node.propertyName.text : node.name.text;
      if (tracked.has(imported) && node.name.text !== imported) aliases.set(node.name.text, imported);
    }
    ts.forEachChild(node, collectBindings);
  };
  collectBindings(sf);
  const waitVariables = new Set<string>();
  const collectWaitVariables = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      const first = node.initializer.elements[0];
      if (first && ts.isStringLiteral(first) && first.text === 'wait') waitVariables.add(node.name.text);
    }
    ts.forEachChild(node, collectWaitVariables);
  };
  collectWaitVariables(sf);
  const isWaitArg = (expr: ts.Expression): boolean => {
    if (ts.isArrayLiteralExpression(expr)) {
      const first = expr.elements[0];
      return Boolean(first && ts.isStringLiteral(first) && first.text === 'wait');
    }
    return ts.isIdentifier(expr) && waitVariables.has(expr.text);
  };
  const isRegexObject = (object: ts.Expression): boolean =>
    ts.isRegularExpressionLiteral(object) ||
    (ts.isIdentifier(object) && regexIdentifiers.has(object.text));
  const canonicalCallee = (expression: ts.Expression): string | null => {
    if (ts.isIdentifier(expression)) {
      if (tracked.has(expression.text)) return expression.text;
      return aliases.get(expression.text) ?? null;
    }
    if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.name)) {
      const property = expression.name.text;
      if (!tracked.has(property)) return null;
      if (property === 'exec' && isRegexObject(expression.expression)) return null;
      return property;
    }
    if (
      ts.isElementAccessExpression(expression) &&
      expression.argumentExpression &&
      ts.isStringLiteralLike(expression.argumentExpression)
    ) {
      const property = expression.argumentExpression.text;
      if (!tracked.has(property)) return null;
      if (property === 'exec' && isRegexObject(expression.expression)) return null;
      return property;
    }
    return null;
  };
  const calls: string[] = [];
  const verifyEntries: string[] = [];
  const waitEntries: string[] = [];
  const visit = (node: ts.Node, functions: string[]): void => {
    let names = functions;
    if (ts.isFunctionDeclaration(node) && node.name) names = [...functions, node.name.text];
    else if ((ts.isFunctionExpression(node) || ts.isArrowFunction(node)) && node.name) {
      names = [...functions, node.name.text];
    } else if (ts.isMethodDeclaration(node) && node.name && ts.isIdentifier(node.name)) {
      names = [...functions, node.name.text];
    }
    if (ts.isCallExpression(node)) {
      const callee = canonicalCallee(node.expression);
      if (callee !== null) {
        const token = `${callee}@${[...names].reverse()[0] ?? '<top>'}`;
        calls.push(token);
        if (callee === 'spawnToLog' || callee === 'defaultSpawnToLog') {
          const second = node.arguments[1];
          if (second && isWaitArg(second)) waitEntries.push(token);
          else verifyEntries.push(token);
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, names));
  };
  visit(sf, []);
  calls.sort();
  verifyEntries.sort();
  waitEntries.sort();
  return { calls, verifyEntries, waitEntries };
}

/** J0' / J0 (static): the conditions guarding the task-show reread and the contract/S7 check. */
function waitVerifyComparisonGuardsObservation(): unknown {
  const source = fs.readFileSync(path.join(REPO, 'scripts/orchestrate/wait-verify.mjs'), 'utf8');
  const sf = ts.createSourceFile('wait-verify.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const isMember = (node: ts.Node, objectName: string, propertyName: string): boolean =>
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === objectName &&
    node.name.text === propertyName;
  // The local `taskId` itself, not a property of that name (`o.taskId`).
  const isTaskId = (node: ts.Node): boolean =>
    ts.isIdentifier(node) &&
    node.text === 'taskId' &&
    !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node);
  const isNull = (node: ts.Node): boolean => node.kind === ts.SyntaxKind.NullKeyword;
  const isStrictNullComparison = (node: ts.Node): node is ts.BinaryExpression =>
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) &&
    ((isTaskId(node.left) && isNull(node.right)) || (isTaskId(node.right) && isNull(node.left)));
  const contains = (parent: ts.Node, child: ts.Node): boolean =>
    child.getStart(sf) >= parent.getStart(sf) && child.getEnd() <= parent.getEnd();
  const collectNodes = (node: ts.Node, keep: (candidate: ts.Node) => boolean, found: ts.Node[]): void => {
    if (keep(node)) found.push(node);
    ts.forEachChild(node, (child) => collectNodes(child, keep, found));
  };
  const guards: Array<{ callee: string; form: string }> = [];
  const otsuInGuards = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (node.expression.text === 'readTaskForCheck' || node.expression.text === 'taskContractProblem')
    ) {
      let ancestor: ts.Node | undefined = node.parent;
      let condition: ts.Expression | null = null;
      while (ancestor) {
        if (
          ts.isIfStatement(ancestor) &&
          (contains(ancestor.thenStatement, node) ||
            (ancestor.elseStatement !== undefined && contains(ancestor.elseStatement, node)))
        ) {
          condition = ancestor.expression;
          break;
        }
        if (ts.isFunctionDeclaration(ancestor) || ts.isFunctionExpression(ancestor) || ts.isArrowFunction(ancestor)) {
          break;
        }
        ancestor = ancestor.parent;
      }
      if (condition === null) {
        guards.push({ callee: node.expression.text, form: 'none' });
      } else {
        const taskIdNodes: ts.Node[] = [];
        collectNodes(condition, isTaskId, taskIdNodes);
        const strictNodes: ts.Node[] = [];
        collectNodes(condition, isStrictNullComparison, strictNodes);
        const allStrict =
          taskIdNodes.length > 0 && taskIdNodes.every((occurrence) => strictNodes.some((strict) => contains(strict, occurrence)));
        const form = taskIdNodes.length === 0 ? 'no-task-id' : allStrict ? 'strict-null' : 'truthy';
        guards.push({ callee: node.expression.text, form });
        for (const name of ['model', 'log', 'item']) {
          const members: ts.Node[] = [];
          collectNodes(condition, (candidate) => isMember(candidate, 'o', name), members);
          if (members.length > 0) otsuInGuards.add(`o.${name}`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  guards.sort((left, right) => (left.callee < right.callee ? -1 : left.callee > right.callee ? 1 : 0));
  return { guards, otsuInGuards: [...otsuInGuards].sort() };
}

function scriptFilesUnder(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) found.push(path.relative(REPO, full).split(path.sep).join('/'));
    }
  };
  walk(root);
  return found.sort();
}

/** W (static): generation and S7 both call judgeUnitReasonBody, with no other why-body regex/function. */
function unitReasonBodyShapeObservation(): unknown {
  const contractSource = fs.readFileSync(path.join(REPO, 'scripts/orchestrate/contract.mjs'), 'utf8');
  const waitSource = fs.readFileSync(path.join(REPO, 'scripts/orchestrate/wait-verify.mjs'), 'utf8');
  const contractSf = ts.createSourceFile('contract.mjs', contractSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const waitSf = ts.createSourceFile('wait-verify.mjs', waitSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const contains = (sf: ts.SourceFile, parent: ts.Node, child: ts.Node): boolean =>
    child.getStart(sf) >= parent.getStart(sf) && child.getEnd() <= parent.getEnd();
  const findVariable = (sf: ts.SourceFile, name: string): ts.VariableDeclaration | null => {
    let found: ts.VariableDeclaration | null = null;
    const visit = (node: ts.Node): void => {
      if (
        found === null &&
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === name
      ) {
        found = node;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return found;
  };
  const rawUnitReason = findVariable(contractSf, 'rawUnitReason');
  const hasUnit = findVariable(contractSf, 'hasUnit');
  let contractCallsJudgeUnitReasonBody = false;
  let contractWhyRegexes = 0;
  if (rawUnitReason && hasUnit && hasUnit.getStart(contractSf) > rawUnitReason.getStart(contractSf)) {
    const start = rawUnitReason.getStart(contractSf);
    const end = hasUnit.getStart(contractSf);
    const visit = (node: ts.Node): void => {
      if (node.getStart(contractSf) >= start && node.getEnd() <= end) {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'judgeUnitReasonBody'
        ) {
          contractCallsJudgeUnitReasonBody = true;
        }
        if (
          ts.isRegularExpressionLiteral(node) ||
          (ts.isNewExpression(node) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === 'RegExp')
        ) {
          contractWhyRegexes += 1;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(contractSf);
  }
  const waitFunctions: ts.FunctionDeclaration[] = [];
  const contractFunctions: ts.FunctionDeclaration[] = [];
  const collectFunctions = (sf: ts.SourceFile, target: ts.FunctionDeclaration[]) => {
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && node.name) target.push(node);
      ts.forEachChild(node, visit);
    };
    visit(sf);
  };
  collectFunctions(waitSf, waitFunctions);
  collectFunctions(contractSf, contractFunctions);
  const goalHasUnitReason = waitFunctions.find((fn) => fn.name?.text === 'goalHasUnitReason') ?? null;
  const sharedFunction = waitFunctions.find((fn) => fn.name?.text === 'judgeUnitReasonBody') ?? null;
  let s7CallsJudgeUnitReasonBody = false;
  let s7WhyRegexes = 0;
  if (goalHasUnitReason) {
    const visit = (node: ts.Node): void => {
      if (contains(waitSf, goalHasUnitReason, node)) {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'judgeUnitReasonBody'
        ) {
          s7CallsJudgeUnitReasonBody = true;
        }
        if (
          ts.isRegularExpressionLiteral(node) ||
          (ts.isNewExpression(node) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === 'RegExp')
        ) {
          s7WhyRegexes += 1;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(goalHasUnitReason);
  }
  const bodyFunctions = [...waitFunctions, ...contractFunctions]
    .map((fn) => fn.name?.text ?? '')
    .filter((name) => /UnitReason|ReasonBody/.test(name))
    .sort();
  const oldNameInScripts = scriptFilesUnder(path.join(REPO, 'scripts')).filter((rel) =>
    fs.readFileSync(path.join(REPO, rel), 'utf8').includes('hasUnitReasonBody')
  );
  return {
    contractCallsJudgeUnitReasonBody,
    s7CallsJudgeUnitReasonBody,
    contractWhyRegexes,
    s7WhyRegexes,
    hasSharedFunction: sharedFunction !== null,
    bodyFunctions,
    oldNameInScripts,
  };
}

/** R (static): judgeUnitReasonBody calls are read only through .ok/.lineSeparator (directly or from a const). */
function unitReasonBodyCallsObservation(): unknown {
  const files = scriptFilesUnder(path.join(REPO, 'scripts/orchestrate')).filter((rel) =>
    rel.endsWith('.mjs')
  );
  const allowedProperties = new Set(['ok', 'lineSeparator']);
  let judgeCalls = 0;
  const badUses: string[] = [];
  for (const rel of files) {
    const source = fs.readFileSync(path.join(REPO, rel), 'utf8');
    const sf = ts.createSourceFile(path.basename(rel), source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const calls: ts.CallExpression[] = [];
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'judgeUnitReasonBody'
      ) {
        calls.push(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    for (const call of calls) {
      judgeCalls += 1;
      const line = sf.getLineAndCharacterOfPosition(call.getStart(sf)).line + 1;
      let outer: ts.Expression = call;
      while (outer.parent && ts.isParenthesizedExpression(outer.parent)) outer = outer.parent;
      const parent = outer.parent;
      if (
        parent &&
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === outer &&
        allowedProperties.has(parent.name.text)
      ) {
        continue;
      }
      if (
        parent &&
        ts.isVariableDeclaration(parent) &&
        parent.initializer === outer &&
        ts.isIdentifier(parent.name) &&
        ts.isVariableDeclarationList(parent.parent) &&
        (parent.parent.flags & ts.NodeFlags.Const) !== 0
      ) {
        const name = parent.name.text;
        const variableStatement = parent.parent.parent;
        const scope: ts.Node =
          variableStatement && variableStatement.parent ? variableStatement.parent : sf;
        const badRefs: string[] = [];
        const checkRef = (node: ts.Node): void => {
          if (ts.isIdentifier(node) && node.text === name && node !== parent.name) {
            const holder = node.parent;
            const propertyRead =
              holder &&
              ts.isPropertyAccessExpression(holder) &&
              holder.expression === node &&
              allowedProperties.has(holder.name.text);
            const propertyName = holder && ts.isPropertyAccessExpression(holder) && holder.name === node;
            if (!propertyRead && !propertyName) badRefs.push(node.getText(sf));
          }
          ts.forEachChild(node, checkRef);
        };
        checkRef(scope);
        if (badRefs.length === 0) continue;
        badUses.push(`${rel}:${line}: const ${name} used as ${badRefs.join(', ')}`);
        continue;
      }
      const form = parent ? ts.SyntaxKind[parent.kind] : 'none';
      badUses.push(`${rel}:${line}: judgeUnitReasonBody result used in ${form}`);
    }
  }
  badUses.sort();
  return { judgeCalls, badUses };
}

/** W2 (static): S7's goalHasUnitReason does not trim the goal line. */
function goalHasUnitReasonTrimObservation(): unknown {
  const source = fs.readFileSync(path.join(REPO, 'scripts/orchestrate/wait-verify.mjs'), 'utf8');
  const sf = ts.createSourceFile('wait-verify.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let found = false;
  let trimCalls = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'goalHasUnitReason' && !found) {
      found = true;
      const count = (inner: ts.Node): void => {
        if (
          ts.isCallExpression(inner) &&
          ts.isPropertyAccessExpression(inner.expression) &&
          inner.expression.name.text === 'trim'
        ) {
          trimCalls += 1;
        }
        ts.forEachChild(inner, count);
      };
      count(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { found, trimCalls };
}

const SETUP_PATH_GLOB_CHARS = ['*', '?', '[', ']', '{', '}', '!'];

/** A: setup is mechanical only for the literal allowlist and glob-free paths under tests/helpers/. */
function scopeCoversSetupSpec(scope: string[]): boolean {
  return scope.some((pattern) => {
    if (pattern === 'tests/setup.ts' || pattern === 'vitest.config.ts' || pattern === 'tests/helpers/**') {
      return true;
    }
    if (!pattern.startsWith('tests/helpers/') || pattern.endsWith('/')) return false;
    const rest = pattern.slice('tests/helpers/'.length);
    if (rest === '') return false;
    return rest
      .split('/')
      .every(
        (segment) =>
          segment !== '' &&
          segment !== '.' &&
          segment !== '..' &&
          !SETUP_PATH_GLOB_CHARS.some((char) => segment.includes(char))
      );
  });
}

/** #4 work-plan example: the template's raw yaml must pass the tightened S7 line rule. */
function workPlanExampleObservation(): unknown {
  const source = fs.readFileSync(path.join(REPO, '.claude/commands/work-plan.md'), 'utf8');
  const blocks = [...source.matchAll(/^```yaml\n([\s\S]*?)^```/gm)].map((match) => match[1]);
  let parsed: ReturnType<typeof parseTaskContract> | null = null;
  try {
    parsed = parseTaskContract(blocks[0] ?? '', '.claude/commands/work-plan.md');
  } catch {
    parsed = null;
  }
  if (parsed === null) return { blocks: blocks.length, parsed: false };
  const line =
    parsed.goal
      .split('\n')
      .map((value) => value.trim())
      .find((value) => /^(?:- )?【全体の unit】/.test(value)) ?? null;
  const criterion = line !== null && line.endsWith('（ci-merge.md 6-1-1）') ? 'present' : 'missing';
  const cleaned =
    line === null ? null : line.replace(/（ci-merge\.md 6-1-1）$/, '').trim();
  const match =
    cleaned === null ? null : /^(?:- )?【全体の unit】(setup|rename|shared-meaning): (.+)$/.exec(cleaned);
  const unitLine =
    match !== null && match[2].trim() !== ''
      ? { kind: match[1], why: 'nonempty' }
      : { raw: line };
  return {
    blocks: blocks.length,
    parsed: true,
    version: parsed.version,
    requireScopeClean: parsed.success.requireScopeClean,
    gates: parsed.verify.gates,
    scopeCoversSetup: scopeCoversSetupSpec(parsed.scope.allow),
    unitLine,
    criterion,
  };
}

/** r2-8: the work-plan example's scope is tests/setup.ts only. */
function workPlanScopeObservation(): unknown {
  const source = fs.readFileSync(path.join(REPO, '.claude/commands/work-plan.md'), 'utf8');
  const blocks = [...source.matchAll(/^```yaml\n([\s\S]*?)^```/gm)].map((match) => match[1]);
  try {
    return { scopeAllow: parseTaskContract(blocks[0] ?? '', '.claude/commands/work-plan.md').scope.allow };
  } catch {
    return { scopeAllow: null };
  }
}

function runInvariant(invariant: string): unknown {
  if (invariant === 'I1') {
    const base = {
      issue: 4875,
      title: 't',
      kind: 'feature',
      agent: 'claude',
      model: 'opus',
      scope: ['scripts/orchestrate/**'],
    };
    return {
      defaultSha: sha256(contractYaml(normalizeConfig(base))),
      explicitUnitRelatedSha: sha256(
        contractYaml(normalizeConfig({ ...base, gates: ['lint', 'typecheck', 'unit-related'] }))
      ),
    };
  }
  if (invariant === 'I2') {
    const source = fs.readFileSync(path.join(REPO, 'scripts/orchestrate/wait-verify.mjs'), 'utf8');
    const hasNoTaskNote = source
      .split('\n')
      .some((line) => line.trimStart().startsWith('//') && line.includes('`--task` の無い道の照合は #4891'));
    return {
      noTask: runWaitScenario('consistent-unit-related', false),
      consistent: runWaitScenario('consistent-unit-related', true),
      noTaskCheckNote: hasNoTaskNote ? 'present' : 'missing',
    };
  }
  if (invariant === 'I3') {
    const h = crypto.createHash('sha256');
    for (const rel of workflowFiles()) {
      h.update(rel);
      h.update('\0');
      h.update(fs.readFileSync(path.join(REPO, rel)));
      h.update('\0');
    }
    const base = {
      issue: 4875,
      title: 't',
      kind: 'feature',
      agent: 'claude',
      model: 'opus',
      scope: ['scripts/orchestrate/**'],
    };
    return {
      verifyYamlSha: sha256(fs.readFileSync(path.join(REPO, '.commandmate/verify.yaml'))),
      workflowsSha: h.digest('hex'),
      gateDefinitions: buildContract(normalizeConfig(base)).verify.gateDefinitions,
    };
  }
  if (invariant === 'I4') {
    try {
      normalizeConfig({
        issue: 4875,
        title: 't',
        kind: 'feature',
        agent: 'claude',
        model: 'opus',
        scope: ['scripts/orchestrate/**'],
        gates: ['lint', 'typecheck', 'unit'],
      });
    } catch (error) {
      if (error instanceof ContractConfigError) {
        return { problems: (error as ContractConfigError & { problems: string[] }).problems };
      }
      throw error;
    }
    throw new Error('expected normalizeConfig to reject unit without unitReason');
  }
  if (invariant === 'I5') {
    const observation = runWaitScenario('consistent-unit-related', true);
    return {
      taskShowArgs: observation.taskShowArgs,
      verifyTaskArg: observation.verifyTaskArg,
    };
  }
  if (invariant === 'S9') {
    const section = ciMergeSection();
    return {
      generationLines: section.filter(
        (line) => line.includes('contract.mjs') && line.includes('unitReason')
      ),
      waitVerifyLines: section.filter(
        (line) => line.includes('wait-verify.mjs') && line.includes('contractPath')
      ),
    };
  }
  if (invariant === "J2''") return orchestrateDocObservation();
  if (invariant === 'J0-STATIC') return waitVerifyComparisonGuardsObservation();
  if (invariant === 'W-STATIC') return unitReasonBodyShapeObservation();
  if (invariant === 'R-STATIC') return unitReasonBodyCallsObservation();
  if (invariant === 'W2-STATIC') return goalHasUnitReasonTrimObservation();
  if (invariant === 'J1-STATIC') return waitVerifySpawnSitesObservation();
  if (invariant === 'WORK-PLAN') return workPlanExampleObservation();
  if (invariant === 'WORK-PLAN-SCOPE') return workPlanScopeObservation();
  throw new Error(`unknown invariant ${invariant}`);
}

defineTableTest<unknown>({
  name: "I1〜I5, S9, J1', J2'', J0 static, W static, J1 static and the work-plan example",
  axes: {
    invariant: {
      values: ['I1', 'I2', 'I3', 'I4', 'I5', 'S9', "J2''", 'J0-STATIC', 'W-STATIC', 'R-STATIC', 'W2-STATIC', 'J1-STATIC', 'WORK-PLAN', 'WORK-PLAN-SCOPE'],
      neutral: 'I1',
    },
  },
  oracle: invariantOracle,
  run: (row: TableRow) => runInvariant(row.invariant as string),
});

describe('r6a / r7a / r8a table sizes', () => {
  it('every axis product has the fixed number of combinations', () => {
    expect(edgeTable.rows).toHaveLength(26);
    expect(r3ProductTable.rows).toHaveLength(112);
    expect(r3LaterStartTable.rows).toHaveLength(9);
    expect(r3ShapeTable.rows).toHaveLength(22);
    expect(whyAgreementTable.rows).toHaveLength(17);
    expect(whyLineSeparatorTable.rows).toHaveLength(3);
    expect(w2WhyLineTable.rows).toHaveLength(3);
    expect(j0KouTable.rows).toHaveLength(24);
    expect(j0OtsuTable.rows).toHaveLength(6);
  });
});

describe('J0 classification', () => {
  it('fixes 甲 12 and 乙 3 for 15 options in all', () => {
    expect(J0_KOU_FLAGS).toHaveLength(12);
    expect(J0_OTSU_FLAGS).toHaveLength(3);
    expect(J0_KOU_FLAGS.length + J0_OTSU_FLAGS.length).toBe(15);
  });

  it('takes the option list from wait-verify FLAGS', () => {
    expect(Object.keys(FLAGS)).toHaveLength(15);
    expect(Object.keys(J0_CLASSIFICATION).sort()).toEqual(Object.keys(FLAGS).sort());
  });
});

describe('the generated goal has no extra line when no unitReason is given', () => {
  it('default and explicit unit-related goals are byte-identical', () => {
    const base = {
      issue: 4875,
      title: 't',
      kind: 'feature',
      agent: 'claude',
      model: 'opus',
      scope: ['scripts/orchestrate/**'],
    };
    expect(buildContract(normalizeConfig(base)).goal).toBe(
      buildContract(normalizeConfig({ ...base, gates: ['lint', 'typecheck', 'unit-related'] })).goal
    );
  });
});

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
import { main as waitVerifyMain } from '../../../../scripts/orchestrate/wait-verify.mjs';
import {
  type ContractObservation,
  type J1SequenceObservation,
  type WaitObservation,
  contractOracle,
  edgeContractOracle,
  incidentOracle,
  invariantOracle,
  j1ManifestOracle,
  j1Oracle,
  j1SequenceOracle,
  j1SleepOracle,
  taskAcquisitionOracle,
  waitOracle,
} from './full-unit-reason-4875.oracle';
import { parseTaskContract } from '@/lib/tasks/contract-parser';

const REPO = path.resolve(__dirname, '../../../..');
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

defineTableTest<ContractObservation>({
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
    call: { values: ['with-task', 'without-task'], neutral: 'with-task' },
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
 * r2-6 / J2': extract the condition words from the canonical ci-merge.md 6-1-1
 * section (lines 78-80). 「など」 and 「ci-merge.md 6-1-1」 are not drawn from
 * those three sentences, so they are the hand list (ci-merge.md heading line 73
 * and the 3-condition intro line 75-76).
 */
function ciMergeConditionWords(): string[] {
  const section = ciMergeSection();
  const intro = section.findIndex((line) => line.includes('次の変更に限る:'));
  if (intro === -1) throw new Error('ci-merge.md 6-1-1 has no 次の変更に限る:');
  const bullets: string[] = [];
  for (let i = 1; intro + i < section.length && bullets.length < 3; i++) {
    const line = section[intro + i];
    if (line.startsWith('- ')) bullets.push(line.slice(2));
  }
  if (bullets.length !== 3) throw new Error('ci-merge.md 6-1-1 does not have 3 condition bullets');
  const clean = bullets.map((line) => line.replace(/（[^）]*）/g, '').replace(/\*\*/g, '').trim());
  const setup = clean[0].replace(/を変える.*$/, '');
  const [renamePart = '', relationPart = ''] = clean[1].split('で、');
  const relation = relationPart.replace(/が変わる$/, '');
  const meaning = clean[2].replace(/を変える.*$/, '').replace(/^多くのモジュールが読む/, '');
  const splitWords = (text: string) =>
    text
      .split(/[・、\s]+/)
      .map((word) => word.trim())
      .filter(Boolean);
  const relationWords = [...relation.matchAll(/[A-Za-z][A-Za-z0-9_-]*|[一-龠]{2,}/g)].map((match) => match[0]);
  const meaningWords = meaning
    .split(/[・の]+/)
    .map((word) => word.trim())
    .filter(Boolean);
  return [...new Set([...splitWords(setup), ...splitWords(renamePart), ...relationWords, ...meaningWords])];
}

/** J2': the rule sentence contains the canonical condition words and the hand list. */
function orchestrateDocObservation(): unknown {
  const file = path.join(REPO, '.claude/commands/orchestrate.md');
  const text = fs.readFileSync(file, 'utf8');
  const marker = '`gates: [lint, typecheck, unit]`';
  const idx = text.indexOf(marker);
  let sentence = '';
  if (idx !== -1) {
    const start = text.lastIndexOf('。', idx) + 1;
    const after = text.slice(idx);
    const endRel = after.search(/\n(?:- |\n)/);
    const end = endRel === -1 ? text.length : idx + endRel;
    sentence = text.slice(start, end).replace(/\s*\n\s*/g, ' ').trim();
  }
  const conditionWords = ciMergeConditionWords();
  const handWords = ['など', 'ci-merge.md 6-1-1'];
  const size = fs.statSync(file).size;
  return {
    missingConditions: conditionWords.filter((word) => !sentence.includes(word)),
    missingHand: handWords.filter((word) => !sentence.includes(word)),
    size: size <= 118000 ? '<=118000' : String(size),
  };
}

/** J1' (static): one verify-spawning call site in wait-verify.mjs, distinct from the wait spawn. */
function waitVerifySpawnSitesObservation(): unknown {
  const source = fs.readFileSync(path.join(REPO, 'scripts/orchestrate/wait-verify.mjs'), 'utf8');
  const sf = ts.createSourceFile('wait-verify.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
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
  const verifySpawnFunctions = new Set<string>();
  let waitSpawns = 0;
  let verifySpawns = 0;
  const visit = (node: ts.Node, functions: string[]): void => {
    let names = functions;
    if (ts.isFunctionDeclaration(node) && node.name) names = [...functions, node.name.text];
    else if ((ts.isFunctionExpression(node) || ts.isArrowFunction(node)) && node.name) {
      names = [...functions, node.name.text];
    }
    if (ts.isCallExpression(node)) {
      let callee = '';
      if (ts.isIdentifier(node.expression)) callee = node.expression.text;
      else if (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.name)) {
        callee = node.expression.name.text;
      }
      if (callee === 'spawnToLog' || callee === 'defaultSpawnToLog') {
        const second = node.arguments[1];
        if (second && isWaitArg(second)) waitSpawns += 1;
        else {
          verifySpawns += 1;
          verifySpawnFunctions.add([...names].reverse()[0] ?? '<anonymous>');
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, names));
  };
  visit(sf, []);
  return { waitSpawns, verifySpawns, verifySpawnFunctions: verifySpawnFunctions.size };
}

function scopeCoversSetupSpec(scope: string[]): boolean {
  return scope.some(
    (pattern) =>
      pattern === 'tests/setup.ts' ||
      pattern === 'vitest.config.ts' ||
      pattern === 'tests/helpers' ||
      pattern === 'tests/helpers/' ||
      pattern.startsWith('tests/helpers/') ||
      pattern.includes('tests/helpers/**')
  );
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
    return {
      noTask: runWaitScenario('consistent-unit-related', false),
      consistent: runWaitScenario('consistent-unit-related', true),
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
  if (invariant === "J2'") return orchestrateDocObservation();
  if (invariant === 'J1-STATIC') return waitVerifySpawnSitesObservation();
  if (invariant === 'WORK-PLAN') return workPlanExampleObservation();
  if (invariant === 'WORK-PLAN-SCOPE') return workPlanScopeObservation();
  throw new Error(`unknown invariant ${invariant}`);
}

defineTableTest<unknown>({
  name: "I1〜I5, S9, J1', J2', J1 static and the work-plan example",
  axes: {
    invariant: {
      values: ['I1', 'I2', 'I3', 'I4', 'I5', 'S9', "J2'", 'J1-STATIC', 'WORK-PLAN', 'WORK-PLAN-SCOPE'],
      neutral: 'I1',
    },
  },
  oracle: invariantOracle,
  run: (row: TableRow) => runInvariant(row.invariant as string),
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

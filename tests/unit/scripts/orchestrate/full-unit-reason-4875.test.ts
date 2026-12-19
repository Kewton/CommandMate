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
import { afterEach, describe, expect, it } from 'vitest';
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
  type WaitObservation,
  contractOracle,
  incidentOracle,
  invariantOracle,
  waitOracle,
} from './full-unit-reason-4875.oracle';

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

interface WaitFixture {
  task: Record<string, unknown>;
  yamlPath: string | null;
  yamlText: string | null;
}

function waitFixture(state: string): WaitFixture {
  const baseScope = { allow: ['src/lib/a.ts'], deny: [] };
  const defaultPath = '.commandmate/tasks/issue-4875.yaml';
  let gates = ['lint', 'typecheck', 'unit-related'];
  let goal = GOAL_PLAIN;
  let contractPath: string | null = defaultPath;
  let yamlGates = gates;
  let yamlScope: { allow: string[]; deny: string[] } = baseScope;

  if (state === 'consistent-unit-goal-present') {
    gates = ['lint', 'typecheck', 'unit'];
    goal = GOAL_WITH_UNIT_LINE;
    yamlGates = gates;
  } else if (state === 'mismatch-gates-3923') {
    gates = ['lint', 'typecheck', 'unit'];
    yamlGates = ['lint', 'typecheck', 'unit-related'];
  } else if (state === 'mismatch-scope') {
    yamlScope = { allow: ['src/lib/b.ts'], deny: [] };
  } else if (state === 'unit-goal-missing') {
    gates = ['lint', 'typecheck', 'unit'];
    yamlGates = gates;
  } else if (state === 'unreadable-contract') {
    contractPath = '.commandmate/tasks/missing-4875.yaml';
  } else if (state === 'not-yaml-contract') {
    contractPath = '.commandmate/tasks/broken-4875.yaml';
  } else if (state === 'no-contract-path') {
    contractPath = null;
  }

  let yamlText: string | null = null;
  if (state === 'not-yaml-contract') {
    yamlText = 'not: [yaml\n';
  } else if (state !== 'unreadable-contract' && contractPath !== null) {
    yamlText = JSON.stringify({
      version: 1,
      title: 'Issue #4875: t',
      goal,
      scope: yamlScope,
      verify: { gates: yamlGates },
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
      scope: baseScope,
      verify: { gates, gateDefinitions: [] },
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
  };
}

function runWaitScenario(state: string, withTask: boolean): WaitObservation {
  const dir = tempDir('cm-full-unit-4875-');
  const worktree = path.join(dir, 'wt');
  const runDir = path.join(dir, 'runs');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(worktree, '.commandmate', 'tasks'), { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const fixture = waitFixture(state);
  if (fixture.yamlPath !== null && fixture.yamlText !== null) {
    const file = path.join(worktree, fixture.yamlPath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, fixture.yamlText);
  }

  const errors: string[] = [];
  const spawned: string[][] = [];
  const taskShowArgs: string[][] = [];
  const task = fixture.task;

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
      if (args[0] === 'task' && args[1] === 'list') return ok(JSON.stringify([task]));
      if (args[0] === 'task' && args[1] === 'show') {
        taskShowArgs.push(args);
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
      ],
      neutral: 'consistent-unit-related',
      alike: [
        {
          value: 'consistent-unit-goal-present',
          reason: 'positive control: a unit task with the reason line passes as a unit-related task does',
        },
      ],
    },
    call: { values: ['with-task', 'without-task'], neutral: 'with-task' },
  },
  oracle: waitOracle,
  run: (row: TableRow) => runWaitScenario(row.taskState as string, row.call === 'with-task'),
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
  throw new Error(`unknown invariant ${invariant}`);
}

defineTableTest<unknown>({
  name: 'I1〜I5 and S9 invariants',
  axes: {
    invariant: { values: ['I1', 'I2', 'I3', 'I4', 'I5', 'S9'], neutral: 'I1' },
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

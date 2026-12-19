/**
 * Reference reading of Issue #4875 (full-unit reason and task/file contract
 * agreement before verify). Written from the specification, importing nothing
 * from scripts/ or src/:
 *
 * - contract generation (S1〜S5): gates × unitReason × scope;
 * - the three incident configs / controls (run 3922・3933・3923's fixed config);
 * - wait-verify before verify (S6〜S8): the task fixture × `--task`;
 * - the invariants I1〜I5 and the docs lines (S9).
 */

export interface ContractObservation {
  exit: number;
  problems: string[];
  unitLines: string[];
  decisionLines: string[];
  gateDefinitions: Array<Record<string, unknown>>;
}

export interface WaitObservation {
  exit: number;
  errors: string[];
  spawned: string[][];
  taskShowArgs: string[][];
  verifyTaskArg: string | null;
}

export const UNIT_REASON_REQUIRED =
  'unitReason: gates includes "unit" needs unitReason { kind: setup | rename | shared-meaning, why: "<1 文>" } — 全体の unit は手元で 50〜90 分超（ci-merge.md 6-1-1）。既定は unit-related、全体は CI の Unit Tests が見る';
const UNIT_REASON_MAPPING = 'unitReason: must be a mapping { kind, why }';
const unitReasonKind = (got: unknown) =>
  `unitReason.kind: must be one of setup / rename / shared-meaning (got ${got})`;
const UNIT_REASON_WHY = 'unitReason.why: the reason must be a non-empty string';
const UNIT_REASON_WHY_SINGLE_LINE = 'unitReason.why: the reason must be a single line';
const UNIT_REASON_UNKNOWN_KEY = 'unitReason.extra: unknown key (kind / why)';
const UNIT_REASON_SETUP_SCOPE =
  'unitReason.kind: "setup" needs the scope to include tests/setup.ts, tests/helpers/** or vitest.config.ts (ci-merge.md 6-1-1)';

export const UNIT_RELATED_DEF = {
  id: 'unit-related',
  command: 'node scripts/run-related-unit-tests.mjs --base origin/develop',
  timeoutSec: 5400,
  mutex: 'cpu.heavy',
};

const WHY = {
  setup: 'テストの共通設定を変える',
  rename: '広い rename で import の関係が変わる',
  'shared-meaning': '共有の型の意味を変える',
} as const;
type ReasonKind = keyof typeof WHY;

const unitLine = (kind: ReasonKind, why: string) => `- 【全体の unit】${kind}: ${why}（ci-merge.md 6-1-1）`;

function contractObservation(gates: string, reason: string, scope: string): ContractObservation {
  const gatesList =
    gates === 'default'
      ? ['lint', 'typecheck', 'unit-related']
      : gates === 'unit'
        ? ['lint', 'typecheck', 'unit']
        : ['lint', 'typecheck'];
  const problems: string[] = [];
  let parsed: { kind: ReasonKind; why: string } | null = null;

  if (reason === 'setup' || reason === 'rename' || reason === 'shared-meaning') {
    parsed = { kind: reason, why: WHY[reason] };
  } else if (reason === 'blank-why') {
    problems.push(UNIT_REASON_WHY);
  } else if (reason === 'bad-kind') {
    problems.push(unitReasonKind('other'));
  } else if (reason === 'not-mapping') {
    problems.push(UNIT_REASON_MAPPING);
  }

  const hasUnit = gates === 'unit';
  if (hasUnit && reason === 'none') problems.push(UNIT_REASON_REQUIRED);
  if (reason !== 'none' && !hasUnit) {
    problems.push(`unitReason: gates must include "unit" (got ${gatesList.join(', ')})`);
  }
  if (hasUnit && reason === 'setup') {
    const covered =
      scope === 'tests-setup' ||
      scope === 'helpers-glob' ||
      scope === 'helpers-path' ||
      scope === 'vitest-config';
    if (!covered) problems.push(UNIT_REASON_SETUP_SCOPE);
  }

  if (problems.length > 0) {
    return { exit: 1, problems, unitLines: [], decisionLines: [], gateDefinitions: [] };
  }
  const unitLines = parsed ? [unitLine(parsed.kind, parsed.why)] : [];
  return {
    exit: 0,
    problems: [],
    unitLines,
    decisionLines: unitLines,
    gateDefinitions: gates === 'default' ? [{ ...UNIT_RELATED_DEF }] : [],
  };
}

/** S1〜S5 over gates × reason × scope. */
export function contractOracle(row: Record<string, unknown>): ContractObservation {
  return contractObservation(row.gates as string, row.reason as string, row.scope as string);
}

/** S1〜S5 edge cases from the review dispositions (#5, #6, #9, #12, #13). */
export function edgeContractOracle(row: Record<string, unknown>): ContractObservation {
  const fail = (problems: string[]): ContractObservation => ({
    exit: 1,
    problems,
    unitLines: [],
    decisionLines: [],
    gateDefinitions: [],
  });
  const pass = (line: string): ContractObservation => ({
    exit: 0,
    problems: [],
    unitLines: [line],
    decisionLines: [line],
    gateDefinitions: [],
  });
  switch (row.edge as string) {
    case 'newline-why':
      return fail([UNIT_REASON_WHY_SINGLE_LINE]);
    case 'kind-object':
      return fail([unitReasonKind('object')]);
    case 'why-number':
    case 'why-undefined':
      return fail([UNIT_REASON_WHY]);
    case 'unknown-key':
      return fail([UNIT_REASON_UNKNOWN_KEY]);
    case 'trimmed-why':
      return pass(unitLine('rename', '理由'));
    case 'brace-setup':
    case 'globstar-setup':
    case 'globstar-mock-api':
    case 'helper-direct-mock-api':
      return pass(unitLine('setup', 'テストの共通設定を変える'));
    case 'unit-scope-near-miss':
    case 'helpers-old-near-miss':
    case 'setup-test-near-miss':
      return fail([UNIT_REASON_SETUP_SCOPE]);
    default:
      throw new Error(`unknown edge ${String(row.edge)}`);
  }
}

/**
 * The incident configs (run 3922・3933 and run 3923's fixed unit-related config).
 * #15: these are models of the gates and scope, not copies of tasks.contract_json;
 * L2 checked the comparison against the real tasks 75ec73ad・ebd506dd・0ef09042.
 */
export function incidentOracle(row: Record<string, unknown>): ContractObservation {
  const incident = row.incident as string;
  if (incident === 'run-3922') return contractObservation('unit', 'none', 'scripts');
  if (incident === 'run-3933') return contractObservation('unit', 'none', 'scripts');
  return contractObservation('default', 'none', 'scripts');
}

// ----------------------------------------------------------------------------- wait-verify

export const WAIT_TASK_ID = 't-4875';
export const WAIT_ARGS = ['wait', 'wt-1', '--instance', 'claude', '--on-prompt', 'human', '--timeout', '10800'];
export const VERIFY_ARGS = ['verify', 'wt-1', '--task', WAIT_TASK_ID, '--instance', 'claude'];
export const TASK_SHOW_ARGS = ['task', 'show', WAIT_TASK_ID, '--json'];
export const CONTRACT_CHANGED_MESSAGE = '契約のファイルが task の作成の後に変わった。task を作り直して verify';
const UNIT_GOAL_MISSING_MESSAGE =
  'wait-verify: task t-4875: gates に unit があるが goal に「【全体の unit】」が無い。task を作り直して verify (ci-merge.md 6-1-1)';
const TASK_UNREADABLE_MESSAGE =
  'wait-verify: task t-4875: task show --json を再照会しても契約を読めない（失敗・JSON 不正・id 不一致）。task を作り直して verify';

export const waitNote = (path: string) =>
  `wait-verify: note: task t-4875: contractPath (${path}) を照らせない（無い・読めない・yaml でない）— 契約のファイルを比べずに verify する`;
const mismatchMessage = (detail: string) =>
  `wait-verify: task t-4875: ${CONTRACT_CHANGED_MESSAGE} (${detail})`;

function waitObservation(state: string, call: string): WaitObservation {
  if (call === 'without-task') {
    return {
      exit: 0,
      errors: [],
      spawned: [WAIT_ARGS, VERIFY_ARGS],
      taskShowArgs: [],
      verifyTaskArg: WAIT_TASK_ID,
    };
  }
  const mismatch = (detail: string): WaitObservation => ({
    exit: 2,
    errors: [mismatchMessage(detail)],
    spawned: [WAIT_ARGS],
    taskShowArgs: [TASK_SHOW_ARGS],
    verifyTaskArg: null,
  });
  const s7Stop = (): WaitObservation => ({
    exit: 2,
    errors: [UNIT_GOAL_MISSING_MESSAGE],
    spawned: [WAIT_ARGS],
    taskShowArgs: [TASK_SHOW_ARGS],
    verifyTaskArg: null,
  });
  if (state === 'mismatch-gates-3923') {
    return mismatch('verify.gates task=["lint","typecheck","unit"] file=["lint","typecheck","unit-related"]');
  }
  if (state === 'mismatch-scope' || state === 'symlink-worktree-absolute-mismatch') {
    return mismatch('scope task={"allow":["src/lib/a.ts"],"deny":[]} file={"allow":["src/lib/b.ts"],"deny":[]}');
  }
  if (state === 'mismatch-scope-trailing') {
    return mismatch('scope task={"allow":["src/lib/a.ts"],"deny":[]} file={"allow":["src/lib/a.ts "],"deny":[]}');
  }
  if (state === 'mismatch-gates-whitespace') {
    return mismatch('verify.gates task=["lint","typecheck","unit"] file=["lint","typecheck","unit "]');
  }
  if (state === 'mismatch-deny') {
    return mismatch(
      'scope task={"allow":["src/lib/a.ts"],"deny":[]} file={"allow":["src/lib/a.ts"],"deny":["src/lib/b.ts"]}'
    );
  }
  if (state === 'empty-gates-vs-omitted') {
    return mismatch('verify.gates task=[] file=null');
  }
  if (
    state === 'unit-goal-missing' ||
    state === 'omitted-gates-unit-missing' ||
    state === 'omitted-gates-task-unit-definition' ||
    state === 'goal-marker-only' ||
    state === 'goal-marker-quoted' ||
    state === 'goal-placeholder' ||
    state === 'goal-unknown-kind' ||
    state === 'goal-empty-why' ||
    state === 'goal-empty-why-suffixed' ||
    state === 'goal-why-placeholder'
  ) {
    return s7Stop();
  }
  if (
    state === 'unreadable-contract' ||
    state === 'not-yaml-contract' ||
    state === 'no-contract-path'
  ) {
    const path =
      state === 'unreadable-contract'
        ? '.commandmate/tasks/missing-4875.yaml'
        : state === 'not-yaml-contract'
          ? '.commandmate/tasks/broken-4875.yaml'
          : '-';
    return {
      exit: 0,
      errors: [waitNote(path)],
      spawned: [WAIT_ARGS, VERIFY_ARGS],
      taskShowArgs: [TASK_SHOW_ARGS],
      verifyTaskArg: WAIT_TASK_ID,
    };
  }
  if (state === 'symlink-contract-outside' || state === 'symlink-parent-outside') {
    return {
      exit: 0,
      errors: [waitNote('.commandmate/tasks/issue-4875.yaml')],
      spawned: [WAIT_ARGS, VERIFY_ARGS],
      taskShowArgs: [TASK_SHOW_ARGS],
      verifyTaskArg: WAIT_TASK_ID,
    };
  }
  if (state === 'unreadable-unit-goal-missing') {
    return {
      exit: 2,
      errors: [waitNote('.commandmate/tasks/missing-4875.yaml'), UNIT_GOAL_MISSING_MESSAGE],
      spawned: [WAIT_ARGS],
      taskShowArgs: [TASK_SHOW_ARGS],
      verifyTaskArg: null,
    };
  }
  if (state === 'task-show-fail' || state === 'task-show-bad-json' || state === 'task-show-id-mismatch') {
    // Three attempts, matching START_TASK_ATTEMPTS used for the task list.
    return {
      exit: 2,
      errors: [TASK_UNREADABLE_MESSAGE],
      spawned: [WAIT_ARGS],
      taskShowArgs: [TASK_SHOW_ARGS, TASK_SHOW_ARGS, TASK_SHOW_ARGS],
      verifyTaskArg: null,
    };
  }
  if (state === 'task-show-recovers') {
    return {
      exit: 0,
      errors: [],
      spawned: [WAIT_ARGS, VERIFY_ARGS],
      taskShowArgs: [TASK_SHOW_ARGS, TASK_SHOW_ARGS],
      verifyTaskArg: WAIT_TASK_ID,
    };
  }
  return {
    exit: 0,
    errors: [],
    spawned: [WAIT_ARGS, VERIFY_ARGS],
    taskShowArgs: [TASK_SHOW_ARGS],
    verifyTaskArg: WAIT_TASK_ID,
  };
}

/** S6〜S8 over the task state × `--task` presence. */
export function waitOracle(row: Record<string, unknown>): WaitObservation {
  return waitObservation(row.taskState as string, row.call as string);
}

/**
 * J1: every path that starts `verify --task` (initial, after the heavy wait,
 * 409 resend, mutex requeue, confirmCompletion re-verification) checks the same
 * comparison immediately before starting. A change leaves that turn's verify
 * unstarted (exit 2); a match shows one `task show` before the start.
 */
export function j1Oracle(row: Record<string, unknown>): WaitObservation {
  const path = row.path as string;
  const changed = row.outcome === 'changed';
  const mismatch = [mismatchMessage('scope task={"allow":["src/lib/a.ts"],"deny":[]} file={"allow":["src/lib/b.ts"],"deny":[]}')];
  if (path === 'initial' || path === 'after-heavy') {
    return changed
      ? {
          exit: 2,
          errors: mismatch,
          spawned: [WAIT_ARGS],
          taskShowArgs: [TASK_SHOW_ARGS],
          verifyTaskArg: null,
        }
      : {
          exit: 0,
          errors: [],
          spawned: [WAIT_ARGS, VERIFY_ARGS],
          taskShowArgs: [TASK_SHOW_ARGS],
          verifyTaskArg: WAIT_TASK_ID,
        };
  }
  if (path === 'after-409' || path === 'after-mutex' || path === 'after-reverify') {
    return changed
      ? {
          exit: 2,
          errors: mismatch,
          spawned: [WAIT_ARGS, VERIFY_ARGS],
          taskShowArgs: [TASK_SHOW_ARGS, TASK_SHOW_ARGS],
          verifyTaskArg: WAIT_TASK_ID,
        }
      : {
          exit: 0,
          errors: [],
          spawned: [WAIT_ARGS, VERIFY_ARGS, VERIFY_ARGS],
          taskShowArgs: [TASK_SHOW_ARGS, TASK_SHOW_ARGS],
          verifyTaskArg: WAIT_TASK_ID,
        };
  }
  throw new Error(`unknown J1 path ${path}`);
}

const J1_SCOPE_MISMATCH = 'scope task={"allow":["src/lib/a.ts"],"deny":[]} file={"allow":["src/lib/b.ts"],"deny":[]}';

/** r2-2: the contract file changes during the manifest taken just before the target start. */
export function j1ManifestOracle(row: Record<string, unknown>): WaitObservation {
  return j1Oracle({ path: row.path, outcome: 'changed' });
}

/** r2-7: the contract file changes during deps.sleep (backoff / busy / mutex wait). */
export function j1SleepOracle(row: Record<string, unknown>): WaitObservation {
  const path = row.path as string;
  const mismatch = [mismatchMessage(J1_SCOPE_MISMATCH)];
  if (path === 'after-mutex' || path === 'after-reverify') {
    return {
      exit: 2,
      errors: mismatch,
      spawned: [WAIT_ARGS, VERIFY_ARGS],
      taskShowArgs: [TASK_SHOW_ARGS, TASK_SHOW_ARGS, TASK_SHOW_ARGS],
      verifyTaskArg: WAIT_TASK_ID,
    };
  }
  return j1Oracle({ path, outcome: 'changed' });
}

export interface J1SequenceObservation {
  spawns: number;
  prefixes: string[][];
}

/** J1' (runtime): before every verify spawn the call column is task show → manifest → spawn. */
export function j1SequenceOracle(row: Record<string, unknown>): J1SequenceObservation {
  const path = row.path as string;
  const spawns = path === 'initial' || path === 'after-heavy' ? 1 : 2;
  return {
    spawns,
    prefixes: Array.from({ length: spawns }, () => ['task-show', 'manifest', 'spawn']),
  };
}

/** r2-1: task show at the start of the verify, independent of the opening task list. */
export function taskAcquisitionOracle(row: Record<string, unknown>): WaitObservation {
  const scenario = row.scenario as string;
  const mismatch = [mismatchMessage(J1_SCOPE_MISMATCH)];
  if (scenario === 'list-missing-mismatch') {
    return {
      exit: 2,
      errors: mismatch,
      spawned: [WAIT_ARGS],
      taskShowArgs: [TASK_SHOW_ARGS, TASK_SHOW_ARGS],
      verifyTaskArg: null,
    };
  }
  if (scenario === 'list-missing-match') {
    return {
      exit: 0,
      errors: [],
      spawned: [WAIT_ARGS, VERIFY_ARGS],
      taskShowArgs: [TASK_SHOW_ARGS, TASK_SHOW_ARGS],
      verifyTaskArg: WAIT_TASK_ID,
    };
  }
  if (scenario === 'contractless-always') {
    return {
      exit: 2,
      errors: [TASK_UNREADABLE_MESSAGE],
      spawned: [WAIT_ARGS],
      taskShowArgs: [TASK_SHOW_ARGS, TASK_SHOW_ARGS, TASK_SHOW_ARGS],
      verifyTaskArg: null,
    };
  }
  if (scenario === 'contractless-recovers') {
    return {
      exit: 0,
      errors: [],
      spawned: [WAIT_ARGS, VERIFY_ARGS],
      taskShowArgs: [TASK_SHOW_ARGS, TASK_SHOW_ARGS],
      verifyTaskArg: WAIT_TASK_ID,
    };
  }
  throw new Error(`unknown task acquisition scenario ${scenario}`);
}

// ----------------------------------------------------------------------------- invariants and docs

export const DOC_GENERATION_LINE =
  '- 契約の生成（`scripts/orchestrate/contract.mjs`）は、`gates` に `unit` を含むとき `unitReason: { kind: setup | rename | shared-meaning, why }` を求める。無ければ problems にして生成せず止める（`kind: setup` は scope に `tests/setup.ts`・`tests/helpers/**`（下の path 可）・`vitest.config.ts` のどれかが要る）。理由は goal の決定の節に「【全体の unit】<kind>: <why>（ci-merge.md 6-1-1）」の 1 行で残る';
export const DOC_WAIT_VERIFY_LINE =
  '- `wait-verify.mjs --task` は、verify の前に `task show --json` の task の契約と worktree の `contractPath` の yaml の `verify.gates`・`scope` を照らし、食い違えば verify を出さず exit 2 で「契約のファイルが task の作成の後に変わった。task を作り直して verify」と止める。task の `gates` に `unit` があり goal に「【全体の unit】」が無いときも止める（`contractPath` が無い・読めない・yaml でないときは注 1 行で照らさずに進む）';

/** I1〜I5 and S9, each row a full shape. */
export function invariantOracle(row: Record<string, unknown>): unknown {
  switch (row.invariant as string) {
    case 'I1':
      return {
        defaultSha: '9588bf7afb74ea8abcf7f950a63afc88180012cd6efe7c1597c1a7f0c175ef55',
        explicitUnitRelatedSha: '9588bf7afb74ea8abcf7f950a63afc88180012cd6efe7c1597c1a7f0c175ef55',
      };
    case 'I2':
      return {
        noTask: waitObservation('consistent-unit-related', 'without-task'),
        consistent: waitObservation('consistent-unit-related', 'with-task'),
      };
    case 'I3':
      return {
        verifyYamlSha: 'c63e60b0de5e4e99900d4094600cafa059033bcb49b6b56db7bc2009670bfbcd',
        workflowsSha: '5d2fbc42c3db7335baf6d10c5af09dfa68263a2c26f26c38707fd8ca79273ca6',
        gateDefinitions: [{ ...UNIT_RELATED_DEF }],
      };
    case 'I4':
      return { problems: [UNIT_REASON_REQUIRED] };
    case 'I5':
      return { taskShowArgs: [TASK_SHOW_ARGS], verifyTaskArg: WAIT_TASK_ID };
    case 'S9':
      return { generationLines: [DOC_GENERATION_LINE], waitVerifyLines: [DOC_WAIT_VERIFY_LINE] };
    case 'J2':
      return { missing: [], unitReason: 'present', sixOneOne: 'present', size: '<=107974' };
    case "J2'":
      return {
        diffRange: 'last-sentence-only',
        forbidden: [],
        pointer: 'present',
        gates: 'present',
        unitReason: 'present',
        testAll: 'present',
        issue: 'present',
        size: '<=108000',
      };
    case 'J1-STATIC':
      return { waitSpawns: 1, verifySpawns: 1, verifySpawnFunctions: 1 };
    case 'WORK-PLAN':
      return {
        blocks: 1,
        parsed: true,
        version: 1,
        requireScopeClean: true,
        gates: ['lint', 'typecheck', 'unit'],
        scopeCoversSetup: true,
        unitLine: { kind: 'setup', why: 'nonempty' },
        criterion: 'present',
      };
    case 'WORK-PLAN-SCOPE':
      return { scopeAllow: ['tests/setup.ts'] };
    default:
      throw new Error(`unknown invariant ${String(row.invariant)}`);
  }
}

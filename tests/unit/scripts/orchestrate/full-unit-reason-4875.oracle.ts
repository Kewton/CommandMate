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
    case 'helper-direct-mock-api':
    case 'helpers-x-setup':
      return pass(unitLine('setup', 'テストの共通設定を変える'));
    case 'unit-scope-near-miss':
    case 'helpers-old-near-miss':
    case 'setup-test-near-miss':
    case 'globstar-setup':
    case 'globstar-mock-api':
    case 'helpers-trailing-slash-setup':
    case 'brace-setup':
    case 'brace-globstar-mock-api':
    case 'double-slash-mock-api':
    case 'star-brace-setup':
    case 'brace-dot-segments-setup':
    case 'dot-segment-setup':
    case 'helpers-double-slash-setup':
    case 'tests-setup-globstar-slash':
    case 'tests-setup-globstar':
    case 'helpers-star-setup':
    case 'helpers-globstar-slash':
    case 'helpers-globstar-child':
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

// ----------------------------------------------------------------------------- r3-1 / r3-3 / r3-7

const R3_START_TASK_RETRY_MS = 5000;
const R3_SHOW_ATTEMPTS: Record<string, number> = {
  ok: 1,
  'all-fail': 3,
  'all-contractless': 3,
  recovers: 2,
  'recovers-3rd': 3,
  'contractless-then-ok': 2,
  mixed: 3,
};
const R3_START_SHOWS: Record<string, number> = {
  'listed-contract': 0,
  'listed-contractless': 0,
  'unlisted-show-ok': 1,
  'unlisted-show-fail': 1,
  'unlisted-show-contractless': 1,
  'unreadable-then-listed-contract': 0,
  'unreadable-then-listed-contractless': 0,
  'unreadable-then-unlisted-show-fail': 1,
};
const R3_OPENING_LIST: Record<
  string,
  { readable: boolean; contract: boolean | null; initialCalls: number }
> = {
  'listed-contract': { readable: true, contract: true, initialCalls: 1 },
  'listed-contractless': { readable: true, contract: false, initialCalls: 1 },
  'unlisted-show-ok': { readable: true, contract: null, initialCalls: 1 },
  'unlisted-show-fail': { readable: true, contract: null, initialCalls: 1 },
  'unlisted-show-contractless': { readable: true, contract: null, initialCalls: 1 },
  'unreadable-then-listed-contract': { readable: false, contract: true, initialCalls: 3 },
  'unreadable-then-listed-contractless': { readable: false, contract: false, initialCalls: 3 },
  'unreadable-then-unlisted-show-fail': { readable: false, contract: null, initialCalls: 3 },
};

const r3OpeningList = (baseline: string) => {
  const info = R3_OPENING_LIST[baseline];
  if (!info) throw new Error(`unknown r3 baseline ${baseline}`);
  return info;
};
const R3_GATE_MISMATCH_MESSAGE = mismatchMessage(
  'verify.gates task=["lint","typecheck","unit-related"] file=["lint","typecheck","unit"]'
);
const R3_OBJECT_MISMATCH_MESSAGE = mismatchMessage(
  'verify.gates task=null file=["lint","typecheck","unit-related"]'
);

export interface R3ProductObservation {
  exit: number;
  errors: string[];
  verifySpawns: number;
  verifyManifest: boolean;
  startTaskShowArgs: string[][];
  beforeTaskShowArgs: string[][];
  beforeTaskShowSleeps: number[];
  listCalls: number;
  startListReadable: boolean;
  startListContract: boolean | null;
}

const r3ShowArgs = (count: number): string[][] =>
  Array.from({ length: count }, () => [...TASK_SHOW_ARGS]);
const r3RetrySleeps = (showCount: number): number[] =>
  Array.from({ length: showCount - 1 }, () => R3_START_TASK_RETRY_MS);

/**
 * r3-1 full product: baseline state × the task-show column right before the
 * start × gate mismatch. J1'-r3 fixes the result by the show column and the
 * mismatch only; the baseline state contributes its opening task-show count.
 */
export function r3ProductOracle(row: Record<string, unknown>): R3ProductObservation {
  const baseline = row.baseline as string;
  const show = row.show as string;
  const mismatch = row.mismatch as string;
  if (!(baseline in R3_START_SHOWS)) throw new Error(`unknown r3 baseline ${baseline}`);
  if (!(show in R3_SHOW_ATTEMPTS)) throw new Error(`unknown r3 show column ${show}`);
  if (mismatch !== 'match' && mismatch !== 'gates-mismatch') {
    throw new Error(`unknown r3 mismatch ${mismatch}`);
  }
  const attempts = R3_SHOW_ATTEMPTS[show];
  const opening = r3OpeningList(baseline);
  const unreadable = show === 'all-fail' || show === 'all-contractless' || show === 'mixed';
  const differs = mismatch === 'gates-mismatch';
  const common = {
    startTaskShowArgs: r3ShowArgs(R3_START_SHOWS[baseline]),
    beforeTaskShowArgs: r3ShowArgs(attempts),
    beforeTaskShowSleeps: r3RetrySleeps(attempts),
    listCalls: opening.initialCalls,
    startListReadable: opening.readable,
    startListContract: opening.contract,
  };
  if (unreadable) {
    return {
      exit: 2,
      errors: [TASK_UNREADABLE_MESSAGE],
      verifySpawns: 0,
      verifyManifest: false,
      ...common,
    };
  }
  return {
    exit: differs ? 2 : 0,
    errors: differs ? [R3_GATE_MISMATCH_MESSAGE] : [],
    verifySpawns: differs ? 0 : 1,
    verifyManifest: true,
    ...common,
  };
}

/** r3-1 G7: one response shape repeated for every task show × two baseline states. */
export function r3ShapeOracle(row: Record<string, unknown>): R3ProductObservation {
  const baseline = row.baseline as string;
  const shape = row.shape as string;
  if (baseline !== 'listed-contract' && baseline !== 'unlisted-show-fail') {
    throw new Error(`unknown r3 shape baseline ${baseline}`);
  }
  const shapes = [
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
  if (!shapes.includes(shape)) throw new Error(`unknown r3 shape ${shape}`);
  const startShows = baseline === 'listed-contract' ? 0 : 1;
  const opening = r3OpeningList(baseline);
  const object = shape === 'contract-object';
  const attempts = object ? 1 : 3;
  return {
    exit: 2,
    errors: object ? [R3_OBJECT_MISMATCH_MESSAGE] : [TASK_UNREADABLE_MESSAGE],
    verifySpawns: 0,
    verifyManifest: object,
    startTaskShowArgs: r3ShowArgs(startShows),
    beforeTaskShowArgs: r3ShowArgs(attempts),
    beforeTaskShowSleeps: r3RetrySleeps(attempts),
    listCalls: opening.initialCalls,
    startListReadable: opening.readable,
    startListContract: opening.contract,
  };
}

/** r3-1 G5: the task-show response at the second start, on the three later-start paths. */
export function r3LaterStartOracle(row: Record<string, unknown>): WaitObservation {
  const secondShow = row.secondShow as string;
  if (secondShow === 'all-fail' || secondShow === 'all-contractless') {
    return {
      exit: 2,
      errors: [TASK_UNREADABLE_MESSAGE],
      spawned: [WAIT_ARGS, VERIFY_ARGS],
      taskShowArgs: r3ShowArgs(4),
      verifyTaskArg: WAIT_TASK_ID,
    };
  }
  if (secondShow === 'ok') {
    return {
      exit: 0,
      errors: [],
      spawned: [WAIT_ARGS, VERIFY_ARGS, VERIFY_ARGS],
      taskShowArgs: r3ShowArgs(2),
      verifyTaskArg: WAIT_TASK_ID,
    };
  }
  throw new Error(`unknown r3 second show ${secondShow}`);
}

export interface WhyAgreementObservation {
  generation: 'pass' | 'fail';
  s7: 'pass' | 'fail';
  namedSeparator: string | null;
}

const R3_WHY_VERDICTS: Record<
  string,
  { generation: 'pass' | 'fail'; s7: 'pass' | 'fail'; namedSeparator: string | null }
> = {
  '<why>': { generation: 'fail', s7: 'fail', namedSeparator: null },
  '<a> <b>': { generation: 'fail', s7: 'fail', namedSeparator: null },
  '<why><why>': { generation: 'fail', s7: 'fail', namedSeparator: null },
  '（）': { generation: 'fail', s7: 'fail', namedSeparator: null },
  '（ci-merge.md 6-1-1）': { generation: 'fail', s7: 'fail', namedSeparator: null },
  '（ci-merge.md\u30006-1-1）': { generation: 'fail', s7: 'fail', namedSeparator: null },
  '（ci-merge.md 6-1-1「テスト全体と unit-related の分け方」）': {
    generation: 'fail',
    s7: 'fail',
    namedSeparator: null,
  },
  '\u3000テストの共通設定を変える': { generation: 'pass', s7: 'pass', namedSeparator: null },
  'テストの共通設定を変える': { generation: 'pass', s7: 'pass', namedSeparator: null },
  '\u2028旧名の参照を確認する': { generation: 'fail', s7: 'fail', namedSeparator: 'U+2028' },
  '旧名の参照を確認する\u2028': { generation: 'fail', s7: 'fail', namedSeparator: 'U+2028' },
  '\u2029旧名の参照を確認する': { generation: 'fail', s7: 'fail', namedSeparator: 'U+2029' },
  '旧名の参照を確認する\u2029': { generation: 'fail', s7: 'fail', namedSeparator: 'U+2029' },
  '「ci-merge.md\u30006-1-1」': { generation: 'fail', s7: 'fail', namedSeparator: null },
  '『ci-merge.md 6-1-1』': { generation: 'fail', s7: 'fail', namedSeparator: null },
  '"ci-merge.md 6-1-1"': { generation: 'fail', s7: 'fail', namedSeparator: null },
  '「実文」（ci-merge.md 6-1-1）': { generation: 'pass', s7: 'pass', namedSeparator: null },
};

/** r5-1: each why input has its own written verdict for generation and S7. */
export function whyAgreementOracle(row: Record<string, unknown>): WhyAgreementObservation {
  const why = row.why as string;
  const verdict = R3_WHY_VERDICTS[why];
  if (!verdict) throw new Error(`unknown why input ${JSON.stringify(why)}`);
  return { ...verdict };
}

export interface W2WhyLineObservation {
  generation: 'pass' | 'fail';
  namedSeparator: string | null;
  s7Exit: number;
  s7VerifySpawns: number;
}

/** r6-1 / W2: a hand-written goal line ending with a separator stops S7 without verify, and generation names it. */
export function w2WhyLineOracle(row: Record<string, unknown>): W2WhyLineObservation {
  const ending = row.ending as string;
  if (ending === 'U+2028' || ending === 'U+2029') {
    return { generation: 'fail', namedSeparator: ending, s7Exit: 2, s7VerifySpawns: 0 };
  }
  if (ending === 'none') {
    return { generation: 'pass', namedSeparator: null, s7Exit: 0, s7VerifySpawns: 1 };
  }
  throw new Error(`unknown W2 why ending ${ending}`);
}

export interface WhyLineSeparatorObservation {
  generation: 'pass' | 'fail';
  namedSeparator: string | null;
}

/** r4-2 / r7c: a why containing U+2028, U+2029 or U+0085 is a generation problem naming the separator. */
export function whyLineSeparatorOracle(row: Record<string, unknown>): WhyLineSeparatorObservation {
  const separator = row.separator as string;
  if (!['U+2028', 'U+2029', 'U+0085'].includes(separator)) {
    throw new Error(`unknown line separator ${separator}`);
  }
  return { generation: 'fail', namedSeparator: separator };
}

export const J0_CLASSIFICATION = {
  '--run-dir': { kind: '甲', emptyNow: 'error', blankNow: 'pass', destination: '記録・ログの置き場', reason: '空白の置き場に記録が行き、既存の記録（inheritedBoundary・前の verify）が読めない' },
  '--issues': { kind: '甲', emptyNow: 'error', blankNow: 'pass', destination: '記録の鍵', reason: '同上（鍵が変わる）' },
  '--issue': { kind: '甲', emptyNow: 'error', blankNow: 'pass', destination: '記録の鍵・ログ名', reason: '同上' },
  '--wt': { kind: '甲', emptyNow: 'error', blankNow: 'pass', destination: 'task list・capture・verify の宛先', reason: '照会が落ち querySafely が null → 新しい task の確かめを飛ばす' },
  '--worktree': { kind: '甲', emptyNow: 'error', blankNow: 'pass', destination: 'cwd・contractPath の基準', reason: '契約のファイルの照合の基準が変わる' },
  '--instance': { kind: '甲', emptyNow: 'error', blankNow: 'pass', destination: 'wait・verify の --instance', reason: '宛先と帰属が変わる' },
  '--task': { kind: '甲', emptyNow: 'pass', blankNow: 'pass', destination: '照合・verify --task', reason: "'' で照合の分岐が偽になる（codex r4 P1）" },
  '--cli': { kind: '甲', emptyNow: 'pass', blankNow: 'pass', destination: '全ての照会・spawn のコマンド', reason: '既定（commandmatedev）を空で上書き。照会が全部落ち querySafely の確かめを飛ばす' },
  '--timeout': { kind: '甲', emptyNow: 'error', blankNow: 'error', destination: '—', reason: '今も止まる（表で固定するだけ）' },
  '--signal-timeout': { kind: '甲', emptyNow: 'error', blankNow: 'error', destination: '—', reason: '同上' },
  '--mutex-retries': { kind: '甲', emptyNow: 'error', blankNow: 'error', destination: '—', reason: '同上' },
  '--signal-since': { kind: '甲', emptyNow: 'error', blankNow: 'error', destination: '—', reason: '同上' },
  '--model': { kind: '乙', emptyNow: 'pass', blankNow: 'pass', destination: '記録の model の欄だけ（:1705）', reason: "判定・照合に関わらない。'' は「既定のモデル」として通る（orchestrate.md:795・870 の tasks.tsv の空の列）" },
  '--log': { kind: '乙', emptyNow: 'pass', blankNow: 'pass', destination: '`o.log ? claimLog : allocateLog`（:1521）', reason: "'' は「既定のログ名」の意味で通る" },
  '--item': { kind: '乙', emptyNow: 'pass', blankNow: 'error', destination: 'ログ名・記録の item', reason: "'' は「作業項目なし（Issue が作業項目）」の意味で通る。' ' は今も止まる" },
} as const;

export type J0Flag = keyof typeof J0_CLASSIFICATION;

export interface J0Observation {
  parseError: boolean;
  exit: number;
  taskShow: boolean;
  wait: boolean;
  verify: boolean;
}

export interface J0KouObservation extends J0Observation {
  errorMessage: string | null;
}

export function j0KouOracle(row: Record<string, unknown>): J0KouObservation {
  const flag = row.flag as string;
  const entry = J0_CLASSIFICATION[flag as J0Flag];
  if (!entry || entry.kind !== '甲') throw new Error(`unknown J0 甲 flag ${flag}`);
  return {
    parseError: true,
    exit: 2,
    taskShow: false,
    wait: false,
    verify: false,
    errorMessage: `${flag} requires a non-empty value`,
  };
}

export function j0OtsuOracle(row: Record<string, unknown>): J0Observation {
  const flag = row.flag as string;
  const value = row.value as string;
  if (value !== '' && value !== ' ') throw new Error(`unknown J0 乙 value ${JSON.stringify(value)}`);
  const entry = J0_CLASSIFICATION[flag as J0Flag];
  if (!entry || entry.kind !== '乙') throw new Error(`unknown J0 乙 flag ${flag}`);
  const now = value === '' ? entry.emptyNow : entry.blankNow;
  if (now === 'error') {
    return { parseError: true, exit: 2, taskShow: false, wait: false, verify: false };
  }
  return { parseError: false, exit: 0, taskShow: true, wait: true, verify: true };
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
        defaultSha: 'fbb36e7b30c93f4d4c01aede4e4f03f91ffd4041924dbbdeb9548c0b227cfe21',
        explicitUnitRelatedSha: 'fbb36e7b30c93f4d4c01aede4e4f03f91ffd4041924dbbdeb9548c0b227cfe21',
      };
    case 'I2':
      return {
        noTask: waitObservation('consistent-unit-related', 'without-task'),
        consistent: waitObservation('consistent-unit-related', 'with-task'),
        noTaskCheckNote: 'present',
      };
    case 'I3':
      return {
        verifyYamlSha: 'd4dab05e60073818b6804c612050fb5017437e4fdf8f4f55e9197b46f2438483',
        workflowsSha: 'b5894cc2931c2088b4a21cac59e5477b74ec0267e015930a4945634099e9c946',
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
    case "J2''":
      return {
        diffRange: 'last-sentence-only',
        lastSentence:
          'テスト全体が必要な Issue（条件は ci-merge.md 6-1-1「テスト全体と unit-related の分け方」）では\n' +
          '  `gates: [lint, typecheck, unit]` と `unitReason` にする（#2639）。',
        size: '<=108000',
      };
    case 'J1-STATIC':
      return {
        calls: [
          'run@disableAutoYes',
          'run@git',
          'run@querySafely',
          'run@readJson',
          'run@signalSeen',
          'run@staleCheckoutWarning',
          'run@staleCheckoutWarning',
          'spawn@defaultSpawnToLog',
          'spawnSync@defaultRun',
          'spawnSync@defaultSpawnToLog',
          'spawnSync@stopWatched',
          'spawnToLog@main',
          'spawnToLog@runVerifyOnce',
        ],
        verifyEntries: ['spawnToLog@runVerifyOnce'],
        waitEntries: ['spawnToLog@main'],
      };
    case 'J0-STATIC':
      return {
        guards: [
          { callee: 'readTaskForCheck', form: 'strict-undefined' },
          { callee: 'taskContractProblem', form: 'strict-undefined' },
        ],
        otsuInGuards: [],
      };
    case 'W-STATIC':
      return {
        contractCallsJudgeUnitReasonBody: true,
        s7CallsJudgeUnitReasonBody: true,
        contractWhyRegexes: 0,
        s7WhyRegexes: 0,
        hasSharedFunction: true,
        bodyFunctions: ['goalHasUnitReason', 'judgeUnitReasonBody'],
        oldNameInScripts: [],
      };
    case 'R-STATIC':
      return { judgeCalls: 2, badUses: [] };
    case 'W2-STATIC':
      return { found: true, trimCalls: 0 };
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

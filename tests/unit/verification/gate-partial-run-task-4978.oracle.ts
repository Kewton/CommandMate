/**
 * The reference reading of #4978: which verification runs may move the task they belong to.
 *
 * It does not import src/. The rows are written out from the design (v2.1):
 *
 *   - I1: a run that does not contain everything its contract asks for sends the task no event at
 *     all, whatever it ended as. The task row and its `task_events` stay as they were.
 *   - I2: a run that does contain it all sends the same events, in the same order, as before #4978.
 *   - I3/I4: the run record (attribution, gate rows, verdict) and the failure notification do not
 *     depend on that distinction.
 *   - A run nobody narrowed always contains it all. A narrowed run that could not resolve its
 *     selection (no config, an unknown name) is never said to contain it all.
 *   - With `verify.gates` in the contract, "all" is that list, built-ins named in it included even
 *     when their `success.*` flag is off. Without it, "all" is every declared gate plus the
 *     built-ins a flag requires; the work-evidence and scope an un-narrowed run adds by default are
 *     not part of it.
 */
import type { AxisSpec, TableRow } from '@tests/helpers/table-test';

export type BeforeStatus = 'running' | 'waiting_input' | 'failed' | 'not_started' | 'succeeded' | 'cancelled';
type RunVerdict = 'passed' | 'failed' | 'not_started' | 'cancelled' | 'error';

/** What one run left behind. `untouched` means every column of the task row is byte-for-byte as it was. */
export interface RunObservation {
  run: { status: string; task: 'this-task' | 'other' | 'none'; gates: string[] };
  /** One entry per call of the failure notifier: the task and the status it was told. */
  push: string[];
  task: 'untouched' | { status: string; lastRun: string; startedAt: string; updatedAt: string; finishedAt: string };
  /** `<event> <from>><to> <run>` for every event added to the log. */
  events: string[];
}

/** The task event that closes a run of each verdict, and where it leaves the task. */
const CLOSING: Record<RunVerdict, { event: string; to: string }> = {
  passed: { event: 'verify_passed', to: 'succeeded' },
  failed: { event: 'verify_failed', to: 'failed' },
  not_started: { event: 'verify_not_started', to: 'not_started' },
  cancelled: { event: 'cancel', to: 'cancelled' },
  error: { event: 'verify_failed', to: 'failed' },
};

function observation(before: BeforeStatus, verdict: RunVerdict, gates: string[], containsAll: boolean): RunObservation {
  const run: RunObservation['run'] = { status: verdict, task: 'this-task', gates };
  const push = [`this-task ${verdict}`];
  if (!containsAll) return { run, push, task: 'untouched', events: [] };

  const { event, to } = CLOSING[verdict];
  if (before === 'succeeded' || before === 'cancelled') {
    // Closed for good: both events are refused, and the refusals are on the record.
    return {
      run,
      push,
      task: 'untouched',
      events: [`verify_started ${before}>refused this-run`, `${event} ${before}>refused this-run`],
    };
  }
  return {
    run,
    push,
    task: { status: to, lastRun: 'this-run', startedAt: 'kept', updatedAt: 'stamped', finishedAt: 'stamped' },
    events: [`verify_started ${before}>verifying this-run`, `${event} verifying>${to} this-run`],
  };
}

// ---------------------------------------------------------------------------------------------
// Table 1: selection x end x status before x how the run found its task
// verify.yaml declares a, b, c. The contract asks for a and b (flags at their defaults: true).
// ---------------------------------------------------------------------------------------------

export const SELECTIONS: Record<string, string[] | undefined> = {
  none: undefined,
  narrow: ['a'],
  all: ['a', 'b'],
  'all+extra': ['a', 'b', 'c'],
  'all-reordered': ['b', 'a'],
};

export const UNKNOWN_GATE_ID = 'no-such-gate';

export const TABLE1_AXES: Record<string, AxisSpec> = {
  selection: { values: Object.keys(SELECTIONS), neutral: 'none' },
  end: {
    values: ['passed', 'failed', 'not_started', 'cancelled', 'error', 'unknown-id', 'no-config'],
    neutral: 'passed',
  },
  before: { values: ['running', 'waiting_input', 'failed', 'not_started'], neutral: 'running' },
  route: {
    values: ['named-task', 'discovered-task'],
    neutral: 'named-task',
    alike: [{ value: 'discovered-task', reason: 'both ways reach the same contract (wait --require-work names it, the web pane does not)' }],
  },
};

export const TABLE1_ROWS = { total: 280, excluded: 8, kept: 272 };

export function isTable1Excluded(row: TableRow): boolean {
  return row.end === 'unknown-id' && row.selection === 'none';
}

/** Gate rows per selection, in execution order: [work-evidence, scope, then the declared ones]. */
const TABLE1_GATES: Record<string, string[]> = {
  none: ['a', 'b'],
  narrow: ['a'],
  all: ['a', 'b'],
  'all+extra': ['a', 'b', 'c'],
  'all-reordered': ['a', 'b'],
};

export function expectedTable1(row: TableRow): RunObservation {
  const selection = String(row.selection);
  const before = row.before as BeforeStatus;
  const gates = TABLE1_GATES[selection];
  const [first, ...rest] = gates;
  const all = (status: string): string[] => gates.map((id) => `${id}:${status}`);
  const containsAll = selection !== 'narrow';

  switch (row.end) {
    case 'passed':
      return observation(before, 'passed', ['work-evidence:passed', 'scope:passed', ...all('passed')], containsAll);
    case 'failed':
      return observation(
        before,
        'failed',
        ['work-evidence:passed', 'scope:passed', `${first}:failed`, ...rest.map((id) => `${id}:passed`)],
        containsAll
      );
    case 'not_started':
      return observation(before, 'not_started', ['work-evidence:failed', 'scope:skipped', ...all('skipped')], containsAll);
    case 'cancelled':
      return observation(before, 'cancelled', ['work-evidence:passed', 'scope:passed', ...all('skipped')], containsAll);
    case 'error':
      return observation(before, 'error', ['work-evidence:error', 'scope:skipped', ...all('skipped')], containsAll);
    case 'unknown-id':
      // Somebody named gates and the selection could not be made: never "all".
      return observation(before, 'error', ['config:error'], false);
    case 'no-config':
      return observation(before, 'error', ['config:error'], selection === 'none');
    default:
      throw new Error(`unknown end ${String(row.end)}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Table 2a: no `verify.gates` in the contract. verify.yaml declares a, b. Everything that runs passes.
// ---------------------------------------------------------------------------------------------

export const NO_LIST_NAMED: Record<string, string[] | undefined> = {
  none: undefined,
  declared: ['a', 'b'],
  'declared+builtins': ['work-evidence', 'scope', 'a', 'b'],
  part: ['a'],
  'builtins-only': ['work-evidence', 'scope'],
};

export const TABLE2A_AXES: Record<string, AxisSpec> = {
  named: { values: Object.keys(NO_LIST_NAMED), neutral: 'none' },
  requireWorkEvidence: { values: [true, false], neutral: true },
  requireScopeClean: { values: [true, false], neutral: true },
  envClean: {
    values: ['off', 'verify.yaml', 'contract'],
    neutral: 'off',
  },
};

export const TABLE2A_ROWS = 60;

export function expectedTable2a(row: TableRow): RunObservation {
  const named = NO_LIST_NAMED[String(row.named)];
  const gates: string[] = [];
  let verdict: RunVerdict = 'passed';
  if (!named || row.requireWorkEvidence || named.includes('work-evidence')) gates.push('work-evidence:passed');
  if (row.requireScopeClean) gates.push('scope:passed');
  else if (!named) gates.push('scope:skipped');
  else if (named.includes('scope')) {
    // Asked for by name and declined: no verdict.
    gates.push('scope:skipped');
    verdict = 'error';
  }
  if (row.envClean !== 'off') gates.push('env-clean:passed');
  for (const id of ['a', 'b']) if (!named || named.includes(id)) gates.push(`${id}:passed`);
  const containsAll = row.named === 'none' || row.named === 'declared' || row.named === 'declared+builtins';
  return observation('running', verdict, gates, containsAll);
}

// ---------------------------------------------------------------------------------------------
// Table 2b: the contract lists `a` and one built-in by name. Only that built-in's flag varies.
// ---------------------------------------------------------------------------------------------

export const TABLE2B_AXES: Record<string, AxisSpec> = {
  listed: { values: ['work-evidence', 'scope', 'env-clean'], neutral: 'work-evidence' },
  flag: { values: [true, false], neutral: true },
  named: {
    values: ['none', 'keeps-it', 'drops-it', 'only-it'],
    neutral: 'none',
    alike: [{ value: 'keeps-it', reason: 'naming the whole list is the same run as naming nothing' }],
  },
};

export const TABLE2B_ROWS = 24;

export function expectedTable2b(row: TableRow): RunObservation {
  const builtinRuns = row.named !== 'drops-it' || row.flag === true;
  const gateRuns = row.named !== 'only-it';
  const declined = row.listed === 'scope' && row.flag === false && builtinRuns;
  const gates = [
    ...(builtinRuns ? [`${String(row.listed)}:${declined ? 'skipped' : 'passed'}`] : []),
    ...(gateRuns ? ['a:passed'] : []),
  ];
  // The flag puts the built-in back into a run that dropped it, so that run is whole again.
  return observation('running', declined ? 'error' : 'passed', gates, builtinRuns && gateRuns);
}

// ---------------------------------------------------------------------------------------------
// Table 2c: the shapes the products above do not reach
// ---------------------------------------------------------------------------------------------

export interface SelectionCase {
  /** Lines under `verify:` of the contract, or none. */
  verify?: string;
  /** Lines under `success:` of the contract, or none. */
  success?: string;
  /** verify.yaml declares a, b, c unless this says otherwise. */
  config?: 'abc' | 'ab' | 'unusable';
  gateIds?: string[];
  expected: RunObservation;
}

const OWN_GATE = '  gateDefinitions:\n    - id: own\n      command: "true"\n';
const COLLIDING_GATE = '  gateDefinitions:\n    - id: a\n      command: "true"\n';
const NO_FLAGS = '  requireWorkEvidence: false\n  requireScopeClean: false\n';
const BUILTINS = ['work-evidence:passed', 'scope:passed'];

const moved = (verdict: RunVerdict, gates: string[]): RunObservation => observation('running', verdict, gates, true);
const kept = (verdict: RunVerdict, gates: string[]): RunObservation => observation('running', verdict, gates, false);

export const SELECTION_CASES: Record<string, SelectionCase> = {
  'the contract adds a gate of its own, and the run leaves it out': {
    verify: OWN_GATE, config: 'ab', gateIds: ['a', 'b'],
    expected: kept('passed', [...BUILTINS, 'a:passed', 'b:passed']),
  },
  'the contract adds a gate of its own, and the run names it too': {
    verify: OWN_GATE, config: 'ab', gateIds: ['a', 'b', 'own'],
    expected: moved('passed', [...BUILTINS, 'a:passed', 'b:passed', 'own:passed']),
  },
  'the contract adds a gate of its own, and the run names only it': {
    verify: OWN_GATE, config: 'ab', gateIds: ['own'],
    expected: kept('passed', [...BUILTINS, 'own:passed']),
  },
  'the contract lists its own gate, and the run leaves it out': {
    verify: `  gates: [a, own]\n${OWN_GATE}`, gateIds: ['a'],
    expected: kept('passed', [...BUILTINS, 'a:passed']),
  },
  'the contract lists its own gate, and the run names the list': {
    verify: `  gates: [a, own]\n${OWN_GATE}`, gateIds: ['own', 'a'],
    expected: moved('passed', [...BUILTINS, 'a:passed', 'own:passed']),
  },
  'as many gates as the contract lists, but not the same ones': {
    verify: '  gates: [a, b]\n', gateIds: ['a', 'c'],
    expected: kept('passed', [...BUILTINS, 'a:passed', 'c:passed']),
  },
  'only a gate the contract does not list': {
    verify: '  gates: [a, b]\n', gateIds: ['c'],
    expected: kept('passed', [...BUILTINS, 'c:passed']),
  },
  'the same part named twice': {
    config: 'ab', gateIds: ['a', 'a'],
    expected: kept('passed', [...BUILTINS, 'a:passed']),
  },
  'everything, one of them named twice': {
    config: 'ab', gateIds: ['a', 'b', 'a'],
    expected: moved('passed', [...BUILTINS, 'a:passed', 'b:passed']),
  },
  'wait --require-work on a contract that asks for more': {
    gateIds: ['work-evidence'],
    expected: kept('passed', BUILTINS),
  },
  'wait --require-work on a contract that asks for nothing else': {
    verify: '  gates: [work-evidence]\n', success: '  requireScopeClean: false\n', gateIds: ['work-evidence'],
    expected: moved('passed', ['work-evidence:passed']),
  },
  'a required built-in the run did not name is put back, so the run is whole': {
    verify: '  gates: [work-evidence]\n', gateIds: ['scope'],
    expected: moved('passed', BUILTINS),
  },
  'an empty list with nothing required selects nothing': {
    success: NO_FLAGS, gateIds: [],
    expected: kept('error', ['config:error']),
  },
  'an empty list runs only what is required, which is a part': {
    gateIds: [],
    expected: kept('passed', BUILTINS),
  },
  'an empty list runs only what is required, which is everything': {
    verify: '  gates: [work-evidence]\n', gateIds: [],
    expected: moved('passed', BUILTINS),
  },
  'the contract lists an undeclared gate, nobody narrowed': {
    verify: '  gates: [a, ghost]\n',
    expected: moved('error', ['config:error']),
  },
  'the contract lists an undeclared gate, the run names the declared one of the list': {
    verify: '  gates: [a, ghost]\n', gateIds: ['a'],
    expected: kept('passed', [...BUILTINS, 'a:passed']),
  },
  'the contract lists an undeclared gate, the run names every declared gate': {
    verify: '  gates: [a, ghost]\n', gateIds: ['a', 'b', 'c'],
    expected: kept('passed', [...BUILTINS, 'a:passed', 'b:passed', 'c:passed']),
  },
  'the contract redefines a declared gate, nobody narrowed': {
    verify: COLLIDING_GATE,
    expected: moved('error', ['config:error']),
  },
  'the contract redefines a declared gate, the run names every gate': {
    verify: COLLIDING_GATE, gateIds: ['a', 'b', 'c'],
    expected: kept('error', ['config:error']),
  },
  'an unusable verify.yaml, nobody narrowed': {
    config: 'unusable',
    expected: moved('error', ['config:error']),
  },
  'an unusable verify.yaml, the run names gates': {
    config: 'unusable', gateIds: ['a', 'b', 'c'],
    expected: kept('error', ['config:error']),
  },
};

export const SELECTION_CASE_COUNT = 22;

// ---------------------------------------------------------------------------------------------
// Table 3: a task that is already closed (the run names it; the contract asks for a and b)
// ---------------------------------------------------------------------------------------------

export const TABLE3_AXES: Record<string, AxisSpec> = {
  selection: {
    values: ['none', 'narrow', 'all'],
    neutral: 'none',
    alike: [{ value: 'all', reason: 'naming everything is the same run as naming nothing' }],
  },
  end: { values: ['passed', 'failed'], neutral: 'passed' },
  before: { values: ['succeeded', 'cancelled'], neutral: 'succeeded' },
};

export const TABLE3_ROWS = 12;

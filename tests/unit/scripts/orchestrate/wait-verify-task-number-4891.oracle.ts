/**
 * Reference reading of Issue #4891: a `wait-verify.mjs` call without `--task`
 * checks the contract file with the same task number it hands to
 * `verify --task`. Written from the specification, importing nothing from
 * scripts/ or src/:
 *
 * - number: `--task`, else the task of the start of the watch, else none;
 * - R2: with a number, every start reads `task show` and checks; a problem
 *   means that start is not made and the call exits 2 with the words of the
 *   explicit `--task` call;
 * - R3: without one, no `task show`, and one note per start;
 * - R6: a stop writes no record and leaves Auto-Yes;
 * - R7: a re-verification starts only with `--task`, else exit 3;
 * - the record's `taskId` is the `--task` value, else null.
 *
 * What the specification has no words for is the behaviour of a `--task` call
 * before this Issue (b517855a4), one source per line:
 *
 * - exit after `wait` said "not started" (21): a passing verification keeps 21, a passing re-verification replaces it with 0 (`main`);
 * - record: one for a verdict or an unconfirmed call, whether the wait ended 0 or 21 (`main`);
 * - Auto-Yes: turned off once for a verdict of 0 or 21, left on for an unconfirmed call (`main`);
 * - completion signal: `reply --since <task creation>` when the task was known as the signal wait began, else `capture --pane` (`signalSeen`);
 * - a `--task` that the readable list lacks is read once with `task show`, for its creation time (#3633 B).
 */

export interface TaskNumberObservation {
  exit: number;
  stderr: string[];
  /** Arguments of every child (`wait`, then each `verify`). */
  children: string[][];
  /** Arguments of every `task show`. */
  taskShows: string[][];
  /** Arguments of every read of the completion signal. */
  signalReads: string[][];
  /** The three events right before each `verify` child. */
  beforeStarts: string[][];
  records: number;
  /** The `taskId` of every record. */
  recordTaskIds: Array<string | null>;
  autoYesOffs: number;
  /** Calls the fake does not know; the product may swallow their failure. */
  unknownCalls: string[][];
}

/** This seat's task of the call, its older task, and another seat's newer one. */
export const CURRENT_TASK_ID = 't-current';
export const OLD_TASK_ID = 't-old';
export const OTHER_SEAT_TASK_ID = 't-other-seat';
export const CURRENT_TASK_CREATED_AT = '2026-12-22T23:50:00.000Z';
export const CONTRACT_PATH = '.commandmate/tasks/issue-4891.yaml';

/** The seat the call waits on: a tool whose completion signal is needed has its own. */
export function seatOf(wait: unknown): string {
  return wait === 'signal-seen' ? 'antigravity' : 'claude';
}

const TASK_SHOW = ['task', 'show', CURRENT_TASK_ID, '--json'];

const NO_NUMBER_NOTE =
  'wait-verify: note: task を決められない（--task が無く、始めの一覧にも無い）— 契約のファイルを照らさずに verify する';
const NO_YAML_NOTE = `wait-verify: note: task ${CURRENT_TASK_ID}: contractPath (${CONTRACT_PATH}) を照らせない（無い・読めない・yaml でない）— 契約のファイルを比べずに verify する`;
const CHANGED =
  `wait-verify: task ${CURRENT_TASK_ID}: 契約のファイルが task の作成の後に変わった。task を作り直して verify ` +
  '(scope task={"allow":["src/lib/a.ts"],"deny":[]} file={"allow":["src/lib/b.ts"],"deny":[]})';
const NO_UNIT_LINE = `wait-verify: task ${CURRENT_TASK_ID}: gates に unit があるが goal に「【全体の unit】」が無い。task を作り直して verify (ci-merge.md 6-1-1)`;
const UNREADABLE = `wait-verify: task ${CURRENT_TASK_ID}: task show --json を再照会しても契約を読めない（失敗・JSON 不正・id 不一致）。task を作り直して verify`;

/** How many `verify` children a call with no contract problem starts. */
function startsOf(path: string, withTask: boolean): number {
  if (path === 'after-409') return 3;
  if (path === 'after-mutex') return 2;
  return path === 'reverify' && withTask ? 2 : 1;
}

export function waitTaskNumberOracle(row: Record<string, unknown>): TaskNumberObservation {
  const withTask = row.call === 'with-task';
  const list = row.list as string;
  const contract = row.contract as string;
  const path = row.path as string;
  const wait = row.wait as string;
  const seat = seatOf(wait);

  // R1 / R4: decided before the first start, from `--task` or the list read by then.
  const numbered = withTask || list === 'start' || list === 'after-wait' || list === 'start-then-unreadable';
  const reverify = path === 'reverify';

  // The list that first reads after the wait reads during the signal wait, so the task is not yet known as it begins.
  const knownAsSignalWaitBegins =
    list === 'start' ||
    list === 'start-then-unreadable' ||
    (withTask && list === 'no-seat-task' && contract !== 'show-unreadable');
  const signalReads =
    wait !== 'signal-seen'
      ? []
      : knownAsSignalWaitBegins
        ? [['reply', 'wt-1', '--instance', seat, '--since', CURRENT_TASK_CREATED_AT, '--json']]
        : [['capture', 'wt-1', '--instance', seat, '--pane']];

  const stderr: string[] = [];
  const children: string[][] = [
    ['wait', 'wt-1', '--instance', seat, '--on-prompt', 'human', '--timeout', '10800'],
  ];
  const taskShows: string[][] = withTask && list === 'no-seat-task' ? [TASK_SHOW] : [];
  const beforeStarts: string[][] = [];
  const stopped = (message: string): TaskNumberObservation => ({
    exit: 2,
    stderr: [...stderr, message],
    children,
    taskShows,
    signalReads,
    beforeStarts,
    records: 0,
    recordTaskIds: [],
    autoYesOffs: 0,
    unknownCalls: [],
  });

  for (let start = 1; start <= startsOf(path, withTask); start++) {
    if (!numbered) {
      stderr.push(NO_NUMBER_NOTE);
      children.push(['verify', 'wt-1', '--instance', seat]);
      beforeStarts.push(['heavy', 'no-number-note', 'manifest']);
      continue;
    }
    if (contract === 'show-unreadable' || (contract === 'show-unreadable-after-first' && start > 1)) {
      taskShows.push(TASK_SHOW, TASK_SHOW, TASK_SHOW);
      return stopped(UNREADABLE);
    }
    taskShows.push(TASK_SHOW);
    if (
      contract === 'differs-before' ||
      contract === 'differs-during-wait' ||
      (contract === 'differs-after-first' && start > 1)
    ) {
      return stopped(CHANGED);
    }
    if (contract === 'unit-line-missing') return stopped(NO_UNIT_LINE);
    if (contract === 'yaml-missing') stderr.push(NO_YAML_NOTE);
    children.push(['verify', 'wt-1', '--task', CURRENT_TASK_ID, '--instance', seat]);
    beforeStarts.push(['heavy', 'task-show', 'manifest']);
  }

  const unconfirmed = reverify && !withTask;
  const notStarted = wait === 'not-started' && !reverify;
  return {
    exit: unconfirmed ? 3 : notStarted ? 21 : 0,
    stderr,
    children,
    taskShows,
    signalReads,
    beforeStarts,
    records: 1,
    recordTaskIds: [withTask ? CURRENT_TASK_ID : null],
    autoYesOffs: unconfirmed ? 0 : 1,
    unknownCalls: [],
  };
}

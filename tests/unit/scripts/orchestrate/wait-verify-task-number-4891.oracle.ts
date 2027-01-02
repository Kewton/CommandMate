/**
 * Reference reading of Issue #4891: a `wait-verify.mjs` call without `--task`
 * checks the contract file with the same task number it hands to
 * `verify --task`. Written from the specification, importing nothing from
 * scripts/ or src/.
 *
 * - number: `--task`, else the task of the start of the watch, else none;
 * - R2: with a number, every start reads `task show` and checks; a problem
 *   means that start is not made and the call exits 2 with the words of the
 *   explicit `--task` call;
 * - R3: without one, no `task show`, and one note per start;
 * - R6: a stop writes no record and leaves Auto-Yes;
 * - R7: a re-verification starts only with `--task`, else exit 3.
 *
 * One fact is older than this Issue (#3633 B): a `--task` that the readable
 * list lacks is read once with `task show`, for its creation time.
 */

export interface TaskNumberObservation {
  exit: number;
  stderr: string[];
  /** Arguments of every child (`wait`, then each `verify`). */
  children: string[][];
  /** Arguments of every `task show`. */
  taskShows: string[][];
  /** The two events right before each `verify` child. */
  beforeStarts: string[][];
  records: number;
  autoYesOffs: number;
}

/** This seat's task of the call, its older task, and another seat's newer one. */
export const CURRENT_TASK_ID = 't-current';
export const OLD_TASK_ID = 't-old';
export const OTHER_SEAT_TASK_ID = 't-other-seat';
export const CONTRACT_PATH = '.commandmate/tasks/issue-4891.yaml';

const WAIT_CHILD = ['wait', 'wt-1', '--instance', 'claude', '--on-prompt', 'human', '--timeout', '10800'];
const NUMBERED_VERIFY_CHILD = ['verify', 'wt-1', '--task', CURRENT_TASK_ID, '--instance', 'claude'];
const UNNUMBERED_VERIFY_CHILD = ['verify', 'wt-1', '--instance', 'claude'];
const TASK_SHOW = ['task', 'show', CURRENT_TASK_ID, '--json'];

const NO_NUMBER_NOTE =
  'wait-verify: note: task を決められない（--task が無く、始めの一覧にも無い）— 契約のファイルを照らさずに verify する';
const NO_YAML_NOTE = `wait-verify: note: task ${CURRENT_TASK_ID}: contractPath (${CONTRACT_PATH}) を照らせない（無い・読めない・yaml でない）— 契約のファイルを比べずに verify する`;
const CHANGED =
  `wait-verify: task ${CURRENT_TASK_ID}: 契約のファイルが task の作成の後に変わった。task を作り直して verify ` +
  '(scope task={"allow":["src/lib/a.ts"],"deny":[]} file={"allow":["src/lib/b.ts"],"deny":[]})';
const NO_UNIT_LINE = `wait-verify: task ${CURRENT_TASK_ID}: gates に unit があるが goal に「【全体の unit】」が無い。task を作り直して verify (ci-merge.md 6-1-1)`;
const UNREADABLE = `wait-verify: task ${CURRENT_TASK_ID}: task show --json を再照会しても契約を読めない（失敗・JSON 不正・id 不一致）。task を作り直して verify`;

export function waitTaskNumberOracle(row: Record<string, unknown>): TaskNumberObservation {
  const withTask = row.call === 'with-task';
  const list = row.list as string;
  const contract = row.contract as string;
  const path = row.path as string;

  // R1 / R4: decided before the first start, from `--task` or the start of the watch.
  const numbered = withTask || list === 'start' || list === 'after-wait';
  const reverify = path === 'reverify';
  const planned = path === 'after-409' || path === 'after-mutex' || (reverify && withTask) ? 2 : 1;

  const stderr: string[] = [];
  const children: string[][] = [WAIT_CHILD];
  const taskShows: string[][] = withTask && list === 'no-seat-task' ? [TASK_SHOW] : [];
  const beforeStarts: string[][] = [];
  const stopped = (message: string): TaskNumberObservation => ({
    exit: 2,
    stderr: [...stderr, message],
    children,
    taskShows,
    beforeStarts,
    records: 0,
    autoYesOffs: 0,
  });

  for (let start = 1; start <= planned; start++) {
    if (!numbered) {
      stderr.push(NO_NUMBER_NOTE);
      children.push(UNNUMBERED_VERIFY_CHILD);
      beforeStarts.push(['heavy', 'manifest']);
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
    children.push(NUMBERED_VERIFY_CHILD);
    beforeStarts.push(['task-show', 'manifest']);
  }

  const unconfirmed = reverify && !withTask;
  return {
    exit: unconfirmed ? 3 : 0,
    stderr,
    children,
    taskShows,
    beforeStarts,
    records: 1,
    autoYesOffs: unconfirmed ? 0 : 1,
  };
}

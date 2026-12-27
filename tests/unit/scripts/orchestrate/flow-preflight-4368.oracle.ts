/**
 * The reference reading of the preflight's answer (Issue #4368).
 *
 * It imports nothing. The rule, as the specification states it:
 *
 *   - three limits are read, each on its own: unmerged branches (`wip`), worker seats (`workers`)
 *     and the minutes the heavy runs need (`heavy`);
 *   - a limit is `over` when what is there now plus what every lane adds is more than it. Exactly
 *     the limit is `ok`;
 *   - a limit whose reading failed is `unreadable`: its number is null, never 0;
 *   - an override names one limit. It takes effect (`used`) only on that limit and only when the
 *     limit is not `ok`; the answer itself never changes, and the reason stays in the output;
 *   - the exit is 61 when an `unreadable` is left without an override, else 60 when an `over` is
 *     left without one, else 0.
 *
 * The numbers are the ones the axis values stand for:
 *
 *   | limit   | under    | exact    | over     | unreadable                      |
 *   |---------|----------|----------|----------|---------------------------------|
 *   | wip     | 5 + 1    | 7 + 1    | 8 + 1    | GitHub does not answer          |
 *   | workers | 2 + 1    | 4 + 1    | 5 + 1    | the list of worktrees fails     |
 *   | heavy   | 2 runs   | 4 runs   | 5 runs   | the process table fails, 2 runs |
 *
 * `wip` is held to 8, `workers` to 5, and `heavy` to 120 minutes left at 30 minutes a run. For `heavy`,
 * `now` and `add` are runs and `limit` is the minutes left, as in the formula it prints. The limit of an
 * unreadable `wip` is null too: it comes with the same answer that could not be used.
 */

export type State = 'under' | 'exact' | 'over' | 'unreadable';
export type LimitName = 'wip' | 'workers' | 'heavy';
export type Override = 'none' | LimitName;

/** The reason every override of the table carries. */
export const OVERRIDE_REASON = 'approved by the PM on 12-27';

export interface LimitObservation {
  name: string;
  now: number | null;
  add: number | null;
  limit: number | null;
  answer: string;
  override: string | null;
  used: boolean;
}

export type PreflightObservation =
  | { missing: true }
  | {
      missing: false;
      exit: number | null;
      /** The `exit` field of the JSON. */
      reported: number | null;
      limits: LimitObservation[];
    };

const WIP_NOW: Record<State, number | null> = { under: 5, exact: 7, over: 8, unreadable: null };
const WORKERS_NOW: Record<State, number | null> = { under: 2, exact: 4, over: 5, unreadable: null };
const HEAVY_PLANNED: Record<State, number> = { under: 2, exact: 4, over: 5, unreadable: 2 };

function answerOf(state: State): string {
  if (state === 'unreadable') return 'unreadable';
  return state === 'over' ? 'over' : 'ok';
}

export function preflightOracle(row: Record<string, unknown>): PreflightObservation {
  const wip = row.wip as State;
  const workers = row.workers as State;
  const heavy = row.heavy as State;
  const override = row.override as Override;

  const judged = (name: LimitName, state: State, numbers: Pick<LimitObservation, 'now' | 'add' | 'limit'>): LimitObservation => ({
    name,
    ...numbers,
    answer: answerOf(state),
    override: override === name ? OVERRIDE_REASON : null,
    used: override === name && answerOf(state) !== 'ok',
  });
  const limits = [
    judged('wip', wip, { now: WIP_NOW[wip], add: 1, limit: wip === 'unreadable' ? null : 8 }),
    judged('workers', workers, { now: WORKERS_NOW[workers], add: 1, limit: 5 }),
    judged('heavy', heavy, { now: heavy === 'unreadable' ? null : 0, add: HEAVY_PLANNED[heavy], limit: 120 }),
  ];

  const left = limits.filter((limit) => !limit.used).map((limit) => limit.answer);
  let exit = 0;
  if (left.includes('unreadable')) exit = 61;
  else if (left.includes('over')) exit = 60;
  return { missing: false, exit, reported: exit, limits };
}

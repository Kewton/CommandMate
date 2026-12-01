/**
 * `ask --headless`, as tables (Issue #4698, design-4698-v4 §4-2・§11-2・§11-7).
 *
 *  - the seat table (§4-2): policy (allow / deny) × lock (empty / held by a live
 *    process / owner gone but its agy alive / owner and agy gone) × interval (no
 *    record / 59 s / 60 s) × message (plain / starting with `-`) = 48 rows;
 *  - the holder table (I8, §11-2): the lock's owner alive or gone × the recorded agy
 *    alive with the same start time, its pid reused by another process, or gone = 6
 *    rows;
 *  - the flag table (I10, §11-7): each of `ask`'s flags next to `--instance agy
 *    --headless` = 8 rows (`--instance` is in every row).
 *
 * The expectations are the oracle (`ask-headless-4698.oracle.ts`). Each row observes
 * the shape, not a yes/no: the exit, how many times agy started, stderr's first line,
 * this process's live tickets, whether the state file changed, the server writes.
 *
 * Every row runs the real CLI in this process against the fake server and the fake agy
 * of the harness; the lock's other holders are real processes (alive, or exited without
 * releasing: spawnSync), all under os.tmpdir() and killed after each row.
 *
 * @vitest-environment node
 */

import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import {
  deadPid,
  launchesOf,
  liveTicketsOf,
  makeDeadHolder,
  processStartMsOf,
  spawnLiveHolder,
  spawnLiveProcess,
  stateTextOf,
  writeState,
} from '../../../helpers/agy-headless-fake';
import {
  env,
  headCode,
  headlessArgs,
  runAsk,
  server,
  setOrigin,
  installHeadlessHarness,
  writes,
} from './ask-headless-harness-4698';
import {
  BODIES,
  CHILDREN,
  EXTRA_FLAGS,
  INTERVALS,
  LOCKS,
  OWNERS,
  POLICIES,
  expectedFlag,
  expectedHolder,
  expectedSeat,
  type FlagObservation,
  type HolderObservation,
  type SeatObservation,
} from './ask-headless-4698.oracle';

installHeadlessHarness();

/** Ten minutes back: a start that no interval reaches. */
const LONG_AGO_MS = 600_000;

const ownLiveTickets = (): number =>
  liveTicketsOf(env.lockRoot).filter((entry) => entry.ticket === null || entry.ticket.pid === process.pid).length;

/** Put the lock and the state file where the row says, the interval's times last. */
async function prepareSeat(lock: string, interval: string): Promise<void> {
  if (lock === 'held') await spawnLiveHolder(env.lockRoot);
  if (lock === 'gone-owner-child-alive' || lock === 'gone-owner-child-gone') makeDeadHolder(env.lockRoot);

  let child: { childPid: number; childStartedAt: number } | null = null;
  if (lock === 'gone-owner-child-alive') {
    const live = spawnLiveProcess();
    child = { childPid: live.pid, childStartedAt: (await processStartMsOf(live.pid)) ?? Date.now() };
  }
  if (lock === 'gone-owner-child-gone') child = { childPid: deadPid(), childStartedAt: Date.now() - LONG_AGO_MS };

  const now = Date.now();
  const at = interval === '59s' ? now - 59_000 : interval === '60s' ? now - 60_000 : null;
  if (at !== null) writeState(env.lockRoot, { ...(child ?? {}), startedAt: at, ...(child ? {} : { endedAt: at }) });
  else if (child) writeState(env.lockRoot, { ...child, startedAt: now - LONG_AGO_MS });
}

const seat = defineTableTest<SeatObservation>({
  name: 'ask --headless (#4698 §4-2): policy × lock × interval × message',
  axes: {
    policy: { values: POLICIES, neutral: 'allow' },
    lock: {
      values: LOCKS,
      neutral: 'empty',
      alike: [{ value: 'gone-owner-child-gone', reason: '§11-2: 持ち主も子も死んでいれば取り直して起こす（空と同じ）' }],
    },
    interval: {
      values: INTERVALS,
      neutral: 'none',
      alike: [{ value: '60s', reason: '§11-3: 60 秒ちょうどは間に合う（記録なしと同じ）' }],
    },
    body: { values: BODIES, neutral: 'plain' },
  },
  oracle: expectedSeat,
  run: async (row: TableRow) => {
    setOrigin(row.policy === 'allow' ? 'agent' : 'schedule');
    await prepareSeat(String(row.lock), String(row.interval));
    const stateBefore = stateTextOf(env.lockRoot);
    const result = await runAsk(headlessArgs(row.body === 'dash' ? '-v' : 'summarize README.md'));
    return {
      exit: result.exit,
      launches: launchesOf(env.ctrl).length,
      head: result.exit === 0 ? null : headCode(result.head),
      ownLiveTickets: ownLiveTickets(),
      stateChanged: stateTextOf(env.lockRoot) !== stateBefore,
      writes: writes().length,
    };
  },
});

const holder = defineTableTest<HolderObservation>({
  name: 'ask --headless (#4698 I8 §11-2): the lock owner × the agy it started',
  axes: {
    owner: { values: OWNERS, neutral: 'gone' },
    child: {
      values: CHILDREN,
      neutral: 'gone',
      alike: [{ value: 'alive-pid-reused', reason: '§11-2: 開始の時刻が合わない pid は別のプロセス（子は死んでいるのと同じ）' }],
    },
  },
  oracle: expectedHolder,
  run: async (row: TableRow) => {
    if (row.owner === 'alive') await spawnLiveHolder(env.lockRoot);
    else makeDeadHolder(env.lockRoot);

    let childPid: number;
    let childStartedAt: number;
    if (row.child === 'gone') {
      childPid = deadPid();
      childStartedAt = Date.now() - LONG_AGO_MS;
    } else {
      const live = spawnLiveProcess();
      childPid = live.pid;
      const started = (await processStartMsOf(live.pid)) ?? Date.now();
      childStartedAt = row.child === 'alive' ? started : started - 3_600_000;
    }
    writeState(env.lockRoot, { childPid, childStartedAt, startedAt: Date.now() - LONG_AGO_MS });

    const result = await runAsk(headlessArgs('summarize README.md'));
    return {
      exit: result.exit,
      launches: launchesOf(env.ctrl).length,
      head: result.exit === 0 ? null : headCode(result.head),
    };
  },
});

const flags = defineTableTest<FlagObservation>({
  name: 'ask --headless (#4698 I10 §11-7): ask\'s flags next to --headless',
  axes: {
    extra: {
      values: EXTRA_FLAGS,
      neutral: 'none',
      alike: [
        { value: '--timeout 30', reason: '§11-7: --timeout は headless の子の時間切れに使う（組める）' },
        { value: '--json', reason: '§11-7: --json は headless の形で答える（組める）' },
        { value: '--token t0ken', reason: '§11-7: --token は読むだけの GET に使う（組める）' },
      ],
    },
  },
  oracle: expectedFlag,
  run: async (row: TableRow) => {
    const extra = row.extra === 'none' ? [] : String(row.extra).split(' ');
    const result = await runAsk(headlessArgs('summarize README.md', extra));
    return {
      exit: result.exit,
      launches: launchesOf(env.ctrl).length,
      // Any request at all, GET included: a refused flag asks nothing of the server (§1-1).
      requested: server.requests.length > 0,
    };
  },
});

// The sizes are fixed before anything runs (the mouth builds the product first).
if (seat.rows.length !== 48 || holder.rows.length !== 6 || flags.rows.length !== 8) {
  throw new Error(`table sizes moved: seat ${seat.rows.length}, holder ${holder.rows.length}, flags ${flags.rows.length}`);
}


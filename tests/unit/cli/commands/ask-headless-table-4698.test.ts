/**
 * `ask --headless`, as tables (Issue #4698, design-4698-v4 §4-2・§11-2・§11-7).
 *
 *  - the seat table (§4-2): policy (allow / deny) × lock (empty / held by a live
 *    process / owner gone but its agy alive / owner and agy gone) × interval (no
 *    record / 59 s / 60 s) × message (plain / starting with `-`) = 48 rows;
 *  - the holder table (I8, §11-2): the lock's owner alive or gone × the agy it handed
 *    the lock to alive, its pid reused by another process, or gone = 6 rows (#4698 t4:
 *    the seat reads no start times, so a reused pid holds it like agy's);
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
  makeHandedOffLock,
  spawnLiveGroup,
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

/**
 * Put the lock and the state file where the row says, the interval's times last.
 * #4698 t4 (rca-4698-ab §1-2): an owner gone whose agy is alive / gone is a lock handed off
 * to agy's group (the core's D4) by a CLI that exited; the state file holds start and end
 * times only (an earlier version's `childPid` record is unreadable now).
 */
async function prepareSeat(lock: string, interval: string): Promise<void> {
  if (lock === 'held') await spawnLiveHolder(env.lockRoot);
  if (lock === 'gone-owner-child-alive') {
    const live = spawnLiveGroup();
    makeHandedOffLock(env.lockRoot, live.pid, live.pid);
  }
  if (lock === 'gone-owner-child-gone') {
    const dead = deadPid();
    makeHandedOffLock(env.lockRoot, dead, dead);
  }

  const now = Date.now();
  const at = interval === '59s' ? now - 59_000 : interval === '60s' ? now - 60_000 : null;
  if (at !== null) writeState(env.lockRoot, { startedAt: at, endedAt: at });
  else if (lock === 'gone-owner-child-alive') writeState(env.lockRoot, { startedAt: now - LONG_AGO_MS });
  else if (lock === 'gone-owner-child-gone') writeState(env.lockRoot, { startedAt: now - LONG_AGO_MS, endedAt: now - LONG_AGO_MS });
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
    },
  },
  oracle: expectedHolder,
  run: async (row: TableRow) => {
    // #4698 t4 (rca-4698-ab §1-2): the agy a run started holds the seat through the hand-off (pid = pgid); a pid
    // reused by another process (one that leads no group) answers alive all the same: the seat reads no start times.
    if (row.owner === 'alive') await spawnLiveHolder(env.lockRoot);
    let childPid: number;
    if (row.child === 'gone') childPid = deadPid();
    else childPid = row.child === 'alive' ? spawnLiveGroup().pid : spawnLiveProcess().pid;
    if (row.owner === 'gone') makeHandedOffLock(env.lockRoot, childPid, childPid);
    writeState(env.lockRoot, { startedAt: Date.now() - LONG_AGO_MS, endedAt: Date.now() - LONG_AGO_MS });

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


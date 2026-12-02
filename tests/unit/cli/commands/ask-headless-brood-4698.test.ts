/**
 * The seat over agy's process group, as tables (Issue #4698, rca-4698-ab §1-4; review-rca-
 * 4698-ab-c12 (5)'s shortening and its 「足りない行」).
 *
 *  (a) fault none: every `end` × brood leader-only and grandchild-ignores-TERM (20 rows),
 *      and the other three broods × end normal-0, timeout, SIGTERM (9 rows);
 *  (b) every fault × end normal-0 × brood leader-only and grandchild-ignores-TERM (10 rows);
 *  (c) the CLI SIGKILLed after the spawn / after the hand-off / after the line (3 rows).
 *
 * The positive rows of rca §2's reproductions (red on f388f570e): #1 (a) normal-0 ×
 * grandchild-closes-stdio (and leader-close × grandchild-ignores-TERM), #1 (b) timeout ×
 * grandchild-ignores-TERM, #2 start-write-EIO.
 *
 * Every CLI is a process of its own (the runner bundled by `tests/helpers/agy-headless-cli.ts`):
 * the first one is signalled, SIGKILLed or made to `exit` for real; the second one — while
 * agy runs (`during`), with the state as left (`next`) and with the state moved 10 minutes
 * back (`afterShift`) — is another process, as two AI sessions would be. While the first
 * one runs the test samples, every 10 ms, whether the lock directory is gone while agy's
 * group is still there (`freeWhileAlive`, S1・S2). The expectations are the oracle
 * (`ask-headless-brood-4698.oracle.ts`, S1〜S6 only). The fake agy builds the group the
 * row names; the waits of the stop are shortened through the test seam (grace 300 ms,
 * settle 1500 ms). The real agy is never run; every place is under os.tmpdir().
 *
 * Also: macOS, the sentry's `exec` keeps agy the leader of the sentry's group (pid = pgid,
 * the CLI's group differs).
 *
 * @vitest-environment node
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import {
  groupAlive,
  killStarted,
  launchesOf,
  lockDirOf,
  makeTempDir,
  pidAlive,
  releaseFake,
  removeMadeDirs,
  setFakeMode,
  statePathOf,
  trackPid,
  waitFor,
  writeFakeAgy,
  type FakeAgyMode,
} from '../../../helpers/agy-headless-fake';
import {
  firstErrorCode,
  removeHeadlessRunnerBundle,
  startHeadlessCli,
  type CliOutcome,
  type CliPlaces,
} from '../../../helpers/agy-headless-cli';
import {
  BROODS,
  ENDS,
  FAULTS,
  KILL_AT,
  broodRowKept,
  expectedBrood,
  expectedKillAt,
  type BroodObservation,
  type NextVerdict,
} from './ask-headless-brood-4698.oracle';

vi.setConfig({ testTimeout: 40_000 });

const ARGS = ['wt1', 'summarize README.md', '--instance', 'agy', '--headless'];
const SEAMS = { graceMs: 300, settleMs: 1_500 };

let ctrl = '';

afterEach(() => {
  killStarted([ctrl]);
  removeMadeDirs();
});

afterAll(() => {
  removeHeadlessRunnerBundle();
});

function makePlaces(): CliPlaces {
  const places: CliPlaces = {
    home: makeTempDir('cm-agy-brood-home-4698-'),
    lockRoot: makeTempDir('cm-agy-brood-locks-4698-'),
    notice: makeTempDir('cm-agy-brood-notice-4698-'),
    bin: makeTempDir('cm-agy-brood-bin-4698-'),
    worktree: makeTempDir('cm-agy-brood-wt-4698-'),
    scratch: makeTempDir('cm-agy-brood-scratch-4698-'),
  };
  ctrl = makeTempDir('cm-agy-brood-ctrl-4698-');
  writeFakeAgy(places.bin, ctrl);
  return places;
}

/** The fake's mode for the first CLI's agy: blocked until the test lets it end (or never ending). */
function firstMode(end: string, brood: string): FakeAgyMode {
  const base: FakeAgyMode = { brood: brood as FakeAgyMode['brood'], stdout: 'first answer\n', block: true };
  switch (end) {
    case 'normal-nonzero':
      return { ...base, exit: 3 };
    case 'leader-close':
      return { ...base, end: 'close-then-exit' };
    case 'output-limit':
      return { ...base, end: 'flood' };
    case 'normal-0':
      return base;
    default:
      return { ...base, block: false, end: 'hang' };
  }
}

/** Seams for the first CLI per fault. */
function firstSeams(fault: string): Record<string, unknown> {
  switch (fault) {
    case 'handoff-fails':
      return { ...SEAMS, handOffFails: true };
    case 'start-write-EIO':
      return { ...SEAMS, startWrite: 'EIO' };
    case 'end-write-EIO':
      return { ...SEAMS, endWrite: 'EIO' };
    case 'group-probe-EPERM':
      return { ...SEAMS, groupProbe: 'EPERM' };
    case 'clock-jump':
      return { ...SEAMS, clockOffsetMs: 120_000 };
    default:
      return SEAMS;
  }
}

/** A second CLI (another process): what it answered, and whether it started agy. */
async function second(places: CliPlaces): Promise<{ outcome: CliOutcome; started: boolean }> {
  const before = launchesOf(ctrl).length;
  const cli = startHeadlessCli(places, ARGS);
  trackPid(cli.pid);
  const outcome = await cli.done;
  const started = launchesOf(ctrl).length > before;
  for (const launch of launchesOf(ctrl).slice(before)) {
    trackPid(launch.pid);
    // #4698 t5 (S7): the group is the sentry's (launch.pgid), agy is its child
    const group = launch.pgid ?? launch.pid;
    trackPid(group);
    await waitFor(() => !groupAlive(group), 5_000);
  }
  return { outcome, started };
}

function nextVerdict(answer: { outcome: CliOutcome; started: boolean }): NextVerdict {
  if (answer.started && answer.outcome.code === 0) return 'started';
  const head = firstErrorCode(answer.outcome.stderrLines);
  const text = answer.outcome.stderrLines.join('\n');
  if (head === 'HEADLESS_BUSY') return 'busy';
  if (head === 'HEADLESS_COOLDOWN') {
    if (/no recorded end/.test(text)) return 'cooldown-open';
    if (/in the future/.test(text)) return 'cooldown-future';
    return 'cooldown';
  }
  throw new Error(`unexpected second CLI: exit ${answer.outcome.code} ${text}`);
}

function stateKind(root: string): BroodObservation['state'] {
  let text: string;
  try {
    text = fs.readFileSync(statePathOf(root), 'utf8');
  } catch {
    return 'none';
  }
  const state = JSON.parse(text) as { endedAt?: number };
  return typeof state.endedAt === 'number' ? 'start+end' : 'start';
}

function shiftState(root: string): void {
  const at = Date.now() - 600_000;
  fs.writeFileSync(statePathOf(root), JSON.stringify({ startedAt: at, endedAt: at }));
}

/** Sample, every 10 ms, whether the lock is free while agy's group is there. */
function watchSeat(root: string, pgid: () => number | null): { stop: () => boolean } {
  let seen = false;
  const timer = setInterval(() => {
    const group = pgid();
    if (group !== null && !fs.existsSync(lockDirOf(root)) && groupAlive(group)) seen = true;
  }, 10);
  return {
    stop: () => {
      clearInterval(timer);
      return seen;
    },
  };
}

interface FirstRun {
  places: CliPlaces;
  outcome: CliOutcome | null;
  launches: number;
  pgid: number | null;
  during: 'busy' | 'n/a';
  freeWhileAlive: boolean;
}

/** Run the first CLI to its end as the row says. */
async function runFirst(end: string, brood: string, fault: string, killAt: string | null): Promise<FirstRun> {
  const places = makePlaces();
  setFakeMode(ctrl, killAt ? { brood: 'leader-only', end: 'hang' } : firstMode(end, brood));
  const pauseFile = path.join(places.scratch, 'paused');
  const exitFile = path.join(places.scratch, 'exit-now');
  const seams = killAt ? { ...SEAMS, pauseAt: killAt, pauseFile } : firstSeams(fault);
  const args = end === 'timeout' ? [...ARGS, '--timeout', '3'] : ARGS;
  const first = startHeadlessCli(places, args, { seams, exitFile: end === 'process-exit' ? exitFile : undefined });
  trackPid(first.pid);
  let finished = false;
  void first.done.then(() => {
    finished = true;
  });
  // #4698 t5 (S7): the group the CLI names is the sentry's, recorded by the fake as its pgid
  const pgidOf = (): number | null => launchesOf(ctrl)[0]?.pgid ?? null;
  const watch = watchSeat(places.lockRoot, pgidOf);

  let during: 'busy' | 'n/a' = 'n/a';
  // codex r2 P3-3: the seat's watch is stopped on every way out (an assertion or a rejection included)
  try {
  if (killAt) {
    expect(await waitFor(() => fs.existsSync(pauseFile), 10_000)).toBe(true);
    if (killAt === 'signalled') await waitFor(() => launchesOf(ctrl).length > 0, 5_000);
    process.kill(first.pid, 'SIGKILL');
    await first.done;
    await waitFor(() => launchesOf(ctrl).length > 0, 1_000);
  } else {
    await waitFor(() => finished || launchesOf(ctrl).length > 0, 10_000);
    if (launchesOf(ctrl).length > 0 && !finished) {
      const probe = await second(places);
      // codex r2 P3-3: the second CLI's 35 by its number, not only its line
      if (probe.outcome.code === 35 && firstErrorCode(probe.outcome.stderrLines) === 'HEADLESS_BUSY' && !probe.started) during = 'busy';
    }
    if (end === 'normal-0' || end === 'normal-nonzero' || end === 'leader-close' || end === 'output-limit') releaseFake(ctrl);
    else if (end === 'SIGHUP' || end === 'SIGINT' || end === 'SIGTERM') process.kill(first.pid, end);
    else if (end === 'process-exit') fs.writeFileSync(exitFile, '');
    else if (end === 'cli-sigkill') process.kill(first.pid, 'SIGKILL');
    // codex r2 P3-3: the race's timer is cleared once the CLI is done
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([first.done, new Promise((resolve) => (timer = setTimeout(resolve, 20_000)))]).finally(() => clearTimeout(timer));
  }
  } catch (error) {
    watch.stop();
    throw error;
  }
  const launches = launchesOf(ctrl).length;
  const outcome = finished || killAt || end === 'cli-sigkill' ? await first.done : null;
  return { places, outcome, launches, pgid: pgidOf(), during, freeWhileAlive: watch.stop() };
}

/** Observe the rest of the row once the first CLI is done. */
async function observeAfter(run: FirstRun, cliKilled: boolean): Promise<BroodObservation> {
  const { places, outcome, pgid } = run;
  const lock: BroodObservation['lock'] = fs.existsSync(lockDirOf(places.lockRoot)) ? 'kept' : 'free';
  let groupGone = true;
  if (pgid !== null) groupGone = cliKilled ? !groupAlive(pgid) : await waitFor(() => !groupAlive(pgid), 3_000);
  const state = stateKind(places.lockRoot);
  const stderr = outcome?.stderrLines ?? [];
  const pgidLine = pgid !== null && stderr.some((line) => line.includes(`kill -TERM -${pgid}`));

  setFakeMode(ctrl, { exit: 0, stdout: 'second answer\n' });
  const next = nextVerdict(await second(places));
  if (pgid !== null && groupAlive(pgid)) {
    process.kill(-pgid, 'SIGKILL');
    await waitFor(() => !groupAlive(pgid), 5_000);
  }
  shiftState(places.lockRoot);
  const shifted = await second(places);
  const afterShift = shifted.started && shifted.outcome.code === 0 ? 'started' : 'busy';
  return {
    exit: cliKilled ? 'killed' : (outcome?.code ?? -1),
    head: firstErrorCode(stderr),
    launches: run.launches,
    pgidLine,
    during: run.during,
    groupGone,
    freeWhileAlive: run.freeWhileAlive,
    lock,
    next,
    afterShift,
    state,
  };
}

const broodTable = defineTableTest<BroodObservation>({
  name: 'ask --headless (#4698 rca §1-4): end × brood × fault, the seat over agy\'s process group',
  axes: {
    end: { values: ENDS, neutral: 'normal-0', alike: [{ value: 'leader-close', reason: 'S5: 終わりの合図は子の exit。リーダーが先に stdio を閉じても normal-0 と同じ' }] },
    brood: {
      values: BROODS,
      neutral: 'leader-only',
      alike: BROODS.filter((brood) => brood !== 'leader-only').map((brood) => ({
        value: brood,
        reason: 'S1・S5: 群れの形にかかわらず、drainGroup が群れ全員を止めて ESRCH を見てから席が空く（形で答えが変わらないことが縛り）',
      })),
    },
    fault: { values: FAULTS, neutral: 'none' },
  },
  exclude: [{ when: (row) => !broodRowKept(row), reason: 'review-rca-4698-ab-c12 (5) の縮め方: (a) fault none の 29 行と (b) fault × normal-0 × 2 つの brood の 10 行' }],
  oracle: expectedBrood,
  run: async (row: TableRow) => {
    const end = String(row.end);
    const first = await runFirst(end, String(row.brood), String(row.fault), null);
    return observeAfter(first, end === 'cli-sigkill');
  },
});

const killAtTable = defineTableTest<BroodObservation>({
  name: 'ask --headless (#4698 c12 「足りない行」): the CLI SIGKILLed at a step (S4)',
  axes: { killAt: { values: KILL_AT, neutral: 'signalled', alike: [{ value: 'handed-off', reason: 'S4: 合図の前なら spawn の後でも hand-off の後でも agy は 0 回、群れは EOF で消える' }] } },
  oracle: expectedKillAt,
  run: async (row: TableRow) => observeAfter(await runFirst('cli-sigkill', 'leader-only', 'none', String(row.killAt)), true),
});

if (broodTable.rows.length !== 39 || killAtTable.rows.length !== 3) {
  throw new Error(`table sizes moved: brood ${broodTable.rows.length}, kill-at ${killAtTable.rows.length}`);
}

describe('macOS: the sentry\'s exec keeps agy the leader of the sentry\'s group (#4698 c12 P3-5)', () => {
  it('leader-only × process-exit: agy pid = pgid = the group the CLI names; the CLI is in another group; the group is gone after the exit', async () => {
    const places = makePlaces();
    setFakeMode(ctrl, { brood: 'grandchild-obeys-TERM', end: 'hang' });
    const exitFile = path.join(places.scratch, 'exit-now');
    const first = startHeadlessCli(places, ARGS, { seams: SEAMS, exitFile });
    trackPid(first.pid);
    expect(await waitFor(() => launchesOf(ctrl).length === 1, 10_000)).toBe(true);
    const launch = launchesOf(ctrl)[0];
    // #4698 t5 (S7, rca-4698-r2 §2-3): the sentry does not exec; it leads the group and agy is its child.
    const group = launch.pgid as number;
    const ps = spawnSync('/bin/ps', ['-o', 'pid=,pgid=,sess=', '-p', `${group},${launch.pid},${launch.grandchildPid},${first.pid}`], { encoding: 'utf8' });
    // codex r2 P3-3: ps answered, and every pid has its row
    expect(ps.status).toBe(0);
    const rows = String(ps.stdout).trim().split('\n').map((line) => line.trim().split(/\s+/));
    const of = (pid: number): string[] | undefined => rows.find((cells) => Number(cells[0]) === pid);
    for (const pid of [group, launch.pid, launch.grandchildPid as number, first.pid]) expect(of(pid)).toBeDefined();
    expect(launch.pgid).not.toBe(launch.pid);
    expect(of(launch.pid)?.[1]).toBe(String(group));
    expect(of(launch.grandchildPid as number)?.[1]).toBe(String(group));
    expect(of(launch.grandchildPid as number)?.[2]).toBe(of(group)?.[2]);
    expect(of(first.pid)?.[1]).not.toBe(String(group));

    fs.writeFileSync(exitFile, '');
    const outcome = await first.done;
    expect(outcome.code).toBe(7);
    expect(outcome.stderrLines[0]).toBe(
      `agy started: process group ${group} (its sentry, pid ${group}, holds the seat). To stop it and everything it started: kill -TERM -${group}; if anything is left: kill -KILL -${group}`,
    );
    expect(await waitFor(() => !groupAlive(group) && !pidAlive(launch.pid) && !pidAlive(launch.grandchildPid as number), 3_000)).toBe(true);
  });
});

describe('the output ends naturally (process.exitCode, disposition 採用)', () => {
  it('a slow reader of a 90 KB --json answer gets the whole JSON (nothing cut by process.exit)', async () => {
    const places = makePlaces();
    const answer = `${'0123456789abcdef'.repeat(90 * 64)}\n`;
    setFakeMode(ctrl, { stdout: answer });
    const outcome = await startHeadlessCli(places, [...ARGS, '--json'], { seams: SEAMS, slowStdoutMs: 40 }).done;
    expect(outcome.code).toBe(0);
    const body = JSON.parse(outcome.stdout) as { output: string; exitCode: number; headless: boolean };
    expect(body).toEqual({ worktreeId: 'wt1', instanceId: 'agy', cliToolId: 'antigravity', headless: true, output: answer, exitCode: 0 });
  });
});

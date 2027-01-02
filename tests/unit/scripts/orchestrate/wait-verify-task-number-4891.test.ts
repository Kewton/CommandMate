/**
 * Issue #4891: a `wait-verify.mjs` call without `--task` checks the contract
 * file with the task number it hands to `verify --task`, before every start.
 *
 * One table over the call (`--task` or not), when the task list reads, how the
 * contract and its file stand, the path that starts `verify` and how the wait
 * ended. `main` runs with a fake `run`, `spawnToLog`, `sleep` and clock over a
 * temporary worktree.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, vi } from 'vitest';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import { readRecords } from '../../../../scripts/orchestrate/run-log.mjs';
import { main as waitVerifyMain } from '../../../../scripts/orchestrate/wait-verify.mjs';
import {
  CONTRACT_PATH,
  CURRENT_TASK_CREATED_AT,
  CURRENT_TASK_ID,
  OLD_TASK_ID,
  OTHER_SEAT_TASK_ID,
  type TaskNumberObservation,
  seatOf,
  waitTaskNumberOracle,
} from './wait-verify-task-number-4891.oracle';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const T0 = Date.parse('2026-12-23T00:00:00Z');
const iso = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const HEAD = 'a'.repeat(40);
const GOAL = '## タスク\nt';
const BASE_SCOPE = { allow: ['src/lib/a.ts'], deny: [] };
const OTHER_SCOPE = { allow: ['src/lib/b.ts'], deny: [] };

const WAIT_LOG = 'wt-1: ready\n';
const verifyLog = (runId: number) => `Verifying: wt-1 (run ${runId})\nGATE lint PASS (exit=0, 30.0s)\nRESULT passed\n`;
const BUSY_LOG =
  "Error: A verification run is already in progress for 'wt-1' (run 7). Wait for it to finish, then retry.\n";
const MUTEX_SKIP_LOG =
  'Verifying: wt-1 (run 12)\nGATE lint PASS (exit=0, 30.0s)\n' +
  'GATE unit-related SKIP (reason=mutex-wait waited=5400.0s) [contract]\nRESULT error\n';
const MUTEX_RUN_VIEW = {
  id: 12,
  worktreeId: 'wt-1',
  status: 'error',
  startedAt: iso(5),
  gates: [
    { gateId: 'lint', status: 'passed', logTail: 'ok', durationMs: 30_000 },
    { gateId: 'unit-related', status: 'skipped', logTail: 'reason=mutex-wait waited=5400.0s', durationMs: null },
  ],
};

function runRow(row: TableRow): TaskNumberObservation {
  const call = row.call as string;
  const list = row.list as string;
  const contract = row.contract as string;
  const startPath = row.path as string;
  const waitEnd = row.wait as string;
  const seat = seatOf(waitEnd);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-task-number-4891-'));
  dirs.push(dir);
  const worktree = path.join(dir, 'wt');
  const runDir = path.join(dir, 'runs');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(worktree, '.commandmate', 'tasks'), { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const gates = ['lint', 'typecheck', contract === 'unit-line-missing' ? 'unit' : 'unit-related'];
  const writeContractFile = (scope: { allow: string[]; deny: string[] }) =>
    fs.writeFileSync(
      path.join(worktree, CONTRACT_PATH),
      JSON.stringify({ version: 1, title: 'Issue #4891: t', goal: GOAL, scope, verify: { gates } })
    );
  if (contract !== 'yaml-missing') writeContractFile(contract === 'differs-before' ? OTHER_SCOPE : BASE_SCOPE);

  const taskOf = (id: string, instance: string, createdAt: string) => ({
    id,
    cliToolId: instance,
    instanceId: instance,
    title: 'Issue #4891: t',
    goal: GOAL,
    contractPath: CONTRACT_PATH,
    contract: { version: 1, goal: GOAL, scope: BASE_SCOPE, verify: { gates, gateDefinitions: [] } },
    createdAt,
    status: 'running',
  });
  const otherSeat = taskOf(OTHER_SEAT_TASK_ID, 'codex', iso(-1));
  const current = taskOf(CURRENT_TASK_ID, seat, CURRENT_TASK_CREATED_AT);
  const old = taskOf(OLD_TASK_ID, seat, iso(-60));
  const listed = list === 'no-seat-task' ? [otherSeat] : [otherSeat, current, old];

  const stderr: string[] = [];
  const children: string[][] = [];
  const taskShows: string[][] = [];
  const signalReads: string[][] = [];
  const unknownCalls: string[][] = [];
  const beforeStarts: string[][] = [];
  const events: string[] = [];
  let clock = T0;
  let verifySpawns = 0;
  let listCalls = 0;
  let gitLogCalls = 0;
  let heavyCalls = 0;
  let autoYesOffs = 0;

  const ok = (stdout: string) => ({ status: 0, stdout, stderr: '' });
  const fail = { status: 1, stdout: '', stderr: 'HTTP 503' };
  const unknown = (command: string, args: string[]) => {
    unknownCalls.push([command, ...args]);
    return fail;
  };
  const signalLine = `DONE: #4891 ${HEAD} verify exit 0\n`;
  const listReads = () => {
    if (list === 'never') return false;
    // Three reads at the start and one after the wait fail; with a signal to wait for, that one too.
    if (list === 'after-wait') return listCalls > (waitEnd === 'signal-seen' ? 4 : 3);
    if (list === 'after-first-spawn') return verifySpawns > 0;
    if (list === 'start-then-unreadable') return verifySpawns === 0;
    return true;
  };

  const deps = {
    spawnToLog: (_command: string, args: string[], { logFile }: { logFile: string }) => {
      children.push(args);
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      if (args[0] === 'wait') {
        events.push('wait');
        fs.writeFileSync(logFile, WAIT_LOG);
        return waitEnd === 'not-started' ? 21 : 0;
      }
      beforeStarts.push(events.slice(-3));
      events.push('spawn');
      verifySpawns += 1;
      clock = Math.max(clock, T0 + verifySpawns * 10 * 60_000);
      const first = verifySpawns === 1;
      if (first && contract === 'differs-after-first') writeContractFile(OTHER_SCOPE);
      if (verifySpawns <= 2 && startPath === 'after-409') {
        fs.writeFileSync(logFile, BUSY_LOG);
        return 99;
      }
      if (first && startPath === 'after-mutex') {
        fs.writeFileSync(logFile, MUTEX_SKIP_LOG);
        return 99;
      }
      fs.writeFileSync(logFile, verifyLog(first ? 12 : 13));
      return 0;
    },
    run: (command: string, args: string[]) => {
      if (command === 'git') {
        events.push('git');
        const sub = args.slice(2);
        if (sub[0] === 'rev-parse') return ok(`${HEAD}\n`);
        if (sub[0] === 'status') return ok('');
        if (sub[0] === 'log') {
          gitLogCalls += 1;
          // A commit after the verification started: the path that verifies again.
          return ok(`${iso(startPath === 'reverify' && gitLogCalls === 1 ? 6 : 3)}\n`);
        }
        return unknown(command, args);
      }
      if (args[0] === 'task' && args[1] === 'list') {
        events.push('task-list');
        listCalls += 1;
        return listReads() ? ok(JSON.stringify(listed)) : fail;
      }
      if (args[0] === 'task' && args[1] === 'show') {
        events.push('task-show');
        taskShows.push(args);
        if (contract === 'show-unreadable') return fail;
        if (contract === 'show-unreadable-after-first' && verifySpawns > 0) return fail;
        const task = [current, old, otherSeat].find((candidate) => candidate.id === args[2]);
        return task ? ok(JSON.stringify({ task, lastVerificationRun: null })) : fail;
      }
      events.push(args[0]);
      if (args[0] === 'reply') {
        signalReads.push(args);
        return ok(JSON.stringify({ reply: signalLine }));
      }
      if (args[0] === 'capture' && args.includes('--pane')) {
        signalReads.push(args);
        return ok(signalLine);
      }
      if (args[0] === 'capture' && args.includes('--json')) {
        return ok(JSON.stringify({ lastStopEventAt: T0 + 4 * 60_000, autoYes: { enabled: false } }));
      }
      if (args[0] === 'auto-yes' && args.includes('--disable')) {
        autoYesOffs += 1;
        return ok('');
      }
      if (args[0] === 'verify' && args[1] === 'show') {
        const id = Number(args[2]);
        if (id === 12 && startPath === 'after-mutex') return ok(JSON.stringify({ run: MUTEX_RUN_VIEW }));
        return ok(JSON.stringify({ run: { id, worktreeId: 'wt-1', status: 'passed', startedAt: iso(5) } }));
      }
      return unknown(command, args);
    },
    resolveTarget: () => ({ instanceId: seat, cliToolId: seat }),
    // The clock moves with every sleep, so a signal that is never seen ends the wait.
    sleep: (ms: number) => {
      events.push('sleep');
      clock += ms;
    },
    now: () => new Date(clock),
    home,
    log: () => {},
    error: (line: string) => {
      stderr.push(line);
      if (line.includes('task を決められない')) events.push('no-number-note');
    },
    waitHeavy: () => {
      events.push('heavy');
      heavyCalls += 1;
      if (heavyCalls === 1 && contract === 'differs-during-wait') writeContractFile(OTHER_SCOPE);
    },
  };

  const manifestFile = path.join(home, '.claude', 'settings.json');
  const realReadFileSync = fs.readFileSync;
  const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (String(file) === manifestFile) events.push('manifest');
    return (realReadFileSync as (...args: unknown[]) => unknown).call(fs, file, ...rest);
  }) as typeof fs.readFileSync);

  let exit: number;
  try {
    exit = waitVerifyMain(
      [
        ...['--run-dir', runDir, '--issues', '4891', '--issue', '4891'],
        ...['--wt', 'wt-1', '--worktree', worktree, '--instance', seat],
        ...(call === 'with-task' ? ['--task', CURRENT_TASK_ID] : []),
      ],
      deps
    );
  } finally {
    spy.mockRestore();
  }

  const records = readRecords(runDir, '4891').records;
  return {
    exit,
    stderr,
    children,
    taskShows,
    signalReads,
    beforeStarts,
    records: records.length,
    recordTaskIds: records.map((record: { taskId?: string | null }) => record.taskId ?? null),
    autoYesOffs,
    unknownCalls,
  };
}

defineTableTest<TaskNumberObservation>({
  name: '#4891 wait-verify: the task number of verify --task is the one the contract file is held to',
  axes: {
    call: { values: ['with-task', 'without-task'], neutral: 'with-task' },
    list: {
      values: ['start', 'after-wait', 'after-first-spawn', 'no-seat-task', 'never', 'start-then-unreadable'],
      neutral: 'start',
      alike: [
        {
          value: 'start-then-unreadable',
          reason: '番号は 1 つ目の起動の前に決めて変えない — 後で一覧が読めなくても始めに読めるのと答えが同じ',
        },
      ],
    },
    contract: {
      values: [
        'match',
        'differs-before',
        'differs-during-wait',
        'differs-after-first',
        'yaml-missing',
        'unit-line-missing',
        'show-unreadable',
        'show-unreadable-after-first',
      ],
      neutral: 'match',
    },
    path: { values: ['once', 'after-409', 'after-mutex', 'reverify'], neutral: 'once' },
    wait: { values: ['completed', 'not-started', 'signal-seen'], neutral: 'completed' },
  },
  exclude: [
    {
      when: (row) =>
        row.path === 'once' &&
        (row.contract === 'differs-after-first' || row.contract === 'show-unreadable-after-first'),
      reason: '2 つ目の起動が無い',
    },
  ],
  oracle: waitTaskNumberOracle,
  run: runRow,
});

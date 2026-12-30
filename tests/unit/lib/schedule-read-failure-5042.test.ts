/**
 * Issue #5042: one failed read must not take a running schedule away.
 *
 * Real: CMATE.md in temporary directories, the parser, the cron parser, the schedule manager
 * and SQLite (a temporary file, WAL, the production migrations). Fake only the DB handle,
 * the logger and the CLI launch. Every row builds and removes its own directory.
 *
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import Module from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { defineTableTest } from '@tests/helpers/table-test';
import {
  EDITS,
  FAULTS,
  NEW_CRON,
  OLD_CRON,
  STARTS,
  scheduleReadFailureOracle,
  type Edit,
  type Fault,
  type Observation,
  type Start,
  type TimerKind,
  type WorktreeState,
} from './schedule-read-failure-5042.oracle';

const harness = vi.hoisted(() => {
  const state = {
    db: null as unknown as import('better-sqlite3').Database,
    failList: 0,
  };
  const handle = () =>
    new Proxy(state.db, {
      get(target, key) {
        if (key === 'prepare') {
          return (sql: string) => {
            if (state.failList > 0 && sql === 'SELECT id, path FROM worktrees') {
              state.failList -= 1;
              throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
  return { state, handle };
});
const h = harness.state;

const log = vi.hoisted(() => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    withContext: vi.fn(),
  };
  l.withContext.mockReturnValue(l);
  return l;
});
const beforeRealpath = vi.hoisted(() => ({ once: null as null | (() => void) }));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    realpath: async (target: string) => {
      const run = beforeRealpath.once;
      beforeRealpath.once = null;
      run?.();
      return actual.realpath(target);
    },
  };
});
vi.mock('@/lib/logger', () => ({ createLogger: () => log }));
vi.mock('@/lib/db/db-instance', () => ({ getDbInstance: () => harness.handle() }));
vi.mock('@/lib/session/claude-executor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/session/claude-executor')>()),
  executeClaudeCommand: vi.fn(),
}));

import { runMigrations } from '@/lib/db/db-migrations';
import { upsertWorktree } from '@/lib/db';
import {
  getActiveSchedulesForWorktree,
  stopAllSchedules,
  stopScheduleForWorktree,
  syncSchedulesNow,
} from '@/lib/schedule-manager';

type Db = import('better-sqlite3').Database;
type Cron = import('croner').Cron;

type ModuleWithLoad = { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
const M = Module as unknown as ModuleWithLoad;
const originalLoad = M._load;

const IDS = ['a', 'b'] as const;
const ON: WorktreeState = { timers: 1, enabled: 1, cron: OLD_CRON };

const cmateText = (cron: string, enabled: boolean): string =>
  [
    '# CMATE',
    '',
    '## Schedules',
    '',
    '| Name | Cron | Message | CLI Tool | Enabled | Permission |',
    '|---|---|---|---|---|---|',
    `| nightly | ${cron} | hello | claude | ${enabled ? 'true' : 'false'} | acceptEdits |`,
    '',
  ].join('\n');

const HEADER_ONLY = [
  '# CMATE',
  '',
  '## Schedules',
  '',
  '| Name | Cron | Message | CLI Tool | Enabled | Permission |',
  '|---|---|---|---|---|---|',
  '',
].join('\n');

let root = '';
let dbFile = '';
let outsideFile = '';
let otherDb: Db | null = null;
let mtimeOffset = 0;

const dir = (id: string): string => path.join(root, id);
const cmate = (id: string): string => path.join(dir(id), 'CMATE.md');

const errorEvents = (): string[] => log.error.mock.calls.map((call) => String(call[0]));
const warnEvents = (): string[] => log.warn.mock.calls.map((call) => String(call[0]));

function resetLogs(): void {
  log.debug.mockClear();
  log.info.mockClear();
  log.warn.mockClear();
  log.error.mockClear();
}

function errnoOf(error: unknown): string | null {
  if (error instanceof Error && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : null;
  }
  return null;
}

function advanceMtime(file: string): void {
  mtimeOffset += 60_000;
  const when = new Date(Date.now() + mtimeOffset);
  fs.utimesSync(file, when, when);
}

function denyRead(file: string): void {
  fs.chmodSync(file, 0o000);
  let denied = false;
  try {
    fs.readFileSync(file);
  } catch (error) {
    denied = errnoOf(error) === 'EACCES';
  }
  if (!denied) {
    fs.chmodSync(file, 0o644);
    throw new Error('前提: 読み取りの失敗が起きない');
  }
}

function denyStatOf(target: string, directory: string): void {
  fs.chmodSync(directory, 0o000);
  let denied = false;
  try {
    fs.statSync(target);
  } catch (error) {
    denied = errnoOf(error) === 'EACCES';
  }
  if (!denied) {
    fs.chmodSync(directory, 0o755);
    throw new Error('前提: stat の失敗が起きない');
  }
}

function applyEdit(edit: Edit): void {
  const file = cmate('a');
  if (edit === 'touch') {
    advanceMtime(file);
    return;
  }
  if (edit === 'gone') {
    fs.rmSync(file);
    return;
  }
  if (edit === 'outside') {
    outsideFile = path.join(root, 'outside-5042.md');
    fs.writeFileSync(outsideFile, cmateText(OLD_CRON, true));
    advanceMtime(outsideFile);
    fs.rmSync(file);
    fs.symlinkSync(outsideFile, file);
    return;
  }
  if (edit === 'cron') fs.writeFileSync(file, cmateText(NEW_CRON, true));
  else if (edit === 'disabled') fs.writeFileSync(file, cmateText(OLD_CRON, false));
  else fs.writeFileSync(file, HEADER_ONLY);
  advanceMtime(file);
}

function setFault(fault: Fault, edit: Edit): () => void {
  if (fault === 'none') return () => undefined;
  if (fault === 'list') {
    h.failList = 2;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      h.failList = 0;
    };
  }
  if (fault === 'stat') {
    const directory = dir('a');
    denyStatOf(cmate('a'), directory);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      fs.chmodSync(directory, 0o755);
    };
  }
  if (fault === 'read') {
    const target = edit === 'outside' ? outsideFile : cmate('a');
    denyRead(target);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      fs.chmodSync(target, 0o644);
    };
  }
  const other = new Database(dbFile);
  otherDb = other;
  other.exec('BEGIN IMMEDIATE');
  let busy = false;
  try {
    h.db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    busy = errnoOf(error) === 'SQLITE_BUSY';
  }
  if (!busy) {
    try {
      h.db.exec('ROLLBACK');
    } catch {
      // no transaction was opened on the main connection
    }
    try {
      other.exec('ROLLBACK');
    } catch {
      // nothing to roll back
    }
    other.close();
    otherDb = null;
    throw new Error('前提: 書き込みが拒否されない');
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      other.exec('ROLLBACK');
    } catch {
      // already rolled back or closed
    }
    try {
      other.close();
    } catch {
      // already closed
    }
    if (otherDb === other) otherDb = null;
  };
}

function failureObserved(fault: Fault, edit: Edit): boolean {
  if (fault === 'none') return true;
  if (fault === 'list') return h.failList === 1 && errorEvents().includes('worktree:fetch-failed');
  if (fault === 'stat') {
    return (
      warnEvents().includes('file:stat-failed') || errorEvents().includes('schedule:sync-failed')
    );
  }
  if (fault === 'read') return errorEvents().includes('schedule:sync-failed');
  if (edit === 'touch' || edit === 'cron' || edit === 'disabled') {
    return errorEvents().includes('schedule:sync-failed');
  }
  return errorEvents().includes('schedule:disable-stale-failed');
}

function observeWorktree(id: string): WorktreeState {
  const active = getActiveSchedulesForWorktree(id).filter((schedule) => schedule.isCronActive);
  const row = h.db
    .prepare('SELECT enabled FROM scheduled_executions WHERE worktree_id = ?')
    .get(id) as { enabled: number } | undefined;
  return {
    timers: active.length,
    enabled: row === undefined ? null : row.enabled,
    cron: active.length > 0 ? active[0].cronExpression : null,
  };
}

interface TrackedSchedule {
  id: string;
  cronJob: Cron;
}

function schedulesFor(id: string): TrackedSchedule[] {
  const manager = globalThis.__scheduleManagerStates;
  if (!manager) return [];
  const out: TrackedSchedule[] = [];
  for (const [scheduleId, state] of manager.schedules) {
    if (state.worktreeId === id) out.push({ id: scheduleId, cronJob: state.cronJob });
  }
  return out;
}

function timerKind(initial: Cron, after: Cron | null): TimerKind {
  const initialStopped = initial.isStopped();
  if (after !== null && !after.isStopped()) {
    if (after === initial) return 'same';
    return initialStopped ? 'replaced' : 'leaked';
  }
  return initialStopped ? 'none' : 'leaked';
}

async function runRow(row: Record<string, unknown>): Promise<Observation> {
  const fault = row.fault as Fault;
  const edit = row.edit as Edit;
  const start = row.start as Start;

  await syncSchedulesNow();
  const initial = schedulesFor('a').at(0);
  if (!initial) throw new Error('前提: 始めの読みで a の予定が動かなかった');
  resetLogs();

  if (start === 'boot') {
    stopAllSchedules();
    globalThis.__scheduleManagerStates = undefined;
  }

  applyEdit(edit);
  const release = setFault(fault, edit);
  try {
    await syncSchedulesNow();
    const first = { a: observeWorktree('a'), b: observeWorktree('b') };
    if (!failureObserved(fault, edit)) throw new Error('前提: 仕込んだ失敗が起きなかった');
    await syncSchedulesNow();
    const second = { a: observeWorktree('a'), b: observeWorktree('b') };
    if (
      fault === 'list' &&
      (h.failList !== 0 ||
        errorEvents().filter((event) => event === 'worktree:fetch-failed').length !== 2)
    ) {
      throw new Error('前提: 一覧の読みの失敗が 2 回起きなかった');
    }
    release();
    await syncSchedulesNow();
    const after = { a: observeWorktree('a'), b: observeWorktree('b') };
    const afterA = schedulesFor('a').find((entry) => entry.id === initial.id);
    const timer = timerKind(initial.cronJob, afterA ? afterA.cronJob : null);
    return { first, second, after, timer };
  } finally {
    release();
  }
}

defineTableTest<Observation>({
  name: '失敗した読みの回は予定を外さない (Issue #5042)',
  axes: {
    fault: { values: FAULTS, neutral: 'none' },
    edit: { values: EDITS, neutral: 'touch' },
    start: { values: STARTS, neutral: 'running' },
  },
  exclude: [
    {
      when: (row) => row.fault === 'read' && row.edit === 'gone',
      reason: 'CMATE.md が無いので読み取りの失敗を作れない',
    },
  ],
  oracle: scheduleReadFailureOracle,
  run: async (row) => runRow(row),
});

async function startBoth(): Promise<void> {
  await syncSchedulesNow();
  resetLogs();
}

const rowText = (name: string, cron: string, enabled: boolean): string =>
  `| ${name} | ${cron} | hello | claude | ${enabled ? 'true' : 'false'} | acceptEdits |\n`;

function putRows(rows: string): void {
  fs.writeFileSync(cmate('a'), HEADER_ONLY + rows);
  advanceMtime(cmate('a'));
}

interface ScheduleProbe {
  timers: number;
  timerCron: string | null;
  rows: number;
  enabled: number | null;
  dbCron: string | null;
}

function probeSchedule(worktreeId: string, name: string): ScheduleProbe {
  const active = getActiveSchedulesForWorktree(worktreeId).filter(
    (schedule) => schedule.isCronActive && schedule.name === name
  );
  const rows = h.db
    .prepare(
      'SELECT enabled, cron_expression AS cron FROM scheduled_executions WHERE worktree_id = ? AND name = ?'
    )
    .all(worktreeId, name) as Array<{ enabled: number; cron: string | null }>;
  return {
    timers: active.length,
    timerCron: active.length > 0 ? active[0].cronExpression : null,
    rows: rows.length,
    enabled: rows.length === 1 ? rows[0].enabled : null,
    dbCron: rows.length === 1 ? rows[0].cron : null,
  };
}

function duplicateProbe(): { nightly: ScheduleProbe; check: ScheduleProbe; syncFailed: number } {
  return {
    nightly: probeSchedule('a', 'nightly'),
    check: probeSchedule('a', 'check'),
    syncFailed: errorEvents().filter((event) => event === 'schedule:sync-failed').length,
  };
}

describe('読みの失敗とその周辺 (Issue #5042)', () => {
  it('[先に赤] 一覧の読みが 3 回続けて失敗しても、a と b は動き続ける', async () => {
    await startBoth();
    for (let round = 0; round < 3; round += 1) {
      resetLogs();
      h.failList = 1;
      await syncSchedulesNow();
      expect(h.failList).toBe(0);
      expect({ a: observeWorktree('a'), b: observeWorktree('b') }).toEqual({ a: ON, b: ON });
      expect(errorEvents()).toEqual(['worktree:fetch-failed']);
      expect(warnEvents()).toEqual([]);
    }
  });

  it('[先に赤] 読みの失敗が 3 回続いても、a と b は動き続け、直すと同じタイマーで動く', async () => {
    await startBoth();
    const initial = schedulesFor('a').at(0);
    if (!initial) throw new Error('前提: 始めの読みで a の予定が動かなかった');
    advanceMtime(cmate('a'));
    denyRead(cmate('a'));
    for (let round = 0; round < 3; round += 1) {
      resetLogs();
      await syncSchedulesNow();
      expect({ a: observeWorktree('a'), b: observeWorktree('b') }).toEqual({ a: ON, b: ON });
      expect(errorEvents()).toEqual(['schedule:sync-failed']);
      expect(warnEvents()).toEqual([]);
      const fields = log.error.mock.calls[0]?.[1] as { worktreeId?: string } | undefined;
      expect(fields?.worktreeId).toBe('a');
    }
    fs.chmodSync(cmate('a'), 0o644);
    await syncSchedulesNow();
    expect({ a: observeWorktree('a'), b: observeWorktree('b') }).toEqual({ a: ON, b: ON });
    const after = schedulesFor('a').at(0);
    expect(after ? after.cronJob : null).toBe(initial.cronJob);
    expect(initial.cronJob.isStopped()).toBe(false);
  });

  it('[先に赤] stat の失敗が 3 回続いても、a と b は動き続ける', async () => {
    await startBoth();
    denyStatOf(cmate('a'), dir('a'));
    for (let round = 0; round < 3; round += 1) {
      resetLogs();
      await syncSchedulesNow();
      expect({ a: observeWorktree('a'), b: observeWorktree('b') }).toEqual({ a: ON, b: ON });
      expect(errorEvents()).toEqual(['schedule:sync-failed']);
      expect(warnEvents()).toEqual([]);
    }
  });

  it('[先に赤] 同じ回に a の読みが失敗しても、b の CMATE.md を消した分だけが外れる', async () => {
    await startBoth();
    advanceMtime(cmate('a'));
    denyRead(cmate('a'));
    fs.rmSync(cmate('b'));
    await syncSchedulesNow();
    expect(observeWorktree('a')).toEqual(ON);
    expect(observeWorktree('b')).toEqual({ timers: 0, enabled: 0, cron: null });
  });

  it('[先に赤] 読みの失敗の途中で全停止した回は終えて、次の回で動き出す', async () => {
    await startBoth();
    h.db.prepare('UPDATE scheduled_executions SET updated_at = 1').run();
    advanceMtime(cmate('a'));
    advanceMtime(cmate('b'));
    denyRead(cmate('a'));

    const round = syncSchedulesNow();
    stopAllSchedules();
    await round;

    expect(observeWorktree('a')).toEqual({ timers: 0, enabled: 1, cron: null });
    expect(observeWorktree('b')).toEqual({ timers: 0, enabled: 1, cron: null });
    const stamps = h.db
      .prepare('SELECT worktree_id, updated_at FROM scheduled_executions ORDER BY worktree_id')
      .all() as Array<{ worktree_id: string; updated_at: number }>;
    expect(stamps).toEqual([
      { worktree_id: 'a', updated_at: 1 },
      { worktree_id: 'b', updated_at: 1 },
    ]);

    fs.chmodSync(cmate('a'), 0o644);
    await syncSchedulesNow();
    expect({ a: observeWorktree('a'), b: observeWorktree('b') }).toEqual({ a: ON, b: ON });
  });

  it('[対照] ブランチの行を消した時は、その予定だけが外れる', async () => {
    await startBoth();
    h.db.prepare('DELETE FROM worktrees WHERE id = ?').run('a');
    await syncSchedulesNow();
    expect(observeWorktree('a').timers).toBe(0);
    expect(observeWorktree('b')).toEqual(ON);
  });

  it('[対照] CMATE.md の場所がファイルになった時は、その予定だけが外れる', async () => {
    await startBoth();
    fs.rmSync(dir('a'), { recursive: true, force: true });
    fs.writeFileSync(dir('a'), 'not a directory');
    await syncSchedulesNow();
    expect(observeWorktree('a')).toEqual({ timers: 0, enabled: 0, cron: null });
    expect(observeWorktree('b')).toEqual(ON);
    expect(errorEvents().filter((event) => event === 'schedule:sync-failed')).toEqual([]);
  });

  it('[対照] 読みの失敗の途中でブランチを停止した回は、そのブランチだけが止まる', async () => {
    await startBoth();
    advanceMtime(cmate('a'));
    denyRead(cmate('a'));
    const round = syncSchedulesNow();
    stopScheduleForWorktree('a');
    await round;
    expect(observeWorktree('a').timers).toBe(0);
    expect(observeWorktree('b').timers).toBe(1);

    fs.chmodSync(cmate('a'), 0o644);
    await syncSchedulesNow();
    expect(observeWorktree('a').timers).toBe(1);
  });

  it('[対照] CMATE.md がブランチの外を指す間は、外れたままで、log は 1 行', async () => {
    await startBoth();
    applyEdit('outside');
    await syncSchedulesNow();
    expect(observeWorktree('a')).toEqual({ timers: 0, enabled: 0, cron: null });
    await syncSchedulesNow();
    expect(observeWorktree('a')).toEqual({ timers: 0, enabled: 0, cron: null });
    expect(observeWorktree('b')).toEqual(ON);
    expect(errorEvents().filter((event) => event === 'schedule:sync-failed')).toEqual([
      'schedule:sync-failed',
    ]);
  });

  it('[先に赤] nightly を無効にして新しい check を 2 行書いても、後の行で 1 つ登録される', async () => {
    await startBoth();
    putRows(
      rowText('nightly', OLD_CRON, false) +
        rowText('check', OLD_CRON, true) +
        rowText('check', NEW_CRON, true)
    );
    await syncSchedulesNow();
    const first = duplicateProbe();
    resetLogs();
    await syncSchedulesNow();
    const second = duplicateProbe();
    const expected = {
      nightly: { timers: 0, timerCron: null, rows: 1, enabled: 0, dbCron: OLD_CRON },
      check: { timers: 1, timerCron: NEW_CRON, rows: 1, enabled: 1, dbCron: NEW_CRON },
      syncFailed: 0,
    };
    expect(first).toEqual(expected);
    expect(second).toEqual(expected);
  });

  it('[先に赤] nightly の行を消して新しい check を 2 行書いても、後の行で 1 つ登録される', async () => {
    await startBoth();
    putRows(
      rowText('check', OLD_CRON, true) + rowText('check', NEW_CRON, true)
    );
    await syncSchedulesNow();
    const first = duplicateProbe();
    resetLogs();
    await syncSchedulesNow();
    const second = duplicateProbe();
    const expected = {
      nightly: { timers: 0, timerCron: null, rows: 1, enabled: 0, dbCron: OLD_CRON },
      check: { timers: 1, timerCron: NEW_CRON, rows: 1, enabled: 1, dbCron: NEW_CRON },
      syncFailed: 0,
    };
    expect(first).toEqual(expected);
    expect(second).toEqual(expected);
  });

  it('[先に赤] 新しい check が 有効 → 無効 の順でも、無効として登録される', async () => {
    await startBoth();
    putRows(
      rowText('nightly', OLD_CRON, true) +
        rowText('check', OLD_CRON, true) +
        rowText('check', OLD_CRON, false)
    );
    await syncSchedulesNow();
    const first = duplicateProbe();
    resetLogs();
    await syncSchedulesNow();
    const second = duplicateProbe();
    const expected = {
      nightly: { timers: 1, timerCron: OLD_CRON, rows: 1, enabled: 1, dbCron: OLD_CRON },
      check: { timers: 0, timerCron: null, rows: 1, enabled: 0, dbCron: OLD_CRON },
      syncFailed: 0,
    };
    expect(first).toEqual(expected);
    expect(second).toEqual(expected);
  });

  it('[先に赤] 新しい check が 無効 → 有効 の順でも、有効として登録される', async () => {
    await startBoth();
    putRows(
      rowText('nightly', OLD_CRON, true) +
        rowText('check', OLD_CRON, false) +
        rowText('check', OLD_CRON, true)
    );
    await syncSchedulesNow();
    const first = duplicateProbe();
    resetLogs();
    await syncSchedulesNow();
    const second = duplicateProbe();
    const expected = {
      nightly: { timers: 1, timerCron: OLD_CRON, rows: 1, enabled: 1, dbCron: OLD_CRON },
      check: { timers: 1, timerCron: OLD_CRON, rows: 1, enabled: 1, dbCron: OLD_CRON },
      syncFailed: 0,
    };
    expect(first).toEqual(expected);
    expect(second).toEqual(expected);
  });

  it('[対照] 在る nightly が 有効 → 無効 の順でも、無効になる', async () => {
    await startBoth();
    putRows(rowText('nightly', OLD_CRON, true) + rowText('nightly', OLD_CRON, false));
    await syncSchedulesNow();
    const first = probeSchedule('a', 'nightly');
    resetLogs();
    await syncSchedulesNow();
    const second = probeSchedule('a', 'nightly');
    const expected = { timers: 0, timerCron: null, rows: 1, enabled: 0, dbCron: OLD_CRON };
    expect(first).toEqual(expected);
    expect(second).toEqual(expected);
  });

  it('[対照] 在る nightly が 無効 → 有効 の順でも、有効になる', async () => {
    await startBoth();
    putRows(rowText('nightly', OLD_CRON, false) + rowText('nightly', OLD_CRON, true));
    await syncSchedulesNow();
    const first = probeSchedule('a', 'nightly');
    resetLogs();
    await syncSchedulesNow();
    const second = probeSchedule('a', 'nightly');
    const expected = { timers: 1, timerCron: OLD_CRON, rows: 1, enabled: 1, dbCron: OLD_CRON };
    expect(first).toEqual(expected);
    expect(second).toEqual(expected);
  });

  it('[先に赤] 読む直前にファイルが消えた回は外れ、同じ時刻のまま戻せば次の回で戻る', async () => {
    await startBoth();
    advanceMtime(cmate('a'));
    const away = path.join(root, 'away-5042.md');
    let moved = false;
    beforeRealpath.once = () => {
      moved = true;
      fs.renameSync(cmate('a'), away);
    };
    await syncSchedulesNow();
    if (!moved) throw new Error('前提: realpath の差し込みが呼ばれなかった');
    expect(observeWorktree('a')).toEqual({ timers: 0, enabled: 0, cron: null });

    fs.renameSync(away, cmate('a'));
    await syncSchedulesNow();
    expect(observeWorktree('a')).toEqual({ timers: 1, enabled: 1, cron: OLD_CRON });
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  log.withContext.mockReturnValue(log);
  beforeRealpath.once = null;
  h.failList = 0;
  otherDb = null;
  outsideFile = '';
  mtimeOffset = 0;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-read-5042-'));
  dbFile = path.join(root, 'state.sqlite');
  h.db = new Database(dbFile);
  h.db.pragma('journal_mode = WAL');
  h.db.pragma('busy_timeout = 0');
  h.db.pragma('foreign_keys = ON');
  runMigrations(h.db);
  for (const id of IDS) {
    fs.mkdirSync(dir(id));
    fs.writeFileSync(cmate(id), cmateText(OLD_CRON, true));
    upsertWorktree(h.db, {
      id,
      name: id,
      path: dir(id),
      repositoryPath: dir(id),
      repositoryName: 'repo',
      cliToolId: 'claude',
    });
  }
  M._load = (request: string, parent: unknown, isMain: boolean) =>
    request.endsWith('db-instance')
      ? { getDbInstance: () => harness.handle() }
      : originalLoad.call(Module, request, parent, isMain);
  globalThis.__scheduleManagerStates = undefined;
});

afterEach(() => {
  stopAllSchedules();
  globalThis.__scheduleManagerStates = undefined;
  M._load = originalLoad;
  if (otherDb !== null) {
    try {
      otherDb.exec('ROLLBACK');
    } catch {
      // already rolled back or closed
    }
    try {
      otherDb.close();
    } catch {
      // already closed
    }
    otherDb = null;
  }
  try {
    h.db.close();
  } catch {
    // already closed
  }
  for (const id of IDS) {
    const directory = dir(id);
    if (fs.existsSync(directory)) {
      try {
        fs.chmodSync(directory, 0o755);
      } catch {
        // best effort
      }
      const file = cmate(id);
      if (fs.existsSync(file)) {
        try {
          fs.chmodSync(file, 0o644);
        } catch {
          // best effort
        }
      }
    }
  }
  if (outsideFile !== '' && fs.existsSync(outsideFile)) {
    try {
      fs.chmodSync(outsideFile, 0o644);
    } catch {
      // best effort
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
  h.failList = 0;
});

/**
 * Issue #5054: a server restarted between the registration of a task and the end of its verification fails
 * that verification's env-clean gate. scripts/check-open-tasks.sh is asked before the stop.
 *
 * Table 1 (A1…): which task stands in the way. Table 2 (B1…): who uses the database, against what it holds.
 * The answers are written here from the design, not taken from the script.
 *
 * @vitest-environment node
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { runMigrations } from '@/lib/db/db-migrations';
import { TASK_STATUSES } from '@/lib/db/tasks-db';
import {
  HOUR,
  PORT,
  REPO_ROOT,
  calledOf,
  check,
  contentsOf,
  lsofCallsOf,
  makeBox,
  mutate,
  run,
  serverInPidFile,
  shortId,
  taskId,
  writeDb,
  type Box,
  type Machine,
  type Ran,
  type RunSpec,
  type TaskSpec,
} from './check-open-tasks-5054-helpers';
import {
  SCENES,
  SKIP,
  TIMEOUT,
  aliveNames,
  callsOf,
  endFixtures,
  fixtureOf,
  makeBox as makeStopBox,
  pidAlive,
  runIn,
  sentTo,
  signalledNames,
  writePidFile,
  type Box as StopBox,
  type Fixture,
} from './stop-owner-4919-helpers';

/** The database is in use: a server listens on the port and has it open. */
const USED: Machine = { listeners: [4111], holders: [4111] };
const D_LINE = /検証が不合格で終わった task \d+ 件/;

const expectStop = (ran: Ran, ...names: string[]): void => {
  expect(ran.code, ran.stderr).toBe(1);
  expect(ran.stderr).toContain('ERROR: サーバーを止めていません');
  for (const name of names) expect(ran.stderr).toContain(name);
};
const expectSilent = (ran: Ran): void => expect(ran).toEqual({ code: 0, stdout: '', stderr: '' });

// ---------------------------------------------------------------------------
// Table 1: status x baseline x a newer task
// ---------------------------------------------------------------------------

type Outcome = 'stop' | 'told' | 'nothing';
/** [status, with its baseline, without one], for a task that no newer one replaced. */
const BY_STATUS: ReadonlyArray<readonly [string, Outcome, Outcome]> = [
  ['pending', 'stop', 'nothing'],
  ['running', 'stop', 'nothing'],
  ['waiting_input', 'stop', 'nothing'],
  ['verifying', 'stop', 'nothing'],
  ['succeeded', 'nothing', 'nothing'],
  ['failed', 'told', 'nothing'],
  ['not_started', 'told', 'nothing'],
  ['cancelled', 'nothing', 'nothing'],
];
/** What was registered after it in the same worktree. Only the first replaces it. */
const NEWER: ReadonlyArray<readonly [string, Partial<TaskSpec> | null, boolean]> = [
  // The primary instance is recorded as null or as the tool's ID.
  ['same seat', { instance: 'claude', status: 'succeeded', baseline: true }, true],
  ['none', null, false],
  ['another seat', { instance: 'claude-2', status: 'succeeded', baseline: true }, false],
  ['cancelled', { status: 'cancelled', baseline: true }, false],
  ['without a baseline', { status: 'succeeded' }, false],
];

const TABLE_1 = BY_STATUS.flatMap(([status, withOne, without]) =>
  [true, false].flatMap((baseline) =>
    NEWER.map(([label, newer, replaces]) => {
      const alone = baseline ? withOne : without;
      return { status, baseline, label, newer, expected: replaces ? ('nothing' as Outcome) : alone };
    })
  )
).map((row, i) => ({ id: `A${i + 1}`, ...row }));

describe('Issue #5054 table 1: which task stands in the way', () => {
  it.each(TABLE_1)('$id $status, baseline $baseline, newer: $label -> $expected', ({ status, baseline, newer, expected }) => {
    const box = makeBox();
    const tasks: TaskSpec[] = [{ n: 1, status, baseline, age: 2 * HOUR }];
    if (newer) tasks.push({ n: 2, status: 'succeeded', ...newer, worktree: 'wt-1', age: HOUR });
    writeDb(box, tasks);
    const ran = check(box, USED);
    if (expected === 'stop') {
      expectStop(ran, shortId(1), 'wt-1', 'title-1', `CM_REBUILD_OVER_TASKS=${shortId(1)}\n`);
      expect(ran.stderr).toContain(`/api/tasks/${taskId(1)}/cancel`);
    } else if (expected === 'told') {
      expect(ran.code, ran.stderr).toBe(0);
      expect(ran.stderr).toContain(`検証が不合格で終わった task 1 件: ${shortId(1)} (wt-1)`);
      expect(ran.stderr).toContain(box.db);
      expect(ran.stderr).not.toContain('ERROR');
    } else {
      expectSilent(ran);
    }
  });
});

// ---------------------------------------------------------------------------
// Table 2: who uses the database x what it holds
// ---------------------------------------------------------------------------

type Use = 'none' | 'using' | 'unknown';
const SEEN: ReadonlyArray<readonly [string, Machine, Use]> = [
  ['no server, nobody has it open', {}, 'none'],
  ['no server, a process has it open (a server on another port)', { holders: [4242] }, 'using'],
  ['a server that has it open', USED, 'using'],
  ['a server that has not', { listeners: [4111], holders: [4242] }, 'unknown'],
  ['lsof fails', { ...USED, fail: 'db' }, 'unknown'],
];

type Content = 'a running verification' | 'an open task' | 'one being registered' | 'a failed task' | 'nothing open' | 'unreadable';
const HOLDS: Record<Content, { tasks: TaskSpec[]; runs: RunSpec[]; names: string[] }> = {
  'a running verification': { tasks: [], runs: [{ id: 7 }], names: ['run:7', 'wt-run-7'] },
  'an open task': { tasks: [{ n: 1, status: 'running', baseline: true }], runs: [], names: [shortId(1), 'wt-1', 'title-1'] },
  'one being registered': { tasks: [{ n: 1, status: 'pending', age: 0 }], runs: [], names: [shortId(1), 'wt-1', 'title-1'] },
  'a failed task': { tasks: [{ n: 1, status: 'failed', baseline: true }], runs: [], names: [shortId(1), 'wt-1'] },
  'nothing open': { tasks: [{ n: 1, status: 'succeeded', baseline: true }], runs: [{ id: 7, status: 'passed' }], names: [] },
  unreadable: { tasks: [], runs: [], names: [] },
};

const TABLE_2 = SEEN.flatMap(([seen, machine, use]) =>
  (Object.keys(HOLDS) as Content[]).map((content) => ({ seen, machine, use, content }))
).map((row, i) => ({ id: `B${i + 1}`, ...row }));

describe('Issue #5054 table 2: who uses the database', () => {
  it.each(TABLE_2)('$id $seen ($use) x $content', ({ machine, use, content }) => {
    const box = makeBox();
    const { tasks, runs, names } = HOLDS[content];
    if (content === 'unreadable') fs.writeFileSync(box.db, 'not a database, not at all, by any reading of it\n');
    else writeDb(box, tasks, runs);
    const ran = check(box, machine);
    const blocking = content === 'a running verification' || content === 'an open task' || content === 'one being registered';
    const stops = use === 'unknown' || (use === 'using' && (blocking || content === 'unreadable'));

    if (stops) {
      expectStop(ran, ...names, box.db);
      expect(ran.stderr.includes('unknown')).toBe(use === 'unknown' || content === 'unreadable');
    } else {
      expect(ran.code, ran.stderr).toBe(0);
      expect(ran.stderr).not.toContain('ERROR: サーバーを止めていません');
      if (content === 'nothing open') expectSilent(ran);
      else for (const name of [...names, box.db]) expect(ran.stderr).toContain(name);
      // Never "there is none" for what could not be read.
      if (content === 'unreadable') expect(ran.stderr).toContain('確かめられませんでした');
    }
    expect(D_LINE.test(ran.stderr)).toBe(content === 'a failed task');
  });
});

describe('Issue #5054 table 2: the server of logs/server.pid, and the database file', () => {
  it('B31 only the parent is in the file, its child has the database open, nothing listens yet: in use', async () => {
    const box = makeBox();
    writeDb(box);
    const { child } = await serverInPidFile(box);
    expectSilent(check(box, { holders: [child] }));
  });

  it('B32 the same, starting up, with a running verification: stops', async () => {
    const box = makeBox();
    writeDb(box, [], [{ id: 7 }]);
    const { child } = await serverInPidFile(box);
    const ran = check(box, { holders: [child] });
    expectStop(ran, 'run:7');
    expect(ran.stderr).not.toContain('unknown');
  });

  it('B33 nothing listens, but the server of the file runs and has not opened it: unknown', async () => {
    const box = makeBox();
    writeDb(box);
    await serverInPidFile(box);
    expectStop(check(box), 'CM_REBUILD_OVER_TASKS=unknown');
  });

  it('B34 the number of the file is another process by now: left out', async () => {
    const box = makeBox();
    writeDb(box, [], [{ id: 7 }]);
    await serverInPidFile(box, HOUR);
    const ran = check(box);
    expect(ran.code, ran.stderr).toBe(0);
    expect(ran.stderr).toContain('run:7');
  });

  it('B35 no database file and no server: there is no task, said in one line, and lsof is not asked about it', () => {
    const box = makeBox();
    const ran = check(box);
    expect(ran).toMatchObject({ code: 0, stdout: '' });
    expect(ran.stderr).toBe(`DB のファイルが無いので task は無いと読みました: ${box.db}\n`);
    expect(lsofCallsOf(box).filter((line) => line.includes(' -- '))).toEqual([]);
  });

  it('B36 no database file, but a server: unknown', () => {
    const box = makeBox();
    expectStop(check(box, { listeners: [4111] }), 'CM_REBUILD_OVER_TASKS=unknown', box.db);
  });

  it.each([
    ['B37', 'listen'],
    ['B38', 'db'],
  ] as const)('%s a warning of lsof about the %s look: unknown', (_id, look) => {
    const box = makeBox();
    writeDb(box);
    expectStop(check(box, { warn: look }), 'CM_REBUILD_OVER_TASKS=unknown');
  });

  it('B39 the port cannot be read: unknown', () => {
    const box = makeBox();
    writeDb(box);
    expectStop(check(box, { fail: 'listen' }), 'CM_REBUILD_OVER_TASKS=unknown');
  });

  it('B40 asks who has this very file open', () => {
    const box = makeBox();
    writeDb(box);
    check(box);
    expect(lsofCallsOf(box)).toEqual([`lsof -nP -iTCP:${PORT} -sTCP:LISTEN -t +w`, `lsof -t +w -- ${box.db}`]);
  });
});

// ---------------------------------------------------------------------------
// The rest
// ---------------------------------------------------------------------------

describe('Issue #5054: what is not counted', () => {
  it('a deleted worktree: neither its tasks nor its runs', () => {
    const box = makeBox();
    writeDb(
      box,
      [{ n: 1, status: 'running', baseline: true, worktree: 'archived:3' }],
      [{ id: 7, worktree: 'archived:3' }]
    );
    expectSilent(check(box, USED));
  });

  it('a pending task without a baseline is one being registered for 60 seconds, not after', () => {
    const young = makeBox();
    writeDb(young, [{ n: 1, status: 'pending', age: 50_000 }]);
    expectStop(check(young, USED), shortId(1));

    const old = makeBox();
    writeDb(old, [{ n: 1, status: 'pending', age: 70_000 }]);
    expectSilent(check(old, USED));
  });

  it('a task that was cancelled no longer stops the next time', () => {
    const box = makeBox();
    writeDb(box, [{ n: 1, status: 'running', baseline: true }]);
    expectStop(check(box, USED), shortId(1));
    const db = new Database(box.db);
    db.prepare("UPDATE tasks SET status = 'cancelled'").run();
    db.close();
    expectSilent(check(box, USED));
  });

  it("a running verification is named with its task's title", () => {
    const box = makeBox();
    writeDb(box, [{ n: 1, status: 'succeeded', baseline: true }], [{ id: 7, task: 1 }]);
    expectStop(check(box, USED), 'run:7', `task ${shortId(1)}`, 'title-1');
  });
});

describe('Issue #5054: the value that goes on', () => {
  const two = (): Box => {
    const box = makeBox();
    writeDb(box, [{ n: 1, status: 'running', baseline: true }], [{ id: 7 }]);
    return box;
  };
  const over = (value: string, machine: Machine = USED): Machine => ({ ...machine, env: { CM_REBUILD_OVER_TASKS: value } });
  const ALL = `run:7,${shortId(1)}`;

  it('prints the value to copy', () => {
    expect(check(two(), USED).stderr).toContain(`  CM_REBUILD_OVER_TASKS=${ALL}\n`);
  });

  it.each([ALL, `${shortId(1)},run:7`, `${ALL},deadbeef,unknown`])('goes on with %s, and says so', (value) => {
    const ran = check(two(), over(value));
    expect(ran.code, ran.stderr).toBe(0);
    expect(ran.stderr).toMatch(/^WARNING: .*承知で進めます: run:7 {2}作業木 wt-run-7/m);
    expect(ran.stderr).toMatch(new RegExp(`^WARNING: .*承知で進めます: ${shortId(1)} {2}作業木 wt-1 .*title-1`, 'm'));
  });

  it.each(['', 'run:7', shortId(1), 'unknown', `run:8,${shortId(1)}`])('does not go on with "%s"', (value) => {
    expectStop(check(two(), over(value)), 'run:7', shortId(1));
  });

  it('needs "unknown" too when something could not be told', () => {
    const notTold: Machine = { listeners: [4111], holders: [4242] };
    const without = check(two(), over(ALL, notTold));
    expectStop(without, `CM_REBUILD_OVER_TASKS=${ALL},unknown`);
    expect(check(two(), over(`${ALL},unknown`, notTold)).code).toBe(0);
  });

  it('"unknown" alone is enough when nothing else stands', () => {
    const box = makeBox();
    const ran = check(box, over('unknown', { listeners: [4111] }));
    expect(ran.code, ran.stderr).toBe(0);
    expect(ran.stderr).toMatch(/^WARNING: .*承知で進めます: unknown/m);
  });
});

describe('Issue #5054: which database is read', () => {
  const looked = (box: Box, env: Record<string, string>): string => {
    const ran = check(box, { env });
    expect(ran.code, ran.stderr).toBe(0);
    return /: (\/.*)\n/.exec(ran.stderr)?.[1] ?? '';
  };

  it("in the server's order, a relative path from the checkout", () => {
    const box = makeBox();
    const at = (name: string): string => path.join(box.project, name);
    expect(looked(box, { CM_DB_PATH: 'a.db', MCBD_DB_PATH: 'b.db', DATABASE_PATH: 'c.db' })).toBe(at('a.db'));
    expect(looked(box, { MCBD_DB_PATH: './x/../b.db', DATABASE_PATH: 'c.db' })).toBe(at('b.db'));
    expect(looked(box, { DATABASE_PATH: at('c.db') })).toBe(at('c.db'));
    // Set but empty: MCBD_DB_PATH is not asked, as the server does not.
    expect(looked(box, { CM_DB_PATH: '', MCBD_DB_PATH: 'b.db', DATABASE_PATH: 'c.db' })).toBe(at('c.db'));
    expect(looked(box, {})).toBe(box.db);
  });

  it('from .env too', () => {
    const box = makeBox();
    fs.writeFileSync(path.join(box.project, '.env'), 'CM_DB_PATH=./data/other.db\n');
    writeDb(box, [], [{ id: 7 }], path.join(box.project, 'data/other.db'));
    expectStop(check(box, USED), 'run:7');
  });

  it("the product's own schema is read", () => {
    const box = makeBox();
    const db = new Database(box.db);
    runMigrations(db);
    const now = Date.now();
    db.prepare(
      `INSERT INTO tasks (id, worktree_id, cli_tool_id, title, goal, contract_json, status, created_at, updated_at)
       VALUES (?, 'wt-1', 'claude', 'title-1', 'goal', '{}', 'pending', ?, ?)`
    ).run(taskId(1), now, now);
    db.prepare(
      `INSERT INTO verification_runs (worktree_id, trigger, status, started_at) VALUES ('wt-2', 'manual', 'running', ?)`
    ).run(now);
    db.close();
    expectStop(check(box, USED), shortId(1), 'title-1', 'run:1', 'wt-2');
  });
});

describe('Issue #5054: what cannot be read', () => {
  it.each([
    ['a status nobody knows', "UPDATE tasks SET status = 'paused'", 'paused'],
    ['a run status nobody knows', "UPDATE verification_runs SET status = 'queued'", 'queued'],
    ['no table', 'DROP TABLE tasks', 'no such table'],
  ])('%s: stops a database in use, and only says so of one that is not', (_label, sql, named) => {
    const box = makeBox();
    writeDb(box, [{ n: 1, status: 'succeeded' }], [{ id: 7, status: 'passed' }]);
    const db = new Database(box.db);
    db.exec(sql);
    db.close();
    expectStop(check(box, USED), named, 'CM_REBUILD_OVER_TASKS=unknown');
    const down = check(box);
    expect(down.code, down.stderr).toBe(0);
    expect(down.stderr).toContain('確かめられませんでした');
    expect(down.stderr).toContain(named);
  });

  it('better-sqlite3 not installed: npm install', () => {
    const box = makeBox();
    writeDb(box);
    fs.unlinkSync(path.join(box.project, 'node_modules'));
    const ran = check(box, USED);
    expectStop(ran, 'better-sqlite3', 'MODULE_NOT_FOUND', 'npm install');
    expect(ran.stderr).not.toContain('npm rebuild');
  });

  // Both are thrown when a database is opened, not when the module is required.
  it.each([
    ['built for another Node', "Object.assign(new Error('NODE_MODULE_VERSION 115'), { code: 'ERR_DLOPEN_FAILED' })", 'ERR_DLOPEN_FAILED'],
    ['without its built part', "new Error('Could not locate the bindings file. Tried:\\n -> build/better_sqlite3.node')", '部品がありません'],
  ])('better-sqlite3 %s: run it with the server\'s Node, rebuild after the server is stopped', (_label, thrown, named) => {
    const box = makeBox();
    writeDb(box);
    const modules = path.join(box.project, 'node_modules');
    fs.unlinkSync(modules);
    fs.mkdirSync(path.join(modules, 'better-sqlite3'), { recursive: true });
    fs.writeFileSync(path.join(modules, 'better-sqlite3/index.js'), `module.exports = function () { throw ${thrown}; };\n`);
    expectStop(check(box, USED), named, 'サーバーと同じ Node', 'サーバーを止めてから npm rebuild better-sqlite3');
  });
});

describe('Issue #5054: a database given by a link', () => {
  /** data/cm.db links to a file in another directory, which holds the tables and what `beside` says. */
  function linked(baseline: boolean): { box: Box; real: string } {
    const box = makeBox();
    const real = path.join(box.root, 'real/cm.db');
    writeDb(box, [{ n: 1, status: 'running', baseline }], [], real);
    fs.symlinkSync(real, box.db);
    return { box, real };
  }

  it('the baseline beside the file it links to counts', () => {
    expectStop(check(linked(true).box, USED), shortId(1), 'title-1');
  });

  it('the baseline beside the link, where the server puts it, counts too', () => {
    const { box } = linked(false);
    const dir = path.join(path.dirname(box.db), 'env-snapshots');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, `${taskId(1)}.json`), '{}');
    expectStop(check(box, USED), shortId(1));
  });

  it('with neither, there is nothing; with one of the two unreadable, it is unknown', () => {
    const { box } = linked(false);
    expectSilent(check(box, USED));
    fs.writeFileSync(path.join(path.dirname(box.db), 'env-snapshots'), 'not a directory');
    expectStop(check(box, USED), 'ENOTDIR', 'CM_REBUILD_OVER_TASKS=unknown');
  });
});

describe('Issue #5054: a port that is not one', () => {
  it.each(['abc', '0', '70000'])('CM_PORT=%s: one ERROR line, nothing looked at, nothing stopped', (port) => {
    const box = makeBox();
    writeDb(box);
    const ran = check(box, { env: { CM_PORT: port } });
    expect(ran.code).toBe(1);
    expect(ran.stderr).toMatch(/^ERROR: サーバーを止めていません。CM_PORT または MCBD_PORT がポート番号ではない[^\n]*\n$/);
    expect(lsofCallsOf(box)).toEqual([]);
    expect(run(box, './scripts/restart-nobuild.sh', { env: { CM_PORT: port } }).code).toBe(1);
    expect(calledOf(box)).toEqual([]);
  });
});

describe('Issue #5054: who is there, and what to do about it', () => {
  const WAIT = '検証が終わるのを待ってください';
  const HEAD = /捨てた task は外せます（[^\n]*ポート[^\n]*token[^\n]*https[^\n]*）:/g;
  const cancelLine = (n: number): string => `curl -X POST http://localhost:${PORT}/api/tasks/${taskId(n)}/cancel`;

  it('a server on the port that has not the database: its PID and working directory', async () => {
    const box = makeBox();
    writeDb(box);
    const { parent } = await serverInPidFile(box);
    fs.rmSync(path.join(box.project, 'logs/server.pid'));
    expectStop(check(box, { listeners: [parent] }), `PID ${parent}（作業ディレクトリ ${box.project}: `);
  });

  it('the server of logs/server.pid alone is named the same way', async () => {
    const box = makeBox();
    writeDb(box);
    const { parent } = await serverInPidFile(box);
    expectStop(check(box), `PID ${parent}（作業ディレクトリ ${box.project}: `);
  });

  it('one whose directory cannot be told: the PID alone', () => {
    const box = makeBox();
    writeDb(box);
    // Above any PID the machine gives out, so that it is nobody's.
    const ran = check(box, { listeners: [999999999] });
    expectStop(ran, 'この DB を開いていません: PID 999999999\n');
    expect(ran.stderr).not.toContain('作業ディレクトリ');
  });

  it('no server, but the database is open: who has it', () => {
    const box = makeBox();
    writeDb(box, [], [{ id: 7 }]);
    const ran = check(box, { holders: [4242, 4243] });
    expectStop(ran, 'この DB を開いている process: PID 4242, 4243（');
    expect(ran.stderr).not.toContain('unknown');
  });

  it('says to wait only when there is something to wait for', () => {
    const nothing = makeBox();
    const unknown = check(nothing, { listeners: [4111] });
    expectStop(unknown, 'CM_REBUILD_OVER_TASKS=unknown');
    expect(unknown.stderr).not.toContain(WAIT);

    const box = makeBox();
    writeDb(box, [], [{ id: 7 }]);
    expectStop(check(box, USED), WAIT);
  });

  it('gives one cancel line a task, and says once how to use them', () => {
    const box = makeBox();
    writeDb(box, [
      { n: 1, status: 'running', baseline: true },
      { n: 2, status: 'pending', baseline: true },
      { n: 3, status: 'failed', baseline: true },
    ]);
    const ran = check(box, USED);
    expect(ran.code).toBe(1);
    for (const n of [1, 2, 3]) expect(ran.stderr).toContain(cancelLine(n));
    expect(ran.stderr.match(HEAD)).toHaveLength(1);
  });

  it('a failed and a not_started task can be cancelled too, and are quiet after', () => {
    const box = makeBox();
    writeDb(box, [
      { n: 1, status: 'failed', baseline: true },
      { n: 2, status: 'not_started', baseline: true },
    ]);
    const ran = check(box, USED);
    expect(ran.code, ran.stderr).toBe(0);
    for (const n of [1, 2]) expect(ran.stderr).toContain(cancelLine(n));
    expect(ran.stderr.match(HEAD)).toHaveLength(1);

    const db = new Database(box.db);
    db.prepare("UPDATE tasks SET status = 'cancelled'").run();
    db.close();
    expectSilent(check(box, USED));
  });
});

describe('Issue #5054: the states the script knows are the ones the product writes', () => {
  const script = createRequire(__filename)('../../../scripts/lib/open-tasks.cjs') as {
    TASK_STATUSES: string[];
    ENDED_RUNS: string[];
  };

  it('of a task', () => {
    expect([...script.TASK_STATUSES].sort()).toEqual([...TASK_STATUSES].sort());
  });

  it('of a verification run', () => {
    // A type only, so its text is read.
    const source = fs.readFileSync(path.join(REPO_ROOT, 'src/lib/db/verification-db.ts'), 'utf8');
    const union = /export type VerificationRunStatus =([^;]*);/.exec(source)?.[1] ?? '';
    const product = [...union.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]);
    expect(product).toContain('running');
    expect(['running', ...script.ENDED_RUNS].sort()).toEqual(product.sort());
  });
});

describe('Issue #5054: it only reads, and keeps quiet where it did before', () => {
  it('leaves the checkout as it was, whatever it answers', () => {
    const box = makeBox();
    writeDb(box, [{ n: 1, status: 'running', baseline: true }]);
    const before = contentsOf(box);
    check(box, USED);
    check(box);
    expect(contentsOf(box)).toEqual(before);
  });

  it('refuses an inherited CM_DB_PATH as the stop does (Issue #4916)', () => {
    const box = makeBox();
    fs.writeFileSync(path.join(box.project, '.env'), 'CM_DB_PATH=./data/cm.db\n');
    const ran = check(box, { env: { CM_DB_PATH: '/elsewhere/cm.db' } });
    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain('ERROR: CM_DB_PATH in the environment differs from .env');
    expect(lsofCallsOf(box)).toEqual([]);
  });

  it("does not add the loader's port warning, and looks at the port of the environment", () => {
    const box = makeBox();
    writeDb(box);
    fs.writeFileSync(path.join(box.project, '.env'), 'CM_PORT=39999\n');
    expectSilent(check(box));
    expect(lsofCallsOf(box)[0]).toContain(`-iTCP:${PORT} `);
  });

  it('takes the port from .env when the environment has none', () => {
    const box = makeBox();
    writeDb(box);
    fs.writeFileSync(path.join(box.project, '.env'), `CM_PORT=${PORT}\n`);
    expectSilent(run(box, 'unset CM_PORT; ./scripts/check-open-tasks.sh'));
    expect(lsofCallsOf(box)[0]).toContain(`-iTCP:${PORT} `);
  });

  it('exits 2 for an argument', () => {
    expect(run(makeBox(), './scripts/check-open-tasks.sh --force').code).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// restart-nobuild.sh
// ---------------------------------------------------------------------------

describe('Issue #5054: restart-nobuild.sh asks before it stops', () => {
  const HEADER = '=== Restarting CommandMate (no build) ===\n';
  const CALLED = ['stop-server.sh', 'start.sh'].map((name) => `${name}|${PORT}|unset`);
  const restart = (box: Box, env: Record<string, string> = {}): Ran => run(box, './scripts/restart-nobuild.sh', { ...USED, env });
  const withTask = (): Box => {
    const box = makeBox();
    writeDb(box, [{ n: 1, status: 'running', baseline: true }]);
    return box;
  };

  it('without the check it would stop and start over an open task (control)', () => {
    const box = withTask();
    mutate(box, 'restart-nobuild.sh', '"$SCRIPT_DIR/check-open-tasks.sh" || exit 1', ':');
    expect(restart(box).code).toBe(0);
    expect(calledOf(box)).toEqual(CALLED);
  });

  it('stops and starts nothing while a task is open', () => {
    const box = withTask();
    expectStop(restart(box), shortId(1), 'wt-1');
    expect(calledOf(box)).toEqual([]);
  });

  it('goes on with the value, which neither the stop nor the start gets', () => {
    const box = withTask();
    const ran = restart(box, { CM_REBUILD_OVER_TASKS: shortId(1) });
    expect(ran.code, ran.stderr).toBe(0);
    expect(ran.stderr).toContain('承知で進めます');
    expect(calledOf(box)).toEqual(CALLED);
  });

  it('is as before when nothing is open', () => {
    const box = makeBox();
    writeDb(box);
    expect(restart(box)).toEqual({ code: 0, stdout: HEADER, stderr: '' });
    expect(calledOf(box)).toEqual(CALLED);
  });

  it('with an inherited CM_DB_PATH that differs from .env: exit 1, the reason once, nothing stopped', () => {
    const box = makeBox();
    writeDb(box);
    fs.writeFileSync(path.join(box.project, '.env'), 'CM_DB_PATH=./data/cm.db\n');
    const ran = restart(box, { CM_DB_PATH: '/elsewhere/cm.db' });
    expect(ran.code).toBe(1);
    expect(ran.stdout).toBe(HEADER);
    expect(ran.stderr.match(/ERROR: CM_DB_PATH in the environment differs from \.env/g)).toHaveLength(1);
    expect(calledOf(box)).toEqual([]);
  });

  it.each(['check-open-tasks.sh', 'lib/open-tasks.cjs'])('ends with an error, stopping nothing, without %s', (name) => {
    const box = makeBox();
    fs.rmSync(path.join(box.project, 'scripts', name));
    const ran = restart(box);
    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain('ERROR: ');
    expect(calledOf(box)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The real check between the real stop and start
// ---------------------------------------------------------------------------

/** A server that has the database open and listens on a free port, under its `npm start`. */
const SERVER = `
const fs = require('node:fs');
fs.openSync(process.argv[1], 'r');
const server = require('node:net').createServer();
server.listen(0, '127.0.0.1', () => process.stdout.write(JSON.stringify({ pid: process.pid, port: server.address().port })));
setTimeout(() => process.exit(0), 60000);
`;
const NPM_START = `
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', process.argv[1], process.argv[2]], { stdio: ['ignore', 'pipe', 'ignore'] });
child.stdout.pipe(process.stdout);
child.once('exit', () => process.exit(0));
setTimeout(() => process.exit(0), 60000);
`;

describe.skipIf(SKIP)('Issue #5054: with the real check, the stop keeps its order and its refusals', () => {
  const started: ChildProcess[] = [];
  const fixtures: Fixture[] = [];
  afterEach(() => {
    endFixtures(fixtures.splice(0));
    started.splice(0);
  });

  /** The box of the stop tests with the stand-in taken out: the real check, on real `lsof` and real ports. */
  function boxWithTheCheck(): { box: StopBox; db: string } {
    const box = makeStopBox();
    for (const name of ['check-open-tasks.sh', 'lib/open-tasks.cjs']) {
      fs.copyFileSync(path.join(REPO_ROOT, 'scripts', name), path.join(box.here, 'scripts', name));
      fs.chmodSync(path.join(box.here, 'scripts', name), 0o755);
    }
    fs.symlinkSync(fs.realpathSync(path.join(REPO_ROOT, 'node_modules')), path.join(box.here, 'node_modules'));
    const db = path.join(box.here, 'data/cm.db');
    writeDb({ db } as Box, [{ n: 1, status: 'succeeded', baseline: true }]);
    return { box, db };
  }

  it('its own server with the database open and no open task: check, then stop, then start', async () => {
    const { box, db } = boxWithTheCheck();
    const parent = spawn(process.execPath, ['-e', NPM_START, SERVER, db], {
      cwd: box.here,
      env: { NODE_ENV: 'test', PATH: '/usr/bin:/bin' },
      stdio: ['ignore', 'pipe', 'ignore'],
      detached: true,
    });
    started.push(parent);
    const [text] = (await once(parent.stdout!, 'data')) as [Buffer];
    const server = JSON.parse(String(text)) as { pid: number; port: number };
    const own = [fixtureOf(parent.pid!), fixtureOf(server.pid)];
    fixtures.push(...own);
    // Only these two may be signalled; the fence of the box holds back anything else.
    fs.appendFileSync(path.join(box.fence, 'allowed'), own.map(({ pid, start }) => `${pid} ${start}\n`).join(''));
    box.procs.set('parent', parent.pid!);
    box.procs.set('server', server.pid);
    writePidFile(box, parent.pid!);

    // One record of the order: the look at who has the database open, the signals, the start.
    const lsof = path.join(box.bin, 'lsof');
    fs.renameSync(lsof, `${lsof}.real`);
    const signals = '$(grep -c . "$FENCE_DIR/sent")';
    fs.writeFileSync(
      lsof,
      `#!/bin/bash\ncase " $* " in *" -- "*) echo "check after ${signals} signals" >> "$FENCE_DIR/calls" ;; esac\nexec "${lsof}.real" "$@"\n`,
      { mode: 0o755 }
    );
    fs.writeFileSync(path.join(box.bin, 'npm'), `#!/bin/bash\necho "npm $* after ${signals} signals" >> "$FENCE_DIR/calls"\n`);

    const ran = await runIn(box, './scripts/restart-nobuild.sh', { port: server.port });

    expect(ran.stderr).not.toContain('ERROR: サーバーを止めていません');
    expect(signalledNames(box)).toContain('server');
    expect(await aliveNames(box)).toEqual([]);
    expect(callsOf(box)).toEqual(['check after 0 signals', `npm start after ${sentTo(box).length} signals`]);
  }, TIMEOUT);

  it("another checkout's server on the port: nothing is stopped and nothing is started", async () => {
    const { box } = boxWithTheCheck();
    const { port } = await SCENES['2 a stranger on P, no file'](box);
    const stranger = [...box.procs.values()];

    const ran = await runIn(box, './scripts/restart-nobuild.sh', { port });

    expect(ran.code).toBe(1);
    // The check ends it: that server has not opened this checkout's database.
    expect(ran.stderr).toContain('CM_REBUILD_OVER_TASKS=unknown');
    expect(ran.stderr).toContain(`（作業ディレクトリ ${box.there}: `);
    expect(ran.stdout).not.toContain('Stopping');
    expect(sentTo(box)).toEqual([]);
    expect(callsOf(box)).toEqual([]);
    expect(stranger.every(pidAlive)).toBe(true);
  }, TIMEOUT);

  it("the consent passes the check only: the stop still refuses another checkout's server", async () => {
    const { box } = boxWithTheCheck();
    const { port } = await SCENES['2 a stranger on P, no file'](box);
    const stranger = [...box.procs.values()];

    const ran = await runIn(box, './scripts/restart-nobuild.sh', { port, env: { CM_REBUILD_OVER_TASKS: 'unknown' } });

    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain(`runs from ${box.there}`);
    expect(sentTo(box)).toEqual([]);
    expect(callsOf(box)).toEqual([]);
    expect(stranger.every(pidAlive)).toBe(true);
  }, TIMEOUT);
});

// ---------------------------------------------------------------------------
// The implementations that are wrong: each is red somewhere
// ---------------------------------------------------------------------------

describe('Issue #5054: a wrong implementation gives another answer', () => {
  const SH = 'check-open-tasks.sh';
  const JS = 'lib/open-tasks.cjs';

  it('M1 reading "no server" from the port alone', async () => {
    const box = makeBox();
    writeDb(box);
    await serverInPidFile(box);
    expect(check(box).code).toBe(1);
    mutate(box, SH, 'if [ -f "$PID_FILE" ]; then', 'if false; then');
    expect(check(box).code).toBe(0);
  });

  it('M2 looking at the parent of server.pid alone', async () => {
    const box = makeBox();
    writeDb(box);
    const { child } = await serverInPidFile(box);
    expect(check(box, { holders: [child] }).code).toBe(0);
    mutate(box, SH, 'TREE=$(process_tree "$NAMED")', 'TREE=$NAMED');
    expect(check(box, { holders: [child] }).code).toBe(1);
  });

  it('M3 not seeing a server on another port that has the database open', () => {
    const box = makeBox();
    writeDb(box, [], [{ id: 7 }]);
    expect(check(box, { holders: [4242] }).code).toBe(1);
    mutate(box, SH, '[ -z "$HOLDERS" ] || USE=${USE:-using}', ':');
    expect(check(box, { holders: [4242] }).code).toBe(0);
  });

  it('M4 lsof without +w', () => {
    const box = makeBox();
    writeDb(box);
    expect(check(box, { warn: 'db' }).code).toBe(1);
    mutate(box, SH, 'lsof -t +w --', 'lsof -t --');
    expect(check(box, { warn: 'db' }).code).toBe(0);
  });

  const replaced = (newer: Partial<TaskSpec>): Box => {
    const box = makeBox();
    writeDb(box, [
      { n: 1, status: 'running', baseline: true, age: 2 * HOUR },
      { n: 2, status: 'succeeded', worktree: 'wt-1', ...newer },
    ]);
    return box;
  };

  it.each([
    ['M5 a newer task of another seat replaces', { instance: 'claude-2', baseline: true }, '[task.worktree_id, task.cli_tool_id, task.instance_id ?? task.cli_tool_id]', 'task.worktree_id'],
    ['M6a a newer cancelled task replaces', { status: 'cancelled', baseline: true }, "other.status !== 'cancelled' && ", ''],
    ['M6b a newer task without a baseline replaces', {}, ' && hasBaseline(other)', ''],
  ])('%s', (_label, newer, from, to) => {
    const box = replaced(newer);
    expect(check(box, USED).code).toBe(1);
    mutate(box, JS, from, to);
    expect(check(box, USED).code).toBe(0);
  });

  it('M7 counting a running verification only when it has a task', () => {
    const box = makeBox();
    writeDb(box, [], [{ id: 7 }]);
    expect(check(box, USED).code).toBe(1);
    mutate(box, JS, 'for (const run of runs) {', 'for (const run of runs.filter((r) => tasks.some((t) => t.id === r.task_id))) {');
    expect(check(box, USED).code).toBe(0);
  });

  it('M8 reading "unknown" as "none"', () => {
    const box = makeBox();
    writeDb(box);
    const notTold = { listeners: [4111], holders: [4242] };
    expect(check(box, notTold).code).toBe(1);
    mutate(box, SH, 'USE=unknown\n', 'USE=none\n');
    expect(check(box, notTold).code).toBe(0);
  });

  it.each([
    ['M9a a value with more in it does not go on', 'held.every((token) => given.has(token))', 'held.length === given.size && held.every((token) => given.has(token))', 'run:7,run:8,deadbeef', 0, 1],
    ['M9b a value with less in it goes on', 'held.every(', 'held.some(', 'run:7', 1, 0],
  ] as const)('%s', (_label, from, to, value, right, wrong) => {
    const box = makeBox();
    writeDb(box, [], [{ id: 7 }, { id: 8 }]);
    const given: Machine = { ...USED, env: { CM_REBUILD_OVER_TASKS: value } };
    expect(check(box, given).code).toBe(right);
    mutate(box, JS, from, to);
    expect(check(box, given).code).toBe(wrong);
  });

  it('M10a restart-nobuild.sh without the unset', () => {
    const box = makeBox();
    writeDb(box, [], [{ id: 7 }]);
    mutate(box, 'restart-nobuild.sh', 'unset CM_REBUILD_OVER_TASKS', ':');
    run(box, './scripts/restart-nobuild.sh', { ...USED, env: { CM_REBUILD_OVER_TASKS: 'run:7' } });
    expect(calledOf(box)).toEqual([`stop-server.sh|${PORT}|run:7`, `start.sh|${PORT}|run:7`]);
  });

  it('M11 telling of a succeeded task', () => {
    const box = makeBox();
    writeDb(box, [{ n: 1, status: 'succeeded', baseline: true }]);
    expectSilent(check(box, USED));
    mutate(box, JS, "const FAILED = ['failed', 'not_started'];", "const FAILED = ['failed', 'not_started', 'succeeded'];");
    expect(check(box, USED).stderr).toMatch(D_LINE);
  });
});

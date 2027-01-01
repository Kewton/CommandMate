/**
 * A run of only a part of the gates a contract asks for does not move the task (Issue #4978).
 *
 * `commandmate verify --gates …`, the web pane's "re-run only the failed gates" and
 * `commandmate wait --require-work` all start a run that judges less than the contract asks for.
 * Such a run used to walk the task like a whole one: passed closed it as `succeeded` for good, and
 * no later full run could take that back.
 *
 * The expected values of every row are written in gate-partial-run-task-4978.oracle.ts. The runner,
 * the task tables, the state machine, git and the gate processes are real; the env probes and the
 * failure notifier are fakes. Everything runs in a :memory: database and temp dirs under os.tmpdir().
 *
 * @vitest-environment node
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { execFileSync } from 'child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runMigrations } from '@/lib/db/db-migrations';
import { createTask, getTask, getVerificationRun, upsertWorktree } from '@/lib/db';
import { insertTaskEvent } from '@/lib/db/task-events-db';
import { parseTaskContract } from '@/lib/tasks/contract-parser';
import { cancelVerification, startVerification, waitForVerification } from '@/lib/verification/gate-runner';
import { ENV_SNAPSHOT_VERSION, type EnvSnapshot } from '@/lib/verification/env-snapshot';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import { removeTempDir } from '@tests/helpers/temp-dir';
import {
  NO_LIST_NAMED,
  SELECTIONS,
  SELECTION_CASES,
  SELECTION_CASE_COUNT,
  TABLE1_AXES,
  TABLE1_ROWS,
  TABLE2A_AXES,
  TABLE2A_ROWS,
  TABLE2B_AXES,
  TABLE2B_ROWS,
  TABLE3_AXES,
  TABLE3_ROWS,
  UNKNOWN_GATE_ID,
  expectedTable1,
  expectedTable2a,
  expectedTable2b,
  isTable1Excluded,
  type BeforeStatus,
  type RunObservation,
} from './gate-partial-run-task-4978.oracle';

declare module '@/lib/db/db-instance' {
  export function setMockDb(db: Database.Database): void;
}

vi.mock('@/lib/db/db-instance', () => {
  let mockDb: Database.Database | null = null;
  return {
    getDbInstance: () => {
      if (!mockDb) throw new Error('Mock database not initialized');
      return mockDb;
    },
    setMockDb: (db: Database.Database) => {
      mockDb = db;
    },
    closeDbInstance: () => {
      mockDb?.close();
      mockDb = null;
    },
  };
});

/** Baselines by task id (asked for by the env-clean gate), and what the probes see now. */
const env = vi.hoisted(() => ({
  baselines: new Map<string, unknown>(),
  current: null as unknown,
}));

vi.mock('@/lib/verification/env-snapshot', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/verification/env-snapshot')>()),
  loadEnvSnapshot: (taskId: string) => env.baselines.get(taskId) ?? null,
  captureEnvSnapshot: async () => env.current,
}));

const pushes = vi.hoisted(() => [] as { taskId: string | null; status: string }[]);

vi.mock('@/lib/push/failure-push-notifier', () => ({
  notifyVerificationFailurePush: async (input: { taskId: string | null; status: string }) => {
    pushes.push({ taskId: input.taskId, status: input.status });
  },
}));

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const WT_ID = 'wt-4978';
const START_BOUND_MS = 30_000;

let db: Database.Database;
let migrated: Buffer | null = null;
const tempDirs: string[] = [];
const templates = new Map<string, string>();

// ------------------------------------------------------------------------------------- fixtures

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

const PARK = 'touch .git/parked; sleep 60';

function verifyYaml(ids: string[], options: { a?: string; baseRef?: string; extra?: string } = {}): string {
  const gates = ids.map((id) => `  - id: ${id}\n    command: "${id === 'a' ? (options.a ?? 'true') : 'true'}"\n`);
  return `version: 1\ngates:\n${gates.join('')}options:\n  baseRef: ${options.baseRef ?? 'main'}\n${options.extra ?? ''}`;
}

/** A repository on branch `work`; built once per shape, copied for each test. */
function template(yaml: string | null, work: 'committed' | 'none'): string {
  const key = JSON.stringify([yaml, work]);
  const known = templates.get(key);
  if (known) return known;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'partial-4978-template-')));
  templates.set(key, dir);
  git(['init', '--template=', '-b', 'main'], dir);
  git(['config', 'user.email', 'partial@example.test'], dir);
  git(['config', 'user.name', 'Partial'], dir);
  git(['config', 'commit.gpgsign', 'false'], dir);
  writeFileSync(join(dir, 'README.md'), 'base\n');
  if (yaml !== null) {
    mkdirSync(join(dir, '.commandmate'));
    writeFileSync(join(dir, '.commandmate', 'verify.yaml'), yaml);
  }
  git(['add', '-A'], dir);
  git(['commit', '-m', 'base'], dir);
  git(['checkout', '-b', 'work'], dir);
  if (work === 'committed') {
    writeFileSync(join(dir, 'work.txt'), 'agent output\n');
    git(['add', '-A'], dir);
    git(['commit', '-m', 'work'], dir);
  }
  return dir;
}

function createRepo(yaml: string | null, work: 'committed' | 'none' = 'committed'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'partial-4978-')));
  tempDirs.push(dir);
  cpSync(template(yaml, work), dir, { recursive: true });
  upsertWorktree(db, { id: WT_ID, name: 'feature/4978', path: dir, repositoryPath: dir, repositoryName: 'fixture' });
  return dir;
}

function snapshot(homeEntries: string[] = []): EnvSnapshot {
  const probe = (keys: string[]) => ({
    status: 'ok' as const,
    entries: keys.map((key) => ({ key, detail: null, anchor: null })),
    reason: null,
  });
  return {
    version: ENV_SNAPSHOT_VERSION,
    capturedAt: 1_700_000_000_000,
    worktreeId: WT_ID,
    probes: {
      listeners: probe([]),
      'tmux-sessions': probe([]),
      'home-entries': probe(homeEntries),
      'commandmate-entries': probe([]),
    },
  };
}

interface ContractShape {
  verify?: string;
  success?: string;
  allow?: string;
}

const PAST = { created: 1_000, started: 2_000, updated: 3_000, finished: 4_000, run: 900 };

/** A task with every column set to a value no run would write, and one event already in its log. */
function seedTask(before: BeforeStatus | 'verifying', contract: ContractShape = {}): string {
  const { id } = createTask(db, {
    worktreeId: WT_ID,
    cliToolId: 'claude',
    contractPath: '.commandmate/tasks/t.yaml',
    contract: parseTaskContract(
      `version: 1\ntitle: t\ngoal: do the work\nscope:\n  allow: ["${contract.allow ?? '**'}"]\n` +
        (contract.verify ? `verify:\n${contract.verify}` : '') +
        (contract.success ? `success:\n${contract.success}` : ''),
      'task.yaml'
    ),
    status: 'running',
  });
  insertTaskEvent(db, { taskId: id, event: 'message_sent', fromStatus: 'pending', toStatus: 'running', createdAt: PAST.started });
  const open = before === 'running' || before === 'waiting_input' || before === 'verifying';
  db.prepare(
    'UPDATE tasks SET status = ?, created_at = ?, started_at = ?, updated_at = ?, finished_at = ?, last_verification_run_id = ? WHERE id = ?'
  ).run(before, PAST.created, PAST.started, PAST.updated, open ? null : PAST.finished, PAST.run, id);
  env.baselines.set(id, snapshot());
  return id;
}

interface RawTask {
  status: string;
  last_verification_run_id: number | null;
  started_at: number | null;
  updated_at: number;
  finished_at: number | null;
}
interface RawEvent {
  event: string;
  from_status: string | null;
  to_status: string | null;
  payload_json?: string | null;
}

const rawTask = (id: string): RawTask => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as RawTask;
const rawEvents = (id: string): RawEvent[] =>
  db.prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY id ASC').all(id) as RawEvent[];

interface RunRequest {
  repo: string;
  taskId: string;
  gateIds?: string[];
  /** Name the task (`wait --require-work`) or let the run find it (the web pane). */
  nameTask?: boolean;
  /** Stop the run once its parked gate is executing; called first with the run in flight. */
  cancelWhenParked?: (() => void) | true;
}

async function runGates(request: RunRequest): Promise<number> {
  const { runId } = await startVerification({
    worktreeId: WT_ID,
    worktreePath: request.repo,
    trigger: request.nameTask ? 'wait' : 'api',
    taskId: request.nameTask ? request.taskId : undefined,
    gateIds: request.gateIds,
  });
  if (request.cancelWhenParked) {
    const marker = join(request.repo, '.git', 'parked');
    const deadline = Date.now() + START_BOUND_MS;
    while (!existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(existsSync(marker)).toBe(true);
    if (request.cancelWhenParked !== true) request.cancelWhenParked();
    const completion = waitForVerification(runId);
    await cancelVerification(runId);
    await completion;
  } else {
    await waitForVerification(runId);
  }
  return runId;
}

const nameOfTask = (id: string | null | undefined, taskId: string): 'this-task' | 'other' | 'none' =>
  id === taskId ? 'this-task' : id ? 'other' : 'none';

/** Run, and read back everything the run could have left: its record, the pushes, every task column, the log. */
async function observe(request: RunRequest): Promise<RunObservation> {
  const { taskId } = request;
  const taskBefore = rawTask(taskId);
  const eventsBefore = rawEvents(taskId);
  pushes.length = 0;

  const runId = await runGates(request);

  const run = getVerificationRun(db, runId);
  const taskAfter = rawTask(taskId);
  const eventsAfter = rawEvents(taskId);
  expect(eventsAfter.slice(0, eventsBefore.length)).toStrictEqual(eventsBefore);
  const untouched = JSON.stringify(taskAfter) === JSON.stringify(taskBefore);
  const mark = (before: number | null, after: number | null): string => (before === after ? 'kept' : 'stamped');
  const runName = (id: number | null | undefined): string => (id === runId ? 'this-run' : String(id));
  return {
    run: {
      status: String(run?.status),
      task: nameOfTask(run?.taskId, taskId),
      gates: (run?.gates ?? []).map((gate) => `${gate.gateId}:${gate.status}`),
    },
    push: pushes.map((push) => `${nameOfTask(push.taskId, taskId)} ${push.status}`),
    task: untouched
      ? 'untouched'
      : {
          status: taskAfter.status,
          lastRun: runName(taskAfter.last_verification_run_id),
          startedAt: mark(taskBefore.started_at, taskAfter.started_at),
          updatedAt: mark(taskBefore.updated_at, taskAfter.updated_at),
          finishedAt: mark(taskBefore.finished_at, taskAfter.finished_at),
        },
    events: eventsAfter.slice(eventsBefore.length).map((row) => {
      const payload = JSON.parse(row.payload_json ?? '{}') as { runId?: number };
      return `${row.event} ${row.from_status}>${row.to_status ?? 'refused'} ${runName(payload.runId)}`;
    }),
  };
}

beforeEach(async () => {
  if (!migrated) {
    const fresh = new Database(':memory:');
    runMigrations(fresh);
    migrated = fresh.serialize();
    fresh.close();
  }
  db = new Database(migrated);
  db.pragma('foreign_keys = ON');
  const { setMockDb } = await import('@/lib/db/db-instance');
  setMockDb(db);
  env.baselines.clear();
  env.current = snapshot();
  pushes.length = 0;
});

afterEach(() => {
  db.close();
  for (const dir of tempDirs.splice(0)) removeTempDir(dir);
});

afterAll(() => {
  for (const dir of templates.values()) removeTempDir(dir);
  templates.clear();
});

// --------------------------------------------------------------------------------------- tables

const LIST_AB: ContractShape = { verify: '  gates: [a, b]\n' };
const ABC = ['a', 'b', 'c'];

function repoForEnd(end: unknown): string {
  switch (end) {
    case 'failed':
      return createRepo(verifyYaml(ABC, { a: 'false' }));
    case 'not_started':
      return createRepo(verifyYaml(ABC), 'none');
    case 'cancelled':
      return createRepo(verifyYaml(ABC, { a: PARK }));
    case 'error':
      // No base to judge the work against: the run reaches no verdict.
      return createRepo(verifyYaml(ABC, { baseRef: 'no-such-ref' }));
    case 'no-config':
      return createRepo(null);
    default:
      return createRepo(verifyYaml(ABC));
  }
}

const table1 = defineTableTest<RunObservation>({
  name: 'table 1: what was selected x how the run ended x the status before x how the task was found',
  axes: TABLE1_AXES,
  exclude: [{ when: isTable1Excluded, reason: 'a run that names no gate cannot name an unknown one' }],
  oracle: expectedTable1,
  run: async (row: TableRow) => {
    const repo = repoForEnd(row.end);
    const taskId = seedTask(row.before as BeforeStatus, LIST_AB);
    const named = SELECTIONS[String(row.selection)];
    return observe({
      repo,
      taskId,
      gateIds: row.end === 'unknown-id' ? [...(named ?? []), UNKNOWN_GATE_ID] : named,
      nameTask: row.route === 'named-task',
      cancelWhenParked: row.end === 'cancelled' ? true : undefined,
    });
  },
});

const table2a = defineTableTest<RunObservation>({
  name: 'table 2a: what "all" is when the contract lists no gates',
  axes: TABLE2A_AXES,
  oracle: expectedTable2a,
  run: async (row: TableRow) => {
    const repo = createRepo(
      verifyYaml(['a', 'b'], { extra: row.envClean === 'verify.yaml' ? '  requireEnvClean: true\n' : '' })
    );
    const taskId = seedTask('running', {
      success:
        `  requireWorkEvidence: ${row.requireWorkEvidence}\n  requireScopeClean: ${row.requireScopeClean}\n` +
        (row.envClean === 'contract' ? '  requireEnvClean: true\n' : ''),
    });
    return observe({ repo, taskId, gateIds: NO_LIST_NAMED[String(row.named)] });
  },
});

const table2b = defineTableTest<RunObservation>({
  name: 'table 2b: a built-in the contract lists by name counts, whatever its flag says',
  axes: TABLE2B_AXES,
  oracle: expectedTable2b,
  run: async (row: TableRow) => {
    const listed = String(row.listed);
    const flag = (id: string): boolean => id === listed && row.flag === true;
    const repo = createRepo(verifyYaml(['a', 'b']));
    const taskId = seedTask('running', {
      verify: `  gates: [a, ${listed}]\n`,
      success:
        `  requireWorkEvidence: ${flag('work-evidence')}\n  requireScopeClean: ${flag('scope')}\n` +
        `  requireEnvClean: ${flag('env-clean')}\n`,
    });
    const named: Record<string, string[] | undefined> = {
      none: undefined,
      'keeps-it': ['a', listed],
      'drops-it': ['a'],
      'only-it': [listed],
    };
    return observe({ repo, taskId, gateIds: named[String(row.named)] });
  },
});

const table3 = defineTableTest<RunObservation>({
  name: 'table 3: a run that names a task already closed',
  axes: TABLE3_AXES,
  oracle: expectedTable1,
  run: async (row: TableRow) => {
    const repo = repoForEnd(row.end);
    const taskId = seedTask(row.before as BeforeStatus, LIST_AB);
    return observe({ repo, taskId, gateIds: SELECTIONS[String(row.selection)], nameTask: true });
  },
});

it('pins how many rows the tables have', () => {
  expect({ total: table1.total, excluded: table1.excluded, kept: table1.rows.length }).toEqual(TABLE1_ROWS);
  expect([table2a.rows.length, table2b.rows.length, table3.rows.length]).toEqual([TABLE2A_ROWS, TABLE2B_ROWS, TABLE3_ROWS]);
  expect(Object.keys(SELECTION_CASES)).toHaveLength(SELECTION_CASE_COUNT);
});

describe('table 2c: the shapes the products do not reach', () => {
  for (const [name, shape] of Object.entries(SELECTION_CASES)) {
    it(name, async () => {
      const config = {
        abc: verifyYaml(ABC),
        ab: verifyYaml(['a', 'b']),
        unusable: 'version: 1\ngates: []\n',
      }[shape.config ?? 'abc'];
      const repo = createRepo(config);
      const taskId = seedTask('running', shape);
      expect(await observe({ repo, taskId, gateIds: shape.gateIds })).toStrictEqual(shape.expected);
    });
  }
});

// -------------------------------------------------------------------------------- around the run

describe('while and after a run of a part', () => {
  it('leaves the task alone while the run is in flight, not only once it ended', async () => {
    const repo = repoForEnd('cancelled');
    const taskId = seedTask('running', LIST_AB);
    const before = rawTask(taskId);
    let inFlight: unknown;
    await runGates({
      repo,
      taskId,
      gateIds: ['a'],
      cancelWhenParked: () => {
        inFlight = { task: rawTask(taskId), events: rawEvents(taskId).length };
      },
    });
    expect(inFlight).toStrictEqual({ task: before, events: 1 });
  });

  it('a part that passed does not keep a later full run from failing the task, nor the next from passing it', async () => {
    const repo = createRepo(verifyYaml(ABC));
    const taskId = seedTask('failed', LIST_AB);
    const yaml = join(repo, '.commandmate', 'verify.yaml');

    await runGates({ repo, taskId, gateIds: ['b'] });
    expect(getTask(db, taskId)?.status).toBe('failed');

    writeFileSync(yaml, verifyYaml(ABC, { a: 'false' }));
    const red = await runGates({ repo, taskId });
    expect(getTask(db, taskId)).toMatchObject({ status: 'failed', lastVerificationRunId: red });

    await runGates({ repo, taskId, gateIds: ['b'] });
    expect(getTask(db, taskId)).toMatchObject({ status: 'failed', lastVerificationRunId: red });

    writeFileSync(yaml, verifyYaml(ABC));
    const green = await runGates({ repo, taskId });
    expect(getTask(db, taskId)).toMatchObject({ status: 'succeeded', lastVerificationRunId: green });
    expect(rawEvents(taskId).slice(1).map((row) => row.event)).toEqual([
      'verify_started',
      'verify_failed',
      'verify_started',
      'verify_passed',
    ]);
  });

  it('after a part passed, a run that names no task still finds the contract and judges its scope', async () => {
    const repo = createRepo(verifyYaml(ABC), 'none');
    const taskId = seedTask('running', { ...LIST_AB, allow: 'allowed/**' });
    mkdirSync(join(repo, 'allowed'));
    writeFileSync(join(repo, 'allowed', 'work.txt'), 'agent output\n');
    const part = await observe({ repo, taskId, gateIds: ['a'] });
    expect(part).toStrictEqual({
      run: { status: 'passed', task: 'this-task', gates: ['work-evidence:passed', 'scope:passed', 'a:passed'] },
      push: ['this-task passed'],
      task: 'untouched',
      events: [],
    });

    writeFileSync(join(repo, 'outside.txt'), 'not in the allow list\n');
    const full = await observe({ repo, taskId });
    expect(full.run).toEqual({
      status: 'failed',
      task: 'this-task',
      gates: ['work-evidence:passed', 'scope:failed', 'a:passed', 'b:passed'],
    });
    expect(full.task).toMatchObject({ status: 'failed' });
  });
});

describe('a task left in `verifying` by a server that died mid-run', () => {
  it('a part that passed leaves it there', async () => {
    const repo = createRepo(verifyYaml(ABC));
    const taskId = seedTask('verifying', LIST_AB);
    expect(await observe({ repo, taskId, gateIds: ['a'] })).toStrictEqual({
      run: { status: 'passed', task: 'this-task', gates: ['work-evidence:passed', 'scope:passed', 'a:passed'] },
      push: ['this-task passed'],
      task: 'untouched',
      events: [],
    });
  });

  it('a run of everything the contract asks for closes it', async () => {
    const repo = createRepo(verifyYaml(ABC));
    const taskId = seedTask('verifying', LIST_AB);
    expect(await observe({ repo, taskId, gateIds: ['a', 'b'] })).toStrictEqual({
      run: { status: 'passed', task: 'this-task', gates: ['work-evidence:passed', 'scope:passed', 'a:passed', 'b:passed'] },
      push: ['this-task passed'],
      task: { status: 'succeeded', lastRun: 'this-run', startedAt: 'kept', updatedAt: 'stamped', finishedAt: 'stamped' },
      // Already `verifying`, so the start is refused; the verdict still applies.
      events: ['verify_started verifying>refused this-run', 'verify_passed verifying>succeeded this-run'],
    });
  });
});

describe('a run of a part is still judged by the contract', () => {
  const logOf = (gateId: string): string =>
    (db.prepare('SELECT log_tail FROM verification_gate_results WHERE gate_id = ?').get(gateId) as { log_tail: string }).log_tail;

  it('scope: reads the allow list of the contract', async () => {
    const repo = createRepo(verifyYaml(ABC));
    const taskId = seedTask('running', { ...LIST_AB, allow: 'allowed/**' });
    expect(await observe({ repo, taskId, gateIds: ['a'] })).toStrictEqual({
      run: { status: 'failed', task: 'this-task', gates: ['work-evidence:passed', 'scope:failed', 'a:passed'] },
      push: ['this-task failed'],
      task: 'untouched',
      events: [],
    });
    expect(logOf('scope')).toContain('work.txt');
  });

  it('env-clean: compares with the baseline of the task', async () => {
    const repo = createRepo(verifyYaml(ABC));
    const taskId = seedTask('running', { ...LIST_AB, success: '  requireEnvClean: true\n' });
    env.current = snapshot(['.left-behind-4978']);
    expect(await observe({ repo, taskId, gateIds: ['a'] })).toStrictEqual({
      run: {
        status: 'failed',
        task: 'this-task',
        gates: ['work-evidence:passed', 'scope:passed', 'env-clean:failed', 'a:passed'],
      },
      push: ['this-task failed'],
      task: 'untouched',
      events: [],
    });
    expect(logOf('env-clean')).toContain('.left-behind-4978');
  });

  it('requireCommit: uncommitted work is not work evidence', async () => {
    const repo = createRepo(verifyYaml(ABC), 'none');
    writeFileSync(join(repo, 'work.txt'), 'not committed\n');
    const taskId = seedTask('running', { ...LIST_AB, success: '  requireCommit: true\n' });
    expect(await observe({ repo, taskId, gateIds: ['a'] })).toStrictEqual({
      run: { status: 'not_started', task: 'this-task', gates: ['work-evidence:failed', 'scope:skipped', 'a:skipped'] },
      push: ['this-task not_started'],
      task: 'untouched',
      events: [],
    });
    expect(logOf('work-evidence')).toContain('success.requireCommit (task contract)');
  });
});

/**
 * Issue #4490 PR1 — an archived row never changes after the delete (design
 * `design-4490-pr1-v4.md` §4・§4b・§4c, invariants I6・I12).
 *
 * Three layers:
 *
 * 1. Every column of every history table: an UPDATE of an archived row is
 *    ignored by the database (the v73 trigger), whatever statement issues it.
 *    That covers every writer by id at once — it is one SQL statement, so "is
 *    it archived" and "write" cannot be split by a delete in between (I6).
 * 2. The writers the design names, called after the delete with the archived
 *    row's id: the row is as the delete left it (I12). The cost sample is
 *    recorded again under a re-created worktree with the same ID and the same
 *    session id (Q6: the archived row is kept, the new sample is dropped).
 * 3. The readers by id outside the API (§4b) and the existing sweeps (§4c,
 *    Q7) treat an archived row as gone / leave it.
 *
 * Negative controls: the same calls on a live row do write.
 *
 * @vitest-environment node
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '@/lib/db/db-migrations';
import { deleteWorktreesByIds } from '@/lib/db/worktree-db';
import {
  createGateResult,
  finishGateResult,
  finishVerificationRun,
  getVerificationRun,
} from '@/lib/db/verification-db';
import { getTask, updateTaskStatus } from '@/lib/db/tasks-db';
import { applyTaskEvent } from '@/lib/tasks/task-transition-service';
import { cleanupOldTimers, getTimerById, updateTimerStatus } from '@/lib/db/timer-db';
import {
  getAskCorrelation,
  pruneAskCorrelations,
  recordAskNativeInput,
  recordAskSendOutcome,
  reserveAsk,
} from '@/lib/db/ask-correlation-db';
import { recordAgentSessionCost } from '@/lib/db/agent-session-cost-db';
import { setMessageRequestId, updateMessageContent, updatePromptData } from '@/lib/db/chat-db';
import { readScheduleRunStatus } from '@/lib/db/mem-close-db';
import { getRelayById } from '@/lib/db/relay-db';

const T0 = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

/** The history tables of design §1, and gates (through their run). */
const HISTORY_TABLES = [
  'verification_runs',
  'verification_gate_results',
  'tasks',
  'execution_logs',
  'session_relays',
  'chat_messages',
  'agent_session_costs',
  'agent_role_launch_records',
  'ask_correlations',
  'worktree_memos',
  'worktree_todos',
  'timer_messages',
];

let db: Database.Database;

function insertWorktree(id: string): void {
  db.prepare(
    `INSERT INTO worktrees (id, name, path, repository_path, repository_name, branch)
     VALUES (?, ?, ?, '/cm-4490', 'repo', ?)`
  ).run(id, id, `/cm-4490/${id}`, `b-${id}`);
}

/** One row per history table for `wt`, each still in flight where it can be. */
function seed(wt: string, s: string): void {
  db.prepare(
    `INSERT INTO scheduled_executions (id, worktree_id, name, message, created_at, updated_at)
     VALUES (?, ?, ?, 'm', ?, ?)`
  ).run(`sch-${s}`, wt, `nightly-${s}`, T0, T0);
  const run = db
    .prepare(`INSERT INTO verification_runs (worktree_id, trigger, status, started_at) VALUES (?, 'manual', 'running', ?)`)
    .run(wt, T0);
  db.prepare(
    `INSERT INTO verification_gate_results (run_id, gate_id, command, status, started_at) VALUES (?, 'lint', 'npm run lint', 'running', ?)`
  ).run(run.lastInsertRowid, T0);
  db.prepare(
    `INSERT INTO tasks (id, worktree_id, cli_tool_id, title, goal, contract_json, status, created_at, updated_at)
     VALUES (?, ?, 'claude', 't', 'g', '{}', 'running', ?, ?)`
  ).run(`00000000-0000-4000-8000-00000000000${s}`, wt, T0, T0);
  db.prepare(
    `INSERT INTO execution_logs (id, schedule_id, worktree_id, message, status, started_at, created_at)
     VALUES (?, ?, ?, 'm', 'running', ?, ?)`
  ).run(`log-${s}`, `sch-${s}`, wt, T0, T0);
  db.prepare(
    `INSERT INTO session_relays (id, from_worktree_id, from_instance_id, to_worktree_id, to_instance_id,
       state, pending_kind, pending_body, payload_id, created_at, updated_at, expires_at)
     VALUES (?, ?, 'claude', ?, 'codex', 'pending', 'reply', 'body', 'p1', ?, ?, ?)`
  ).run(`relay-${s}`, wt, wt, T0, T0, T0 + DAY);
  db.prepare(
    `INSERT INTO chat_messages (id, worktree_id, role, content, timestamp) VALUES (?, ?, 'assistant', 'c', ?)`
  ).run(`msg-${s}`, wt, T0);
  db.prepare(
    `INSERT INTO agent_session_costs (session_id, worktree_id, cli_tool_id, date, cost, first_seen_at, observed_at)
     VALUES (?, ?, 'opencode', '2027-01-15', 1.5, ?, ?)`
  ).run(`ses-${s}`, wt, T0, T0);
  db.prepare(
    `INSERT INTO agent_role_launch_records (id, worktree_id, instance_id, cli_tool_id, phase,
       session_generation, source, recorded_at)
     VALUES (?, ?, 'claude', 'claude', 'requested', 'g1', 'test', ?)`
  ).run(`launch-${s}`, wt, T0);
  db.prepare(
    `INSERT INTO ask_correlations (ask_id, worktree_id, instance_id, cli_tool_id, body_digest, created_at, updated_at)
     VALUES (?, ?, 'claude', 'claude', 'digest', ?, ?)`
  ).run(`ask-${s}`, wt, T0, T0);
  db.prepare(
    `INSERT INTO worktree_memos (id, worktree_id, position, created_at, updated_at) VALUES (?, ?, 0, ?, ?)`
  ).run(`memo-${s}`, wt, T0, T0);
  db.prepare(
    `INSERT INTO worktree_todos (id, worktree_id, content, created_at, updated_at) VALUES (?, ?, 'x', ?, ?)`
  ).run(`todo-${s}`, wt, T0, T0);
  db.prepare(
    `INSERT INTO timer_messages (id, worktree_id, cli_tool_id, message, delay_ms, scheduled_send_time, status, created_at)
     VALUES (?, ?, 'claude', 'm', 1, ?, 'sending', ?)`
  ).run(`timer-${s}`, wt, T0, T0);
}

function historyImage(): Record<string, unknown[]> {
  return Object.fromEntries(
    HISTORY_TABLES.map((table) => [
      table,
      db.prepare(`SELECT rowid AS __rowid, * FROM "${table}" ORDER BY rowid`).all(),
    ])
  );
}

const TASK_1 = '00000000-0000-4000-8000-000000000001';

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db);
  insertWorktree('wt-gone');
  insertWorktree('wt-live');
  seed('wt-gone', '1');
  seed('wt-live', '2');
  deleteWorktreesByIds(db, ['wt-gone']);
});

afterEach(() => {
  db.close();
});

// ---------------------------------------------------------------------------
// 1. Any UPDATE of any column of an archived row is ignored
// ---------------------------------------------------------------------------

describe('#4490 I6: an archived row ignores every UPDATE, in the statement that issues it', () => {
  const cases: Array<[string, string]> = [];
  {
    const probe = new Database(':memory:');
    runMigrations(probe);
    for (const table of HISTORY_TABLES) {
      for (const { name } of probe.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>) {
        cases.push([table, name]);
      }
    }
    probe.close();
  }

  it.each(cases)('%s.%s', (table, column) => {
    const archivedRow =
      table === 'verification_gate_results'
        ? (db
            .prepare(
              `SELECT g.rowid AS r FROM verification_gate_results g JOIN verification_runs v ON v.id = g.run_id
                WHERE v.worktree_id LIKE 'archived:%'`
            )
            .get() as { r: number })
        : (db
            .prepare(
              `SELECT rowid AS r FROM "${table}" WHERE ${
                table === 'session_relays' ? 'from_worktree_id' : 'worktree_id'
              } LIKE 'archived:%'`
            )
            .get() as { r: number });
    expect(archivedRow).toBeDefined();
    const before = historyImage();
    const changes = db
      .prepare(`UPDATE "${table}" SET "${column}" = "${column}" WHERE rowid = ?`)
      .run(archivedRow.r).changes;
    expect(changes).toBe(0);
    expect(historyImage()).toEqual(before);
  });

  it('negative control: the same UPDATE on a live row is applied', () => {
    expect(
      db.prepare("UPDATE chat_messages SET content = content WHERE worktree_id = 'wt-live'").run().changes
    ).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 2. The named writers, after the delete
// ---------------------------------------------------------------------------

function archivedId(): string {
  return (db.prepare("SELECT worktree_id FROM chat_messages WHERE id = 'msg-1'").get() as { worktree_id: string })
    .worktree_id;
}

describe('#4490 I12: the writers by id leave an archived row as the delete left it', () => {
  it('the delete closed what was in flight and moved everything to one archive', () => {
    const archived = archivedId();
    expect(archived).toMatch(/^archived:\d+$/);
    expect(db.prepare('SELECT status FROM verification_runs WHERE worktree_id = ?').get(archived)).toEqual({ status: 'cancelled' });
    expect(db.prepare("SELECT status FROM tasks WHERE id = ?").get(TASK_1)).toEqual({ status: 'cancelled' });
    expect(db.prepare("SELECT status FROM timer_messages WHERE id = 'timer-1'").get()).toEqual({ status: 'cancelled' });
    expect(db.prepare("SELECT state, pending_body FROM session_relays WHERE id = 'relay-1'").get()).toEqual({
      state: 'cancelled',
      pending_body: 'body',
    });
  });

  it('every named writer is a no-op on the archived rows', () => {
    const before = historyImage();
    const run = db.prepare("SELECT id FROM verification_runs WHERE worktree_id LIKE 'archived:%'").get() as { id: number };
    const gate = db.prepare('SELECT id FROM verification_gate_results WHERE run_id = ?').get(run.id) as { id: number };

    // verification (a run in flight at the delete, §4 P1-2)
    expect(() => finishVerificationRun(db, run.id, 'passed')).toThrow();
    expect(() => createGateResult(db, run.id, { gateId: 'unit', command: 'npm test', source: 'verify.yaml' })).toThrow(
      /FOREIGN KEY constraint failed/
    );
    expect(() =>
      finishGateResult(db, gate.id, { status: 'passed', exitCode: 0, durationMs: 1, logTail: 'ok' })
    ).toThrow();
    // task: the transition is refused, the attempt is recorded (task_events is a ledger)
    expect(() => updateTaskStatus(db, TASK_1, 'succeeded')).toThrow();
    const attempt = applyTaskEvent(db, TASK_1, 'verify_passed');
    expect(attempt?.toStatus ?? null).toBeNull();
    // timer mid-send (§4 P2-2): the cancel is not overwritten
    updateTimerStatus(db, 'timer-1', 'failed', undefined, 'target-gone');
    updateTimerStatus(db, 'timer-1', 'sent', T0 + 5);
    // ask mid-send
    expect(recordAskSendOutcome(db, 'ask-1', { sendState: 'sent', sentMessageId: 'msg-1' })).toBe(false);
    expect(recordAskNativeInput(db, 'ask-1', { nativeInputId: 'in-1', nativeSessionId: 's' })).toBe(false);
    // chat by id
    updateMessageContent(db, 'msg-1', 'rewritten');
    expect(setMessageRequestId(db, 'msg-1', 'req-1')).toBe(false);
    updatePromptData(db, 'msg-1', { answered: true });
    // execution log completion and the refusal row's rewrite (job-executor / schedule-manager)
    expect(
      db.prepare("UPDATE execution_logs SET status = 'completed', completed_at = 1 WHERE id = 'log-1'").run().changes
    ).toBe(0);

    expect(historyImage()).toEqual({
      ...before,
      // the only addition: the refused task event is appended to the ledger, not the task
    });
    expect(getTask(db, TASK_1)?.status).toBe('cancelled');
    expect(getTimerById(db, 'timer-1')?.status).toBe('cancelled');
    expect(getAskCorrelation(db, 'ask-1')?.sendState).toBe('reserved');
  });

  it('Q6: the same session id sampled again under a re-created worktree leaves the archived cost row as it was', () => {
    const before = db.prepare("SELECT * FROM agent_session_costs WHERE session_id = 'ses-1'").get();
    insertWorktree('wt-gone');
    const written = recordAgentSessionCost(db, {
      sessionId: 'ses-1',
      worktreeId: 'wt-gone',
      cliToolId: 'opencode',
      instanceId: null,
      date: '2027-01-16',
      title: 'new',
      agent: null,
      model: null,
      provider: null,
      cost: 9.99,
      tokensInput: 1,
      tokensOutput: 1,
      tokensReasoning: 0,
      tokensCacheRead: 0,
      tokensCacheWrite: 0,
      observedAt: T0 + DAY,
    });
    expect(written).toBe(false);
    expect(db.prepare("SELECT * FROM agent_session_costs WHERE session_id = 'ses-1'").get()).toEqual(before);
    expect(db.prepare("SELECT COUNT(*) AS n FROM agent_session_costs WHERE worktree_id = 'wt-gone'").get()).toEqual({ n: 0 });
  });

  it('negative control: the same writers move a live row', () => {
    updateTimerStatus(db, 'timer-2', 'sent', T0 + 5);
    expect(getTimerById(db, 'timer-2')?.status).toBe('sent');
    expect(recordAskSendOutcome(db, 'ask-2', { sendState: 'sent', sentMessageId: 'msg-2' })).toBe(true);
    updateMessageContent(db, 'msg-2', 'rewritten');
    expect(db.prepare("SELECT content FROM chat_messages WHERE id = 'msg-2'").get()).toEqual({ content: 'rewritten' });
  });
});

// ---------------------------------------------------------------------------
// 3. Readers by id outside the API (§4b) and the existing sweeps (§4c)
// ---------------------------------------------------------------------------

describe('#4490 §4b: readers by id outside the API read an archived row as gone', () => {
  it('mem conditions: a schedule run and a relay of a deleted worktree are not found', () => {
    expect(readScheduleRunStatus(db, 'log-1')).toBeNull();
    expect(getRelayById(db, 'relay-1')).toBeNull();
    // negative control
    expect(readScheduleRunStatus(db, 'log-2')).toBe('running');
    expect(getRelayById(db, 'relay-2')?.state).toBe('pending');
  });

  it('reserveAsk: the archived askId is refused, not answered as the existing ask', () => {
    insertWorktree('wt-gone');
    const result = reserveAsk(db, {
      askId: 'ask-1',
      worktreeId: 'wt-gone',
      instanceId: 'claude',
      cliToolId: 'claude',
      bodyDigest: 'digest',
    });
    expect(result.kind).toBe('conflict');
    // negative control: the live one with the same body is `existing`
    expect(
      reserveAsk(db, { askId: 'ask-2', worktreeId: 'wt-live', instanceId: 'claude', cliToolId: 'claude', bodyDigest: 'digest' })
        .kind
    ).toBe('existing');
  });

  it('the verification run and task of a deleted worktree are still readable as records', () => {
    const run = db.prepare("SELECT id FROM verification_runs WHERE worktree_id LIKE 'archived:%'").get() as { id: number };
    expect(getVerificationRun(db, run.id)?.status).toBe('cancelled');
  });
});

describe('#4490 §4c (Q7): the existing sweeps leave archived rows', () => {
  it('cleanupOldTimers and pruneAskCorrelations keep the archived rows, and still sweep the live ones', () => {
    db.prepare("UPDATE timer_messages SET status = 'sent' WHERE id = 'timer-2'").run();
    expect(cleanupOldTimers(db, 30, T0 + 400 * DAY)).toBe(1);
    expect(getTimerById(db, 'timer-1')).not.toBeNull();
    expect(getTimerById(db, 'timer-2')).toBeUndefined();

    expect(pruneAskCorrelations(db, 'wt-live', T0 + 400 * DAY)).toBe(1);
    expect(getAskCorrelation(db, 'ask-1')).not.toBeNull();
    expect(getAskCorrelation(db, 'ask-2')).toBeNull();
  });
});

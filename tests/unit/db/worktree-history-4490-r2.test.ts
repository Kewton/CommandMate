/**
 * Issue #4490 PR1 — r2 (`redirect-4490-r2.md`, the disposition of the code
 * review `review-4490-code.md`). One block per item, expectations literal in
 * the oracle (`worktree-history-4490.oracle.ts`, "r2"):
 *
 * - R1 (P2-1): a relay whose one end is archived moves only its live end.
 * - R2 (P2-2): v73 up/down fail only on a foreign-key violation they add,
 *   compared as the set of violating rows, not as a count.
 * - R3 (案 C ①): an archive-shaped worktree ID is refused on INSERT.
 * - R4 (P3-3): a run naming the task of a deleted worktree is refused.
 * - R5 (P3-1): one delete and one Q8 step take 20,000 IDs.
 * - R6 (P3-2): a pre-v73 rename collision keeps the runs of a schedule.
 * - R7 (P3-4): the daily summary reads no message of a deleted worktree.
 * - R8 (P3-5): deleting an ID with no worktree row writes no ledger row.
 *
 * @vitest-environment node
 */

import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations, rollbackMigrations, getCurrentVersion } from '@/lib/db/db-migrations';
import { migrations } from '@/lib/db/migrations';
import { runMigrations as runMigrationList } from '@/lib/db/migrations/runner';
import { renameWorktreeIdPreservingChildren } from '@/lib/db/migrations/worktree-id-rename';
import { V73_REBUILT_TABLES } from '@/lib/db/migrations/v73-worktree-history';
import { deleteWorktreesByIds, migrateWorktreeIdPreservingChildren } from '@/lib/db/worktree-db';
import { getMessagesByDateRange } from '@/lib/db/chat-db';
import {
  ORACLE_R1_SEQUENCES,
  ORACLE_R1_UPDATES,
  ORACLE_R2,
  ORACLE_R3,
  ORACLE_R4,
  ORACLE_R5_IDS,
  ORACLE_R6_EXECUTION_LOGS,
  ORACLE_R7_MESSAGES,
  ORACLE_R8_LEDGER_ROWS,
} from './worktree-history-4490.oracle';

const T0 = 1_800_000_000_000;

function freshDb(): Database.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}

function v72Db(): Database.Database {
  const db = new Database(':memory:');
  runMigrationList(
    db,
    migrations.filter((m) => m.version <= 72)
  );
  return db;
}

function applyV73(db: Database.Database): void {
  runMigrationList(db, migrations);
}

function insertWorktree(db: Database.Database, id: string, path = `/cm-4490-r2/${id}`): void {
  db.prepare(`INSERT INTO worktrees (id, name, path, updated_at) VALUES (?, ?, ?, ?)`).run(id, id, path, T0);
}

function ledgerRows(db: Database.Database): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM worktree_archives').get() as { n: number }).n;
}

/** Every table of the main schema, every row (rowid included where there is one). */
function wholeImage(db: Database.Database): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  const tables = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as Array<{ name: string; sql: string }>;
  for (const { name, sql } of tables) {
    const rowid = /WITHOUT\s+ROWID/i.test(sql) ? '' : 'rowid AS __rowid, ';
    out[name] = db.prepare(`SELECT ${rowid}* FROM "${name}" ORDER BY 1`).all();
  }
  out.__schema = db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
  return out;
}

// ---------------------------------------------------------------------------
// R1: a relay with one end archived moves only its live end
// ---------------------------------------------------------------------------

describe('#4490 r2 R1: a relay with one end archived moves only its live end', () => {
  const RELAY = 'relay-r1';

  function setup(): Database.Database {
    const db = freshDb();
    insertWorktree(db, 'wt-a');
    insertWorktree(db, 'wt-b');
    db.prepare(
      `INSERT INTO session_relays (id, from_worktree_id, from_instance_id, to_worktree_id, to_instance_id,
         state, created_at, updated_at, expires_at)
       VALUES (?, 'wt-a', 'claude', 'wt-b', 'codex', 'pending', ?, ?, ?)`
    ).run(RELAY, T0, T0, T0 + 1000);
    return db;
  }

  const row = (db: Database.Database): Record<string, unknown> =>
    db.prepare('SELECT rowid AS __rowid, * FROM session_relays WHERE id = ?').get(RELAY) as Record<string, unknown>;

  const del = (db: Database.Database, id: string): void => {
    deleteWorktreesByIds(db, [id]);
  };
  const rename = (db: Database.Database, from: string, to: string): void => {
    db.transaction(() => migrateWorktreeIdPreservingChildren(db, from, to))();
  };

  const STEPS: Record<string, [(db: Database.Database) => void, (db: Database.Database) => void]> = {
    'A 消→B 消': [(db) => del(db, 'wt-a'), (db) => del(db, 'wt-b')],
    'B 消→A 消': [(db) => del(db, 'wt-b'), (db) => del(db, 'wt-a')],
    'A 消→B 改名': [(db) => del(db, 'wt-a'), (db) => rename(db, 'wt-b', 'wt-b2')],
    'A 消→B 改名の衝突': [
      (db) => del(db, 'wt-a'),
      (db) => {
        insertWorktree(db, 'wt-n');
        rename(db, 'wt-b', 'wt-n');
      },
    ],
    'B 消→A 改名': [(db) => del(db, 'wt-b'), (db) => rename(db, 'wt-a', 'wt-a2')],
  };

  it.each(ORACLE_R1_SEQUENCES.map((s) => [s.name, s] as const))('%s: the whole row after = after the first step, ends as the oracle says', (name, expected) => {
    const db = setup();
    try {
      const [first, second] = STEPS[name];
      first(db);
      const afterFirst = row(db);
      second(db);
      expect(row(db)).toEqual({
        ...afterFirst,
        from_worktree_id: expected.from_worktree_id,
        to_worktree_id: expected.to_worktree_id,
      });
    } finally {
      db.close();
    }
  });

  const UPDATES: Record<string, string> = {
    'a non-worktree column (state)': "UPDATE session_relays SET state = 'pending' WHERE id = ?",
    'the archived end': "UPDATE session_relays SET from_worktree_id = 'wt-x' WHERE id = ?",
    'the live end together with state': "UPDATE session_relays SET to_worktree_id = 'wt-c', state = 'pending' WHERE id = ?",
    'the live end alone': "UPDATE session_relays SET to_worktree_id = 'wt-c' WHERE id = ?",
  };

  it('on a relay whose from end is archived, an UPDATE takes effect only on the live end alone', () => {
    const outcomes: Record<string, string> = {};
    for (const [label, sql] of Object.entries(UPDATES)) {
      const db = setup();
      try {
        del(db, 'wt-a');
        const before = row(db);
        db.prepare(sql).run(RELAY);
        outcomes[label] = JSON.stringify(row(db)) === JSON.stringify(before) ? 'ignored' : 'applied';
      } finally {
        db.close();
      }
    }
    expect(outcomes).toEqual(ORACLE_R1_UPDATES);
  });

  it('the frozen trigger names every column of session_relays (a column it missed would be writable)', () => {
    const db = freshDb();
    try {
      const { sql } = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_v73_session_relays_archived_frozen'")
        .get() as { sql: string };
      const columns = (db.prepare('PRAGMA table_info(session_relays)').all() as Array<{ name: string }>).map((c) => c.name);
      expect(columns.filter((column) => !sql.includes(`NEW."${column}" IS OLD."${column}"`))).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('a relay with both ends archived takes no UPDATE at all', () => {
    const db = setup();
    try {
      del(db, 'wt-a');
      del(db, 'wt-b');
      const before = row(db);
      db.prepare("UPDATE session_relays SET to_worktree_id = 'wt-c' WHERE id = ?").run(RELAY);
      db.prepare("UPDATE session_relays SET from_worktree_id = 'wt-c' WHERE id = ?").run(RELAY);
      expect(row(db)).toEqual(before);
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// R2: v73 fails only on a violation it adds (the set of violating rows)
// ---------------------------------------------------------------------------

describe('#4490 r2 R2: v73 up/down fail only on a foreign-key violation they add', () => {
  /** A message of a conversation that does not exist (assistant_messages → assistant_conversations). */
  function orphanMessage(db: Database.Database, id: string): void {
    db.pragma('foreign_keys = OFF');
    db.prepare(
      `INSERT INTO assistant_messages (id, conversation_id, role, content, timestamp) VALUES (?, 'no-such-conversation', 'user', 'x', ?)`
    ).run(id, T0);
    db.pragma('foreign_keys = ON');
  }

  const violations = (db: Database.Database): unknown[] => db.prepare('PRAGMA foreign_key_check').all();

  function outcome(run: () => void, refusedBy?: RegExp): 'applied' | 'refused' {
    try {
      run();
      return 'applied';
    } catch (error) {
      // Where it matters, the refusal must be v73's own comparison, not some
      // other failure on the way.
      if (refusedBy) expect(String(error)).toMatch(refusedBy);
      return 'refused';
    }
  }

  const BY_V73_UP = /v73 up adds 1 foreign key violation/;

  /**
   * v73 made to add a violation: Q8 re-points the parentless task below, and a
   * temporary trigger on that UPDATE writes `writes`. The foreign keys are
   * deferred inside v73's transaction (a pragma outside it is reset by the
   * next autocommit), so the immediate check does not refuse the write and it
   * is v73's own comparison that has to see it.
   */
  function v72WithInjectedViolation(writes: string): Database.Database {
    const db = v72Db();
    db.prepare(
      `INSERT INTO tasks (id, worktree_id, cli_tool_id, title, goal, contract_json, status, created_at, updated_at)
       VALUES ('task-parentless', 'wt-gone-before-v73', 'claude', 't', 'g', '{}', 'succeeded', ?, ?)`
    ).run(T0, T0);
    db.exec(`
      CREATE TEMP TRIGGER r2_inject AFTER UPDATE OF worktree_id ON main.tasks
      WHEN NEW.worktree_id LIKE 'archived:%'
      BEGIN
        ${writes}
      END;
    `);
    return db;
  }

  /** v73 as the runner applies it, with the foreign keys deferred inside its transaction. */
  function applyV73Deferred(db: Database.Database): void {
    runMigrationList(
      db,
      migrations.map((m) =>
        m.version === 73
          ? {
              ...m,
              up: (inner: Database.Database) => {
                inner.pragma('defer_foreign_keys = ON');
                m.up(inner);
              },
            }
          : m
      )
    );
  }

  const rows: Array<[string, () => 'applied' | 'refused']> = [
    [
      'up: a violation already in an unrelated table',
      () => {
        const db = v72Db();
        orphanMessage(db, 'am-old');
        const result = outcome(() => applyV73(db));
        if (result === 'applied') expect(violations(db)).toHaveLength(1);
        db.close();
        return result;
      },
    ],
    [
      'up: a violation already on a foreign key v73 drops',
      () => {
        const db = v72Db();
        db.pragma('foreign_keys = OFF');
        db.prepare(`INSERT INTO chat_messages (id, worktree_id, role, content, timestamp) VALUES ('m-orphan', 'wt-gone', 'user', 'c', ?)`).run(T0);
        db.pragma('foreign_keys = ON');
        expect(violations(db)).toHaveLength(1);
        const result = outcome(() => applyV73(db));
        db.close();
        return result;
      },
    ],
    [
      'up: v73 adds a violation',
      () => {
        const db = v72WithInjectedViolation(
          `INSERT INTO assistant_messages (id, conversation_id, role, content, timestamp) VALUES ('am-new', 'no-such-conversation', 'user', 'x', 1);`
        );
        const before = wholeImage(db);
        const result = outcome(() => applyV73Deferred(db), BY_V73_UP);
        if (result === 'refused') {
          expect(getCurrentVersion(db)).toBe(72);
          expect(wholeImage(db)).toEqual(before);
        }
        db.close();
        return result;
      },
    ],
    [
      'up: v73 adds one and removes one (same count)',
      () => {
        const db = v72WithInjectedViolation(
          `INSERT INTO assistant_messages (id, conversation_id, role, content, timestamp) VALUES ('am-new', 'no-such-conversation', 'user', 'x', 1);
           DELETE FROM assistant_messages WHERE id = 'am-old';`
        );
        orphanMessage(db, 'am-old');
        const before = wholeImage(db);
        const result = outcome(() => applyV73Deferred(db), BY_V73_UP);
        if (result === 'refused') {
          expect(getCurrentVersion(db)).toBe(72);
          expect(wholeImage(db)).toEqual(before);
        }
        db.close();
        return result;
      },
    ],
    [
      'down: a violation already in an unrelated table',
      () => {
        const db = freshDb();
        orphanMessage(db, 'am-old');
        const result = outcome(() => rollbackMigrations(db, 72));
        db.close();
        return result;
      },
    ],
    [
      'down: restoring the foreign keys adds a violation',
      () => {
        const db = freshDb();
        insertWorktree(db, 'wt-live');
        db.prepare(`INSERT INTO chat_messages (id, worktree_id, role, content, timestamp) VALUES ('m1', 'wt-live', 'user', 'c', ?)`).run(T0);
        // UPDATE is not guarded (it has to pass for the archive re-point): a live
        // row can be pointed at a worktree that is not there.
        db.prepare(`UPDATE chat_messages SET worktree_id = 'wt-nowhere' WHERE id = 'm1'`).run();
        const before = wholeImage(db);
        const result = outcome(() => rollbackMigrations(db, 72));
        if (result === 'refused') {
          expect(getCurrentVersion(db)).toBe(73);
          expect(wholeImage(db)).toEqual(before);
        }
        db.close();
        return result;
      },
    ],
  ];

  it('each case as the oracle says', () => {
    const outcomes = Object.fromEntries(rows.map(([label, run]) => [label, run()]));
    expect(outcomes).toEqual(ORACLE_R2);
  });

  it('none of the nine rebuilt tables keeps a foreign key after v73 (no "remaining" key to violate)', () => {
    const db = freshDb();
    try {
      const kept = Object.keys(V73_REBUILT_TABLES).flatMap((table) =>
        (db.prepare(`PRAGMA foreign_key_list("${table}")`).all() as Array<{ table: string }>).map((fk) => `${table}->${fk.table}`)
      );
      expect(kept).toEqual([]);
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// R3: an archive-shaped worktree ID is refused on INSERT
// ---------------------------------------------------------------------------

/** One INSERT per guarded (table, column), naming `worktreeId` there and live IDs elsewhere. */
const INSERTS: Record<string, (db: Database.Database, worktreeId: string, n: number) => void> = {
  'tasks.worktree_id': (db, wt, n) =>
    db.prepare(
      `INSERT INTO tasks (id, worktree_id, cli_tool_id, title, goal, contract_json, status, created_at, updated_at)
       VALUES (?, ?, 'claude', 't', 'g', '{}', 'pending', ?, ?)`
    ).run(`task-r3-${n}`, wt, T0, T0),
  'verification_runs.worktree_id': (db, wt) =>
    db.prepare(`INSERT INTO verification_runs (worktree_id, trigger, status, started_at) VALUES (?, 'manual', 'running', ?)`).run(wt, T0),
  'execution_logs.worktree_id': (db, wt, n) =>
    db.prepare(
      `INSERT INTO execution_logs (id, schedule_id, worktree_id, message, status, started_at, created_at)
       VALUES (?, 'sch-live', ?, 'm', 'completed', ?, ?)`
    ).run(`log-r3-${n}`, wt, T0, T0),
  'session_relays.from_worktree_id': (db, wt, n) =>
    db.prepare(
      `INSERT INTO session_relays (id, from_worktree_id, from_instance_id, to_worktree_id, to_instance_id, state, created_at, updated_at, expires_at)
       VALUES (?, ?, 'claude', 'wt-live', 'codex', 'delivered', ?, ?, ?)`
    ).run(`relay-r3-f-${n}`, wt, T0, T0, T0 + 1),
  'session_relays.to_worktree_id': (db, wt, n) =>
    db.prepare(
      `INSERT INTO session_relays (id, from_worktree_id, from_instance_id, to_worktree_id, to_instance_id, state, created_at, updated_at, expires_at)
       VALUES (?, 'wt-live', 'claude', ?, 'codex', 'delivered', ?, ?, ?)`
    ).run(`relay-r3-t-${n}`, wt, T0, T0, T0 + 1),
  'chat_messages.worktree_id': (db, wt, n) =>
    db.prepare(`INSERT INTO chat_messages (id, worktree_id, role, content, timestamp) VALUES (?, ?, 'user', 'c', ?)`).run(`msg-r3-${n}`, wt, T0),
  'agent_session_costs.worktree_id': (db, wt, n) =>
    db.prepare(
      `INSERT INTO agent_session_costs (session_id, worktree_id, cli_tool_id, date, first_seen_at, observed_at)
       VALUES (?, ?, 'opencode', '2027-01-15', ?, ?)`
    ).run(`ses-r3-${n}`, wt, T0, T0),
  'agent_role_launch_records.worktree_id': (db, wt, n) =>
    db.prepare(
      `INSERT INTO agent_role_launch_records (id, worktree_id, instance_id, cli_tool_id, phase, session_generation, source, recorded_at)
       VALUES (?, ?, 'claude', 'claude', 'launched', ?, 'test', ?)`
    ).run(`launch-r3-${n}`, wt, `gen-r3-${n}`, T0),
  'ask_correlations.worktree_id': (db, wt, n) =>
    db.prepare(
      `INSERT INTO ask_correlations (ask_id, worktree_id, instance_id, cli_tool_id, body_digest, created_at, updated_at)
       VALUES (?, ?, 'claude', 'claude', 'd', ?, ?)`
    ).run(`ask-r3-${n}`, wt, T0, T0),
  'worktree_memos.worktree_id': (db, wt, n) =>
    db.prepare(`INSERT INTO worktree_memos (id, worktree_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run(`memo-r3-${n}`, wt, n, T0, T0),
  'worktree_todos.worktree_id': (db, wt, n) =>
    db.prepare(`INSERT INTO worktree_todos (id, worktree_id, content, created_at, updated_at) VALUES (?, ?, 'x', ?, ?)`).run(`todo-r3-${n}`, wt, T0, T0),
  'timer_messages.worktree_id': (db, wt, n) =>
    db.prepare(
      `INSERT INTO timer_messages (id, worktree_id, cli_tool_id, message, delay_ms, scheduled_send_time, status, created_at)
       VALUES (?, ?, 'claude', 'm', 1, ?, 'pending', ?)`
    ).run(`timer-r3-${n}`, wt, T0, T0),
};

describe('#4490 r2 R3: an INSERT naming an archive-shaped worktree ID is refused', () => {
  function setup(): Database.Database {
    const db = freshDb();
    insertWorktree(db, 'wt-live');
    insertWorktree(db, 'wt-gone');
    db.prepare(
      `INSERT INTO scheduled_executions (id, worktree_id, name, message, created_at, updated_at) VALUES ('sch-live', 'wt-live', 'n', 'm', 1, 1)`
    ).run();
    deleteWorktreesByIds(db, ['wt-gone']);
    expect(db.prepare('SELECT archive_id FROM worktree_archives').all()).toEqual([{ archive_id: 1 }]);
    return db;
  }

  it.each(Object.keys(INSERTS))('%s: archived:1 (exists) and archived:999 (does not) are refused; wt-live is accepted', (key) => {
    const db = setup();
    try {
      const insert = INSERTS[key];
      const attempt = (wt: string, n: number): 'refused' | 'accepted' => {
        try {
          insert(db, wt, n);
          return 'accepted';
        } catch (error) {
          expect(String(error)).toMatch(/FOREIGN KEY constraint failed/);
          return 'refused';
        }
      };
      expect({ 'existing archive': attempt('archived:1', 1), 'no such archive': attempt('archived:999', 2) }).toEqual(ORACLE_R3);
      // negative control: the same INSERT for a live worktree goes through
      expect(attempt('wt-live', 3)).toBe('accepted');
    } finally {
      db.close();
    }
  });

  it('the migration path is an UPDATE and passes: a delete leaves the history under archived:1', () => {
    const db = freshDb();
    try {
      insertWorktree(db, 'wt-gone');
      INSERTS['tasks.worktree_id'](db, 'wt-gone', 1);
      deleteWorktreesByIds(db, ['wt-gone']);
      expect(db.prepare('SELECT worktree_id FROM tasks').all()).toEqual([{ worktree_id: 'archived:1' }]);
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// R4: a run naming the task of a deleted worktree is refused
// ---------------------------------------------------------------------------

describe('#4490 r2 R4: a verification run naming an archived task is refused', () => {
  it('delete W → re-create W at the same path → runs by task id as the oracle says', () => {
    const db = freshDb();
    try {
      insertWorktree(db, 'wt-w', '/cm-4490-r2/w');
      INSERTS['tasks.worktree_id'](db, 'wt-w', 1); // task-r3-1, W's
      deleteWorktreesByIds(db, ['wt-w']);
      insertWorktree(db, 'wt-w', '/cm-4490-r2/w');
      INSERTS['tasks.worktree_id'](db, 'wt-w', 2); // task-r3-2, the new W's

      const run = (taskId: string | null): 'refused' | 'accepted' => {
        try {
          db.prepare(
            `INSERT INTO verification_runs (worktree_id, task_id, trigger, status, started_at) VALUES ('wt-w', ?, 'manual', 'running', ?)`
          ).run(taskId, T0);
          return 'accepted';
        } catch (error) {
          expect(String(error)).toMatch(/FOREIGN KEY constraint failed/);
          return 'refused';
        }
      };
      expect({
        'the task of the deleted W (archived)': run('task-r3-1'),
        'a task id that does not exist': run('task-nowhere'),
        'a task of the live W': run('task-r3-2'),
        'no task id': run(null),
      }).toEqual(ORACLE_R4);
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// R5: one delete and one Q8 step take many IDs
// ---------------------------------------------------------------------------

describe('#4490 r2 R5: one delete and one Q8 step take 20,000 IDs', () => {
  const ids = Array.from({ length: ORACLE_R5_IDS }, (_, i) => `wt-${String(i).padStart(5, '0')}`);

  function manyWorktrees(): Database.Database {
    const db = freshDb();
    const wt = db.prepare(`INSERT INTO worktrees (id, name, path, updated_at) VALUES (?, ?, ?, ?)`);
    const msg = db.prepare(`INSERT INTO chat_messages (id, worktree_id, role, content, timestamp) VALUES (?, ?, 'user', 'c', ?)`);
    db.transaction(() => {
      for (const id of ids) {
        wt.run(id, id, `/cm-4490-r2/many/${id}`, T0);
        msg.run(`msg-${id}`, id, T0);
      }
    })();
    return db;
  }

  it('one deleteWorktreesByIds of all of them archives every one', { timeout: 120_000 }, () => {
    const db = manyWorktrees();
    try {
      expect(deleteWorktreesByIds(db, ids)).toEqual({ deletedCount: ORACLE_R5_IDS });
      expect(ledgerRows(db)).toBe(ORACLE_R5_IDS);
      expect(db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE worktree_id LIKE 'archived:%'").get()).toEqual({ n: ORACLE_R5_IDS });
      expect(db.prepare('SELECT COUNT(*) AS n FROM worktrees').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  it('a failure in a late batch rolls the whole delete back', { timeout: 120_000 }, () => {
    const db = manyWorktrees();
    try {
      const last = ids[ids.length - 1];
      db.exec(`
        CREATE TEMP TRIGGER r5_fail BEFORE UPDATE OF worktree_id ON main.chat_messages
        WHEN OLD.worktree_id = '${last}' AND NEW.worktree_id LIKE 'archived:%'
        BEGIN SELECT RAISE(ABORT, 'r5 injected failure'); END;
      `);
      const before = wholeImage(db);
      expect(() => deleteWorktreesByIds(db, ids)).toThrow(/r5 injected failure/);
      expect(wholeImage(db)).toEqual(before);
    } finally {
      db.close();
    }
  });

  it('v73 archives 20,000 parentless IDs in its Q8 step', { timeout: 120_000 }, () => {
    const db = v72Db();
    try {
      db.pragma('foreign_keys = OFF');
      const msg = db.prepare(`INSERT INTO chat_messages (id, worktree_id, role, content, timestamp) VALUES (?, ?, 'user', 'c', ?)`);
      db.transaction(() => {
        for (const id of ids) msg.run(`msg-${id}`, id, T0);
      })();
      db.pragma('foreign_keys = ON');
      applyV73(db);
      expect(getCurrentVersion(db)).toBe(73);
      expect(ledgerRows(db)).toBe(ORACLE_R5_IDS);
      expect(db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE worktree_id NOT LIKE 'archived:%'").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// R6: a pre-v73 rename collision keeps the runs of a schedule
// ---------------------------------------------------------------------------

describe('#4490 r2 R6: a rename collision before v73 keeps every execution log', () => {
  it('v53: two worktrees with a schedule of the same name collide; every run survives, through v73', () => {
    const db = new Database(':memory:');
    try {
      runMigrationList(
        db,
        migrations.filter((m) => m.version <= 53)
      );
      insertWorktree(db, 'wt-old');
      insertWorktree(db, 'wt-new');
      const schedule = db.prepare(
        `INSERT INTO scheduled_executions (id, worktree_id, name, message, created_at, updated_at) VALUES (?, ?, 'nightly', 'm', 1, 1)`
      );
      schedule.run('sch-old', 'wt-old');
      schedule.run('sch-new', 'wt-new');
      const log = db.prepare(
        `INSERT INTO execution_logs (id, schedule_id, worktree_id, message, status, started_at, created_at) VALUES (?, ?, ?, 'm', 'completed', 1, 1)`
      );
      log.run('log-old-1', 'sch-old', 'wt-old');
      log.run('log-old-2', 'sch-old', 'wt-old');
      log.run('log-new-1', 'sch-new', 'wt-new');

      // The collision branch the v54/v55 renames take (the destination exists).
      db.transaction(() => renameWorktreeIdPreservingChildren(db, 'wt-old', 'wt-new', T0))();
      const logIds = (): string[] =>
        (db.prepare('SELECT id FROM execution_logs ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);
      expect(logIds()).toEqual(ORACLE_R6_EXECUTION_LOGS);

      runMigrationList(db, migrations);
      expect(getCurrentVersion(db)).toBe(73);
      expect(logIds()).toEqual(ORACLE_R6_EXECUTION_LOGS);
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// R7: the daily summary reads no message of a deleted worktree
// ---------------------------------------------------------------------------

describe('#4490 r2 R7: the messages the daily summary reads leave the deleted worktree out (as develop)', () => {
  it('getMessagesByDateRange after a delete', () => {
    const db = freshDb();
    try {
      for (const wt of ['wt-gone', 'wt-live']) {
        insertWorktree(db, wt);
        db.prepare(`INSERT INTO chat_messages (id, worktree_id, role, content, timestamp) VALUES (?, ?, 'user', 'c', ?)`).run(`msg-${wt}`, wt, T0);
      }
      deleteWorktreesByIds(db, ['wt-gone']);
      // negative control: the deleted worktree's message is still in the table
      expect(db.prepare("SELECT worktree_id FROM chat_messages WHERE id = 'msg-wt-gone'").get()).toEqual({ worktree_id: 'archived:1' });
      const read = getMessagesByDateRange(db, { after: new Date(T0 - 1000), before: new Date(T0 + 1000) }).map((m) => m.id);
      expect(read).toEqual(ORACLE_R7_MESSAGES);
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// R8: deleting an ID with no worktree row writes no ledger row
// ---------------------------------------------------------------------------

describe('#4490 r2 R8: deleting an ID with no worktree row writes no ledger row', () => {
  it('an ID worktrees does not have', () => {
    const db = freshDb();
    try {
      deleteWorktreesByIds(db, ['wt-nowhere']);
      expect(ledgerRows(db)).toBe(ORACLE_R8_LEDGER_ROWS);
    } finally {
      db.close();
    }
  });

  it('negative control: alongside an existing one, only the existing one gets a ledger row', () => {
    const db = freshDb();
    try {
      insertWorktree(db, 'wt-here');
      deleteWorktreesByIds(db, ['wt-nowhere', 'wt-here']);
      expect(db.prepare('SELECT original_worktree_id AS id FROM worktree_archives').all()).toEqual([{ id: 'wt-here' }]);
    } finally {
      db.close();
    }
  });
});

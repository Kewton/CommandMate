/**
 * Oracle of the table test `worktree-history-4490.test.ts` (Issue #4490 PR1,
 * design `design-4490-pr1-v4.md` §1・§3・§8 I1〜I4).
 *
 * Written from the design, independently of the product: nothing here imports
 * the product's registry (`WORKTREE_CHILD_LIFETIMES`) or its terminal rules.
 * Given the image of the whole database before an entry ran, it answers the
 * image the whole database must have after it.
 *
 * Expected effects of deleting a worktree W (entries sync / prune /
 * repository-delete, and the leftovers of a rename collision):
 *
 * - `state` child rows of W are gone;
 * - `history` child rows of W stay; their worktree column holds the archive ID
 *   of W (`archived:<archive_id>`, `worktree_archives` gains one row for W),
 *   and the terminal columns of a row still in flight are closed — nothing
 *   else changes;
 * - `ledger` rows are untouched;
 * - `verification_gate_results` follow their run: a gate still `running` in a
 *   run of W becomes `error` with `finished_at` = the delete time;
 * - every other row of the database — including every row of the worktrees
 *   that are not deleted — is unchanged.
 *
 * v52 (the orphan sweep, which runs only on a pre-v52 database) deletes the
 * `state` orphans and leaves the `history` ones in place (v73 archives them).
 */

/** Lifetime of a worktree child `(table, column)` — design §1. */
export type OracleLifetime = 'state' | 'history' | 'ledger';

/** Every worktree child of the v73 schema, keyed `table.column` (design §1). */
export const ORACLE_LIFETIMES: Readonly<Record<string, OracleLifetime>> = {
  // history (§1)
  'verification_runs.worktree_id': 'history',
  'tasks.worktree_id': 'history',
  'execution_logs.worktree_id': 'history',
  'session_relays.from_worktree_id': 'history',
  'session_relays.to_worktree_id': 'history',
  'chat_messages.worktree_id': 'history',
  'agent_session_costs.worktree_id': 'history',
  'agent_role_launch_records.worktree_id': 'history',
  'ask_correlations.worktree_id': 'history',
  'worktree_memos.worktree_id': 'history',
  'worktree_todos.worktree_id': 'history',
  'timer_messages.worktree_id': 'history',
  // ledger: unchanged (§1 skill_operations)
  'skill_operations.worktree_id': 'ledger',
  // state: goes with the worktree, as today (§1 "そのほかの子")
  'scheduled_executions.worktree_id': 'state',
  'session_states.worktree_id': 'state',
  'agent_instances.worktree_id': 'state',
  'skill_installations.worktree_id': 'state',
  'worktree_aliases.worktree_id': 'state',
  'opencode_instance_settings.worktree_id': 'state',
  'session_notes.worktree_id': 'state',
  'session_note_versions.worktree_id': 'state',
  'agent_instance_roles.worktree_id': 'state',
  'agent_instance_creation_keys.worktree_id': 'state',
  'mem_instance_incarnations.worktree_id': 'state',
  'mem_worktree_incarnations.worktree_id': 'state',
  'session_brief_boundaries.worktree_id': 'state',
  'suggestion_shown.worktree_id': 'state',
};

/** A row of the image: every column, plus `__rowid` where the table has one. */
export type OracleRow = Record<string, unknown>;
/** The image of a whole database: table name → rows in rowid order. */
export type OracleImage = Record<string, OracleRow[]>;

/**
 * Terminal columns closed by a delete (design §1 "消すときに終端にする行").
 * `open` is the predicate of a row still in flight; `close` the row after.
 */
export interface OracleTerminal {
  open: (row: OracleRow) => boolean;
  close: (row: OracleRow, deletedAt: number) => OracleRow;
}

export const ORACLE_TERMINALS: Readonly<Record<string, OracleTerminal>> = {
  verification_runs: {
    open: (row) => row.status === 'running',
    close: (row, at) => ({ ...row, status: 'cancelled', finished_at: row.finished_at ?? at }),
  },
  tasks: {
    open: (row) => ['pending', 'running', 'waiting_input', 'verifying'].includes(String(row.status)),
    close: (row, at) => ({
      ...row,
      status: 'cancelled',
      updated_at: at,
      finished_at: row.finished_at ?? at,
    }),
  },
  execution_logs: {
    open: (row) => row.status === 'running',
    close: (row, at) => ({ ...row, status: 'cancelled', completed_at: row.completed_at ?? at }),
  },
  session_relays: {
    // The state only: payload, reply slot and delivery columns are the record.
    open: (row) => row.state === 'pending' || row.state === 'prompt',
    close: (row) => ({ ...row, state: 'cancelled' }),
  },
  timer_messages: {
    open: (row) => row.status === 'pending' || row.status === 'sending',
    close: (row) => ({ ...row, status: 'cancelled' }),
  },
};

/**
 * v52 runs on a schema where `execution_logs.schedule_id` still declares
 * `ON DELETE CASCADE` to `scheduled_executions` (v73 drops it). Deleting an
 * orphaned schedule there would delete its (history) runs, so a state row a
 * history row reaches through such a key stays until v73 (design §3 "v52 は
 * history の表を消さない（その時点の schema でも例外にならない）").
 */
export const ORACLE_V52_CASCADE_PARENTS: ReadonlyArray<{
  parent: string;
  parentColumn: string;
  child: string;
  childColumn: string;
}> = [
  { parent: 'scheduled_executions', parentColumn: 'id', child: 'execution_logs', childColumn: 'schedule_id' },
];

/** The five entries that delete a worktree (design §3 入口 5). */
export const ORACLE_ENTRIES = [
  'sync',
  'prune',
  'repository-delete',
  'v52',
  'rename-collision',
] as const;
export type OracleEntry = (typeof ORACLE_ENTRIES)[number];

/** What the oracle needs to know about one run of an entry. */
export interface OracleContext {
  entry: OracleEntry;
  /** The worktree whose rows the entry retires. */
  deleted: string;
  /** rename-collision: the destination ID. */
  renamedTo?: string;
  /**
   * rename-collision: per table, the rowids of W's rows a move to the
   * destination cannot take (a UNIQUE key the destination already holds).
   * Computed by the test from SQLite's own uniqueness, not from the product.
   */
  leftovers?: Readonly<Record<string, ReadonlySet<number>>>;
  /** The archive row created for `deleted`, read back from the database after. */
  archive: { archiveId: number; deletedAt: number } | null;
  /** The `worktrees` row of `deleted` before the entry (null when orphaned). */
  deletedRow: OracleRow | null;
}

function clone(rows: OracleRow[] | undefined): OracleRow[] {
  return (rows ?? []).map((row) => ({ ...row }));
}

/** The columns of `table` that hold a worktree, by lifetime. */
function childColumns(table: string): Array<{ column: string; lifetime: OracleLifetime }> {
  return Object.entries(ORACLE_LIFETIMES)
    .filter(([key]) => key.startsWith(`${table}.`))
    .map(([key, lifetime]) => ({ column: key.slice(table.length + 1), lifetime }));
}

/** The placeholder an archive ID is compared against when none was created. */
export const MISSING_ARCHIVE_ID = 'archived:<no worktree_archives row>';

/**
 * The image after `ctx.entry` ran on a database whose image was `before`.
 */
export function oracleAfter(before: OracleImage, ctx: OracleContext): OracleImage {
  const after: OracleImage = {};
  const W = ctx.deleted;
  const deletedAt = ctx.archive?.deletedAt ?? Number.NaN;
  const archiveId = ctx.archive ? `archived:${ctx.archive.archiveId}` : MISSING_ARCHIVE_ID;
  const archives = ctx.entry !== 'v52';

  // Rows of W in a run of W that the delete reaches through the run.
  const runsOfW = new Set<unknown>();

  for (const [table, rows] of Object.entries(before)) {
    const columns = childColumns(table);
    if (columns.length === 0) {
      after[table] = clone(rows);
      continue;
    }
    const out: OracleRow[] = [];
    for (const original of rows) {
      const row = { ...original };
      const owned = columns.filter(({ column }) => row[column] === W);
      if (owned.length === 0) {
        out.push(row);
        continue;
      }
      const lifetime = owned[0].lifetime;
      if (lifetime === 'ledger') {
        out.push(row);
        continue;
      }

      if (ctx.entry === 'rename-collision') {
        const stays = ctx.leftovers?.[table]?.has(Number(row.__rowid)) ?? false;
        if (!stays) {
          for (const { column } of owned) row[column] = ctx.renamedTo;
          out.push(row);
          continue;
        }
      }

      if (lifetime === 'state') {
        const heldByHistory =
          !archives &&
          ORACLE_V52_CASCADE_PARENTS.some(
            (link) =>
              link.parent === table &&
              (before[link.child] ?? []).some(
                (child) => child[link.childColumn] === row[link.parentColumn]
              )
          );
        if (heldByHistory) out.push(row);
        continue; // gone
      }
      // history
      if (!archives) {
        out.push(row); // v52: left for v73
        continue;
      }
      const terminal = ORACLE_TERMINALS[table];
      const closed = terminal && terminal.open(row) ? terminal.close(row, deletedAt) : row;
      for (const { column } of owned) closed[column] = archiveId;
      if (table === 'verification_runs') runsOfW.add(closed.id);
      out.push(closed);
    }
    after[table] = out;
  }

  if (archives && after.verification_gate_results) {
    after.verification_gate_results = after.verification_gate_results.map((gate) =>
      runsOfW.has(gate.run_id) && gate.status === 'running'
        ? { ...gate, status: 'error', finished_at: gate.finished_at ?? deletedAt }
        : gate
    );
  }

  if (ctx.entry !== 'v52') {
    after.worktrees = (after.worktrees ?? []).filter((row) => row.id !== W);
    if (ctx.entry === 'rename-collision') {
      // The retired ID keeps answering: an alias W → destination is recorded.
      after.worktree_aliases = [
        ...(after.worktree_aliases ?? []),
        { old_id: W, worktree_id: ctx.renamedTo, created_at: '<any>' },
      ];
    }
    after.worktree_archives = [
      ...(after.worktree_archives ?? []),
      {
        archive_id: ctx.archive?.archiveId ?? '<missing>',
        original_worktree_id: W,
        path: ctx.deletedRow?.path ?? null,
        branch: ctx.deletedRow?.branch ?? null,
        repository_path: ctx.deletedRow?.repository_path ?? null,
        deleted_at: ctx.archive?.deletedAt ?? '<missing>',
      },
    ];
  }
  return after;
}

// ---------------------------------------------------------------------------
// 案 C (design §4 "消えた作業木への INSERT" / "変更（12-06…）", PM 12-06)
// ---------------------------------------------------------------------------

/**
 * The two tables that never had a foreign key to `worktrees`. Their INSERT
 * guard refuses only "no worktrees row ∧ the ledger names the ID".
 */
export const ORACLE_CASE_C_TABLES = ['tasks', 'verification_runs'] as const;

/**
 * Where the guard is probed: after each of the five delete entries (the `v52`
 * point continues to v73, whose Q8 step archives the orphans v52 left), and
 * after the Q8 step on a v72 database holding a parentless row.
 */
export const ORACLE_CASE_C_POINTS = [...ORACLE_ENTRIES, 'v73-q8'] as const;
export type OracleCaseCPoint = (typeof ORACLE_CASE_C_POINTS)[number];

/** The cases and the outcome of an INSERT naming the deleted worktree's ID. */
export const ORACLE_CASE_C: Readonly<Record<'C-1' | 'C-2' | 'C-3', 'refused' | 'accepted'>> = {
  /** The ledger names the ID and `worktrees` has no row for it. */
  'C-1': 'refused',
  /** The same path re-created: `worktrees` has the row again. */
  'C-2': 'accepted',
  /** An ID neither `worktrees` nor the ledger ever had (as on develop). */
  'C-3': 'accepted',
};

// ---------------------------------------------------------------------------
// r2 (redirect-4490-r2.md: review-4490-code.md の処分)
// ---------------------------------------------------------------------------

/**
 * R1: a relay A→B whose one end is already archived. Only the end that is not
 * archived may move (to an archive ID on a delete, to the new ID on a rename);
 * the archived end and every other column stay as they were after the first
 * step. Each delete mints the next archive (`archived:1`, then `archived:2`).
 */
export const ORACLE_R1_SEQUENCES: ReadonlyArray<{
  name: string;
  from_worktree_id: string;
  to_worktree_id: string;
}> = [
  { name: 'A 消→B 消', from_worktree_id: 'archived:1', to_worktree_id: 'archived:2' },
  { name: 'B 消→A 消', from_worktree_id: 'archived:2', to_worktree_id: 'archived:1' },
  { name: 'A 消→B 改名', from_worktree_id: 'archived:1', to_worktree_id: 'wt-b2' },
  { name: 'A 消→B 改名の衝突', from_worktree_id: 'archived:1', to_worktree_id: 'wt-n' },
  { name: 'B 消→A 改名', from_worktree_id: 'wt-a2', to_worktree_id: 'archived:1' },
];

/** R1: an UPDATE on a relay whose `from` end is archived (A deleted). */
export const ORACLE_R1_UPDATES: Readonly<Record<string, 'ignored' | 'applied'>> = {
  'a non-worktree column (state)': 'ignored',
  'the archived end': 'ignored',
  'the live end together with state': 'ignored',
  'the live end alone': 'applied',
};

/** R2: v73 up / down and the foreign-key violations around it. */
export const ORACLE_R2: Readonly<Record<string, 'applied' | 'refused'>> = {
  'up: a violation already in an unrelated table': 'applied',
  'up: a violation already on a foreign key v73 drops': 'applied',
  'up: v73 adds a violation': 'refused',
  'up: v73 adds one and removes one (same count)': 'refused',
  'down: a violation already in an unrelated table': 'applied',
  'down: restoring the foreign keys adds a violation': 'refused',
};

/** R3: an INSERT whose worktree column holds an archive-shaped ID. */
export const ORACLE_R3: Readonly<Record<'existing archive' | 'no such archive', 'refused'>> = {
  'existing archive': 'refused',
  'no such archive': 'refused',
};

/** R4: a verification run naming a task (worktree W deleted and re-created at the same path). */
export const ORACLE_R4: Readonly<Record<string, 'refused' | 'accepted'>> = {
  'the task of the deleted W (archived)': 'refused',
  'a task id that does not exist': 'accepted',
  'a task of the live W': 'accepted',
  'no task id': 'accepted',
};

/** R5: how many IDs one delete and one Q8 step take. */
export const ORACLE_R5_IDS = 20_000;

/** R6: execution logs left after a pre-v73 rename collision (2 of the old schedule + 1 of the new). */
export const ORACLE_R6_EXECUTION_LOGS = ['log-new-1', 'log-old-1', 'log-old-2'];

/** R7: the messages the daily summary reads for the day, after wt-gone was deleted. */
export const ORACLE_R7_MESSAGES = ['msg-wt-live'];

/** R8: ledger rows after deleting an ID `worktrees` does not have. */
export const ORACLE_R8_LEDGER_ROWS = 0;

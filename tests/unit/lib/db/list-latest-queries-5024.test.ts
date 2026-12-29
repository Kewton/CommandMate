/**
 * Issue #5024: `GET /api/worktrees` asks for the latest row of each group, and
 * must not walk every `chat_messages` row to find it.
 *
 * The answers themselves (values, keys and the order of the keys) must stay what
 * they were: the table holds them to `./list-latest-queries-5024.oracle`, which
 * imports nothing from src/. The cost is read from the query plan of the
 * statements the product really prepares, never from a clock.
 *
 * @vitest-environment node
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { defineTableTest } from '@tests/helpers/table-test';
import { runMigrations } from '@/lib/db/db-migrations';
import { deleteMessageById, getLastMessageAtByInstance } from '@/lib/db/chat-db';
import { deleteWorktreesByIds, getWorktrees, upsertWorktree } from '@/lib/db/worktree-db';
import {
  AFTER_VALUES,
  ARCHIVED_VALUES,
  expectedObservation,
  KEYS_VALUES,
  ROLE_VALUES,
  storedRows,
  WHEN_VALUES,
  type Observation,
  type StoredRow,
} from './list-latest-queries-5024.oracle';

/** A migrated, empty database, serialized once: each test opens its own copy. */
let template: Buffer;

beforeAll(() => {
  const migrated = new Database(':memory:');
  runMigrations(migrated);
  template = migrated.serialize();
  migrated.close();
});

function addWorktree(db: Database.Database, id: string, repositoryPath = '/repo-a'): void {
  upsertWorktree(db, { id, name: id, path: `/path/${id}`, repositoryPath, repositoryName: 'Repo' });
}

function insertMessage(db: Database.Database, worktreeId: string, row: StoredRow): void {
  db.prepare(
    `INSERT INTO chat_messages
       (id, worktree_id, role, content, timestamp, message_type, cli_tool_id, instance_id, archived)
     VALUES (?, ?, ?, ?, ?, 'normal', ?, ?, ?)`
  ).run(row.id, worktreeId, row.role, row.content, row.timestamp, row.cli, row.instance, row.archived);
}

/** A plain claude user row, for the tests that care about its text or time only. */
function userRow(id: string, timestamp: number, content: string): StoredRow {
  return { id, role: 'user', timestamp, cli: 'claude', instance: 'claude', archived: 0, content };
}

function timesOf(db: Database.Database, worktreeId: string): [string, number][] {
  return Object.entries(getLastMessageAtByInstance(db).get(worktreeId) ?? {}).map(
    ([key, at]): [string, number] => [key, at.getTime()]
  );
}

function previewsOf(db: Database.Database, worktreeId: string): [string, string][] {
  const worktree = getWorktrees(db).find(({ id }) => id === worktreeId);
  return Object.entries(worktree?.lastMessagesByCli ?? {});
}

/** Both answers for one worktree. The entries are never re-sorted. */
function observe(db: Database.Database, worktreeId: string): Observation {
  return { times: timesOf(db, worktreeId), previews: previewsOf(db, worktreeId) };
}

/** Every SQL text `run` prepares on `db`. */
function preparedBy(db: Database.Database, run: () => void): string[] {
  const prepare = vi.spyOn(db, 'prepare');
  try {
    run();
    return prepare.mock.calls.map(([sql]) => sql);
  } finally {
    prepare.mockRestore();
  }
}

/** The plan of one statement, a text bound to each `?`. */
function planOf(db: Database.Database, sql: string): string[] {
  const params = Array.from({ length: sql.split('?').length - 1 }, () => 'x');
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
  return rows.map(({ detail }) => detail);
}

/**
 * The plan steps that read `chat_messages` from end to end. A scan of an index
 * counts too: it still visits every row. The product may alias the table only as
 * `c`, `c1`, …; {@link searchesMessages} turns red for any other name.
 */
function fullReads(plan: readonly string[]): string[] {
  return plan.filter((step) => /^SCAN (chat_messages|c\d*)(\s|$)/.test(step));
}

function searchesMessages(plan: readonly string[]): boolean {
  return plan.some((step) => /^SEARCH (chat_messages|c\d*) /.test(step));
}

/** The innermost SELECT that holds `ROW_NUMBER` (the whole text when it is not nested). */
function rankingSelect(sql: string): string {
  let start = 0;
  let depth = 0;
  for (let i = sql.indexOf('ROW_NUMBER') - 1; i >= 0; i -= 1) {
    if (sql[i] === ')') depth += 1;
    else if (sql[i] === '(') {
      if (depth > 0) depth -= 1;
      else if (/^\s*SELECT\b/i.test(sql.slice(i + 1))) {
        start = i + 1;
        break;
      }
    }
  }
  depth = 0;
  for (let i = start; i < sql.length; i += 1) {
    if (sql[i] === '(') depth += 1;
    else if (sql[i] === ')') {
      if (depth === 0) return sql.slice(start, i);
      depth -= 1;
    }
  }
  return sql.slice(start);
}

defineTableTest<Observation>({
  name: '[#5024] the latest time per instance and the latest user message per tool',
  axes: {
    keys: { values: KEYS_VALUES, neutral: 'instance' },
    when: { values: WHEN_VALUES, neutral: 'newer' },
    archived: { values: ARCHIVED_VALUES, neutral: 'neither' },
    role: { values: ROLE_VALUES, neutral: 'user' },
    after: { values: AFTER_VALUES, neutral: 'keep' },
  },
  oracle: expectedObservation,
  run: (row) => {
    const db = new Database(template);
    try {
      addWorktree(db, 'wt-1');
      for (const stored of storedRows(row)) insertMessage(db, 'wt-1', stored);
      if (row.after === 'delete-B') deleteMessageById(db, 'B');
      return observe(db, 'wt-1');
    } finally {
      db.close();
    }
  },
});

describe('[#5024] the latest row of each group', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(template);
    addWorktree(db, 'wt-1');
  });

  afterEach(() => {
    db.close();
  });

  it('[対照] a 60-character message is cut to its first 50', () => {
    insertMessage(db, 'wt-1', userRow('m1', 1000, '0123456789'.repeat(6)));

    expect(previewsOf(db, 'wt-1')).toEqual([['claude', '0123456789'.repeat(5)]]);
  });

  it('[対照] the cut counts UTF-16 units: half of an emoji on the 50th stays', () => {
    insertMessage(db, 'wt-1', userRow('m1', 1000, `${'a'.repeat(49)}\u{1F600} and more`));

    expect(previewsOf(db, 'wt-1')).toEqual([['claude', `${'a'.repeat(49)}\ud83d`]]);
  });

  it('[対照] a NUL character does not end the message', () => {
    insertMessage(db, 'wt-1', userRow('m1', 1000, `ab\u0000${'c'.repeat(57)}`));

    expect(previewsOf(db, 'wt-1')).toEqual([['claude', `ab\u0000${'c'.repeat(47)}`]]);
  });

  it('[対照] an empty message keeps its key', () => {
    insertMessage(db, 'wt-1', userRow('m1', 1000, ''));

    expect(previewsOf(db, 'wt-1')).toEqual([['claude', '']]);
  });

  it('[対照] keys are listed in ascending order, and two worktrees do not mix', () => {
    addWorktree(db, 'wt-2');
    // Stored in the reverse of the expected order, the two worktrees in turn.
    const groups: [string, string | null][] = [
      ['zeta', null],
      ['codex', 'codex-2'],
      ['claude', 'claude'],
      ['antigravity', 'antigravity'],
    ];
    groups.forEach(([cli, instance], index) => {
      for (const [worktreeId, base] of [['wt-1', 1000], ['wt-2', 2000]] as const) {
        insertMessage(db, worktreeId, {
          id: `${worktreeId}-${cli}`,
          role: 'user',
          timestamp: base + index,
          cli,
          // No instance on the first key too: rows without one, appended unsorted, would come last.
          instance: worktreeId === 'wt-2' && cli === 'antigravity' ? null : instance,
          archived: 0,
          content: `${worktreeId} ${cli}`,
        });
      }
    });

    expect({ first: observe(db, 'wt-1'), second: observe(db, 'wt-2') }).toEqual({
      first: {
        times: [['antigravity', 1003], ['claude', 1002], ['codex-2', 1001], ['zeta', 1000]],
        previews: [
          ['antigravity', 'wt-1 antigravity'],
          ['claude', 'wt-1 claude'],
          ['codex', 'wt-1 codex'],
          ['zeta', 'wt-1 zeta'],
        ],
      },
      second: {
        times: [['antigravity', 2003], ['claude', 2002], ['codex-2', 2001], ['zeta', 2000]],
        previews: [
          ['antigravity', 'wt-2 antigravity'],
          ['claude', 'wt-2 claude'],
          ['codex', 'wt-2 codex'],
          ['zeta', 'wt-2 zeta'],
        ],
      },
    });
  });

  it('[対照] a worktree with no messages has no times entry and an empty previews object', () => {
    addWorktree(db, 'wt-empty');
    insertMessage(db, 'wt-1', userRow('m1', 1000, 'hello'));

    expect({
      hasTimes: getLastMessageAtByInstance(db).has('wt-empty'),
      previews: getWorktrees(db).find(({ id }) => id === 'wt-empty')?.lastMessagesByCli,
    }).toEqual({ hasTimes: false, previews: {} });
  });

  it('[対照] deleting a worktree that has messages leaves the answers of the other one', () => {
    addWorktree(db, 'wt-2');
    insertMessage(db, 'wt-1', userRow('m1', 1000, 'stays'));
    insertMessage(db, 'wt-2', userRow('m2', 2000, 'goes'));

    const before = observe(db, 'wt-1');
    deleteWorktreesByIds(db, ['wt-2']);
    const after = observe(db, 'wt-1');

    const stays: Observation = { times: [['claude', 1000]], previews: [['claude', 'stays']] };
    expect({ before, after }).toEqual({ before: stays, after: stays });
  });

  it('[対照] a repository filter leaves out the worktrees of the others and keeps the previews', () => {
    addWorktree(db, 'wt-2', '/repo-b');
    insertMessage(db, 'wt-1', userRow('m1', 1000, 'in a'));
    insertMessage(db, 'wt-2', userRow('m2', 2000, 'in b'));

    expect(
      getWorktrees(db, '/repo-a').map(({ id, lastMessagesByCli }) => ({ id, lastMessagesByCli }))
    ).toEqual([{ id: 'wt-1', lastMessagesByCli: { claude: 'in a' } }]);
  });

  it('[先に赤] the latest time per instance is searched for, not read from end to end', () => {
    insertMessage(db, 'wt-1', userRow('m1', 1000, 'hello'));

    const statements = preparedBy(db, () => {
      getLastMessageAtByInstance(db);
    });
    const plan = statements.flatMap((sql) => planOf(db, sql));

    expect({
      prepared: statements.length > 0,
      fullReads: fullReads(plan),
      searches: searchesMessages(plan),
    }).toEqual({ prepared: true, fullReads: [], searches: true });
  });

  it('[対照] a grouped or an aliased read of every row is told apart from an indexed one', () => {
    const judge = (sql: string): { full: boolean; searches: boolean } => {
      const plan = planOf(db, sql);
      return { full: fullReads(plan).length > 0, searches: searchesMessages(plan) };
    };

    expect({
      grouped: judge(`
        SELECT worktree_id,
               COALESCE(instance_id, cli_tool_id, 'claude') AS resolved_instance_id,
               MAX(timestamp) AS last_message_at
        FROM chat_messages
        GROUP BY worktree_id, resolved_instance_id
      `),
      aliased: judge('SELECT c.timestamp FROM chat_messages c'),
      indexed: judge("SELECT MAX(c.timestamp) FROM chat_messages c WHERE c.worktree_id = 'x'"),
    }).toEqual({
      grouped: { full: true, searches: false },
      aliased: { full: true, searches: false },
      indexed: { full: false, searches: true },
    });
  });

  it('[先に赤] the one statement that ranks the messages does not carry their text', () => {
    insertMessage(db, 'wt-1', userRow('m1', 1000, 'hello'));

    const statements = preparedBy(db, () => {
      getWorktrees(db);
    });
    const rankings = statements.filter((sql) => sql.includes('ROW_NUMBER')).map(rankingSelect);

    // One entry per ranking statement: exactly one, and without the column.
    expect({
      prepared: statements.length > 0,
      carriesContent: rankings.map((select) => /\bcontent\b/i.test(select)),
    }).toEqual({ prepared: true, carriesContent: [false] });
  });
});

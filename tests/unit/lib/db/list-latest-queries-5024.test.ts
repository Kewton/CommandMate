/**
 * Issue #5024: `GET /api/worktrees` asks for the latest row of each group, and
 * must not walk every `chat_messages` row to find it.
 *
 * The answers themselves (values, keys and the order of the keys) must stay what
 * they were: the table holds them to `./list-latest-queries-5024.oracle`, which
 * imports nothing from src/. The cost is never read from a clock: the answers must
 * stay the same when the middle of a long history cannot be read, and the ranking
 * of the user messages, which does read all of those, is held to its query plan.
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

/** What follows a table name when it has no alias. */
const NOT_AN_ALIAS =
  /^(?:WHERE|GROUP|ORDER|LIMIT|ON|USING|JOIN|CROSS|INNER|LEFT|NATURAL|UNION|EXCEPT|INTERSECT|INDEXED|NOT|WINDOW|HAVING)$/i;

/** The names the plan of a statement uses for `chat_messages`: its aliases, or the table's own name. */
function messageNames(sql: string): Set<string> {
  const names = new Set<string>();
  for (const [, alias] of sql.matchAll(/\bchat_messages\b(?:\s+(?:AS\s+)?([A-Za-z_]\w*))?/gi)) {
    names.add(alias === undefined || NOT_AN_ALIAS.test(alias) ? 'chat_messages' : alias);
  }
  return names;
}

/** The plan steps that read a table or a subquery, each with the name it reads. */
function readSteps(db: Database.Database, sql: string): { step: string; name: string }[] {
  return planOf(db, sql).flatMap((step) => {
    const name = /^(?:SCAN|SEARCH) (\S+)/.exec(step)?.[1];
    return name === undefined ? [] : [{ step, name }];
  });
}

/** The plan steps that read `chat_messages`, whatever the statement calls it. */
function messageSteps(db: Database.Database, sql: string): string[] {
  const names = messageNames(sql);
  return readSteps(db, sql)
    .filter(({ name }) => names.has(name))
    .map(({ step }) => step);
}

/** How the ranking statement reads the messages: to rank them, then each winner by rowid. */
const PREVIEW_STEPS: readonly string[] = [
  'SEARCH chat_messages USING INDEX idx_messages_worktree_role_archived_time (worktree_id=? AND role=? AND archived=?)',
  'SEARCH c USING INTEGER PRIMARY KEY (rowid=?)',
];

/** The message steps that are not {@link PREVIEW_STEPS}, and those of them not there exactly once. */
function previewPlanDefects(db: Database.Database, sql: string): string[] {
  const steps = messageSteps(db, sql);
  return [
    ...steps.filter((step) => !PREVIEW_STEPS.includes(step)),
    ...PREVIEW_STEPS.filter((wanted) => steps.filter((step) => step === wanted).length !== 1).map(
      (wanted) => `not exactly once: ${wanted}`
    ),
  ];
}

/**
 * Where the text of the messages is named before the outermost SELECT, that is
 * anywhere in the WITH: the column itself, or a `*` that brings it along.
 */
function textBeforeLastSelect(sql: string): string[] {
  let last = 0;
  let depth = 0;
  for (let i = 0; i < sql.length; i += 1) {
    if (sql[i] === '(') depth += 1;
    else if (sql[i] === ')') depth -= 1;
    else if (depth === 0 && /^\bSELECT\b/i.test(sql.slice(i, i + 7)) && !/\w/.test(sql[i - 1] ?? ' ')) last = i;
  }
  const before = sql.slice(0, last);
  if (!before.includes('ROW_NUMBER')) return ['the ranking is not in the WITH'];
  return [...before.matchAll(/\bcontent\b|(?:\bSELECT(?:\s+(?:DISTINCT|ALL))?|,|\.)\s*\*/gi)].map(([found]) =>
    found.replace(/\s+/g, ' ')
  );
}

/** `SCAN c USING …` → `SCAN c`. */
function readOf(step: string): string {
  return step.split(' ', 2).join(' ');
}

/**
 * 900 rows of one instance in wt-2, between a few rows that sort before and after
 * them. Every row has an instance id: the product reads all the rows without one,
 * by design, so a long run of those would not tell a walk from a seek.
 */
function fillBigGroup(db: Database.Database): void {
  let n = 0;
  const add = (worktreeId: string, role: 'user' | 'assistant', instance: string, archived: 0 | 1 = 0): void => {
    n += 1;
    const id = `m${String(n).padStart(4, '0')}`;
    insertMessage(db, worktreeId, { id, role, timestamp: 1000 + n, cli: 'claude', instance, archived, content: id.padEnd(100) });
  };
  add('wt-1', 'assistant', 'claude');
  add('wt-1', 'user', 'claude');
  add('wt-2', 'user', 'aaa');
  for (let i = 0; i < 900; i += 1) add('wt-2', 'assistant', 'claude', i < 450 ? 0 : 1);
  add('wt-2', 'user', 'claude');
  add('wt-2', 'user', 'zzz');
  add('wt-3', 'assistant', 'claude');
  add('wt-3', 'user', 'claude');
}

/** The time of the newest `claude` row {@link fillBigGroup} stores in wt-2. */
const BIG_GROUP_LATEST = 1904;

/** The trees that must have a middle to lose, or an answer without it would prove nothing. */
const TREES_WITH_A_MIDDLE: readonly string[] = [
  'chat_messages',
  'idx_messages_instance',
  'idx_messages_worktree_role_archived_time',
  'idx_chat_messages_assistant_latest',
];

/**
 * What `read` answers when only the first and last leaf of `chat_messages` and of
 * each of its indexes can be read: in a copy of the database, every leaf between
 * them is overwritten with zeros. A seek touches the ends only; a walk meets a
 * page that is not one. The query plan cannot tell the two apart, because it names
 * the index and its key but not how many rows are visited after the seek.
 *
 * `intact` lists the {@link TREES_WITH_A_MIDDLE} that lost no leaf.
 */
function answerWithoutMiddle<T>(
  db: Database.Database,
  read: (db: Database.Database) => T
): { answer: T | 'reads the middle'; intact: string[] } {
  const image = db.serialize();
  const pageSize = db.pragma('page_size', { simple: true }) as number;
  const indexes = db.prepare("SELECT name FROM pragma_index_list('chat_messages')").pluck().all() as string[];
  const leaves = db.prepare("SELECT pageno FROM dbstat WHERE name = ? AND pagetype = 'leaf' ORDER BY path").pluck();
  const damaged = new Set<string>();
  for (const tree of ['chat_messages', ...indexes]) {
    for (const page of (leaves.all(tree) as number[]).slice(1, -1)) {
      image.fill(0, (page - 1) * pageSize, page * pageSize);
      damaged.add(tree);
    }
  }
  const intact = TREES_WITH_A_MIDDLE.filter((tree) => !damaged.has(tree));
  const copy = new Database(image);
  try {
    return { answer: read(copy), intact };
  } catch (error) {
    if (error instanceof Database.SqliteError && error.code.startsWith('SQLITE_CORRUPT')) {
      return { answer: 'reads the middle', intact };
    }
    throw error;
  } finally {
    copy.close();
  }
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

  // The usual shape of an old database: the rows with no instance id are the older ones.
  it('[対照] cli-only: an older row with only a tool does not take back the time of its instance', () => {
    insertMessage(db, 'wt-1', { ...userRow('m1', 1000, 'new'), cli: 'codex', instance: 'codex' });
    insertMessage(db, 'wt-1', { ...userRow('m2', 500, 'old'), cli: 'codex', instance: null });

    expect(timesOf(db, 'wt-1')).toEqual([['codex', 1000]]);
  });

  it('[対照] none: an older row with neither tool nor instance does not take back the time of claude', () => {
    insertMessage(db, 'wt-1', userRow('m1', 1000, 'new'));
    insertMessage(db, 'wt-1', { ...userRow('m2', 500, 'old'), cli: null, instance: null });

    expect(timesOf(db, 'wt-1')).toEqual([['claude', 1000]]);
  });

  it('deleting a worktree that has messages leaves the answers of the other one, and no times of its own', () => {
    addWorktree(db, 'wt-2');
    insertMessage(db, 'wt-1', userRow('m1', 1000, 'stays'));
    insertMessage(db, 'wt-2', userRow('m2', 2000, 'goes'));

    const before = observe(db, 'wt-1');
    deleteWorktreesByIds(db, ['wt-2']);
    const after = observe(db, 'wt-1');
    const worktreesWithTimes = [...getLastMessageAtByInstance(db).keys()];

    const stays: Observation = { times: [['claude', 1000]], previews: [['claude', 'stays']] };
    expect({ before, after, worktreesWithTimes }).toEqual({
      before: stays,
      after: stays,
      worktreesWithTimes: ['wt-1'],
    });
  });

  it('[対照] a repository filter leaves out the worktrees of the others and keeps the previews', () => {
    addWorktree(db, 'wt-2', '/repo-b');
    insertMessage(db, 'wt-1', userRow('m1', 1000, 'in a'));
    insertMessage(db, 'wt-2', userRow('m2', 2000, 'in b'));

    expect(
      getWorktrees(db, '/repo-a').map(({ id, lastMessagesByCli }) => ({ id, lastMessagesByCli }))
    ).toEqual([{ id: 'wt-1', lastMessagesByCli: { claude: 'in a' } }]);
  });
});

describe('[#5024] a long history whose middle cannot be read', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(template);
    for (const id of ['wt-1', 'wt-2', 'wt-3']) addWorktree(db, id);
    fillBigGroup(db);
  });

  afterEach(() => {
    db.close();
  });

  it('the latest time per instance is searched for, not read from end to end', () => {
    const whole = getLastMessageAtByInstance(db);
    const statements = preparedBy(db, () => {
      getLastMessageAtByInstance(db);
    });

    expect({
      statements: statements.length,
      bigGroup: whole.get('wt-2')?.claude,
      ...answerWithoutMiddle(db, getLastMessageAtByInstance),
    }).toEqual({ statements: 1, bigGroup: new Date(BIG_GROUP_LATEST), answer: whole, intact: [] });
  });

  it('the worktree list answers from the ends of a long history', () => {
    const whole = getWorktrees(db);

    expect({
      worktrees: whole.map(({ id }) => id).sort(),
      ...answerWithoutMiddle(db, (from) => getWorktrees(from)),
    }).toEqual({ worktrees: ['wt-1', 'wt-2', 'wt-3'], answer: whole, intact: [] });
  });

  it('[対照] a statement that walks a long history is told apart, whatever its plan says', () => {
    const judge = (sql: string): { answersWhole: boolean; answer: unknown; intact: string[] } => {
      const read = (from: Database.Database): unknown[] => from.prepare(sql).all();
      return { answersWhole: read(db).length > 0, ...answerWithoutMiddle(db, read) };
    };
    const seek = `
      SELECT (SELECT MAX(c.timestamp) FROM chat_messages c
              WHERE c.worktree_id = 'wt-2' AND c.instance_id = 'claude') AS latest
    `;
    const walks = { answersWhole: true, answer: 'reads the middle', intact: [] };

    expect({
      grouped: judge(`
        SELECT worktree_id,
               COALESCE(instance_id, cli_tool_id, 'claude') AS resolved_instance_id,
               MAX(timestamp) AS last_message_at
        FROM chat_messages
        GROUP BY worktree_id, resolved_instance_id
      `),
      joined: judge(`
        SELECT w.id, MAX(c3.timestamp) AS last_message_at
        FROM worktrees w JOIN chat_messages c3 ON c3.worktree_id = w.id AND c3.instance_id = 'claude'
        GROUP BY w.id
      `),
      groupedPerWorktree: judge(`
        SELECT c.worktree_id AS worktree_id, c.instance_id AS instance_id, MAX(c.timestamp) AS last_message_at
        FROM worktrees w CROSS JOIN chat_messages c
        WHERE c.worktree_id = w.id AND c.instance_id IS NOT NULL
        GROUP BY c.worktree_id, c.instance_id
      `),
      counted: judge(`
        SELECT MAX(c3.timestamp) + 0 * COUNT(*) AS latest FROM chat_messages c3
        WHERE c3.worktree_id = 'wt-2' AND c3.instance_id = 'claude'
      `),
      seek: judge(seek),
      seekInWhole: db.prepare(seek).all(),
    }).toEqual({
      grouped: walks,
      joined: walks,
      groupedPerWorktree: walks,
      counted: walks,
      seek: { answersWhole: true, answer: [{ latest: BIG_GROUP_LATEST }], intact: [] },
      seekInWhole: [{ latest: BIG_GROUP_LATEST }],
    });
  });
});

describe('[#5024] how the worktree list reads the messages', () => {
  let db: Database.Database;
  /** The statements of one `getWorktrees` that name `chat_messages`. */
  let statements: string[];
  /** Those of them that rank. */
  let rankings: string[];

  beforeEach(() => {
    db = new Database(template);
    for (const [index, id] of ['wt-1', 'wt-2', 'wt-3'].entries()) {
      addWorktree(db, id);
      insertMessage(db, id, userRow(`${id}-user`, 1000 + index, 'hello'));
      insertMessage(db, id, { ...userRow(`${id}-assistant`, 2000 + index, 'hi'), role: 'assistant' });
    }
    statements = preparedBy(db, () => {
      getWorktrees(db);
    }).filter((sql) => sql.includes('chat_messages'));
    rankings = statements.filter((sql) => sql.includes('ROW_NUMBER'));
  });

  afterEach(() => {
    db.close();
  });

  it('[対照] no statement reads them from end to end', () => {
    const scans = statements.flatMap((sql) => messageSteps(db, sql)).filter((step) => step.startsWith('SCAN '));

    expect({ prepared: statements.length > 0, scans }).toEqual({ prepared: true, scans: [] });
  });

  it('the one statement that ranks them finds them by index, and the winners by rowid', () => {
    expect(rankings.map((sql) => previewPlanDefects(db, sql))).toEqual([[]]);
  });

  it('the one statement that ranks the messages does not carry their text', () => {
    // One entry per ranking statement: exactly one, and the text nowhere in its WITH.
    expect(rankings.map(textBeforeLastSelect)).toEqual([[]]);
  });

  it('[対照] a ranking that scans, or that carries the text, is told apart from one that does neither', () => {
    const good = `
      WITH ranked AS (
        SELECT worktree_id, cli_tool_id, rowid AS message_rowid,
               ROW_NUMBER() OVER (
                 PARTITION BY worktree_id, cli_tool_id ORDER BY timestamp DESC, rowid ASC
               ) AS rn
        FROM chat_messages
        WHERE worktree_id IN (?, ?) AND role = 'user' AND archived = 0
      )
      SELECT r.worktree_id, r.cli_tool_id, c.content
      FROM ranked r JOIN chat_messages c ON c.rowid = r.message_rowid
      WHERE r.rn = 1
      ORDER BY r.worktree_id ASC, r.cli_tool_id ASC
    `;
    const withoutTheIndexKey = good.replace('WHERE worktree_id IN', 'WHERE +worktree_id IN');
    const messagesFirst = good.replace('ranked r JOIN chat_messages c', 'chat_messages c CROSS JOIN ranked r');
    const star = good.replace('SELECT worktree_id, cli_tool_id, rowid', 'SELECT *, rowid');
    const textOneStepBefore = `
      WITH texts AS (
        SELECT rowid AS message_rowid, worktree_id, cli_tool_id, timestamp, content
        FROM chat_messages
        WHERE worktree_id IN (?, ?) AND role = 'user' AND archived = 0
      ), ranked AS (
        SELECT worktree_id, cli_tool_id, message_rowid,
               ROW_NUMBER() OVER (
                 PARTITION BY worktree_id, cli_tool_id ORDER BY timestamp DESC, message_rowid ASC
               ) AS rn
        FROM texts
      )
      SELECT r.worktree_id, r.cli_tool_id, c.content
      FROM ranked r JOIN chat_messages c ON c.rowid = r.message_rowid
      WHERE r.rn = 1
    `;
    const scansIn = (sql: string): string[] =>
      previewPlanDefects(db, sql).filter((defect) => defect.startsWith('SCAN ')).map(readOf);

    expect({
      good: { plan: previewPlanDefects(db, good), text: textBeforeLastSelect(good) },
      withoutTheIndexKey: scansIn(withoutTheIndexKey),
      messagesFirst: scansIn(messagesFirst),
      star: textBeforeLastSelect(star),
      textOneStepBefore: textBeforeLastSelect(textOneStepBefore),
    }).toEqual({
      good: { plan: [], text: [] },
      withoutTheIndexKey: ['SCAN chat_messages'],
      messagesFirst: ['SCAN c'],
      star: ['SELECT *'],
      textOneStepBefore: ['content'],
    });
  });
});

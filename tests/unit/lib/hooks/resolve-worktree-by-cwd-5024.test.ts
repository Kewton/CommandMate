/**
 * Issue #5024: a hook names its worktree by `cwd`, and finding it needs the id
 * and the path of each worktree only. It used to build the whole worktree list,
 * messages included, on every hook.
 *
 * Which worktree is answered must not change: the deepest one, and among rows
 * that resolve to the same directory the one updated last. Every answer is read
 * from the database and the disk as they are now, so a change shows at once.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMigrations } from '@/lib/db/db-migrations';
import { deleteWorktreesByIds, upsertWorktree } from '@/lib/db/worktree-db';
import { resolveWorktreeByCwd } from '@/lib/hooks/agent-event-service';

interface Answer {
  id: string;
  path: string;
}

let db: Database.Database;
/** A directory of this test's own, with no symlink in its path. */
let root: string;

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'resolve-worktree-by-cwd-5024-')));
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

/** Make a directory under the test's own one. */
function dir(...segments: string[]): string {
  const full = join(root, ...segments);
  mkdirSync(full, { recursive: true });
  return full;
}

function link(target: string, name: string): string {
  const full = join(root, name);
  symlinkSync(target, full);
  return full;
}

function register(id: string, path: string, updatedAt: number | null): void {
  upsertWorktree(db, { id, name: id, path, repositoryPath: '/repo', repositoryName: 'Repo' });
  db.prepare('UPDATE worktrees SET updated_at = ? WHERE id = ?').run(updatedAt, id);
}

function answer(cwd: string): Answer | null {
  const worktree = resolveWorktreeByCwd(db, cwd);
  return worktree === null ? null : { id: worktree.id, path: worktree.path };
}

/** What `run` returns, and every SQL text it prepared. */
function watched<T>(run: () => T): { result: T; statements: string[] } {
  const prepare = vi.spyOn(db, 'prepare');
  try {
    const result = run();
    return { result, statements: prepare.mock.calls.map(([sql]) => sql) };
  } finally {
    prepare.mockRestore();
  }
}

function messageReads(statements: readonly string[]): number {
  return statements.filter((sql) => sql.includes('chat_messages')).length;
}

describe('[#5024] what finding the worktree of a cwd reads', () => {
  it('a cwd that matches is resolved without reading the messages', () => {
    const path = dir('app');
    register('wt-app', path, 1000);

    const { result, statements } = watched(() => answer(path));

    expect({ result, prepared: statements.length > 0, messageReads: messageReads(statements) }).toEqual({
      result: { id: 'wt-app', path },
      prepared: true,
      messageReads: 0,
    });
  });

  it('a cwd that matches nothing is refused without reading the messages', () => {
    register('wt-app', dir('app'), 1000);
    const elsewhere = dir('elsewhere');

    const { result, statements } = watched(() => answer(elsewhere));

    expect({ result, prepared: statements.length > 0, messageReads: messageReads(statements) }).toEqual({
      result: null,
      prepared: true,
      messageReads: 0,
    });
  });

  it('a hundred calls in a row prepare at most a hundred statements', () => {
    const path = dir('app');
    register('wt-app', path, 1000);

    const { result, statements } = watched(
      () => Array.from({ length: 100 }, () => answer(path)).filter((found) => found?.id === 'wt-app').length
    );

    expect(result).toBe(100);
    // Not exactly a hundred: keeping the statement between calls would be no worse.
    expect(statements.length).toBeGreaterThanOrEqual(1);
    expect(statements.length).toBeLessThanOrEqual(100);
  });

  it('[対照] a cwd that does not exist is null, and the database is not asked', () => {
    register('wt-app', dir('app'), 1000);

    const { result, statements } = watched(() => answer(join(root, 'app', 'gone')));

    expect({ result, prepared: statements.length }).toEqual({ result: null, prepared: 0 });
  });
});

describe('[#5024] which worktree a cwd belongs to', () => {
  it('[対照] the root of a worktree is that worktree', () => {
    const path = dir('app');
    register('wt-app', path, 1000);

    expect(answer(path)).toEqual({ id: 'wt-app', path });
  });

  it('[対照] a directory below the root is that worktree', () => {
    const path = dir('app');
    register('wt-app', path, 1000);

    expect(answer(dir('app', 'src', 'lib'))).toEqual({ id: 'wt-app', path });
  });

  it('[対照] of two nested worktrees the inner one answers, whichever was added first', () => {
    const outerA = dir('a');
    const innerA = dir('a', 'inner');
    register('wt-a-inner', innerA, 1000);
    register('wt-a-outer', outerA, 2000);
    const outerB = dir('b');
    const innerB = dir('b', 'inner');
    register('wt-b-outer', outerB, 3000);
    register('wt-b-inner', innerB, 4000);

    expect({
      innerAddedFirst: answer(dir('a', 'inner', 'src')),
      innerAddedLast: answer(dir('b', 'inner', 'src')),
    }).toEqual({
      innerAddedFirst: { id: 'wt-a-inner', path: innerA },
      innerAddedLast: { id: 'wt-b-inner', path: innerB },
    });
  });

  it('[対照] a cwd that goes through a symlink matches the real directory', () => {
    const path = dir('app');
    dir('app', 'src');
    register('wt-app', path, 1000);
    const alias = link(path, 'alias');

    expect(answer(join(alias, 'src'))).toEqual({ id: 'wt-app', path });
  });

  it('[対照] a worktree registered by a symlink matches the real cwd', () => {
    const real = dir('app');
    const alias = link(real, 'alias');
    register('wt-alias', alias, 1000);

    expect(answer(real)).toEqual({ id: 'wt-alias', path: alias });
  });

  it('[対照] of two rows for one directory the newer answers when it was added first', () => {
    const real = dir('app');
    const alias = link(real, 'alias');
    register('wt-real', real, 2000);
    register('wt-alias', alias, 1000);

    expect(answer(real)).toEqual({ id: 'wt-real', path: real });
  });

  it('[対照] of two rows for one directory the newer answers when it was added last', () => {
    const real = dir('app');
    const alias = link(real, 'alias');
    register('wt-real', real, 1000);
    register('wt-alias', alias, 2000);

    expect(answer(real)).toEqual({ id: 'wt-alias', path: alias });
  });

  it('[対照] of two rows for one directory the one with no update time gives way', () => {
    const real = dir('app');
    const alias = link(real, 'alias');
    register('wt-real', real, null);
    register('wt-alias', alias, 1000);

    expect(answer(real)).toEqual({ id: 'wt-alias', path: alias });
  });

  it('[対照] a sibling whose name only starts the same is not inside the worktree', () => {
    register('wt-foo', dir('foo'), 1000);

    expect(answer(dir('foobar'))).toBeNull();
  });

  it('[対照] a directory under no worktree is null', () => {
    register('wt-app', dir('app'), 1000);

    expect(answer(dir('elsewhere', 'src'))).toBeNull();
  });

  it('[対照] a row whose directory is gone is passed over', () => {
    const path = dir('app');
    register('wt-gone', join(root, 'gone'), 2000);
    register('wt-app', path, 1000);

    expect(answer(path)).toEqual({ id: 'wt-app', path });
  });
});

describe('[#5024] a change shows in the next answer', () => {
  it('[対照] a worktree that was just added', () => {
    const path = dir('app');

    const before = answer(path);
    register('wt-app', path, 1000);
    const after = answer(path);

    expect({ before, after }).toEqual({ before: null, after: { id: 'wt-app', path } });
  });

  it('[対照] a worktree that was just deleted', () => {
    const path = dir('app');
    register('wt-app', path, 1000);

    const before = answer(path);
    deleteWorktreesByIds(db, ['wt-app']);
    const after = answer(path);

    expect({ before, after }).toEqual({ before: { id: 'wt-app', path }, after: null });
  });

  it('[対照] a worktree whose path was just changed', () => {
    const oldPath = dir('old');
    const newPath = dir('new');
    register('wt-app', oldPath, 1000);

    const before = { old: answer(oldPath), new: answer(newPath) };
    register('wt-app', newPath, 2000);
    const after = { old: answer(oldPath), new: answer(newPath) };

    expect({ before, after }).toEqual({
      before: { old: { id: 'wt-app', path: oldPath }, new: null },
      after: { old: null, new: { id: 'wt-app', path: newPath } },
    });
  });

  it('[対照] a registered symlink that was just pointed at another directory', () => {
    const first = dir('first');
    const second = dir('second');
    const alias = link(first, 'alias');
    register('wt-alias', alias, 1000);

    const before = { first: answer(first), second: answer(second) };
    unlinkSync(alias);
    link(second, 'alias');
    const after = { first: answer(first), second: answer(second) };

    expect({ before, after }).toEqual({
      before: { first: { id: 'wt-alias', path: alias }, second: null },
      after: { first: null, second: { id: 'wt-alias', path: alias } },
    });
  });
});

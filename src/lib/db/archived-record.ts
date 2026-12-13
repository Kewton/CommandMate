/**
 * Is a record by id one of a deleted worktree (Issue #4490 PR1, design §6)?
 *
 * The one judge behind the API's 410: a verification run, task, relay (either
 * end) or ask whose worktree column holds an archive ID (`archived:<n>`) is the
 * record of a deleted worktree — kept, but no longer something to read, act on
 * or write through its id. The archive-ID definition itself lives in
 * `migrations/worktree-archive.ts`; this module only applies it per kind.
 *
 * @module lib/db/archived-record
 */

import type Database from 'better-sqlite3';
import {
  archivedRelaySql,
  archivedWorktreeSql,
  getWorktreeArchive,
  isArchivedWorktreeId,
} from './migrations/worktree-archive';

/** The `code` of the 410 an API answers for an archived record. */
export const WORKTREE_DELETED_CODE = 'worktree_deleted';

/** The `error` of that 410. */
export const WORKTREE_DELETED_ERROR =
  'The worktree this record belongs to was deleted; the record can no longer be referenced';

/** The 410's body: `{ error, code: 'worktree_deleted' }`. */
export function worktreeDeletedBody(): { error: string; code: typeof WORKTREE_DELETED_CODE } {
  return { error: WORKTREE_DELETED_ERROR, code: WORKTREE_DELETED_CODE };
}

/** The kinds of record the API reads by id. */
export type ArchivableRecordKind = 'verification_run' | 'task' | 'relay' | 'ask';

const ARCHIVED_SQL: Readonly<Record<ArchivableRecordKind, string>> = {
  verification_run: `SELECT 1 AS hit FROM verification_runs WHERE id = ? AND ${archivedWorktreeSql('worktree_id')}`,
  task: `SELECT 1 AS hit FROM tasks WHERE id = ? AND ${archivedWorktreeSql('worktree_id')}`,
  relay: `SELECT 1 AS hit FROM session_relays r WHERE r.id = ? AND ${archivedRelaySql('r')}`,
  ask: `SELECT 1 AS hit FROM ask_correlations WHERE ask_id = ? AND ${archivedWorktreeSql('worktree_id')}`,
};

/** True when the record exists and belongs to a deleted worktree. */
export function isArchivedRecord(db: Database.Database, kind: ArchivableRecordKind, id: string | number): boolean {
  return db.prepare(ARCHIVED_SQL[kind]).get(id) !== undefined;
}

/**
 * Run `write` only when the record is not archived, the judge and the write in
 * one transaction — a delete cannot land between them (design I6).
 */
export function unlessArchived<T>(
  db: Database.Database,
  kind: ArchivableRecordKind,
  id: string | number,
  write: () => T
): { archived: true } | { archived: false; value: T } {
  return db.transaction((): { archived: true } | { archived: false; value: T } =>
    isArchivedRecord(db, kind, id) ? { archived: true } : { archived: false, value: write() }
  )();
}

/** What a report shows after the name of a deleted worktree. */
export const DELETED_WORKTREE_SUFFIX = '（削除済み）';

/**
 * Display names for the archive IDs among `worktreeIds` (design §6): the branch
 * the archive recorded (or the original ID when it recorded none) followed by
 * {@link DELETED_WORKTREE_SUFFIX}, so a report never prints `archived:<n>`.
 * Live IDs are left out — their names come from `worktrees`.
 */
export function archivedWorktreeNames(
  db: Database.Database,
  worktreeIds: Iterable<string>
): Map<string, string> {
  const names = new Map<string, string>();
  for (const id of worktreeIds) {
    if (names.has(id) || !isArchivedWorktreeId(id)) continue;
    const archive = getWorktreeArchive(db, id);
    const base = archive ? (archive.branch ?? archive.originalWorktreeId) : id;
    names.set(id, `${base}${DELETED_WORKTREE_SUFFIX}`);
  }
  return names;
}

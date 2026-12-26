/**
 * Issue #4863: whether a stopped send destination is refused because an open
 * contract task's session owns this worktree.
 *
 * Pure and synchronous: no request header and no running check here. The
 * session name comes only from {@link resolveTaskSessionName}, and whether a
 * task has a baseline only from {@link loadEnvSnapshot}.
 *
 * @module lib/verification/extra-session-refusal
 */

import type Database from 'better-sqlite3';
import {
  listTasksForExtraSession,
  VERIFIABLE_TASK_STATUSES,
  type Task,
  type TaskStatus,
} from '@/lib/db/tasks-db';
import { loadEnvSnapshot } from '@/lib/verification/env-snapshot';
import { resolveTaskSessionName } from './env-clean-gate';

/** The task that refuses the destination, with its own session name. */
export interface ExtraSessionRefusal {
  task: Task;
  sessionName: string;
}

/**
 * The first open task with a baseline whose session is not the destination, or
 * null when the destination is allowed (or no task is a reason to refuse).
 *
 * Open tasks and `pending` tasks of this worktree are all allowed sessions
 * (`resolveTaskSessionName` only, null names left out); only open tasks with an
 * env-clean baseline are reasons to refuse. The order is the database's
 * updated_at, created_at, rowid descending.
 */
export function findExtraSessionRefusal(
  db: Database.Database,
  worktreeId: string,
  destinationSessionName: string
): ExtraSessionRefusal | null {
  const tasks = listTasksForExtraSession(db, worktreeId);
  const named = tasks.map((task) => ({ task, sessionName: resolveTaskSessionName(task) }));
  const allowed = new Set<string>();
  for (const { sessionName } of named) {
    if (sessionName !== null) allowed.add(sessionName);
  }
  if (allowed.has(destinationSessionName)) return null;

  const open = VERIFIABLE_TASK_STATUSES as readonly TaskStatus[];
  for (const { task, sessionName } of named) {
    if (sessionName === null) continue;
    if (!open.includes(task.status)) continue;
    if (loadEnvSnapshot(task.id) !== null) return { task, sessionName };
  }
  return null;
}

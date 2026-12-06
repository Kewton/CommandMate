/**
 * Reads of the relay ledger shared by `relay-db` and its split-out modules.
 *
 * Split out of `relay-db` (Issue #4096); `relay-db` re-exports every name here,
 * so callers (and every `vi.mock`) keep importing from `@/lib/db/relay-db`.
 * This module must not import `relay-db` (no cycle).
 *
 * @module lib/db/relay-db-base
 */

import Database from 'better-sqlite3';
import type { SessionRelay } from '@/lib/relay/types';
import { mapRelay, RELAY_COLUMNS, type SessionRelayRow } from '@/lib/db/relay-bind-db';
import { LIVE_RELAY_SQL } from '@/lib/db/relay-bind-db-base';

/**
 * One relay by id, or null. Issue #4490: null for an archived relay (an end's
 * worktree was deleted) — every caller (delivery, hops, holds, mem conditions)
 * reads it as gone. The API answers 410 from `getArchivedRecord` instead.
 */
export function getRelayById(db: Database.Database, id: string): SessionRelay | null {
  const row = db
    .prepare(`SELECT ${RELAY_COLUMNS} FROM session_relays WHERE id = ? AND ${LIVE_RELAY_SQL}`)
    .get(id) as SessionRelayRow | undefined;
  return row ? mapRelay(row) : null;
}
